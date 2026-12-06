// @ts-check
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { StreamError } from './errors.js';

/**
 * Many radio servers send only their leaf certificate, without the
 * intermediate. Browsers fix that by downloading the issuer from the
 * certificate's AIA "CA Issuers" URL; Node does not. This module does the
 * same, without ever weakening verification:
 *
 * - the downloaded intermediate is only offered as an *untrusted* helper:
 *   the reconnection still verifies the full chain up to the normal roots;
 * - it must be a CA certificate that actually issued the leaf;
 * - the AIA URL is fetched through the caller's SSRF-guarded fetcher.
 */

/** TLS verification failures: deterministic, so never worth retrying. */
const TLS_VERIFY_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'CERT_SIGNATURE_FAILURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** @param {unknown} err */
export function isTlsVerifyError(err) {
  return TLS_VERIFY_CODES.has(/** @type {any} */ (err)?.code);
}

/** @param {unknown} err */
export function isMissingIntermediate(err) {
  const code = /** @type {any} */ (err)?.code;
  return code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY';
}

/**
 * @param {unknown} err
 * @param {string} host
 */
export function tlsStreamError(err, host) {
  const e = /** @type {any} */ (err);
  return new StreamError(
    'UPSTREAM_TLS',
    `TLS certificate of ${host} rejected: ${e?.code ?? e?.message}`,
    {
      retryable: false,
      cause: e,
    },
  );
}

/**
 * Accept DER or PEM; PKCS#7 bundles (.p7c) are not supported.
 *
 * @param {Buffer} buf
 * @returns {X509Certificate | undefined}
 */
export function parseCertificate(buf) {
  try {
    return new X509Certificate(buf);
  } catch {
    return undefined;
  }
}

/**
 * @param {X509Certificate} leaf
 */
export function caIssuersUrls(leaf) {
  // infoAccess: "CA Issuers - URI:http://…\nOCSP - URI:http://…"
  return (leaf.infoAccess ?? '')
    .split('\n')
    .map((l) => /^CA Issuers - URI:(.+)$/.exec(l.trim())?.[1])
    .filter((u) => typeof u === 'string' && /^http:\/\//i.test(u));
}

/**
 * @typedef {(url: string) => Promise<Buffer>} FetchIssuer
 *   Must apply the SSRF guard to `url` (and any redirect) and cap the size.
 */

/**
 * @param {{ fetchIssuer: FetchIssuer, roots?: string[], maxCache?: number,
 *           logger?: import('pino').Logger }} opts
 */
export const MAX_AIA_DEPTH = 3;

export function createChainCompleter({ fetchIssuer, roots, maxCache = 200, logger }) {
  /** @type {Map<string, Promise<X509Certificate | undefined>>} AIA URL -> issuer */
  const cache = new Map();
  const trusted = () => roots ?? tls.getCACertificates('default');
  /** @type {X509Certificate[] | undefined} */
  let trustedParsed;
  /** @param {X509Certificate} cert */
  const issuedByRoot = (cert) => {
    trustedParsed ??= trusted()
      .map((pem) => parseCertificate(Buffer.from(pem)))
      .filter((c) => c !== undefined);
    return trustedParsed.some((root) => cert.checkIssued(root));
  };

  /**
   * @param {string} url
   * @returns {Promise<X509Certificate | undefined>}
   */
  function loadIssuer(url) {
    let p = cache.get(url);
    if (!p) {
      p = (async () => {
        const cert = parseCertificate(await fetchIssuer(url));
        return cert?.ca ? cert : undefined;
      })().catch((err) => {
        logger?.debug({ url, err: err.message }, 'AIA issuer download failed');
        cache.delete(url); // do not cache transient failures
        return undefined;
      });
      if (cache.size >= maxCache) cache.delete(/** @type {string} */ (cache.keys().next().value));
      cache.set(url, p);
    }
    return p;
  }

  return {
    /**
     * Given the leaf certificate (DER) a server presented, return the CA
     * list to retry with (roots + downloaded intermediates), or undefined.
     *
     * @param {Buffer} leafDer
     * @returns {Promise<string[] | undefined>}
     */
    async caFor(leafDer) {
      let current = parseCertificate(leafDer);
      /** @type {string[]} */
      const helpers = [];
      for (let depth = 0; current && depth < MAX_AIA_DEPTH; depth += 1) {
        /** @type {X509Certificate | undefined} */
        let issuer;
        for (const url of caIssuersUrls(current)) {
          const cand = await loadIssuer(url);
          // Must be a CA that really signed the certificate below it.
          if (cand && current.checkIssued(cand)) {
            issuer = cand;
            break;
          }
        }
        if (!issuer) {
          logger?.debug({ depth }, 'no usable AIA issuer');
          return undefined;
        }
        helpers.push(issuer.toString());
        if (issuedByRoot(issuer)) return [...trusted(), ...helpers];
        current = issuer;
      }
      return undefined;
    },
    /** For the reconnection when no AIA fix is needed (tests inject roots). */
    get roots() {
      return roots;
    },
  };
}

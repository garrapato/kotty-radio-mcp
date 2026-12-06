// @ts-check
import dns from 'node:dns/promises';
import { getJson } from './http.js';
import { RadioBrowserError, isRetryable } from './errors.js';

export const DISCOVERY_HOST = 'all.api.radio-browser.info';
export const SRV_RECORD = '_api._tcp.radio-browser.info';
const MIRROR_SUFFIX = '.api.radio-browser.info';

/**
 * Subset of node:dns/promises we depend on (injectable for tests).
 *
 * @typedef {object} Resolver
 * @property {(host: string) => Promise<string[]>} resolve4
 * @property {(host: string) => Promise<string[]>} resolve6
 * @property {(ip: string) => Promise<string[]>} reverse
 * @property {(name: string) => Promise<{ name: string, port: number, priority: number, weight: number }[]>} resolveSrv
 */

/**
 * @typedef {object} DiscoveryOptions
 * @property {string} userAgent
 * @property {number} timeoutMs
 * @property {readonly string[]} fallbackServers
 * @property {Resolver} [resolver]
 * @property {import('undici').Dispatcher} [dispatcher]
 * @property {import('pino').Logger} [logger]
 * @property {number} [ttlMs]         How long the discovered list is cached (default 1 h).
 * @property {number} [cooldownMs]    How long a failed mirror is moved to the back (default 60 s).
 * @property {() => number} [random]
 * @property {() => number} [now]
 * @property {number} [retryPauseMs]  Pause before retrying a single mirror (default 250).
 */

/**
 * Accept only hostnames that belong to radio-browser's mirror domain, so a
 * hostile PTR record cannot redirect our traffic elsewhere.
 *
 * @param {string} name
 * @returns {string | undefined}
 */
export function sanitizeMirrorHost(name) {
  const host = String(name).trim().toLowerCase().replace(/\.$/, '');
  if (!host.endsWith(MIRROR_SUFFIX) || host === DISCOVERY_HOST) return undefined;
  if (!/^[a-z0-9.-]+$/.test(host)) return undefined;
  return host;
}

/**
 * @param {Iterable<string>} names
 * @returns {string[]}
 */
function uniqueHosts(names) {
  const out = new Set();
  for (const n of names) {
    const h = sanitizeMirrorHost(n);
    if (h) out.add(h);
  }
  return [...out].sort();
}

/**
 * @param {DiscoveryOptions} opts
 */
export function createDiscovery(opts) {
  const {
    userAgent,
    timeoutMs,
    fallbackServers,
    resolver = dns,
    dispatcher,
    logger,
    ttlMs = 60 * 60_000,
    cooldownMs = 60_000,
    random = Math.random,
    now = Date.now,
    retryPauseMs = 250,
  } = opts;
  /** @param {number} ms */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** @type {{ hosts: string[], source: string, expiresAt: number } | undefined} */
  let cached;
  /** @type {Promise<string[]> | undefined} */
  let inflight;
  /** @type {string | undefined} */
  let preferred;
  /** @type {Map<string, number>} host -> failed-until timestamp */
  const failedUntil = new Map();

  /**
   * @template T
   * @param {Promise<T>} p
   * @returns {Promise<T>}
   */
  const withTimeout = (p) =>
    Promise.race([
      p,
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('DNS timeout')), timeoutMs);
        t.unref?.();
      }),
    ]);

  async function fromDnsReverse() {
    const [v4, v6] = await Promise.all([
      withTimeout(resolver.resolve4(DISCOVERY_HOST)).catch(() => []),
      withTimeout(resolver.resolve6(DISCOVERY_HOST)).catch(() => []),
    ]);
    const ips = [...v4, ...v6];
    const names = await Promise.all(
      ips.map((ip) => withTimeout(resolver.reverse(ip)).catch(() => /** @type {string[]} */ ([]))),
    );
    return uniqueHosts(names.flat());
  }

  async function fromSrv() {
    const records = await withTimeout(resolver.resolveSrv(SRV_RECORD)).catch(() => []);
    return uniqueHosts(records.map((r) => r.name));
  }

  async function fromHttp() {
    try {
      const data = await getJson(`https://${DISCOVERY_HOST}/json/servers`, {
        userAgent,
        timeoutMs,
        dispatcher,
      });
      if (!Array.isArray(data)) return [];
      return uniqueHosts(data.map((s) => (s && typeof s.name === 'string' ? s.name : '')));
    } catch (err) {
      logger?.debug({ err }, 'radio-browser /json/servers discovery failed');
      return [];
    }
  }

  async function discover() {
    /** @type {[string, () => Promise<string[]>][]} */
    const strategies = [
      ['dns', fromDnsReverse],
      ['srv', fromSrv],
      ['http', fromHttp],
    ];
    for (const [source, fn] of strategies) {
      const hosts = await fn();
      if (hosts.length > 0) {
        logger?.debug({ source, hosts }, 'radio-browser mirrors discovered');
        return { hosts, source };
      }
    }
    logger?.warn('radio-browser discovery failed; using static fallback list');
    return { hosts: uniqueHosts(fallbackServers), source: 'fallback' };
  }

  /**
   * Current mirror list (cached for ttlMs). Never rejects: worst case is the
   * static fallback list.
   *
   * @returns {Promise<string[]>}
   */
  async function getServers() {
    if (cached && cached.expiresAt > now()) return cached.hosts;
    if (!inflight) {
      inflight = discover()
        .then(({ hosts, source }) => {
          cached = { hosts, source, expiresAt: now() + ttlMs };
          if (preferred && !hosts.includes(preferred)) preferred = undefined;
          return hosts;
        })
        .finally(() => {
          inflight = undefined;
        });
    }
    return inflight;
  }

  /**
   * Order in which to try mirrors: sticky preferred first, then the rest
   * starting at a random offset, with mirrors in cooldown pushed to the end.
   *
   * @param {string[]} hosts
   * @returns {string[]}
   */
  function attemptOrder(hosts) {
    if (hosts.length === 0) return [];
    const start = Math.floor(random() * hosts.length) % hosts.length;
    const rotated = [...hosts.slice(start), ...hosts.slice(0, start)];
    if (preferred && rotated.includes(preferred)) {
      rotated.splice(rotated.indexOf(preferred), 1);
      rotated.unshift(preferred);
    }
    const t = now();
    const healthy = rotated.filter((h) => !((failedUntil.get(h) ?? 0) > t));
    const cooling = rotated.filter((h) => (failedUntil.get(h) ?? 0) > t);
    return [...healthy, ...cooling];
  }

  /**
   * Run `fn` against a mirror base URL (`https://host`), rotating to the next
   * mirror on retryable errors (timeout, network, 5xx, invalid JSON).
   *
   * @template T
   * @param {(baseUrl: string) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function withFailover(fn) {
    const hosts = attemptOrder(await getServers());
    // With a single mirror (the situation in Dec 2026: de1 and de2 share one
    // IP) a transient timeout would fail the tool call outright: give that
    // mirror a second chance after a short pause.
    const attempts = hosts.length === 1 ? [hosts[0], hosts[0]] : hosts;
    /** @type {unknown} */
    let lastError;
    for (const [i, host] of attempts.entries()) {
      if (i > 0 && host === attempts[i - 1]) await sleep(retryPauseMs);
      try {
        const result = await fn(`https://${host}`);
        preferred = host;
        failedUntil.delete(host);
        return result;
      } catch (err) {
        if (!isRetryable(err)) throw err;
        lastError = err;
        failedUntil.set(host, now() + cooldownMs);
        if (preferred === host) preferred = undefined;
        logger?.warn(
          { server: host, code: /** @type {any} */ (err).code },
          'radio-browser mirror failed; trying next',
        );
      }
    }
    throw new RadioBrowserError(
      'NO_SERVER_AVAILABLE',
      `All radio-browser mirrors failed (${attempts.length} attempts)`,
      { retryable: false, cause: lastError },
    );
  }

  return {
    getServers,
    withFailover,
    /** Mirror that served the last successful request (for /health). */
    getActiveServer: () => preferred,
    /** Where the current mirror list came from: dns | srv | http | fallback. */
    getSource: () => cached?.source,
    /** Drop the cached list (next call re-discovers). */
    invalidate: () => {
      cached = undefined;
    },
  };
}

/** @typedef {ReturnType<typeof createDiscovery>} Discovery */

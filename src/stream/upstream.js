// @ts-check
import net from 'node:net';
import tls from 'node:tls';
import { Transform, pipeline } from 'node:stream';
import { StreamError } from './errors.js';
import { createHlsReader } from './hls.js';
import {
  createChainCompleter,
  isMissingIntermediate,
  isTlsVerifyError,
  tlsStreamError,
} from './tlsChain.js';

export const MAX_HOPS = 5;
const MAX_HEAD_BYTES = 16 * 1024;
const MAX_PLAYLIST_BYTES = 64 * 1024;

/**
 * @typedef {object} UpstreamResponse
 * @property {string} url             Final URL after redirects/playlists.
 * @property {number} status
 * @property {Record<string, string>} headers  Lower-cased names.
 * @property {string} contentType     Main MIME type, lower-cased ('' if absent).
 * @property {number | undefined} icyMetaInt
 * @property {string | undefined} icyName
 * @property {import('node:stream').Readable} body  Audio bytes (may contain ICY metadata).
 * @property {() => void} close
 */

/**
 * Parse a PLS or M3U playlist and return its http(s) entries in order.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function parsePlaylist(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const pls = lines
    .map((l) => l.match(/^File\d+\s*=\s*(.+)$/i)?.[1]?.trim())
    .filter((u) => u !== undefined);
  const entries = pls.length
    ? pls
    : lines.filter((l) => l && !l.startsWith('#') && !l.startsWith('['));
  return entries.filter((u) => /^https?:\/\//i.test(u));
}

/**
 * @param {string} text
 */
export function isHlsPlaylist(text) {
  return /#EXT-X-(TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|VERSION)/i.test(text);
}

/**
 * Decide how to treat a response from its Content-Type and URL path.
 *
 * @param {string} contentType
 * @param {URL} url
 * @returns {'audio' | 'playlist' | 'hls' | 'html'}
 */
export function classify(contentType, url) {
  const path = url.pathname.toLowerCase();
  if (contentType === 'application/vnd.apple.mpegurl' || path.endsWith('.m3u8')) return 'hls';
  if (
    [
      'audio/x-scpls',
      'audio/scpls',
      'audio/x-mpegurl',
      'audio/mpegurl',
      'application/x-mpegurl',
    ].includes(contentType) ||
    path.endsWith('.pls') ||
    path.endsWith('.m3u')
  ) {
    return 'playlist';
  }
  if (contentType.startsWith('text/html')) return 'html';
  return 'audio';
}

/**
 * Minimal HTTP/1.1 chunked transfer-encoding decoder.
 */
export class ChunkedDecoder extends Transform {
  #buf = Buffer.alloc(0);
  /** @type {'size' | 'data' | 'crlf' | 'done'} */
  #state = 'size';
  #left = 0;

  /**
   * @param {Buffer} chunk
   * @param {BufferEncoding} _enc
   * @param {(err?: Error | null) => void} cb
   */
  _transform(chunk, _enc, cb) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    try {
      for (;;) {
        if (this.#state === 'size') {
          const nl = this.#buf.indexOf('\r\n');
          if (nl === -1) {
            if (this.#buf.length > 1024) throw new Error('Chunk size line too long');
            break;
          }
          const size = parseInt(this.#buf.subarray(0, nl).toString('latin1').split(';')[0], 16);
          if (!Number.isFinite(size) || size < 0) throw new Error('Invalid chunk size');
          this.#buf = this.#buf.subarray(nl + 2);
          if (size === 0) {
            this.#state = 'done';
            break;
          }
          this.#left = size;
          this.#state = 'data';
        } else if (this.#state === 'data') {
          if (this.#buf.length === 0) break;
          const n = Math.min(this.#left, this.#buf.length);
          this.push(this.#buf.subarray(0, n));
          this.#buf = this.#buf.subarray(n);
          this.#left -= n;
          if (this.#left === 0) this.#state = 'crlf';
        } else if (this.#state === 'crlf') {
          if (this.#buf.length < 2) break;
          this.#buf = this.#buf.subarray(2);
          this.#state = 'size';
        } else {
          break;
        }
      }
      cb();
    } catch (err) {
      cb(
        new StreamError('INVALID_RESPONSE', 'Malformed chunked body', {
          retryable: true,
          cause: err,
        }),
      );
    }
  }
}

/**
 * @param {Error} err
 * @returns {StreamError}
 */
function asStreamError(err) {
  if (err instanceof StreamError) return err;
  return new StreamError('UPSTREAM_NETWORK', err.message || 'Network error', {
    retryable: true,
    cause: err,
  });
}

/**
 * @typedef {object} ConnectorOptions
 * @property {import('../security/urlGuard.js').UrlGuard} guard
 * @property {string} userAgent
 * @property {number} [connectTimeoutMs]
 * @property {number} [headerTimeoutMs]
 * @property {number} [idleTimeoutMs]  Abort when no audio arrives for this long.
 * @property {import('pino').Logger} [logger]
 * @property {string[]} [tlsRoots]  Trusted CAs (tests only; default: Node's).
 */

/**
 * Opens audio streams from radio stations. Uses a tiny HTTP/1.0 client on
 * top of net/tls because Shoutcast v1 servers answer "ICY 200 OK", which
 * neither undici nor node:http accept. Connecting to the address validated by
 * the URL guard (with SNI set to the hostname) also rules out DNS rebinding.
 *
 * @param {ConnectorOptions} opts
 */
export function createUpstreamConnector({
  guard,
  userAgent,
  connectTimeoutMs = 10_000,
  headerTimeoutMs = 10_000,
  idleTimeoutMs = 30_000,
  logger,
  tlsRoots,
}) {
  // Servers that omit their intermediate certificate: complete the chain
  // via AIA (see tlsChain.js). Issuers are fetched through the SSRF guard.
  const chains = createChainCompleter({
    roots: tlsRoots,
    fetchIssuer: async (u) => (await fetchBuffer(u, { maxBytes: 16 * 1024 })).buffer,
    logger,
  });
  /** @type {Map<string, string[]>} "host:port" -> CA list that verified it */
  const completedCa = new Map();

  /**
   * TLS/TCP connect with chain completion for incomplete certificate chains.
   *
   * @param {URL} url
   * @param {import('../security/urlGuard.js').ResolvedAddress} addr
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<net.Socket>}
   */
  async function connect(url, addr, signal) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const key = `${host}:${url.port}`;
    try {
      return await connectOnce(url, addr, signal, completedCa.get(key) ?? tlsRoots);
    } catch (err) {
      if (!isTlsVerifyError(err)) throw err;
      if (!isMissingIntermediate(err) || completedCa.has(key)) throw tlsStreamError(err, host);
      // Read the leaf without trusting it, only to learn its AIA issuer URL.
      const probe = await connectOnce(url, addr, signal, undefined, true).catch(() => undefined);
      const leaf = /** @type {import('node:tls').TLSSocket | undefined} */ (
        probe
      )?.getPeerCertificate()?.raw;
      probe?.destroy();
      const ca = leaf && (await chains.caFor(leaf));
      if (!ca) throw tlsStreamError(err, host);
      logger?.info({ host }, 'completed incomplete TLS chain via AIA');
      try {
        const socket = await connectOnce(url, addr, signal, ca);
        if (completedCa.size >= 200)
          completedCa.delete(/** @type {string} */ (completedCa.keys().next().value));
        completedCa.set(key, ca);
        return socket;
      } catch (err2) {
        throw isTlsVerifyError(err2) ? tlsStreamError(err2, host) : err2;
      }
    }
  }

  /**
   * @param {URL} url
   * @param {import('../security/urlGuard.js').ResolvedAddress} addr
   * @param {AbortSignal | undefined} signal
   * @param {string[] | undefined} ca
   * @param {boolean} [insecureProbe]  Skip verification: only to read the certificate.
   * @returns {Promise<net.Socket>}
   */
  function connectOnce(url, addr, signal, ca, insecureProbe = false) {
    return new Promise((resolve, reject) => {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const isTls = url.protocol === 'https:';
      const port = url.port ? Number(url.port) : isTls ? 443 : 80;
      const base = { host: addr.address, port, family: addr.family };
      const socket = isTls
        ? tls.connect({
            ...base,
            servername: net.isIP(host) ? undefined : host,
            ALPNProtocols: ['http/1.1'],
            ...(ca ? { ca } : {}),
            ...(insecureProbe ? { rejectUnauthorized: false } : {}),
          })
        : net.connect(base);

      const timer = setTimeout(() => {
        socket.destroy(
          new StreamError('UPSTREAM_TIMEOUT', `Connect timeout to ${host}`, { retryable: true }),
        );
      }, connectTimeoutMs);
      const onAbort = () => socket.destroy(new StreamError('UPSTREAM_NETWORK', 'Aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });

      const done = () => {
        clearTimeout(timer);
        socket.off('error', onError);
        socket.off(isTls ? 'secureConnect' : 'connect', onConnect);
      };
      const onConnect = () => {
        done();
        resolve(socket);
      };
      /** @param {Error} err */
      const onError = (err) => {
        done();
        signal?.removeEventListener('abort', onAbort);
        // Keep TLS verification errors raw: connect() inspects their code.
        reject(isTlsVerifyError(err) ? err : asStreamError(err));
      };
      socket.once(isTls ? 'secureConnect' : 'connect', onConnect);
      socket.once('error', onError);
    });
  }

  /**
   * Read the status line and headers; leave the socket paused with any
   * extra body bytes unshifted back.
   *
   * @param {net.Socket} socket
   * @returns {Promise<{ status: number, headers: Record<string, string> }>}
   */
  function readHead(socket) {
    return new Promise((resolve, reject) => {
      let buf = Buffer.alloc(0);
      const timer = setTimeout(
        () =>
          fail(
            new StreamError('UPSTREAM_TIMEOUT', 'Timed out waiting for response headers', {
              retryable: true,
            }),
          ),
        headerTimeoutMs,
      );
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', fail);
        socket.off('end', onEnd);
      };
      /** @param {Error} err */
      function fail(err) {
        cleanup();
        socket.destroy();
        reject(asStreamError(err));
      }
      const onEnd = () =>
        fail(
          new StreamError('INVALID_RESPONSE', 'Connection closed before headers', {
            retryable: true,
          }),
        );
      /** @param {Buffer} chunk */
      function onData(chunk) {
        buf = Buffer.concat([buf, chunk]);
        let end = buf.indexOf('\r\n\r\n');
        let sep = 4;
        if (end === -1) {
          end = buf.indexOf('\n\n');
          sep = 2;
        }
        if (end === -1) {
          if (buf.length > MAX_HEAD_BYTES)
            fail(new StreamError('INVALID_RESPONSE', 'Response headers too large'));
          return;
        }
        cleanup();
        socket.pause();
        const rest = buf.subarray(end + sep);
        if (rest.length) socket.unshift(rest);

        const [statusLine, ...lines] = buf.subarray(0, end).toString('latin1').split(/\r?\n/);
        const m = statusLine.match(/^(?:HTTP\/\d(?:\.\d)?|ICY)\s+(\d{3})\b/i);
        if (!m) {
          socket.destroy();
          reject(new StreamError('INVALID_RESPONSE', 'Not an HTTP/ICY response'));
          return;
        }
        /** @type {Record<string, string>} */
        const headers = {};
        for (const line of lines) {
          const i = line.indexOf(':');
          if (i <= 0) continue;
          const k = line.slice(0, i).trim().toLowerCase();
          const v = line.slice(i + 1).trim();
          headers[k] = headers[k] ? `${headers[k]}, ${v}` : v;
        }
        resolve({ status: Number(m[1]), headers });
      }
      socket.on('data', onData);
      socket.once('error', fail);
      socket.once('end', onEnd);
    });
  }

  /**
   * One GET without following redirects.
   *
   * @param {string | URL} target
   * @param {AbortSignal | undefined} signal
   */
  async function rawGet(target, signal) {
    const { url, addresses } = await guard.check(target);
    /** @type {net.Socket | undefined} */
    let socket;
    /** @type {unknown} */
    let lastErr;
    for (const addr of addresses) {
      try {
        socket = await connect(url, addr, signal);
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!socket) throw lastErr;

    const path = `${url.pathname || '/'}${url.search}`;
    socket.write(
      `GET ${path} HTTP/1.0\r\n` +
        `Host: ${url.host}\r\n` +
        `User-Agent: ${userAgent}\r\n` +
        'Icy-MetaData: 1\r\n' +
        'Accept: */*\r\n' +
        'Connection: close\r\n\r\n',
    );
    const { status, headers } = await readHead(socket);

    const sock = socket;
    // Keep a listener so a late socket error can never crash the process;
    // consumers attach their own handlers to `body`.
    sock.on('error', (err) => logger?.debug({ err: err.message }, 'upstream socket error'));
    const onAbort = () => sock.destroy();
    signal?.addEventListener('abort', onAbort, { once: true });
    sock.once('close', () => signal?.removeEventListener('abort', onAbort));
    sock.setTimeout(idleTimeoutMs, () =>
      sock.destroy(new StreamError('UPSTREAM_TIMEOUT', 'Upstream stalled', { retryable: true })),
    );

    /** @type {import('node:stream').Readable} */
    let body = sock;
    if (/\bchunked\b/i.test(headers['transfer-encoding'] ?? '')) {
      const decoder = new ChunkedDecoder();
      pipeline(sock, decoder, () => {});
      body = decoder;
    }
    return { url, status, headers, body, close: () => sock.destroy() };
  }

  /**
   * @param {import('node:stream').Readable} body
   * @param {number} [max]
   */
  async function readText(body, max = MAX_PLAYLIST_BYTES) {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    for await (const chunk of body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > max) break;
    }
    return Buffer.concat(chunks).subarray(0, max).toString('utf8');
  }

  /**
   * Follow redirects and playlists (each validated by the guard) until an
   * audio response is reached.
   *
   * @param {string} start
   * @param {AbortSignal | undefined} signal
   * @param {{ raw?: boolean, hls?: boolean }} [mode]
   *   raw: only follow redirects (used for HLS playlists/segments).
   *   hls: hand HLS playlists to the HLS reader instead of failing.
   * @returns {Promise<UpstreamResponse>}
   */
  async function follow(start, signal, { raw = false, hls = false } = {}) {
    /** @type {string | URL} */
    let current = start;
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      const res = await rawGet(current, signal);
      const { status, headers, url } = res;

      if (status >= 300 && status < 400 && headers.location) {
        res.close();
        current = new URL(headers.location, url);
        logger?.debug({ status, to: current.origin }, 'upstream redirect');
        continue;
      }
      if (status < 200 || status >= 300) {
        res.close();
        throw new StreamError('UPSTREAM_HTTP', `Upstream answered HTTP ${status}`, {
          status,
          retryable: status >= 500 || status === 429 || status === 408,
        });
      }

      const contentType = (headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      /** @param {import('node:stream').Readable} body @param {() => void} close */
      const response = (body, close, ct = contentType) => {
        const metaint = Number(headers['icy-metaint']);
        return {
          url: url.href,
          status,
          headers,
          contentType: ct,
          icyMetaInt: Number.isInteger(metaint) && metaint > 0 ? metaint : undefined,
          icyName: headers['icy-name'],
          body,
          close,
        };
      };
      if (raw) return response(res.body, res.close);

      const kind = classify(contentType, url);
      if (kind === 'html') {
        res.close();
        throw new StreamError('NOT_AUDIO', 'Upstream returned an HTML page, not audio');
      }
      if (kind === 'hls' || kind === 'playlist') {
        const text = await readText(res.body, kind === 'hls' ? 1024 * 1024 : MAX_PLAYLIST_BYTES);
        res.close();
        if (kind === 'hls' || isHlsPlaylist(text)) {
          if (!hls) {
            throw new StreamError(
              'HLS_REQUIRES_FFMPEG',
              'This station uses HLS, which requires ffmpeg',
            );
          }
          return hlsResponse(url.href, text, signal);
        }
        const [first] = parsePlaylist(text);
        if (!first) throw new StreamError('PLAYLIST_EMPTY', 'Playlist has no stream URLs');
        current = new URL(first, url);
        continue;
      }
      return response(res.body, res.close);
    }
    throw new StreamError('TOO_MANY_REDIRECTS', `More than ${MAX_HOPS} redirects/playlists`);
  }

  /**
   * GET a whole (small) resource through the guard, following redirects.
   *
   * @type {import('./hls.js').FetchBuffer}
   */
  async function fetchBuffer(target, { signal, maxBytes }) {
    const res = await follow(target, signal, { raw: true });
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > maxBytes) {
          throw new StreamError('INVALID_RESPONSE', `Resource larger than ${maxBytes} bytes`);
        }
        chunks.push(chunk);
      }
    } finally {
      res.close();
    }
    return { url: res.url, buffer: Buffer.concat(chunks) };
  }

  /**
   * @param {string} playlistUrl
   * @param {string} text
   * @param {AbortSignal | undefined} signal
   * @returns {UpstreamResponse}
   */
  function hlsResponse(playlistUrl, text, signal) {
    const abort = new AbortController();
    signal?.addEventListener('abort', () => abort.abort(), { once: true });
    const body = createHlsReader({
      fetchBuffer,
      playlistUrl,
      initialText: text,
      signal: abort.signal,
      logger,
    });
    return {
      url: playlistUrl,
      status: 200,
      headers: {},
      contentType: 'application/vnd.apple.mpegurl',
      icyMetaInt: undefined,
      icyName: undefined,
      body,
      close: () => {
        abort.abort();
        body.destroy();
      },
    };
  }

  /**
   * Try each candidate URL (url_resolved first, then url) in order.
   *
   * @param {string[]} urls
   * @param {{ signal?: AbortSignal, hls?: boolean }} [opts]
   *   hls: accept HLS streams (only when the output is transcoded by ffmpeg).
   * @returns {Promise<UpstreamResponse>}
   */
  async function open(urls, { signal, hls = false } = {}) {
    const candidates = [...new Set(urls.filter(Boolean))];
    if (candidates.length === 0)
      throw new StreamError('UPSTREAM_FAILED', 'Station has no stream URL');
    /** @type {StreamError[]} */
    const errors = [];
    for (const u of candidates) {
      try {
        return await follow(u, signal, { hls });
      } catch (err) {
        const e = asStreamError(/** @type {Error} */ (err));
        errors.push(e);
        logger?.debug({ code: e.code, msg: e.message }, 'upstream candidate failed');
        if (signal?.aborted) break;
      }
    }
    // A security refusal is the most informative outcome; otherwise the last error.
    throw errors.find((e) => e.code === 'UNSAFE_UPSTREAM') ?? errors[errors.length - 1];
  }

  return { open, fetchBuffer };
}

/** @typedef {ReturnType<typeof createUpstreamConnector>} UpstreamConnector */

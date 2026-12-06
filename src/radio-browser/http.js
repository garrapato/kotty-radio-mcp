// @ts-check
import { fetch } from 'undici';
import { RadioBrowserError } from './errors.js';

/**
 * @typedef {object} HttpOptions
 * @property {string} userAgent
 * @property {number} timeoutMs
 * @property {import('undici').Dispatcher} [dispatcher]  Injected in tests (MockAgent).
 */

/**
 * Build a query string, skipping undefined/null/'' values and joining arrays
 * with commas (radio-browser's convention for lists such as tagList).
 *
 * @param {Record<string, unknown>} [params]
 * @returns {string}
 */
export function buildQuery(params = {}) {
  const qs = new URLSearchParams();
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      const joined = value
        .map((v) => String(v).trim())
        .filter(Boolean)
        .join(',');
      if (joined) qs.set(key, joined);
    } else {
      qs.set(key, String(value));
    }
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

/**
 * GET a URL and parse JSON, mapping every failure to a RadioBrowserError
 * whose `retryable` flag tells the failover loop whether to try another mirror.
 *
 * @param {string} url
 * @param {HttpOptions} opts
 * @returns {Promise<unknown>}
 */
export async function getJson(url, { userAgent, timeoutMs, dispatcher }) {
  const server = new URL(url).host;
  /** @type {import('undici').Response} */
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { 'user-agent': userAgent, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      dispatcher,
    });
  } catch (err) {
    const name = /** @type {any} */ (err)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new RadioBrowserError('UPSTREAM_TIMEOUT', `Timeout after ${timeoutMs} ms`, {
        retryable: true,
        server,
        cause: err,
      });
    }
    throw new RadioBrowserError('UPSTREAM_NETWORK', `Network error contacting ${server}`, {
      retryable: true,
      server,
      cause: err,
    });
  }

  if (!res.ok) {
    // Drain the body so the connection can be reused.
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) {
      throw new RadioBrowserError('NOT_FOUND', `Not found: ${new URL(url).pathname}`, {
        status: 404,
        server,
      });
    }
    const retryable = res.status >= 500 || res.status === 429;
    throw new RadioBrowserError('UPSTREAM_HTTP', `HTTP ${res.status} from ${server}`, {
      retryable,
      status: res.status,
      server,
    });
  }

  try {
    return await res.json();
  } catch (err) {
    // A mirror returning HTML/garbage is a mirror problem: try another one.
    throw new RadioBrowserError('INVALID_RESPONSE', `Invalid JSON from ${server}`, {
      retryable: true,
      server,
      cause: err,
    });
  }
}

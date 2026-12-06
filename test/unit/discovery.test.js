// @ts-check
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MockAgent } from 'undici';
import {
  createDiscovery,
  sanitizeMirrorHost,
  DISCOVERY_HOST,
} from '../../src/radio-browser/discovery.js';
import { getJson } from '../../src/radio-browser/http.js';
import { RadioBrowserError } from '../../src/radio-browser/errors.js';

const UA = 'kotty-radio-mcp/test';
const FALLBACK = ['de1.api.radio-browser.info', 'nl1.api.radio-browser.info'];

/**
 * @param {Partial<import('../../src/radio-browser/discovery.js').Resolver>} [overrides]
 * @returns {import('../../src/radio-browser/discovery.js').Resolver}
 */
function resolver(overrides = {}) {
  const fail = async () => {
    throw new Error('ENOTFOUND');
  };
  return { resolve4: fail, resolve6: fail, reverse: fail, resolveSrv: fail, ...overrides };
}

/** @type {MockAgent} */
let agent;
beforeEach(() => {
  agent = new MockAgent();
  agent.disableNetConnect();
});
afterEach(async () => {
  await agent.close();
});

describe('sanitizeMirrorHost', () => {
  it('accepts mirrors and rejects foreign hosts', () => {
    expect(sanitizeMirrorHost('de1.api.radio-browser.info.')).toBe('de1.api.radio-browser.info');
    expect(sanitizeMirrorHost('DE1.API.radio-browser.info')).toBe('de1.api.radio-browser.info');
    expect(sanitizeMirrorHost('evil.example.com')).toBeUndefined();
    expect(sanitizeMirrorHost('api.radio-browser.info.evil.com')).toBeUndefined();
    expect(sanitizeMirrorHost(DISCOVERY_HOST)).toBeUndefined();
  });
});

describe('getServers', () => {
  it('uses DNS A/AAAA + reverse lookup and filters foreign PTRs', async () => {
    const reverse = vi.fn(async (/** @type {string} */ ip) => {
      /** @type {Record<string, string[]>} */
      const map = {
        '1.1.1.1': ['de1.api.radio-browser.info'],
        '2.2.2.2': ['fi1.api.radio-browser.info.'],
        '2001:db8::1': ['de1.api.radio-browser.info'],
        '3.3.3.3': ['attacker.example.com'],
      };
      return map[ip] ?? [];
    });
    const d = createDiscovery({
      userAgent: UA,
      timeoutMs: 1000,
      fallbackServers: FALLBACK,
      dispatcher: agent,
      resolver: resolver({
        resolve4: async () => ['1.1.1.1', '2.2.2.2', '3.3.3.3'],
        resolve6: async () => ['2001:db8::1'],
        reverse,
      }),
    });
    expect(await d.getServers()).toEqual([
      'de1.api.radio-browser.info',
      'fi1.api.radio-browser.info',
    ]);
    expect(d.getSource()).toBe('dns');
  });

  it('falls back to SRV records', async () => {
    const d = createDiscovery({
      userAgent: UA,
      timeoutMs: 1000,
      fallbackServers: FALLBACK,
      dispatcher: agent,
      resolver: resolver({
        resolveSrv: async () => [
          { name: 'nl1.api.radio-browser.info', port: 443, priority: 1, weight: 1 },
        ],
      }),
    });
    expect(await d.getServers()).toEqual(['nl1.api.radio-browser.info']);
    expect(d.getSource()).toBe('srv');
  });

  it('falls back to GET /json/servers', async () => {
    agent
      .get(`https://${DISCOVERY_HOST}`)
      .intercept({ path: '/json/servers', headers: { 'user-agent': UA } })
      .reply(
        200,
        JSON.stringify([
          { ip: '1.1.1.1', name: 'at1.api.radio-browser.info' },
          { ip: '2.2.2.2', name: 'evil.example.com' },
        ]),
        { headers: { 'content-type': 'application/json' } },
      );
    const d = createDiscovery({
      userAgent: UA,
      timeoutMs: 1000,
      fallbackServers: FALLBACK,
      dispatcher: agent,
      resolver: resolver(),
    });
    expect(await d.getServers()).toEqual(['at1.api.radio-browser.info']);
    expect(d.getSource()).toBe('http');
  });

  it('uses the static list when everything fails', async () => {
    agent.get(`https://${DISCOVERY_HOST}`).intercept({ path: '/json/servers' }).reply(503, '');
    const d = createDiscovery({
      userAgent: UA,
      timeoutMs: 1000,
      fallbackServers: FALLBACK,
      dispatcher: agent,
      resolver: resolver(),
    });
    expect(await d.getServers()).toEqual(FALLBACK);
    expect(d.getSource()).toBe('fallback');
  });

  it('caches the list for the TTL and rediscovers afterwards', async () => {
    let t = 0;
    const resolve4 = vi.fn(async () => ['1.1.1.1']);
    const d = createDiscovery({
      userAgent: UA,
      timeoutMs: 1000,
      fallbackServers: FALLBACK,
      ttlMs: 1000,
      now: () => t,
      resolver: resolver({ resolve4, reverse: async () => ['de1.api.radio-browser.info'] }),
    });
    await Promise.all([d.getServers(), d.getServers()]);
    await d.getServers();
    expect(resolve4).toHaveBeenCalledTimes(1);
    t = 1000;
    await d.getServers();
    expect(resolve4).toHaveBeenCalledTimes(2);
  });
});

describe('withFailover', () => {
  const hosts = ['aa1.api.radio-browser.info', 'bb1.api.radio-browser.info'];

  /** @param {Partial<import('../../src/radio-browser/discovery.js').DiscoveryOptions>} [o] */
  function makeDiscovery(o = {}) {
    return createDiscovery({
      userAgent: UA,
      timeoutMs: 100,
      fallbackServers: hosts,
      dispatcher: agent,
      resolver: resolver(),
      random: () => 0, // deterministic: start at hosts[0]
      ...o,
    });
  }

  beforeEach(() => {
    // Force static fallback list for these tests.
    agent.get(`https://${DISCOVERY_HOST}`).intercept({ path: '/json/servers' }).reply(500, '');
  });

  it('rotates to the next mirror when the first one times out', async () => {
    agent
      .get('https://aa1.api.radio-browser.info')
      .intercept({ path: '/json/stats' })
      .reply(200, '{"n":1}')
      .delay(1000);
    agent
      .get('https://bb1.api.radio-browser.info')
      .intercept({ path: '/json/stats' })
      .reply(200, '{"n":2}', { headers: { 'content-type': 'application/json' } });

    const d = makeDiscovery();
    const result = await d.withFailover((base) =>
      getJson(`${base}/json/stats`, { userAgent: UA, timeoutMs: 100, dispatcher: agent }),
    );
    expect(result).toEqual({ n: 2 });
    expect(d.getActiveServer()).toBe('bb1.api.radio-browser.info');
  });

  it('sticks to the last working mirror and puts failed ones in cooldown', async () => {
    const d = makeDiscovery();
    /** @type {string[]} */
    const calls = [];
    const fn = async (/** @type {string} */ base) => {
      calls.push(base);
      if (base.includes('aa1')) {
        throw new RadioBrowserError('UPSTREAM_HTTP', '502', { retryable: true, status: 502 });
      }
      return base;
    };
    await d.withFailover(fn);
    await d.withFailover(fn);
    expect(calls).toEqual([
      'https://aa1.api.radio-browser.info',
      'https://bb1.api.radio-browser.info',
      'https://bb1.api.radio-browser.info',
    ]);
  });

  it('does not fail over on non-retryable errors (e.g. 404)', async () => {
    const d = makeDiscovery();
    const fn = vi.fn(async () => {
      throw new RadioBrowserError('NOT_FOUND', 'nope', { status: 404 });
    });
    await expect(d.withFailover(fn)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('throws NO_SERVER_AVAILABLE when every mirror fails', async () => {
    const d = makeDiscovery();
    const fn = vi.fn(async () => {
      throw new RadioBrowserError('UPSTREAM_TIMEOUT', 't', { retryable: true });
    });
    await expect(d.withFailover(fn)).rejects.toMatchObject({ code: 'NO_SERVER_AVAILABLE' });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('retries a single mirror once after a transient failure', async () => {
    const d = makeDiscovery({ fallbackServers: [hosts[0]], retryPauseMs: 1 });
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new RadioBrowserError('UPSTREAM_TIMEOUT', 't', { retryable: true }))
      .mockResolvedValueOnce('ok');
    await expect(d.withFailover(fn)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenNthCalledWith(2, `https://${hosts[0]}`);
  });

  it('a single mirror is tried at most twice', async () => {
    const d = makeDiscovery({ fallbackServers: [hosts[0]], retryPauseMs: 1 });
    const fn = vi.fn(async () => {
      throw new RadioBrowserError('UPSTREAM_TIMEOUT', 't', { retryable: true });
    });
    await expect(d.withFailover(fn)).rejects.toMatchObject({ code: 'NO_SERVER_AVAILABLE' });
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

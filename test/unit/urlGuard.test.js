// @ts-check
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createUrlGuard, isBlockedAddress } from '../../src/security/urlGuard.js';
import { createUpstreamConnector } from '../../src/stream/upstream.js';
import { startFakeRadio } from '../helpers/fakeRadio.js';

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '127.255.0.9',
    '10.0.0.1',
    '10.255.255.255',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a00:1',
    'not-an-ip',
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '172.32.0.1',
    '100.128.0.1',
    '2a00:1450:4001:80b::200e',
    '::ffff:8.8.8.8',
  ])('allows %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe('createUrlGuard', () => {
  /** @param {Record<string, string[]>} map */
  const fakeLookup = (map) => async (/** @type {string} */ host) =>
    (map[host] ?? []).map((address) => ({
      address,
      family: /** @type {4 | 6} */ (address.includes(':') ? 6 : 4),
    }));

  const guard = createUrlGuard({
    lookup: fakeLookup({
      'radio.example.com': ['93.184.216.34'],
      'evil.example.com': ['93.184.216.34', '10.0.0.5'], // one bad answer is enough
      'metadata.example.com': ['169.254.169.254'],
      'v6local.example.com': ['::1'],
    }),
  });

  it('accepts a public host and returns the validated addresses', async () => {
    const r = await guard.check('https://radio.example.com/live.mp3');
    expect(r.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it.each([
    'http://127.0.0.1:8000/stream',
    'http://10.1.2.3/stream',
    'http://192.168.0.10/stream',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]:8000/',
    'http://[::ffff:127.0.0.1]/',
    'http://evil.example.com/',
    'http://metadata.example.com/',
    'http://v6local.example.com/',
  ])('rejects %s with UNSAFE_UPSTREAM', async (url) => {
    await expect(guard.check(url)).rejects.toMatchObject({ code: 'UNSAFE_UPSTREAM' });
  });

  it.each([
    'file:///etc/passwd',
    'ftp://radio.example.com/',
    'gopher://x/',
    'not a url',
    'http://user:pw@radio.example.com/',
  ])('rejects %s', async (url) => {
    await expect(guard.check(url)).rejects.toMatchObject({ code: 'UNSAFE_UPSTREAM' });
  });

  it('maps DNS failures to a retryable network error', async () => {
    await expect(guard.check('http://nxdomain.example.com/')).rejects.toMatchObject({
      code: 'UPSTREAM_NETWORK',
      retryable: true,
    });
  });
});

describe('redirects are validated hop by hop', () => {
  /** @type {Awaited<ReturnType<typeof startFakeRadio>>} */
  let radio;
  beforeAll(async () => {
    radio = await startFakeRadio();
  });
  afterAll(async () => {
    await radio.close();
  });

  // Loopback allowed only so we can reach the local fake server; the redirect
  // targets are private / metadata addresses and must still be refused.
  const connector = () =>
    createUpstreamConnector({ guard: createUrlGuard({ allowLoopback: true }), userAgent: 'test' });

  it('rejects a redirect to a private IP', async () => {
    await expect(connector().open([`${radio.base}/to-private`])).rejects.toMatchObject({
      code: 'UNSAFE_UPSTREAM',
    });
  });

  it('rejects a redirect to the cloud metadata endpoint', async () => {
    await expect(connector().open([`${radio.base}/to-metadata`])).rejects.toMatchObject({
      code: 'UNSAFE_UPSTREAM',
    });
  });

  it('rejects loopback when loopback is not allowed (default)', async () => {
    const strict = createUpstreamConnector({ guard: createUrlGuard(), userAgent: 'test' });
    await expect(strict.open([`${radio.base}/stream`])).rejects.toMatchObject({
      code: 'UNSAFE_UPSTREAM',
    });
  });
});

// @ts-check
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import tls from 'node:tls';
import { createUpstreamConnector } from '../../src/stream/upstream.js';
import { createUrlGuard } from '../../src/security/urlGuard.js';
import { createPki } from '../helpers/pki.js';

/**
 * TLS radio that answers any request with a short ICY audio response.
 *
 * @param {{ cert: string, key: string }} creds
 */
async function startTlsRadio(creds) {
  const server = tls.createServer(creds, (sock) => {
    sock.once('data', () => {
      sock.end(
        Buffer.concat([
          Buffer.from('ICY 200 OK\r\ncontent-type: audio/mpeg\r\n\r\n'),
          Buffer.alloc(2000, 0xaa),
        ]),
      );
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { url: `https://127.0.0.1:${port}/stream`, close: () => server.close() };
}

describe('incomplete TLS chains are completed via AIA', () => {
  /** @type {ReturnType<typeof createPki>} */
  let pki;
  /** @type {http.Server} */
  let aia;
  let aiaBase = '';
  /** @type {string[]} */
  const aiaRequests = [];
  /** @type {Array<() => void>} */
  const closers = [];

  beforeAll(async () => {
    pki = createPki();
    aia = http.createServer((req, res) => {
      aiaRequests.push(/** @type {string} */ (req.url));
      const body =
        req.url === '/int.der' ? pki.intDer : req.url === '/other.der' ? pki.otherCaDer : null;
      if (!body) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'application/pkix-cert' }).end(body);
    });
    await new Promise((r) => aia.listen(0, '127.0.0.1', () => r(undefined)));
    aiaBase = `http://127.0.0.1:${/** @type {any} */ (aia.address()).port}`;
  });

  afterAll(() => {
    for (const c of closers) c();
    aia.close();
    pki.cleanup();
  });

  const connector = () =>
    createUpstreamConnector({
      guard: createUrlGuard({ allowLoopback: true }),
      userAgent: 'test',
      tlsRoots: [pki.rootPem],
    });

  /** @param {Awaited<ReturnType<ReturnType<typeof connector>['open']>>} res */
  async function readAll(res) {
    let n = 0;
    for await (const c of res.body) n += c.length;
    res.close();
    return n;
  }

  it('leaf-only server + AIA to the intermediate: connects, verified, and caches', async () => {
    const radio = await startTlsRadio(pki.leaf(`${aiaBase}/int.der`));
    closers.push(radio.close);
    const c = connector();
    const before = aiaRequests.length;
    expect(await readAll(await c.open([radio.url]))).toBe(2000);
    expect(aiaRequests.length - before).toBe(1);
    // Reconnection reuses the completed chain: no new AIA download.
    expect(await readAll(await c.open([radio.url]))).toBe(2000);
    expect(aiaRequests.length - before).toBe(1);
  });

  it('a server that sends the full chain needs no AIA download', async () => {
    const leaf = pki.leaf(`${aiaBase}/int.der`);
    const radio = await startTlsRadio({ ...leaf, cert: leaf.cert + pki.intPem });
    closers.push(radio.close);
    const before = aiaRequests.length;
    expect(await readAll(await connector().open([radio.url]))).toBe(2000);
    expect(aiaRequests.length).toBe(before);
  });

  it('an AIA URL pointing at a blocked address is never fetched (SSRF guard)', async () => {
    const radio = await startTlsRadio(pki.leaf('http://169.254.169.254/int.der'));
    closers.push(radio.close);
    await expect(connector().open([radio.url])).rejects.toMatchObject({
      code: 'UPSTREAM_TLS',
      retryable: false,
    });
  });

  it('an AIA certificate that did not issue the leaf is rejected', async () => {
    const radio = await startTlsRadio(pki.leaf(`${aiaBase}/other.der`));
    closers.push(radio.close);
    await expect(connector().open([radio.url])).rejects.toMatchObject({ code: 'UPSTREAM_TLS' });
  });

  it('no AIA and an untrusted chain: fails fast as non-retryable UPSTREAM_TLS', async () => {
    const radio = await startTlsRadio(pki.leaf(null));
    closers.push(radio.close);
    const t0 = Date.now();
    await expect(connector().open([radio.url])).rejects.toMatchObject({
      code: 'UPSTREAM_TLS',
      retryable: false,
    });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

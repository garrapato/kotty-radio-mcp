// @ts-check
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import WebSocket from 'ws';
import { loadConfig } from '../../src/config.js';
import { createStreaming } from '../../src/stream/index.js';
import { createHttpServer, listen } from '../../src/httpServer.js';
import { createUrlGuard } from '../../src/security/urlGuard.js';
import { startFakeRadio } from '../helpers/fakeRadio.js';

const STATION = { id: '96202f73-0601-11e8-ae97-52543be04c81', name: 'Fake FM', codec: 'MP3' };

/** @type {Awaited<ReturnType<typeof startFakeRadio>>} */
let radio;
/** @type {ReturnType<typeof createStreaming>} */
let streaming;
/** @type {import('node:http').Server} */
let http;
/** @type {string} */
let base;
/** @type {WebSocket[]} */
let sockets;

/**
 * @param {{ allowLoopback?: boolean }} [opts]
 */
async function setup({ allowLoopback = true } = {}) {
  radio = await startFakeRadio({ metaint: 1000, chunkSize: 400, intervalMs: 5 });
  http = createHttpServer({ health: () => ({ status: 'ok', ...streaming.hub.stats() }) });
  const addr = await listen(http, 0, '127.0.0.1');
  base = `ws://127.0.0.1:${addr.port}`;
  streaming = createStreaming(
    loadConfig({ ALLOWED_ORIGINS: 'http://allowed.test', MAX_CLIENTS_PER_SESSION: '2' }),
    {
      guard: createUrlGuard({ allowLoopback }),
      retryDelaysMs: [30, 60, 120],
      idleCloseMs: 50,
      publicBaseUrl: base,
    },
  );
  streaming.ws.attach(http);
  sockets = [];
}

beforeEach(() => setup());

afterEach(async () => {
  for (const ws of sockets) ws.terminate();
  streaming.shutdown();
  http.closeAllConnections();
  await new Promise((r) => http.close(r));
  await radio.close();
});

/** @param {string} [path] */
function newSession(path = '/stream') {
  return streaming.sessions.create({
    station: STATION,
    streamUrls: [`${radio.base}${path}`],
    format: 'passthrough',
  });
}

/**
 * Connect a WS client that records everything it receives.
 *
 * @param {string} url
 * @param {Record<string, string>} [headers]
 */
function connect(url, headers) {
  const ws = new WebSocket(url, { headers });
  sockets.push(ws);
  const client = {
    ws,
    /** @type {any[]} */
    json: [],
    /** @type {Buffer[]} */
    binary: [],
    /** @type {{ code: number, reason: string } | undefined} */
    closed: undefined,
    /**
     * Wait until `pred` is true (polling).
     *
     * @param {() => boolean} pred
     * @param {number} [timeout]
     */
    async until(pred, timeout = 3000) {
      const start = Date.now();
      while (!pred()) {
        if (Date.now() - start > timeout) throw new Error('timeout waiting for condition');
        await new Promise((r) => setTimeout(r, 10));
      }
    },
  };
  ws.on('message', (data, isBinary) => {
    if (isBinary) client.binary.push(/** @type {Buffer} */ (data));
    else client.json.push(JSON.parse(data.toString()));
  });
  ws.on('close', (code, reason) => {
    client.closed = { code, reason: reason.toString() };
  });
  ws.on('error', () => {});
  return client;
}

/**
 * Expect the WS handshake to be rejected with an HTTP status.
 *
 * @param {string} url
 * @param {Record<string, string>} [headers]
 * @returns {Promise<number>}
 */
function rejectedStatus(url, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on('open', () => reject(new Error('should have been rejected')));
    ws.on('error', () => {});
  });
}

describe('WS streaming (passthrough)', () => {
  it('client receives ready, binary audio without ICY bytes, and metadata', async () => {
    const { wsUrl } = newSession();
    const c = connect(wsUrl);
    await c.until(() => c.json.some((m) => m.type === 'metadata') && c.binary.length > 5);

    expect(c.json[0]).toEqual({ type: 'ready', format: 'passthrough', mime: 'audio/mpeg' });
    const meta = c.json.find((m) => m.type === 'metadata');
    expect(meta).toMatchObject({ title: 'Soda Stereo - De Música Ligera' });
    expect(typeof meta.at).toBe('number');
    // Audio is all 0xAA: any metadata byte leaking through would break this.
    expect(Buffer.concat(c.binary).every((b) => b === 0xaa)).toBe(true);
  });

  it.each([
    ['/plain', 'audio/aac'],
    ['/chunked', 'audio/ogg'],
    ['/icy-status', 'audio/mpeg'],
  ])('streams %s (no ICY / chunked / ICY status line)', async (path, mime) => {
    const { wsUrl } = newSession(path);
    const c = connect(wsUrl);
    await c.until(() => c.binary.length > 5);
    expect(c.json[0]).toEqual({ type: 'ready', format: 'passthrough', mime });
    expect(Buffer.concat(c.binary).every((b) => b === 0xaa)).toBe(true);
  });

  it('sends metadata again only when the title changes', async () => {
    const { wsUrl } = newSession();
    const c = connect(wsUrl);
    await c.until(() => c.json.some((m) => m.type === 'metadata'));
    radio.setTitle('Charly García - Demoliendo Hoteles');
    await c.until(() => c.json.filter((m) => m.type === 'metadata').length === 2);
    await new Promise((r) => setTimeout(r, 100));
    expect(c.json.filter((m) => m.type === 'metadata').map((m) => m.title)).toEqual([
      'Soda Stereo - De Música Ligera',
      'Charly García - Demoliendo Hoteles',
    ]);
  });

  it('two WS clients on the same session share ONE upstream connection', async () => {
    const { wsUrl } = newSession();
    const a = connect(wsUrl);
    const b = connect(wsUrl);
    await a.until(() => a.binary.length > 3);
    await b.until(() => b.binary.length > 3);
    expect(radio.streamConnections).toBe(1);
    expect(streaming.hub.stats()).toMatchObject({ channels: 1, clients: 2 });
  });

  it('different sessions for the same station also share the upstream', async () => {
    const a = connect(newSession().wsUrl);
    const b = connect(newSession().wsUrl);
    await a.until(() => a.binary.length > 3);
    await b.until(() => b.binary.length > 3);
    expect(radio.streamConnections).toBe(1);
  });

  it('upstream drop -> "reconnecting" -> audio resumes', async () => {
    const { wsUrl } = newSession();
    const c = connect(wsUrl);
    await c.until(() => c.binary.length > 3);
    radio.dropAll();
    await c.until(() => c.json.some((m) => m.type === 'reconnecting'));
    const before = c.binary.length;
    await c.until(() => c.binary.length > before + 5);
    expect(c.json.find((m) => m.type === 'reconnecting')).toEqual({
      type: 'reconnecting',
      attempt: 1,
    });
    expect(radio.streamConnections).toBe(2);
    expect(c.closed).toBeUndefined();
  });

  it('client {type:"stop"} ends its connection; {type:"ping"} gets pong', async () => {
    const { wsUrl } = newSession();
    const c = connect(wsUrl);
    await c.until(() => c.json.some((m) => m.type === 'ready'));
    c.ws.send(JSON.stringify({ type: 'ping' }));
    await c.until(() => c.json.some((m) => m.type === 'pong'));
    c.ws.send(JSON.stringify({ type: 'stop' }));
    await c.until(() => c.closed !== undefined);
    expect(c.closed?.code).toBe(1000);
    expect(c.json.at(-1)).toEqual({ type: 'ended', reason: 'stopped' });
  });

  it('closing the session (stop_stream) disconnects its clients', async () => {
    const { session, wsUrl } = newSession();
    const c = connect(wsUrl);
    await c.until(() => c.binary.length > 0);
    streaming.sessions.close(session.id, 'stopped');
    await c.until(() => c.closed !== undefined);
    expect(c.json.at(-1)).toEqual({ type: 'ended', reason: 'stopped' });
  });

  it('closes the upstream shortly after the last client leaves', async () => {
    const { wsUrl } = newSession();
    const c = connect(wsUrl);
    await c.until(() => c.binary.length > 0);
    c.ws.close();
    await c.until(() => streaming.hub.stats().channels === 0, 1000);
  });
});

describe('WS upgrade auth', () => {
  it('rejects a wrong token (401), unknown session (404) and bad path (404)', async () => {
    const { session } = newSession();
    expect(await rejectedStatus(`${base}/stream/${session.id}?token=wrong`)).toBe(401);
    expect(await rejectedStatus(`${base}/stream/${session.id}`)).toBe(401);
    expect(
      await rejectedStatus(`${base}/stream/00000000-0000-4000-8000-000000000000?token=x`),
    ).toBe(404);
    expect(await rejectedStatus(`${base}/other`)).toBe(404);
  });

  it('enforces ALLOWED_ORIGINS for browser clients', async () => {
    const { wsUrl } = newSession();
    expect(await rejectedStatus(wsUrl, { Origin: 'http://evil.test' })).toBe(403);
    const ok = connect(wsUrl, { Origin: 'http://allowed.test' });
    await ok.until(() => ok.json.some((m) => m.type === 'ready'));
  });

  it('enforces MAX_CLIENTS_PER_SESSION', async () => {
    const { wsUrl } = newSession();
    const a = connect(wsUrl);
    const b = connect(wsUrl);
    await a.until(() => a.json.length > 0);
    await b.until(() => b.json.length > 0);
    expect(await rejectedStatus(wsUrl)).toBe(429);
  });
});

describe('SSRF protection end to end', () => {
  it('a station resolving to a private IP fails with UNSAFE_UPSTREAM', async () => {
    // Fresh stack with the production guard (no loopback exception).
    for (const ws of sockets) ws.terminate();
    streaming.shutdown();
    http.closeAllConnections();
    await new Promise((r) => http.close(r));
    await radio.close();
    await setup({ allowLoopback: false });

    const { wsUrl } = newSession();
    const c = connect(wsUrl);
    await c.until(() => c.closed !== undefined);
    expect(c.json).toEqual([
      expect.objectContaining({ type: 'error', code: 'UNSAFE_UPSTREAM' }),
      { type: 'ended', reason: 'upstream_failed' },
    ]);
    expect(c.closed?.code).toBe(4002);
    expect(radio.streamConnections).toBe(0);
  });
});

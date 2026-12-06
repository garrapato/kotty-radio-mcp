// @ts-check
import { describe, it, expect, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { createHub, passthroughMime, CLOSE_CODES } from '../../src/stream/hub.js';
import { StreamError } from '../../src/stream/errors.js';

function fakeWs() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    /** @type {any[]} */
    sent: [],
    /** @type {{ code: number, reason: string } | undefined} */
    closed: undefined,
    /** @param {any} d */
    send(d) {
      this.sent.push(d);
    },
    /** @param {number} code @param {string} reason */
    close(code, reason) {
      this.closed = { code, reason };
      this.readyState = 3;
    },
    get json() {
      return this.sent.filter((d) => typeof d === 'string').map((d) => JSON.parse(d));
    },
    get binary() {
      return this.sent.filter((d) => Buffer.isBuffer(d));
    },
  };
}

function fakeConnector() {
  /** @type {PassThrough[]} */
  const bodies = [];
  const open = vi.fn(async () => {
    const body = new PassThrough();
    bodies.push(body);
    return {
      url: 'http://x',
      status: 200,
      headers: {},
      contentType: 'audio/mpeg',
      icyMetaInt: undefined,
      icyName: undefined,
      body,
      close: () => body.destroy(),
    };
  });
  return { open, bodies };
}

/** @param {string} [id] */
const session = (id = 's1') =>
  /** @type {any} */ ({
    id,
    format: 'passthrough',
    station: { id: 'st-1', name: 'X', codec: 'MP3' },
    streamUrls: ['http://x'],
  });

const tick = () => new Promise((r) => setImmediate(r));

describe('hub', () => {
  it('shares one upstream between clients and sends ready + audio', async () => {
    const conn = fakeConnector();
    const hub = createHub({ connector: /** @type {any} */ (conn), maxBuffer: 1000 });
    const a = fakeWs();
    const b = fakeWs();
    hub.join(session('s1'), /** @type {any} */ (a));
    hub.join(session('s2'), /** @type {any} */ (b));
    await tick();
    conn.bodies[0].write(Buffer.from([1, 2, 3]));
    await tick();
    expect(conn.open).toHaveBeenCalledTimes(1);
    for (const ws of [a, b]) {
      expect(ws.json[0]).toEqual({ type: 'ready', format: 'passthrough', mime: 'audio/mpeg' });
      expect(ws.binary).toHaveLength(1);
    }
    hub.shutdown();
  });

  it('drops chunks for a slow client and closes it with 4008 after 10 s', async () => {
    let t = 0;
    const conn = fakeConnector();
    const hub = createHub({ connector: /** @type {any} */ (conn), maxBuffer: 1000, now: () => t });
    const slow = fakeWs();
    const fast = fakeWs();
    hub.join(session('s1'), /** @type {any} */ (slow));
    hub.join(session('s2'), /** @type {any} */ (fast));
    await tick();

    slow.bufferedAmount = 5000;
    conn.bodies[0].write(Buffer.from([1]));
    await tick();
    expect(slow.binary).toHaveLength(0); // dropped
    expect(fast.binary).toHaveLength(1);

    t = 9_000;
    conn.bodies[0].write(Buffer.from([2]));
    await tick();
    expect(slow.closed).toBeUndefined();

    t = 10_500;
    conn.bodies[0].write(Buffer.from([3]));
    await tick();
    expect(slow.closed?.code).toBe(CLOSE_CODES.TOO_SLOW);
    expect(fast.binary).toHaveLength(3);
    hub.shutdown();
  });

  it('recovers a slow client whose buffer drains', async () => {
    const conn = fakeConnector();
    const hub = createHub({ connector: /** @type {any} */ (conn), maxBuffer: 1000 });
    const ws = fakeWs();
    hub.join(session(), /** @type {any} */ (ws));
    await tick();
    ws.bufferedAmount = 5000;
    conn.bodies[0].write(Buffer.from([1]));
    await tick();
    ws.bufferedAmount = 0;
    conn.bodies[0].write(Buffer.from([2]));
    await tick();
    expect(ws.binary).toHaveLength(1);
    expect(ws.closed).toBeUndefined();
    hub.shutdown();
  });

  it('closes the upstream after the idle delay once the last client leaves', async () => {
    const conn = fakeConnector();
    const hub = createHub({
      connector: /** @type {any} */ (conn),
      maxBuffer: 1000,
      idleCloseMs: 30,
    });
    const ws = fakeWs();
    hub.join(session(), /** @type {any} */ (ws));
    await tick();
    hub.leave(/** @type {any} */ (ws));
    expect(hub.stats().channels).toBe(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(hub.stats().channels).toBe(0);
    expect(conn.bodies[0].destroyed).toBe(true);
  });

  it('a client joining during the idle delay reuses the upstream', async () => {
    const conn = fakeConnector();
    const hub = createHub({
      connector: /** @type {any} */ (conn),
      maxBuffer: 1000,
      idleCloseMs: 50,
    });
    const a = fakeWs();
    hub.join(session('s1'), /** @type {any} */ (a));
    await tick();
    hub.leave(/** @type {any} */ (a));
    const b = fakeWs();
    hub.join(session('s2'), /** @type {any} */ (b));
    await new Promise((r) => setTimeout(r, 80));
    expect(conn.open).toHaveBeenCalledTimes(1);
    expect(b.json[0].type).toBe('ready');
    hub.shutdown();
  });

  it('does not retry non-retryable errors (e.g. UNSAFE_UPSTREAM)', async () => {
    const connector = {
      open: vi.fn(async () => {
        throw new StreamError('UNSAFE_UPSTREAM', 'private address');
      }),
    };
    const hub = createHub({ connector: /** @type {any} */ (connector), maxBuffer: 1000 });
    const ws = fakeWs();
    hub.join(session(), /** @type {any} */ (ws));
    await tick();
    expect(ws.json).toEqual([
      { type: 'error', code: 'UNSAFE_UPSTREAM', message: 'private address' },
      { type: 'ended', reason: 'upstream_failed' },
    ]);
    expect(ws.closed?.code).toBe(CLOSE_CODES.UPSTREAM_FAILED);
    expect(connector.open).toHaveBeenCalledTimes(1);
  });

  it('gives up after the retry schedule is exhausted', async () => {
    const connector = {
      open: vi.fn(async () => {
        throw new StreamError('UPSTREAM_TIMEOUT', 'timeout', { retryable: true });
      }),
    };
    const hub = createHub({
      connector: /** @type {any} */ (connector),
      maxBuffer: 1000,
      retryDelaysMs: [5, 5],
    });
    const ws = fakeWs();
    hub.join(session(), /** @type {any} */ (ws));
    await new Promise((r) => setTimeout(r, 60));
    expect(connector.open).toHaveBeenCalledTimes(3);
    expect(ws.json.map((m) => m.type)).toEqual(['reconnecting', 'reconnecting', 'error', 'ended']);
    expect(ws.json[2].code).toBe('UPSTREAM_FAILED');
  });

  it('endSession disconnects only that session', async () => {
    const conn = fakeConnector();
    const hub = createHub({ connector: /** @type {any} */ (conn), maxBuffer: 1000 });
    const a = fakeWs();
    const b = fakeWs();
    hub.join(session('s1'), /** @type {any} */ (a));
    hub.join(session('s2'), /** @type {any} */ (b));
    await tick();
    hub.endSession('s1', 'stopped');
    expect(a.json.at(-1)).toEqual({ type: 'ended', reason: 'stopped' });
    expect(a.closed?.code).toBe(1000);
    expect(b.closed).toBeUndefined();
    expect(hub.clientCount('s2')).toBe(1);
    hub.shutdown();
    expect(b.closed?.code).toBe(1001);
  });
});

describe('passthroughMime', () => {
  it.each([
    ['audio/mpeg', 'MP3', 'audio/mpeg'],
    ['audio/aacp', 'AAC+', 'audio/aac'],
    ['application/ogg', 'OGG', 'audio/ogg'],
    ['application/octet-stream', 'MP3', 'audio/mpeg'],
    ['', 'AAC', 'audio/aac'],
    ['', undefined, 'application/octet-stream'],
  ])('%s + %s -> %s', (ct, codec, mime) => {
    expect(passthroughMime(ct, codec)).toBe(mime);
  });
});

// @ts-check
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import WebSocket from 'ws';
import { loadConfig } from '../../src/config.js';
import { createStreaming } from '../../src/stream/index.js';
import { createHttpServer, listen } from '../../src/httpServer.js';
import { createUrlGuard } from '../../src/security/urlGuard.js';
import { ToolError } from '../../src/mcp/result.js';
import { startFakeRadio } from '../helpers/fakeRadio.js';
import { fakeRadioClient, connectMcp, rawStation } from '../helpers/fakeClient.js';

const ID = '96202f73-0601-11e8-ae97-52543be04c81';

/** @type {Awaited<ReturnType<typeof startFakeRadio>>} */
let radio;
/** @type {ReturnType<typeof createStreaming>} */
let streaming;
/** @type {import('node:http').Server} */
let http;
/** @type {any} */
let rb;
/** @type {Awaited<ReturnType<typeof connectMcp>>} */
let ctx;
/** @type {WebSocket[]} */
let sockets;

/**
 * @param {{ allowLoopback?: boolean }} [opts]
 */
async function setup({ allowLoopback = true } = {}) {
  radio = await startFakeRadio();
  http = createHttpServer({ health: () => ({}) });
  const { port } = await listen(http, 0, '127.0.0.1');
  streaming = createStreaming(loadConfig({}), {
    guard: createUrlGuard({ allowLoopback }),
    retryDelaysMs: [30],
    idleCloseMs: 50,
    publicBaseUrl: `ws://127.0.0.1:${port}`,
  });
  streaming.ws.attach(http);

  rb = fakeRadioClient();
  rb.getStation.mockImplementation(async (/** @type {string} */ id) =>
    id === ID
      ? rawStation({
          stationuuid: ID,
          name: 'Fake FM',
          url: `${radio.base}/redirect`,
          url_resolved: `${radio.base}/stream`,
          country: 'Argentina',
          tags: 'rock,rock en español',
          codec: 'MP3',
        })
      : undefined,
  );
  rb.resolveStationUrl.mockResolvedValue({
    ok: true,
    url: `${radio.base}/stream`,
    stationuuid: ID,
  });
  rb.vote.mockResolvedValue({ ok: true, message: 'voted for station successfully' });

  ctx = await connectMcp(rb, {
    streaming,
    defaultFormat: 'passthrough',
    assertFormatAvailable: (f) => {
      if (f !== 'passthrough') throw new ToolError('FFMPEG_NOT_AVAILABLE', 'no ffmpeg');
    },
  });
  sockets = [];
}

async function teardown() {
  for (const ws of sockets) ws.terminate();
  await ctx.close();
  streaming.shutdown();
  http.closeAllConnections();
  await new Promise((r) => http.close(r));
  await radio.close();
}

beforeEach(() => setup());
afterEach(() => teardown());

/**
 * @param {string} url
 */
function connectWs(url) {
  const ws = new WebSocket(url);
  sockets.push(ws);
  const c = {
    /** @type {any[]} */
    json: [],
    binary: 0,
    /** @type {number | undefined} */
    closeCode: undefined,
    /** @param {() => boolean} pred */
    async until(pred, timeout = 3000) {
      const t0 = Date.now();
      while (!pred()) {
        if (Date.now() - t0 > timeout) throw new Error('timeout');
        await new Promise((r) => setTimeout(r, 10));
      }
    },
  };
  ws.on('message', (d, bin) => (bin ? (c.binary += 1) : c.json.push(JSON.parse(d.toString()))));
  ws.on('close', (code) => (c.closeCode = code));
  ws.on('error', () => {});
  return c;
}

describe('MCP playback tools', () => {
  it('lists play/stop/now_playing/vote tools and the play-music prompt', async () => {
    const { tools } = await ctx.mcp.listTools();
    const names = tools.map((t) => t.name);
    for (const n of [
      'play_station',
      'stop_stream',
      'now_playing',
      'vote_station',
      'recommend_stations',
    ]) {
      expect(names).toContain(n);
    }
    const { prompts } = await ctx.mcp.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(['play-music']);
    const p = await ctx.mcp.getPrompt({
      name: 'play-music',
      arguments: { request: 'algo como Soda Stereo' },
    });
    const text = /** @type {any} */ (p.messages[0].content).text;
    expect(text).toMatch(/algo como Soda Stereo/);
    expect(text).toMatch(/get_random_stations/);
    expect(text).toMatch(/recommend_stations/);
    expect(text).toMatch(/play_station/);
  });

  it('play_station -> WS client gets ready, binary audio and metadata; now_playing; stop_stream', async () => {
    const { res, data } = await ctx.call('play_station', { id: ID });
    expect(res.isError).toBeFalsy();
    expect(data).toMatchObject({
      format: 'passthrough',
      mime: 'audio/mpeg',
      station: { id: ID, name: 'Fake FM', country: 'Argentina', tags: ['rock', 'rock en español'] },
    });
    expect(data.wsUrl).toMatch(
      new RegExp(`^ws://127\\.0\\.0\\.1:\\d+/stream/${data.sessionId}\\?token=`),
    );
    expect(Date.parse(data.expiresAt)).toBeGreaterThan(Date.now());
    expect(rb.resolveStationUrl).toHaveBeenCalledTimes(1); // click counted once

    // Before any player connects there is no title yet.
    const before = await ctx.call('now_playing', { sessionId: data.sessionId });
    expect(before.data).toMatchObject({ state: 'idle', title: null, listeners: 0 });

    const c = connectWs(data.wsUrl);
    await c.until(() => c.binary > 3 && c.json.some((m) => m.type === 'metadata'));
    expect(c.json[0]).toEqual({ type: 'ready', format: 'passthrough', mime: 'audio/mpeg' });
    expect(c.json.find((m) => m.type === 'metadata').title).toBe('Soda Stereo - De Música Ligera');

    const now = await ctx.call('now_playing', { sessionId: data.sessionId });
    expect(now.data).toMatchObject({
      sessionId: data.sessionId,
      station: { id: ID, name: 'Fake FM' },
      state: 'live',
      title: 'Soda Stereo - De Música Ligera',
      listeners: 1,
    });
    expect(typeof now.data.since).toBe('string');

    const stop = await ctx.call('stop_stream', { sessionId: data.sessionId });
    expect(stop.data).toEqual({ sessionId: data.sessionId, stopped: true });
    await c.until(() => c.closeCode !== undefined);
    expect(c.json.at(-1)).toEqual({ type: 'ended', reason: 'stopped' });

    const again = await ctx.call('stop_stream', { sessionId: data.sessionId });
    expect(again.data.error.code).toBe('SESSION_NOT_FOUND');
    const gone = await ctx.call('now_playing', { sessionId: data.sessionId });
    expect(gone.data.error.code).toBe('SESSION_NOT_FOUND');
  });

  it('unknown station -> NOT_FOUND, and no click is counted', async () => {
    const { data } = await ctx.call('play_station', { id: '00000000-0000-4000-8000-000000000000' });
    expect(data.error.code).toBe('NOT_FOUND');
    expect(rb.resolveStationUrl).not.toHaveBeenCalled();
  });

  it('transcoded formats report FFMPEG_NOT_AVAILABLE when ffmpeg is missing', async () => {
    const { data } = await ctx.call('play_station', { id: ID, format: 'mp3' });
    expect(data.error.code).toBe('FFMPEG_NOT_AVAILABLE');
    expect(rb.resolveStationUrl).not.toHaveBeenCalled();
  });

  it('HLS stations need a transcoded format', async () => {
    rb.getStation.mockResolvedValue(rawStation({ stationuuid: ID, hls: 1 }));
    const { data } = await ctx.call('play_station', { id: ID });
    expect(data.error.code).toBe('HLS_REQUIRES_FFMPEG');
  });

  it('SESSION_LIMIT is reported when MAX_SESSIONS is reached', async () => {
    // Default MAX_SESSIONS is 50.
    for (let i = 0; i < 50; i += 1) {
      const r = await ctx.call('play_station', { id: ID });
      expect(r.res.isError).toBeFalsy();
    }
    const { data } = await ctx.call('play_station', { id: ID });
    expect(data.error.code).toBe('SESSION_LIMIT');
  });

  it('vote_station forwards to radio-browser', async () => {
    const { data } = await ctx.call('vote_station', { id: ID });
    expect(data).toEqual({ id: ID, ok: true, message: 'voted for station successfully' });
  });
});

describe('play_station SSRF pre-check', () => {
  beforeEach(async () => {
    await teardown();
    await setup({ allowLoopback: false });
  });

  it('refuses a station whose URLs resolve to private/loopback IPs with UNSAFE_UPSTREAM', async () => {
    rb.getStation.mockResolvedValue(
      rawStation({
        stationuuid: ID,
        url: 'http://10.0.0.7/live',
        url_resolved: 'http://192.168.1.20:8000/',
      }),
    );
    rb.resolveStationUrl.mockResolvedValue({
      ok: true,
      url: 'http://169.254.169.254/',
      stationuuid: ID,
    });
    const { res, data } = await ctx.call('play_station', { id: ID });
    expect(res.isError).toBe(true);
    expect(data.error.code).toBe('UNSAFE_UPSTREAM');
    expect(streaming.sessions.size).toBe(0);
  });

  it('drops unsafe candidates but keeps safe ones', async () => {
    const { safeStreamUrls } = await import('../../src/mcp/tools/playStation.js');
    const guard = createUrlGuard({
      lookup: async (host) =>
        host === 'radio.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [],
    });
    expect(
      await safeStreamUrls(guard, ['http://10.0.0.1/', 'https://radio.example.com/live', '']),
    ).toEqual(['https://radio.example.com/live']);
  });
});

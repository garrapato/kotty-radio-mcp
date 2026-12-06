// @ts-check
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import WebSocket from 'ws';
import { loadConfig } from '../../src/config.js';
import { createStreaming } from '../../src/stream/index.js';
import { createHttpServer, listen } from '../../src/httpServer.js';
import { createUrlGuard } from '../../src/security/urlGuard.js';
import { startFakeRadio } from '../helpers/fakeRadio.js';
import { hasFfmpeg, makeMp3, makeHls, FFMPEG } from '../helpers/media.js';

let seq = 0;
/** A fresh station id per session, so tests never share a hub channel. */
const station = () => ({
  id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
  name: 'Fake FM',
  codec: 'MP3',
});

describe.skipIf(!hasFfmpeg)('transcoding over WS (real ffmpeg)', () => {
  /** @type {Awaited<ReturnType<typeof startFakeRadio>>} */
  let radio;
  /** @type {ReturnType<typeof createStreaming>} */
  let streaming;
  /** @type {import('node:http').Server} */
  let http;
  /** @type {WebSocket[]} */
  const sockets = [];

  beforeAll(async () => {
    // Real MP3 bytes, sent at roughly real time (64 kbps = 8 KB/s).
    radio = await startFakeRadio({
      audio: makeMp3(4),
      chunkSize: 800,
      intervalMs: 50,
      files: {
        ...makeHls('/hls'),
        // Live playlist whose segments are all gone (seen on real CDNs).
        '/hls/broken.m3u8': {
          contentType: 'application/vnd.apple.mpegurl',
          body: '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nx1.ts\n#EXTINF:2,\nx2.ts\n#EXTINF:2,\nx3.ts\n',
        },
      },
    });
    http = createHttpServer({ health: () => ({}) });
    const { port } = await listen(http, 0, '127.0.0.1');
    streaming = createStreaming(loadConfig({ FFMPEG_PATH: FFMPEG }), {
      guard: createUrlGuard({ allowLoopback: true }),
      retryDelaysMs: [50],
      idleCloseMs: 50,
      publicBaseUrl: `ws://127.0.0.1:${port}`,
    });
    streaming.ws.attach(http);
    await streaming.detectFfmpeg();
  });

  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.terminate();
  });

  afterAll(async () => {
    streaming.shutdown();
    http.closeAllConnections();
    await new Promise((r) => http.close(r));
    await radio.close();
  });

  /**
   * Play `path` in `format` and collect output for a while.
   *
   * @param {string} path
   * @param {import('../../src/stream/transcoder.js').TranscodedFormat} format
   * @param {number} minBytes
   */
  async function play(path, format, minBytes) {
    const { wsUrl } = streaming.sessions.create({
      station: station(),
      streamUrls: [`${radio.base}${path}`],
      format,
    });
    const ws = new WebSocket(wsUrl);
    sockets.push(ws);
    /** @type {any[]} */
    const json = [];
    /** @type {Buffer[]} */
    const audio = [];
    ws.on('message', (d, bin) =>
      bin ? audio.push(/** @type {Buffer} */ (d)) : json.push(JSON.parse(d.toString())),
    );
    const t0 = Date.now();
    while (Buffer.concat(audio).length < minBytes) {
      if (Date.now() - t0 > 8000) throw new Error(`timeout: ${JSON.stringify(json)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    return { json, audio: Buffer.concat(audio) };
  }

  /**
   * @param {Buffer} data
   * @param {string[]} fmtArgs  ffprobe input format args
   */
  function probe(data, fmtArgs = []) {
    const r = spawnSync(
      FFMPEG.replace(/ffmpeg$/, 'ffprobe'),
      [
        '-v',
        'error',
        ...fmtArgs,
        '-show_entries',
        'stream=codec_name,sample_rate,channels',
        '-of',
        'compact',
        '-i',
        'pipe:0',
      ],
      { input: data },
    );
    return r.stdout.toString();
  }

  it('mp3: ready with audio/mpeg, output decodes as MP3, ICY title still arrives', async () => {
    const { json, audio } = await play('/stream', 'mp3', 16_000);
    expect(json[0]).toEqual({ type: 'ready', format: 'mp3', mime: 'audio/mpeg' });
    expect(json.some((m) => m.type === 'metadata' && m.title)).toBe(true);
    expect(probe(audio)).toMatch(/codec_name=mp3/);
  });

  it('opus: ready with audio/webm;codecs=opus, output is WebM/Opus', async () => {
    const { json, audio } = await play('/stream', 'opus', 8_000);
    expect(json[0]).toEqual({ type: 'ready', format: 'opus', mime: 'audio/webm;codecs=opus' });
    expect(audio.subarray(0, 4).toString('hex')).toBe('1a45dfa3'); // EBML header
    expect(probe(audio)).toMatch(/codec_name=opus/);
  });

  it('pcm16: ready includes sampleRate/channels, output is 48 kHz stereo s16le', async () => {
    const { json, audio } = await play('/stream', 'pcm16', 96_000);
    expect(json[0]).toEqual({
      type: 'ready',
      format: 'pcm16',
      mime: 'audio/L16;rate=48000;channels=2',
      sampleRate: 48000,
      channels: 2,
    });
    expect(audio.length % 2).toBe(0);
  });

  it('pcm16_24k_mono: ready says 24 kHz mono, frames are whole 16-bit samples', async () => {
    const { json, audio } = await play('/stream', 'pcm16_24k_mono', 48_000);
    expect(json[0]).toEqual({
      type: 'ready',
      format: 'pcm16_24k_mono',
      mime: 'audio/L16;rate=24000;channels=1',
      sampleRate: 24000,
      channels: 1,
    });
    expect(audio.length % 2).toBe(0);
  });

  it('HLS (master playlist -> audio variant -> TS segments) transcodes to mp3', async () => {
    const { json, audio } = await play('/hls/master.m3u8', 'mp3', 16_000);
    expect(json[0]).toEqual({ type: 'ready', format: 'mp3', mime: 'audio/mpeg' });
    expect(probe(audio)).toMatch(/codec_name=mp3/);
    const paths = radio.requests.map((r) => r.path);
    expect(paths).toContain('/hls/audio.m3u8');
    expect(paths).not.toContain('/hls/video.m3u8');
    expect(paths.some((p) => /\/hls\/seg\d+\.ts$/.test(p))).toBe(true);
  });

  it('a source failure behind ffmpeg is reported with its own code', async () => {
    const { wsUrl } = streaming.sessions.create({
      station: station(),
      streamUrls: [`${radio.base}/hls/broken.m3u8`],
      format: 'mp3',
    });
    const ws = new WebSocket(wsUrl);
    sockets.push(ws);
    /** @type {any[]} */
    const json = [];
    ws.on('message', (d, bin) => !bin && json.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.on('close', r));
    expect(json.find((m) => m.type === 'error')).toMatchObject({ code: 'UPSTREAM_HTTP' });
  });

  it('a late joiner on a shared opus channel gets a decodable WebM (header + cluster)', async () => {
    const st = station();
    /** @param {number} ms */
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const open = () => {
      const { wsUrl } = streaming.sessions.create({
        station: st,
        streamUrls: [`${radio.base}/stream`],
        format: 'opus',
      });
      const ws = new WebSocket(wsUrl);
      sockets.push(ws);
      /** @type {Buffer[]} */
      const audio = [];
      ws.on('message', (d, bin) => bin && audio.push(/** @type {Buffer} */ (d)));
      return audio;
    };
    open();
    await sleep(2500); // first client is well past the header
    const late = open();
    const t0 = Date.now();
    while (Buffer.concat(late).length < 8000 && Date.now() - t0 < 8000) await sleep(50);
    expect(streaming.hub.stats().channels).toBeGreaterThanOrEqual(1);
    const data = Buffer.concat(late);
    expect(data.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
    expect(probe(data)).toMatch(/codec_name=opus/);
  });

  it('a late joiner on pcm16 always receives whole stereo frames', async () => {
    const st = station();
    const open = () => {
      const { wsUrl } = streaming.sessions.create({
        station: st,
        streamUrls: [`${radio.base}/stream`],
        format: 'pcm16',
      });
      const ws = new WebSocket(wsUrl);
      sockets.push(ws);
      /** @type {Buffer[]} */
      const audio = [];
      ws.on('message', (d, bin) => bin && audio.push(/** @type {Buffer} */ (d)));
      return audio;
    };
    open();
    await new Promise((r) => setTimeout(r, 1500));
    const late = open();
    await new Promise((r) => setTimeout(r, 1000));
    expect(late.length).toBeGreaterThan(0);
    for (const c of late) expect(c.length % 4).toBe(0);
  });

  it('passthrough still refuses HLS', async () => {
    const { wsUrl } = streaming.sessions.create({
      station: station(),
      streamUrls: [`${radio.base}/hls/audio.m3u8`],
      format: 'passthrough',
    });
    const ws = new WebSocket(wsUrl);
    sockets.push(ws);
    /** @type {any[]} */
    const json = [];
    ws.on('message', (d, bin) => !bin && json.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.on('close', r));
    expect(json[0]).toMatchObject({ type: 'error', code: 'HLS_REQUIRES_FFMPEG' });
  });
});

// @ts-check
// Hits the real radio-browser API and real radio streams (CLAUDE.md §14).
// Excluded from `npm test`; run with `npm run test:live`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../../src/config.js';
import { createRadioBrowser } from '../../src/radio-browser/index.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { createStreaming } from '../../src/stream/index.js';
import { createHttpServer, listen } from '../../src/httpServer.js';

describe('acceptance criteria against the live API', () => {
  /** @type {Client} */
  let mcp;
  /** @type {ReturnType<typeof createStreaming>} */
  let streaming;
  /** @type {import('node:http').Server} */
  let http;

  /**
   * @param {string} name
   * @param {Record<string, unknown>} args
   */
  const call = async (name, args) => {
    const res = /** @type {any} */ (await mcp.callTool({ name, arguments: args }));
    return JSON.parse(res.content[0].text);
  };

  beforeAll(async () => {
    const config = loadConfig({});
    const { client } = createRadioBrowser(config);
    http = createHttpServer({ health: () => ({}) });
    const { port } = await listen(http, 0, '127.0.0.1');
    streaming = createStreaming(config, { publicBaseUrl: `ws://127.0.0.1:${port}` });
    streaming.ws.attach(http);
    await streaming.detectFfmpeg();
    const server = createMcpServer({
      client,
      streaming,
      assertFormatAvailable: (f) => streaming.assertFormatAvailable(f),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    mcp = new Client({ name: 'live', version: '0' });
    await mcp.connect(b);
  });

  afterAll(async () => {
    await mcp?.close();
    streaming?.shutdown();
    http?.closeAllConnections();
    await new Promise((r) => http?.close(r));
  });

  it('recommend_stations("quiero rock argentino de los 80") -> <=5 relevant, with matchReason/confidence', async () => {
    const r = await call('recommend_stations', { prompt: 'quiero rock argentino de los 80' });
    expect(r.stations.length).toBeGreaterThan(0);
    expect(r.stations.length).toBeLessThanOrEqual(5);
    expect(typeof r.confidence).toBe('number');
    for (const s of r.stations) expect(s.matchReason).toBeTruthy();
    expect(r.stations.some((/** @type {any} */ s) => s.countryCode === 'AR')).toBe(true);
  });

  it('get_random_stations({ count: 3 }) -> 3 distinct stations', async () => {
    const r = await call('get_random_stations', { count: 3 });
    expect(r.stations).toHaveLength(3);
    expect(new Set(r.stations.map((/** @type {any} */ s) => s.id)).size).toBe(3);
  });

  it('play_station -> wsUrl that delivers audio in < 3 s and ICY metadata', async () => {
    const { stations } = await call('search_stations', { name: 'SomaFM Groove Salad', limit: 1 });
    const t0 = Date.now();
    const play = await call('play_station', { id: stations[0].id });
    expect(play.wsUrl).toMatch(/^ws:\/\//);
    const ws = new WebSocket(play.wsUrl);
    const result = await new Promise((resolve, reject) => {
      /** @type {number | undefined} */
      let firstAudio;
      let title = '';
      const timer = setTimeout(() => reject(new Error('no audio/metadata in 10 s')), 10_000);
      ws.on('message', (d, bin) => {
        if (bin) firstAudio ??= Date.now() - t0;
        else if (JSON.parse(d.toString()).type === 'metadata')
          title = JSON.parse(d.toString()).title;
        if (firstAudio !== undefined && title) {
          clearTimeout(timer);
          resolve({ firstAudio, title });
        }
      });
    });
    ws.close();
    await call('stop_stream', { sessionId: play.sessionId });
    expect(/** @type {any} */ (result).firstAudio).toBeLessThan(3000);
    expect(/** @type {any} */ (result).title).toBeTruthy();
  }, 15_000);
});

// @ts-check
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createStreaming } from '../../src/stream/index.js';
import { createHttpServer, listen } from '../../src/httpServer.js';
import { createUrlGuard } from '../../src/security/urlGuard.js';
import { createWebApi } from '../../src/web/api.js';
import { RadioBrowserError } from '../../src/radio-browser/errors.js';
import { createRateLimiter } from '../../src/web/rateLimit.js';
import { startFakeRadio } from '../helpers/fakeRadio.js';
import { fakeRadioClient, rawStation } from '../helpers/fakeClient.js';

const ID = '96202f73-0601-11e8-ae97-52543be04c81';
const ID2 = '96202f73-0601-11e8-ae97-52543be04c82';
const ID3 = '96202f73-0601-11e8-ae97-52543be04c83';
const ORIGIN = 'https://ipod.example';

/** @type {Awaited<ReturnType<typeof startFakeRadio>>} */
let radio;
/** @type {ReturnType<typeof createStreaming>} */
let streaming;
/** @type {import('node:http').Server} */
let http;
/** @type {any} */
let rb;
let base = '';

/** @param {Partial<Parameters<typeof createWebApi>[0]>} [opts] */
async function setup(opts = {}) {
  radio = await startFakeRadio();
  rb = fakeRadioClient();
  const station = (/** @type {string} */ id) =>
    rawStation({
      stationuuid: id,
      name: `Fake ${id.slice(-1)}`,
      url_resolved: `${radio.base}/stream`,
      country: 'Argentina',
      tags: 'rock',
    });
  rb.getStation.mockImplementation(async (/** @type {string} */ id) =>
    [ID, ID2, ID3].includes(id) ? station(id) : undefined,
  );
  rb.resolveStationUrl.mockImplementation(async (/** @type {string} */ id) => ({
    ok: true,
    url: `${radio.base}/stream`,
    stationuuid: id,
  }));

  /** @type {(req: any, res: any) => Promise<boolean> | boolean} */
  let routes = () => false;
  http = createHttpServer({ health: () => ({}), routes: (req, res) => routes(req, res) });
  const { port } = await listen(http, 0, '127.0.0.1');
  base = `http://127.0.0.1:${port}`;
  streaming = createStreaming(loadConfig({}), {
    guard: createUrlGuard({ allowLoopback: true }),
    retryDelaysMs: [30],
    idleCloseMs: 50,
    publicBaseUrl: `ws://127.0.0.1:${port}`,
  });
  const api = createWebApi({
    client: rb,
    streaming,
    allowedOrigins: [ORIGIN],
    format: 'passthrough',
    ...opts,
  });
  routes = async (req, res) => streaming.listener.handle(req, res) || api.handle(req, res);
}

afterEach(async () => {
  streaming.shutdown();
  http.closeAllConnections();
  await new Promise((r) => http.close(r));
  await radio.close();
});

/**
 * @param {string} path
 * @param {RequestInit} [init]
 */
const api = (path, init = {}) => fetch(`${base}/api/v1/${path}`, init);
/** @param {string} id */
const play = (id) =>
  api('play', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  });

/**
 * Read from a streaming response until `n` bytes arrived.
 *
 * @param {Response} res
 * @param {number} n
 */
async function readBytes(res, n) {
  const reader = /** @type {ReadableStreamDefaultReader<Uint8Array>} */ (res.body?.getReader());
  let total = 0;
  /** @type {number[]} */
  const sample = [];
  while (total < n) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (sample.length < 16) sample.push(...value.slice(0, 16));
  }
  return { total, sample, reader };
}

describe('web API: catalog', () => {
  beforeEach(() => setup());

  it('facets map to compact DTOs and validate limits', async () => {
    rb.listTags.mockResolvedValue([
      { name: 'rock', stationcount: 900 },
      { name: '', stationcount: 1 },
    ]);
    rb.listCountries.mockResolvedValue([
      { name: 'Argentina', iso_3166_1: 'ar', stationcount: 500 },
    ]);
    rb.listLanguages.mockResolvedValue([{ name: 'spanish', iso_639: 'es', stationcount: 4000 }]);
    expect(await (await api('tags?limit=5')).json()).toEqual({
      tags: [{ name: 'rock', stations: 900 }],
    });
    expect(rb.listTags).toHaveBeenCalledWith({ filter: undefined, limit: 5 });
    expect(await (await api('countries')).json()).toEqual({
      countries: [{ name: 'Argentina', code: 'AR', stations: 500 }],
    });
    expect(await (await api('languages')).json()).toEqual({
      languages: [{ name: 'spanish', code: 'es', stations: 4000 }],
    });
    const bad = await api('tags?limit=0');
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe('INVALID_ARGUMENT');
  });

  it('stations: exact tag/language filters, upper-cased country, dedupe', async () => {
    const a = rawStation({ name: 'A' });
    rb.searchStations.mockResolvedValue([a, { ...a }, rawStation({ name: 'B' })]);
    const res = await api('stations?tag=Rock&countryCode=ar&language=Spanish&order=votes&limit=10');
    const body = await res.json();
    expect(body.stations.map((/** @type {any} */ s) => s.name)).toEqual(['A', 'B']);
    expect(rb.searchStations).toHaveBeenCalledWith(
      expect.objectContaining({
        tag: 'rock',
        tagExact: true,
        countrycode: 'AR',
        language: 'spanish',
        languageExact: true,
        order: 'votes',
        reverse: true,
        limit: 10,
      }),
    );
    expect((await api('stations?order=loudest')).status).toBe(400);
    expect((await api('nope')).status).toBe(404);
    expect((await api('stations', { method: 'POST' })).status).toBe(405);
  });

  it('artists: the dictionary as compact DTOs, honouring limit', async () => {
    const body = await (await api('artists')).json();
    expect(body.artists.length).toBeGreaterThan(10);
    expect(body.artists[0]).toEqual({
      name: 'Soda Stereo',
      country: 'AR',
      genres: ['rock en español', 'rock'],
      decade: '80s',
    });
    expect((await (await api('artists?limit=2')).json()).artists).toHaveLength(2);
    expect((await api('artists?limit=0')).status).toBe(400);
    expect((await api('artists', { method: 'POST' })).status).toBe(405);
  });

  it('recommend: stations like a known artist, limit clamped to 20', async () => {
    rb.listTags.mockResolvedValue([{ name: 'rock en español', stationcount: 50 }]);
    rb.searchStations.mockResolvedValue(
      Array.from({ length: 30 }, (_, i) =>
        rawStation({ name: `Rock ${i}`, tags: 'rock en español,rock', countrycode: 'AR' }),
      ),
    );
    const res = await api('recommend?artist=cerati&limit=100');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.artist).toBe('Gustavo Cerati');
    expect(body.stations.length).toBeGreaterThan(0);
    expect(body.stations.length).toBeLessThanOrEqual(20);
    expect(body.stations[0]).toMatchObject({ id: expect.any(String), name: expect.any(String) });
    expect(body.stations[0]).not.toHaveProperty('confidence');
    expect(body.stations[0]).not.toHaveProperty('matchReason');
  });

  it('stats: the directory totals; upstream failures become 502', async () => {
    rb.getStats.mockResolvedValue({ stations: 67095, countries: 234, languages: 628, tags: 12130 });
    const res = await api('stats');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      stations: 67095,
      countries: 234,
      languages: 628,
      tags: 12130,
    });
    expect((await api('stats', { method: 'POST' })).status).toBe(405);
    rb.getStats.mockRejectedValue(
      new RadioBrowserError('NO_SERVER_AVAILABLE', 'All mirrors failed', { retryable: true }),
    );
    expect((await api('stats')).status).toBe(502);
  });

  it('recommend: unknown artist 404, missing artist 400', async () => {
    const unknown = await api('recommend?artist=Nobody%20Here');
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error.code).toBe('NOT_FOUND');
    expect((await api('recommend')).status).toBe(400);
  });

  it('CORS: allowed origin echoed, foreign origin refused, preflight answered', async () => {
    rb.listTags.mockResolvedValue([]);
    const ok = await api('tags', { headers: { origin: ORIGIN } });
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect((await api('tags', { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    const pre = await api('play', {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST' },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toContain('POST');
  });
});

describe('web API: playback over HTTP', () => {
  beforeEach(() => setup());

  it('play -> /listen streams audio; session API reports the ICY title; DELETE ends it', async () => {
    const res = await play(ID);
    expect(res.status).toBe(200);
    const s = await res.json();
    expect(s.listenUrl).toBe(`${base}/listen/${s.sessionId}?token=${encodeURIComponent(s.token)}`);
    expect(s.station).toMatchObject({ id: ID, name: 'Fake 1', country: 'Argentina' });

    const audio = await fetch(s.listenUrl);
    expect(audio.status).toBe(200);
    expect(audio.headers.get('content-type')).toMatch(/^audio\//);
    const { total, sample, reader } = await readBytes(audio, 4000);
    expect(total).toBeGreaterThanOrEqual(4000);
    expect(sample.every((b) => b === 0xaa)).toBe(true); // audio only, ICY stripped

    const auth = { authorization: `Bearer ${s.token}` };
    const now = await (await api(`sessions/${s.sessionId}`, { headers: auth })).json();
    expect(now).toMatchObject({
      state: 'live',
      title: 'Soda Stereo - De Música Ligera',
      station: { id: ID },
    });
    expect(
      (await api(`sessions/${s.sessionId}`, { headers: { authorization: 'Bearer nope' } })).status,
    ).toBe(401);

    expect(
      await (await api(`sessions/${s.sessionId}`, { method: 'DELETE', headers: auth })).json(),
    ).toEqual({ stopped: true });
    // The listener's response ends.
    for (;;) if ((await reader.read()).done) break;
    expect((await api(`sessions/${s.sessionId}`, { headers: auth })).status).toBe(404);
  });

  it('/listen rejects bad tokens and unknown sessions', async () => {
    const s = await (await play(ID)).json();
    expect((await fetch(`${base}/listen/${s.sessionId}?token=wrong`)).status).toBe(401);
    expect(
      (await fetch(`${base}/listen/00000000-0000-4000-8000-000000000000?token=x`)).status,
    ).toBe(404);
    expect((await fetch(s.listenUrl, { method: 'POST' })).status).toBe(405);
  });

  it('unknown station: 404; invalid id: 400', async () => {
    const r = await play('00000000-0000-4000-8000-00000000abcd');
    expect(r.status).toBe(404);
    expect((await play('not-a-uuid')).status).toBe(400);
  });

  it('keeps at most N sessions per client: the oldest is closed', async () => {
    const a = await (await play(ID)).json();
    const b = await (await play(ID2)).json();
    const c = await (await play(ID3)).json();
    const get = (/** @type {any} */ s) =>
      api(`sessions/${s.sessionId}`, { headers: { authorization: `Bearer ${s.token}` } });
    expect((await get(a)).status).toBe(404);
    expect((await get(b)).status).toBe(200);
    expect((await get(c)).status).toBe(200);
  });
});

describe('web API: rate limits', () => {
  beforeEach(() => setup({ playsPerMinute: 2, requestsPerMinute: 5 }));

  it('limits plays and requests per client with Retry-After', async () => {
    expect((await play(ID)).status).toBe(200);
    expect((await play(ID2)).status).toBe(200);
    const third = await play(ID3);
    expect(third.status).toBe(429);
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
    rb.listTags.mockResolvedValue([]);
    let last = 0;
    for (let i = 0; i < 4; i++) last = (await api('tags')).status;
    expect(last).toBe(429);
  });
});

describe('createRateLimiter', () => {
  it('fixed window per key, bounded memory', () => {
    let t = 0;
    const rl = createRateLimiter({ limit: 2, windowMs: 1000, maxKeys: 2, now: () => t });
    expect(rl.hit('a').ok).toBe(true);
    expect(rl.hit('a').ok).toBe(true);
    expect(rl.hit('a')).toEqual({ ok: false, retryAfterS: 1 });
    t = 1000;
    expect(rl.hit('a').ok).toBe(true);
    rl.hit('b');
    rl.hit('c');
    expect(rl.size).toBe(2);
  });
});

// @ts-check
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MockAgent } from 'undici';
import { createDiscovery } from '../../src/radio-browser/discovery.js';
import { createRadioBrowserClient } from '../../src/radio-browser/client.js';
import { buildQuery } from '../../src/radio-browser/http.js';

const UA = 'kotty-radio-mcp/test (+https://example.test)';
const HOST = 'https://de1.api.radio-browser.info';
const UUID = '96202f73-0601-11e8-ae97-52543be04c81';
const JSON_HEADERS = { headers: { 'content-type': 'application/json' } };

/** @type {MockAgent} */
let agent;
/** @type {ReturnType<typeof createRadioBrowserClient>} */
let client;

beforeEach(() => {
  agent = new MockAgent();
  agent.disableNetConnect();
  const discovery = createDiscovery({
    userAgent: UA,
    timeoutMs: 500,
    fallbackServers: ['de1.api.radio-browser.info'],
    dispatcher: agent,
    resolver: {
      resolve4: async () => ['1.1.1.1'],
      resolve6: async () => [],
      reverse: async () => ['de1.api.radio-browser.info'],
      resolveSrv: async () => [],
    },
  });
  client = createRadioBrowserClient({
    discovery,
    userAgent: UA,
    timeoutMs: 500,
    dispatcher: agent,
  });
});

afterEach(async () => {
  await agent.close();
});

/**
 * Intercept a GET on the mirror and record the requested path.
 *
 * @param {(path: string) => boolean} match
 * @param {unknown} body
 * @param {{ status?: number, times?: number }} [opts]
 */
function mock(match, body, { status = 200, times = 1 } = {}) {
  /** @type {string[]} */
  const seen = [];
  agent
    .get(HOST)
    .intercept({ path: match, headers: { 'user-agent': UA } })
    // The path matcher may run several times per request; the reply callback
    // runs exactly once, so record calls here.
    .reply((req) => {
      seen.push(req.path);
      return { statusCode: status, data: JSON.stringify(body), responseOptions: JSON_HEADERS };
    })
    .times(times);
  return seen;
}

describe('buildQuery', () => {
  it('sorts keys, skips empties and joins arrays', () => {
    expect(
      buildQuery({ tagList: ['jazz', ' smooth jazz '], limit: 5, name: '', x: undefined, y: null }),
    ).toBe('?limit=5&tagList=jazz%2Csmooth+jazz');
    expect(buildQuery({})).toBe('');
  });
});

describe('searchStations', () => {
  it('sends hidebroken=true, the User-Agent and the filters', async () => {
    const seen = mock((p) => p.startsWith('/json/stations/search'), [{ stationuuid: UUID }]);
    const res = await client.searchStations({
      tagList: ['jazz', 'smooth jazz'],
      countrycode: 'FR',
      limit: 10,
    });
    expect(res).toHaveLength(1);
    const url = new URL(seen[0], HOST);
    expect(url.searchParams.get('hidebroken')).toBe('true');
    expect(url.searchParams.get('tagList')).toBe('jazz,smooth jazz');
    expect(url.searchParams.get('countrycode')).toBe('FR');
    expect(url.searchParams.get('limit')).toBe('10');
  });

  it('allows hidebroken=false to be overridden explicitly', async () => {
    const seen = mock((p) => p.startsWith('/json/stations/search'), []);
    await client.searchStations({ name: 'x', hidebroken: false });
    expect(new URL(seen[0], HOST).searchParams.get('hidebroken')).toBe('false');
  });

  it('caches identical searches', async () => {
    const seen = mock((p) => p.startsWith('/json/stations/search'), [], { times: 2 });
    await client.searchStations({ tag: 'rock' });
    await client.searchStations({ tag: 'rock' });
    expect(seen).toHaveLength(1);
  });

  it('never caches order=random', async () => {
    const seen = mock((p) => p.startsWith('/json/stations/search'), [], { times: 2 });
    await client.searchStations({ order: 'random', limit: 3 });
    await client.searchStations({ order: 'random', limit: 3 });
    expect(seen).toHaveLength(2);
  });

  it('treats a non-array body as an invalid response', async () => {
    mock((p) => p.startsWith('/json/stations/search'), { oops: true });
    await expect(client.searchStations({ tag: 'x' })).rejects.toMatchObject({
      code: 'NO_SERVER_AVAILABLE',
    });
  });
});

describe('stations by uuid / top', () => {
  it('validates UUIDs before calling the API', async () => {
    await expect(client.getStation('../../etc/passwd')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('fetches by uuid', async () => {
    const seen = mock((p) => p.startsWith('/json/stations/byuuid'), [{ stationuuid: UUID }]);
    expect(await client.getStation(UUID.toUpperCase())).toEqual({ stationuuid: UUID });
    expect(new URL(seen[0], HOST).searchParams.get('uuids')).toBe(UUID);
  });

  it('fetches topclick with hidebroken', async () => {
    const seen = mock((p) => p.startsWith('/json/stations/topclick/5'), []);
    await client.topStations('topclick', 5);
    expect(seen[0]).toBe('/json/stations/topclick/5?hidebroken=true');
  });
});

describe('resolveStationUrl / vote', () => {
  it('returns the resolved URL and is never cached', async () => {
    const seen = mock(
      (p) => p === `/json/url/${UUID}`,
      {
        ok: true,
        message: 'retrieved station url',
        stationuuid: UUID,
        name: 'X',
        url: 'https://s/x',
      },
      { times: 2 },
    );
    const r = await client.resolveStationUrl(UUID);
    await client.resolveStationUrl(UUID);
    expect(r).toEqual({ ok: true, url: 'https://s/x', name: 'X', stationuuid: UUID });
    expect(seen).toHaveLength(2);
  });

  it('maps ok:false to NOT_FOUND', async () => {
    mock((p) => p === `/json/url/${UUID}`, { ok: false, message: 'station not found', url: '' });
    await expect(client.resolveStationUrl(UUID)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('maps HTTP 404 to NOT_FOUND without failover', async () => {
    mock((p) => p === `/json/url/${UUID}`, {}, { status: 404 });
    await expect(client.resolveStationUrl(UUID)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('votes', async () => {
    mock((p) => p === `/json/vote/${UUID}`, {
      ok: true,
      message: 'voted for station successfully',
    });
    expect(await client.vote(UUID)).toEqual({
      ok: true,
      message: 'voted for station successfully',
    });
  });
});

describe('facets', () => {
  it('lists tags ordered by stationcount with an encoded filter, cached', async () => {
    const seen = mock(
      (p) => p.startsWith('/json/tags/'),
      [{ name: 'rock en español', stationcount: 9 }],
      {
        times: 2,
      },
    );
    await client.listTags({ filter: 'Rock en Español', limit: 20 });
    await client.listTags({ filter: 'Rock en Español', limit: 20 });
    expect(seen).toHaveLength(1);
    const url = new URL(seen[0], HOST);
    expect(url.pathname).toBe('/json/tags/rock%20en%20espa%C3%B1ol');
    expect(url.searchParams.get('order')).toBe('stationcount');
    expect(url.searchParams.get('reverse')).toBe('true');
    expect(url.searchParams.get('hidebroken')).toBe('true');
    expect(url.searchParams.get('limit')).toBe('20');
  });

  it('lists countries, languages and codecs', async () => {
    mock(
      (p) => p.startsWith('/json/countries'),
      [{ name: 'France', iso_3166_1: 'FR', stationcount: 1 }],
    );
    mock(
      (p) => p.startsWith('/json/languages'),
      [{ name: 'french', iso_639: 'fr', stationcount: 1 }],
    );
    mock((p) => p.startsWith('/json/codecs'), [{ name: 'MP3', stationcount: 1 }]);
    expect(await client.listCountries()).toHaveLength(1);
    expect(await client.listLanguages()).toHaveLength(1);
    expect(await client.listCodecs()).toHaveLength(1);
  });

  it('filters countries locally (API path filter is broken), one request cached', async () => {
    const seen = mock(
      (p) => p.startsWith('/json/countries'),
      [
        { name: 'Spain', iso_3166_1: 'ES', stationcount: 1817 },
        { name: 'Argentina', iso_3166_1: 'AR', stationcount: 1346 },
        { name: 'Réunion', iso_3166_1: 'RE', stationcount: 20 },
      ],
      { times: 4 },
    );
    expect((await client.listCountries({ filter: 'ARGEN' })).map((c) => c.iso_3166_1)).toEqual([
      'AR',
    ]);
    expect((await client.listCountries({ filter: 'reunion' })).map((c) => c.iso_3166_1)).toEqual([
      'RE',
    ]);
    expect((await client.listCountries({ filter: 'es' })).map((c) => c.iso_3166_1)).toEqual(['ES']);
    expect(await client.listCountries({ limit: 2 })).toHaveLength(2);
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0], HOST).pathname).toBe('/json/countries');
  });
});

describe('stats', () => {
  it('returns the directory counts, cached', async () => {
    const seen = mock(
      (p) => p === '/json/stats',
      {
        supported_version: 1,
        status: 'OK',
        stations: 67095,
        stations_broken: 3191,
        tags: 12130,
        languages: 628,
        countries: 234,
      },
      { times: 2 },
    );
    const first = await client.getStats();
    await client.getStats();
    expect(first).toEqual({ stations: 67095, countries: 234, languages: 628, tags: 12130 });
    expect(seen).toHaveLength(1);
  });

  it('rejects a body without the counts (after trying every mirror)', async () => {
    mock((p) => p === '/json/stats', { status: 'OK' }, { times: 2 });
    await expect(client.getStats()).rejects.toMatchObject({ code: 'NO_SERVER_AVAILABLE' });
  });
});

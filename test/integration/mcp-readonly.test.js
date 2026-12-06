// @ts-check
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { fakeRadioClient, connectMcp, rawStation } from '../helpers/fakeClient.js';
import { RadioBrowserError } from '../../src/radio-browser/errors.js';

/** @type {any} */
let radio;
/** @type {Awaited<ReturnType<typeof connectMcp>>} */
let ctx;

beforeEach(async () => {
  radio = fakeRadioClient();
  ctx = await connectMcp(radio);
});
afterEach(async () => {
  await ctx.close();
});

describe('tool listing', () => {
  it('exposes the read-only tools with descriptions and schemas', async () => {
    const { tools } = await ctx.mcp.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'get_random_stations',
      'get_station',
      'list_codecs',
      'list_countries',
      'list_languages',
      'list_tags',
      'recommend_stations',
      'search_stations',
      'vote_station',
    ]);
    for (const t of tools) {
      expect(t.description?.length).toBeGreaterThan(40);
      expect(t.inputSchema.type).toBe('object');
      expect(t.annotations?.readOnlyHint).toBe(t.name !== 'vote_station');
    }
    const search = tools.find((t) => t.name === 'search_stations');
    expect(Object.keys(search?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['name', 'tags', 'countryCode', 'language', 'order', 'limit']),
    );
  });

  it('does not expose playback tools without a streaming stack', async () => {
    const { tools } = await ctx.mcp.listTools();
    expect(tools.map((t) => t.name)).not.toContain('play_station');
  });

  it('exposes the resources', async () => {
    const { resources } = await ctx.mcp.listResources();
    expect(resources.map((r) => r.uri).sort()).toEqual([
      'radio://countries',
      'radio://languages',
      'radio://tags/top',
    ]);
  });
});

describe('search_stations', () => {
  it('maps tool args to API params and returns compact DTOs', async () => {
    radio.searchStations.mockResolvedValue([rawStation({ name: 'FIP Jazz' })]);
    const { res, data } = await ctx.call('search_stations', {
      tags: [' Jazz ', 'jazz', 'Smooth Jazz'],
      countryCode: 'fr',
      language: 'French',
      minBitrate: 128,
    });
    expect(res.isError).toBeFalsy();
    expect(radio.searchStations).toHaveBeenCalledWith({
      name: undefined,
      tagList: ['jazz', 'smooth jazz'],
      countrycode: 'FR',
      language: 'french',
      codec: undefined,
      bitrateMin: 128,
      order: 'votes',
      reverse: true,
      limit: 10,
      offset: undefined,
    });
    expect(data.count).toBe(1);
    expect(data.stations[0]).toMatchObject({ name: 'FIP Jazz', countryCode: 'FR' });
    expect(data.stations[0]).not.toHaveProperty('url');
    expect(res.structuredContent).toEqual(data);
  });

  it('does not reverse name/random orders', async () => {
    await ctx.call('search_stations', { name: 'fip', order: 'name' });
    expect(radio.searchStations.mock.calls[0][0]).toMatchObject({ order: 'name', reverse: false });
  });

  it('rejects limits above 50 and bad country codes', async () => {
    const a = await ctx.call('search_stations', { limit: 51 });
    const b = await ctx.call('search_stations', { countryCode: 'FRA' });
    expect(a.res.isError).toBe(true);
    expect(b.res.isError).toBe(true);
    expect(radio.searchStations).not.toHaveBeenCalled();
  });

  it('dedupes stations sharing the same stream URL', async () => {
    const a = rawStation();
    radio.searchStations.mockResolvedValue([a, rawStation({ url_resolved: a.url_resolved })]);
    const { data } = await ctx.call('search_stations', { name: 'x' });
    expect(data.count).toBe(1);
  });

  it('turns API errors into isError results with a public code', async () => {
    radio.searchStations.mockRejectedValue(
      new RadioBrowserError('NO_SERVER_AVAILABLE', 'All radio-browser mirrors failed'),
    );
    const { res, data } = await ctx.call('search_stations', { name: 'x' });
    expect(res.isError).toBe(true);
    expect(data.error).toEqual({
      code: 'NO_SERVER_AVAILABLE',
      message: 'All radio-browser mirrors failed',
    });
  });

  it('hides internal error details', async () => {
    radio.searchStations.mockRejectedValue(new Error('secret internal path /etc/x'));
    const { data } = await ctx.call('search_stations', { name: 'x' });
    expect(data.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(data)).not.toMatch(/secret/);
  });
});

describe('get_random_stations', () => {
  it('returns N distinct, working stations', async () => {
    const dup = rawStation();
    radio.searchStations.mockResolvedValue([
      rawStation({ lastcheckok: 0 }),
      dup,
      { ...dup },
      rawStation(),
      rawStation(),
      rawStation(),
    ]);
    const { data } = await ctx.call('get_random_stations', { count: 3, tags: ['Rock'] });
    expect(radio.searchStations.mock.calls[0][0]).toMatchObject({
      order: 'random',
      tagList: ['rock'],
      limit: 11,
    });
    expect(data.count).toBe(3);
    expect(new Set(data.stations.map((/** @type {any} */ s) => s.id)).size).toBe(3);
  });

  it('defaults to 5 stations', async () => {
    radio.searchStations.mockResolvedValue(Array.from({ length: 20 }, () => rawStation()));
    const { data } = await ctx.call('get_random_stations');
    expect(data.count).toBe(5);
  });
});

describe('get_station', () => {
  const id = '96202f73-0601-11e8-ae97-52543be04c81';

  it('returns details with health info', async () => {
    radio.getStation.mockResolvedValue(
      rawStation({ stationuuid: id, state: 'Paris', lastcheckok: 0, clicktrend: -2 }),
    );
    const { data } = await ctx.call('get_station', { id });
    expect(data.station).toMatchObject({ id, state: 'Paris', lastCheckOk: false, clickTrend: -2 });
  });

  it('returns NOT_FOUND for an unknown station', async () => {
    const { res, data } = await ctx.call('get_station', { id });
    expect(res.isError).toBe(true);
    expect(data.error.code).toBe('NOT_FOUND');
  });

  it('rejects non-UUID ids at the schema level', async () => {
    const { res } = await ctx.call('get_station', { id: 'not-a-uuid' });
    expect(res.isError).toBe(true);
    expect(radio.getStation).not.toHaveBeenCalled();
  });
});

describe('facet tools', () => {
  it('list_tags passes filter/limit and returns compact items', async () => {
    radio.listTags.mockResolvedValue([
      { name: 'rock en español', stationcount: 42 },
      { name: '', stationcount: 1 },
    ]);
    const { data } = await ctx.call('list_tags', { filter: 'rock en', limit: 5 });
    expect(radio.listTags).toHaveBeenCalledWith({ filter: 'rock en', limit: 5 });
    expect(data).toEqual({ count: 1, tags: [{ name: 'rock en español', stations: 42 }] });
  });

  it('list_countries returns ISO codes', async () => {
    radio.listCountries.mockResolvedValue([
      { name: 'Argentina', iso_3166_1: 'AR', stationcount: 900 },
    ]);
    const { data } = await ctx.call('list_countries', { filter: 'argen' });
    expect(data.countries).toEqual([{ name: 'Argentina', code: 'AR', stations: 900 }]);
  });

  it('list_languages and list_codecs work', async () => {
    radio.listLanguages.mockResolvedValue([{ name: 'spanish', iso_639: 'es', stationcount: 3 }]);
    radio.listCodecs.mockResolvedValue([{ name: 'MP3', stationcount: 3 }]);
    expect((await ctx.call('list_languages')).data.languages[0]).toEqual({
      name: 'spanish',
      code: 'es',
      stations: 3,
    });
    expect((await ctx.call('list_codecs')).data.codecs[0]).toEqual({ name: 'MP3', stations: 3 });
  });
});

describe('resources', () => {
  it('radio://countries drops entries without code or stations', async () => {
    radio.listCountries.mockResolvedValue([
      { name: 'Argentina', iso_3166_1: 'AR', stationcount: 900 },
      { name: 'Nowhere', iso_3166_1: '', stationcount: 3 },
      { name: 'Empty', iso_3166_1: 'XX', stationcount: 0 },
    ]);
    const res = await ctx.mcp.readResource({ uri: 'radio://countries' });
    const content = /** @type {any} */ (res.contents[0]);
    expect(JSON.parse(content.text)).toEqual([{ name: 'Argentina', code: 'AR', stations: 900 }]);
    expect(content.mimeType).toBe('application/json');
  });

  it('radio://tags/top requests the top 100', async () => {
    await ctx.mcp.readResource({ uri: 'radio://tags/top' });
    expect(radio.listTags).toHaveBeenCalledWith({ limit: 100 });
  });
});

describe('recommend_stations', () => {
  it('asks the agent to translate artists into hints', async () => {
    const { tools } = await ctx.mcp.listTools();
    const tool = tools.find((t) => t.name === 'recommend_stations');
    expect(tool?.description).toMatch(/artist/i);
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['prompt', 'hints', 'limit']),
    );
  });

  it('returns stations with matchReason and confidence over MCP', async () => {
    radio.listTags.mockImplementation(async (/** @type {any} */ { filter }) => [
      { name: filter, stationcount: 100 },
    ]);
    radio.searchStations.mockResolvedValue([
      rawStation({
        name: 'Rock AR',
        tags: 'rock argentino,80s',
        countrycode: 'AR',
        language: 'spanish',
      }),
    ]);
    const { res, data } = await ctx.call('recommend_stations', {
      prompt: 'quiero rock argentino de los 80',
    });
    expect(res.isError).toBeFalsy();
    expect(data.stations.length).toBeLessThanOrEqual(5);
    expect(data.stations[0]).toMatchObject({ name: 'Rock AR' });
    expect(data.stations[0].matchReason).toMatch(/country:AR/);
    expect(typeof data.stations[0].confidence).toBe('number');
  });
});

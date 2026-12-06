// @ts-check
import { describe, it, expect, beforeEach } from 'vitest';
import { recommend, validateTags } from '../../src/intent/recommend.js';
import { fakeRadioClient, rawStation } from '../helpers/fakeClient.js';
import { RadioBrowserError } from '../../src/radio-browser/errors.js';

/** @type {any} */
let client;

/** Tags known to the fake API with their station counts. */
const KNOWN_TAGS = /** @type {Record<string, number>} */ ({
  rock: 5000,
  'rock en español': 42,
  'rock argentino': 30,
  'rock nacional': 25,
  '80s': 900,
  jazz: 3000,
  'smooth jazz': 200,
  chillout: 800,
  ambient: 700,
  lounge: 300,
  rare: 1,
});

beforeEach(() => {
  client = fakeRadioClient();
  client.listTags.mockImplementation(async ({ filter }) =>
    Object.entries(KNOWN_TAGS)
      .filter(([name]) => name.includes(filter))
      .map(([name, stationcount]) => ({ name, stationcount })),
  );
});

describe('validateTags', () => {
  it('drops unknown and rare tags, keeps order', async () => {
    expect(await validateTags(client, ['jazz', 'nonexistent', 'rare', 'smooth jazz'])).toEqual([
      'jazz',
      'smooth jazz',
    ]);
  });

  it('fails open when the lookup errors', async () => {
    client.listTags.mockRejectedValue(new Error('down'));
    expect(await validateTags(client, ['jazz'])).toEqual(['jazz']);
  });
});

describe('recommend', () => {
  it('rock argentino de los 80: ranks AR rock stations first with reasons', async () => {
    const ar80 = rawStation({
      name: 'Rock 80 AR',
      tags: 'rock argentino,rock nacional,80s',
      countrycode: 'AR',
      language: 'spanish',
    });
    const arRock = rawStation({
      name: 'Rock AR',
      tags: 'rock argentino',
      countrycode: 'AR',
      language: 'spanish',
    });
    const usRock = rawStation({
      name: 'US Rock',
      tags: 'rock',
      countrycode: 'US',
      language: 'english',
    });
    client.searchStations.mockImplementation(async (/** @type {any} */ p) =>
      p.countrycode === 'AR' ? [arRock, ar80] : [usRock],
    );

    const res = await recommend({ client }, { prompt: 'quiero rock argentino de los 80' });
    expect(res.mode).toBe('inferred');
    expect(res.criteria).toMatchObject({ countryCodes: ['AR'], decade: '80s' });
    expect(res.stations.length).toBeLessThanOrEqual(5);
    expect(res.stations[0].name).toBe('Rock 80 AR');
    expect(res.stations[0].matchReason).toMatch(/tag:rock argentino.*country:AR/);
    expect(res.stations[0].confidence).toBeGreaterThan(0.8);
    expect(res.confidence).toBe(res.stations[0].confidence);
    expect(res.relaxed).toBe(false);
    // Queries used hidebroken and tagList.
    for (const [p] of client.searchStations.mock.calls) expect(p.hidebroken).toBe(true);
  });

  it('drops tags that do not exist before searching', async () => {
    client.searchStations.mockResolvedValue([rawStation({ tags: 'jazz' })]);
    const res = await recommend(
      { client },
      { prompt: 'jazz', hints: { genres: ['jazz', 'made-up-genre'] } },
    );
    expect(res.criteria.tags).not.toContain('made-up-genre');
    for (const [p] of client.searchStations.mock.calls) {
      expect(p.tagList ?? []).not.toContain('made-up-genre');
    }
  });

  it('random mode returns healthy stations with confidence 0', async () => {
    client.searchStations.mockResolvedValue([
      rawStation({ lastcheckok: 0 }),
      rawStation(),
      rawStation(),
    ]);
    const res = await recommend({ client }, { prompt: 'sorpréndeme', limit: 5 });
    expect(res.mode).toBe('random');
    expect(client.searchStations.mock.calls[0][0].order).toBe('random');
    expect(res.stations).toHaveLength(2);
    expect(res.stations.every((s) => s.matchReason === 'random' && s.confidence === 0)).toBe(true);
  });

  it('relaxes criteria when nothing matches, with lower confidence', async () => {
    const fallback = rawStation({ tags: 'smooth jazz', countrycode: 'FR', language: 'french' });
    client.searchStations.mockImplementation(async (/** @type {any} */ p) =>
      p.order === 'clickcount' && p.tagList?.[0] === 'smooth jazz' ? [fallback] : [],
    );
    const res = await recommend({ client }, { prompt: 'jazz francés tranquilo' });
    expect(res.relaxed).toBe(true);
    expect(res.stations[0].id).toBe(fallback.stationuuid);
    expect(res.stations[0].confidence).toBeLessThanOrEqual(0.5);
  });

  it('uses topclick as the very last resort', async () => {
    client.listTags.mockResolvedValue([]); // every tag invalid
    client.topStations.mockResolvedValue([rawStation({ name: 'Top' })]);
    const res = await recommend({ client }, { prompt: 'jazz' });
    expect(client.topStations).toHaveBeenCalledWith('topclick', expect.any(Number));
    expect(res.stations[0].name).toBe('Top');
  });

  it('tolerates some queries failing', async () => {
    let n = 0;
    client.searchStations.mockImplementation(async () => {
      n += 1;
      if (n === 1) throw new RadioBrowserError('UPSTREAM_TIMEOUT', 't', { retryable: true });
      return [rawStation({ tags: 'jazz' })];
    });
    const res = await recommend({ client }, { prompt: 'jazz francés' });
    expect(res.stations.length).toBeGreaterThan(0);
  });

  it('propagates the error when every query fails', async () => {
    client.searchStations.mockRejectedValue(new RadioBrowserError('NO_SERVER_AVAILABLE', 'down'));
    await expect(recommend({ client }, { prompt: 'jazz' })).rejects.toMatchObject({
      code: 'NO_SERVER_AVAILABLE',
    });
  });
});

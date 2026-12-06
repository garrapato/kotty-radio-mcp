// @ts-check
import { describe, it, expect } from 'vitest';
import {
  rankStations,
  scoreStation,
  buildQueries,
  buildRelaxedQueries,
} from '../../src/intent/rank.js';
import { rawStation } from '../helpers/fakeClient.js';

/** @type {import('../../src/intent/parsePrompt.js').Criteria} */
const criteria = {
  mode: 'inferred',
  randomRequested: false,
  tags: ['jazz', 'smooth jazz'],
  softTags: [],
  genres: ['jazz'],
  moods: [],
  countryCodes: ['FR'],
  languages: ['french'],
  artists: [],
  ambiguous: [],
};

describe('scoreStation', () => {
  it('applies the weights (§6.3, country raised to 8)', () => {
    const s = rawStation({
      tags: 'jazz,smooth jazz',
      countrycode: 'FR',
      language: 'french',
      bitrate: 128,
      url_resolved: 'https://x/y',
      clickcount: 0,
      votes: 0,
      lastcheckok: 1,
    });
    // 6 (primary) + 3 (second) + 8 country + 2 language + 1 bitrate + 1 https
    expect(scoreStation(s, criteria).score).toBe(21);
    expect(scoreStation(s, criteria).matchReason).toBe(
      'tag:jazz + tag:smooth jazz + country:FR + language:french',
    );
    expect(scoreStation(s, criteria).confidence).toBe(1);
  });

  it('a requested country beats a popular foreign station with more genre tags', () => {
    const c = {
      ...criteria,
      tags: ['rock nacional', 'rock en espanol'],
      countryCodes: ['AR'],
      languages: ['spanish'],
    };
    const foreignHit = rawStation({
      tags: 'rock nacional,rock en espanol',
      countrycode: 'MX',
      language: 'spanish',
      bitrate: 128,
      url_resolved: 'https://x/mx',
      clickcount: 5000,
      votes: 5000,
      lastcheckok: 1,
    });
    const local = rawStation({
      tags: 'rock nacional',
      countrycode: 'AR',
      language: 'spanish',
      bitrate: 64,
      url_resolved: 'http://x/ar',
      clickcount: 3,
      votes: 1,
      lastcheckok: 1,
    });
    expect(scoreStation(local, c).score).toBeGreaterThan(scoreStation(foreignHit, c).score);
    // ...but a local station with none of the genre tags does not beat a genre match.
    const localOffGenre = rawStation({
      tags: 'news,talk',
      countrycode: 'AR',
      language: 'spanish',
      clickcount: 5000,
      votes: 5000,
      lastcheckok: 1,
    });
    expect(scoreStation(foreignHit, c).score).toBeGreaterThan(scoreStation(localOffGenre, c).score);
  });

  it('gives mood-derived soft tags only +1 and no confidence', () => {
    const c = { ...criteria, tags: ['jazz'], softTags: ['chillout', 'ambient', 'lounge'] };
    const spammy = rawStation({
      tags: 'jazz,chillout,ambient,lounge',
      countrycode: 'DE',
      language: 'german',
    });
    const fitting = rawStation({ tags: 'jazz', countrycode: 'FR', language: 'french' });
    const a = scoreStation(spammy, c);
    const b = scoreStation(fitting, c);
    expect(b.score).toBeGreaterThan(a.score);
    expect(a.matchReason).toBe('tag:jazz + mood:chillout + mood:ambient + mood:lounge');
  });

  it('caps popularity at 3', () => {
    const base = {
      tags: '',
      countrycode: 'XX',
      language: '',
      bitrate: 64,
      url_resolved: 'http://x',
    };
    const s = rawStation({ ...base, clickcount: 1e6, votes: 1e6 });
    expect(scoreStation(s, criteria).score).toBe(3);
  });

  it('penalises lastcheckok=0 and halves its confidence', () => {
    const ok = scoreStation(rawStation({ tags: 'jazz', lastcheckok: 1 }), criteria);
    const broken = scoreStation(rawStation({ tags: 'jazz', lastcheckok: 0 }), criteria);
    expect(ok.score - broken.score).toBe(5);
    expect(broken.confidence).toBeCloseTo(ok.confidence / 2, 1);
  });
});

describe('rankStations', () => {
  it('orders by score, deterministically and stably', () => {
    const a = rawStation({ name: 'A', tags: 'jazz', votes: 10 });
    const b = rawStation({ name: 'B', tags: 'jazz,smooth jazz', votes: 10 });
    const c = rawStation({ name: 'C', tags: 'rock', countrycode: 'US', language: 'english' });
    const r1 = rankStations([a, b, c], criteria, { limit: 10 }).map((x) => x.station.name);
    const r2 = rankStations([c, b, a], criteria, { limit: 10 }).map((x) => x.station.name);
    expect(r1).toEqual(['B', 'A', 'C']);
    expect(r2).toEqual(r1);
  });

  it('breaks score ties by votes, then name', () => {
    const z = rawStation({ name: 'Z', votes: 5, clickcount: 0 });
    const y = rawStation({ name: 'Y', votes: 5, clickcount: 0 });
    const out = rankStations([z, y], criteria, { limit: 10 }).map((x) => x.station.name);
    expect(out).toEqual(['Y', 'Z']);
  });

  it('dedupes by uuid and resolved URL, keeping the best copy', () => {
    const good = rawStation({ tags: 'jazz,smooth jazz' });
    const worse = rawStation({ tags: '', url_resolved: good.url_resolved });
    const out = rankStations([worse, good, { ...good }], criteria, { limit: 10 });
    expect(out).toHaveLength(1);
    expect(out[0].station).toBe(good);
  });

  it('puts lastcheckok=0 below equivalent healthy stations', () => {
    const broken = rawStation({
      name: 'Broken',
      tags: 'jazz,smooth jazz',
      lastcheckok: 0,
      votes: 9999,
    });
    const healthy = rawStation({ name: 'Healthy', tags: 'jazz,smooth jazz', votes: 1 });
    expect(rankStations([broken, healthy], criteria, { limit: 2 })[0].station.name).toBe('Healthy');
  });

  it('keeps at most 2 stations with the same normalised name', () => {
    const list = [1, 2, 3].map(() => rawStation({ name: 'Jazz Radio!' }));
    list.push(rawStation({ name: 'JAZZ RADIO' }), rawStation({ name: 'Other' }));
    const names = rankStations(list, criteria, { limit: 10 }).map((x) => x.station.name);
    expect(names.filter((n) => /jazz radio/i.test(n))).toHaveLength(2);
    expect(names).toContain('Other');
  });

  it('drops browser-unplayable codecs and HLS when browser=true', () => {
    const mp3 = rawStation({ codec: 'MP3' });
    const hls = rawStation({ codec: 'AAC', hls: 1 });
    const wma = rawStation({ codec: 'WMA' });
    expect(rankStations([mp3, hls, wma], criteria, { limit: 10, browser: true })).toHaveLength(1);
    expect(rankStations([mp3, hls, wma], criteria, { limit: 10 })).toHaveLength(3);
  });

  it('respects the limit', () => {
    const list = Array.from({ length: 10 }, () => rawStation());
    expect(rankStations(list, criteria, { limit: 3 })).toHaveLength(3);
  });
});

describe('buildQueries', () => {
  it('produces Q1..Q4 with decreasing specificity', () => {
    const q = buildQueries(criteria, 20);
    expect(q.map((x) => x.id)).toEqual(['Q1', 'Q2', 'Q3', 'Q4']);
    expect(q[0].params).toMatchObject({
      tagList: ['jazz', 'smooth jazz'],
      countrycode: 'FR',
      language: 'french',
      hidebroken: true,
    });
    expect(q[1].params).toMatchObject({ tagList: ['jazz'], countrycode: 'FR' });
    expect(q[1].params.language).toBeUndefined();
    expect(q[2].params).toMatchObject({ tagList: ['jazz'], language: 'french' });
    expect(q[3].params).toMatchObject({ tagList: ['jazz'], order: 'clickcount', reverse: true });
  });

  it('pairs the primary tag with the decade in Q1', () => {
    const q = buildQueries({ ...criteria, tags: ['rock', 'hard rock', '80s'], decade: '80s' }, 20);
    expect(q[0].params.tagList).toEqual(['rock', '80s']);
  });

  it('skips country/language queries that are not needed', () => {
    const q = buildQueries({ ...criteria, countryCodes: [], languages: [], tags: ['jazz'] }, 20);
    expect(q.map((x) => x.id)).toEqual(['Q1', 'Q4']);
  });

  it('handles criteria without tags', () => {
    const q = buildQueries({ ...criteria, tags: [] }, 20);
    expect(q[0].params).toMatchObject({ countrycode: 'FR', language: 'french' });
    expect(q.every((x) => !x.params.tagList)).toBe(true);
  });

  it('relaxed plan falls back to other tags and country/language', () => {
    const ids = buildRelaxedQueries(criteria, 20).map((x) => x.id);
    expect(ids).toEqual(['R-tag:smooth jazz', 'R-country', 'R-language']);
  });
});

// @ts-check
import { describe, it, expect } from 'vitest';
import {
  toStationDto,
  splitCsv,
  toCountryDto,
  toLanguageDto,
  toTagDto,
  MAX_TAGS,
} from '../../src/radio-browser/normalize.js';

const raw = {
  stationuuid: '96202f73-0601-11e8-ae97-52543be04c81',
  name: '  FIP Jazz ',
  url: 'http://example.com/stream',
  url_resolved: 'https://example.com/stream.mp3',
  homepage: 'https://www.fip.fr/',
  favicon: '',
  tags: 'Jazz, smooth jazz,jazz,,bebop,swing,cool jazz,fusion,latin jazz',
  country: 'France',
  countrycode: 'fr',
  state: '',
  language: 'french,English',
  codec: 'MP3',
  bitrate: 128,
  hls: 0,
  lastcheckok: 1,
  votes: 1234,
  clickcount: 567,
  clicktrend: 3,
};

describe('splitCsv', () => {
  it('trims, lowercases, dedupes and drops empties', () => {
    expect(splitCsv(' Rock, rock ,,Pop ')).toEqual(['rock', 'pop']);
    expect(splitCsv('')).toEqual([]);
    expect(splitCsv(undefined)).toEqual([]);
  });
});

describe('toStationDto', () => {
  it('produces the compact DTO', () => {
    expect(toStationDto(raw)).toEqual({
      id: raw.stationuuid,
      name: 'FIP Jazz',
      tags: ['jazz', 'smooth jazz', 'bebop', 'swing', 'cool jazz', 'fusion'],
      country: 'France',
      countryCode: 'FR',
      language: ['french', 'english'],
      codec: 'MP3',
      bitrate: 128,
      hls: false,
      popularity: { votes: 1234, clicks: 567 },
      homepage: 'https://www.fip.fr/',
    });
  });

  it('truncates absurdly long names', () => {
    const dto = toStationDto({ ...raw, name: `#CLUB  ${'HOUSE - '.repeat(50)}` });
    expect(dto.name.length).toBeLessThanOrEqual(80);
    expect(dto.name.endsWith('…')).toBe(true);
    expect(dto.name).not.toMatch(/\s{2}/);
  });

  it(`caps tags at ${MAX_TAGS}`, () => {
    expect(toStationDto(raw).tags).toHaveLength(MAX_TAGS);
  });

  it('omits empty optional fields and never leaks raw URLs', () => {
    const dto = toStationDto({ stationuuid: 'x', name: 'n' });
    expect(dto).toEqual({
      id: 'x',
      name: 'n',
      tags: [],
      language: [],
      bitrate: 0,
      hls: false,
      popularity: { votes: 0, clicks: 0 },
    });
    expect(Object.keys(toStationDto(raw))).not.toContain('url');
  });

  it('maps hls=1 and adds matchReason when given', () => {
    const dto = toStationDto({ ...raw, hls: 1 }, { matchReason: 'tag:jazz + country:FR' });
    expect(dto.hls).toBe(true);
    expect(dto.matchReason).toBe('tag:jazz + country:FR');
  });

  it('sanitizes non-numeric counters', () => {
    const dto = toStationDto({ ...raw, bitrate: /** @type {any} */ ('abc'), votes: -3 });
    expect(dto.bitrate).toBe(0);
    expect(dto.popularity.votes).toBe(0);
  });
});

describe('facet DTOs', () => {
  it('maps tags, countries and languages', () => {
    expect(toTagDto({ name: 'jazz', stationcount: 10 })).toEqual({ name: 'jazz', stations: 10 });
    expect(toCountryDto({ name: 'France', iso_3166_1: 'fr', stationcount: 5 })).toEqual({
      name: 'France',
      code: 'FR',
      stations: 5,
    });
    expect(toLanguageDto({ name: 'french', iso_639: 'fr', stationcount: 3 })).toEqual({
      name: 'french',
      code: 'fr',
      stations: 3,
    });
    expect(toLanguageDto({ name: 'klingon', iso_639: null, stationcount: 1 })).toEqual({
      name: 'klingon',
      stations: 1,
    });
  });
});

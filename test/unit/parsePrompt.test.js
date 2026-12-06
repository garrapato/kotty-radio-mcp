// @ts-check
import { describe, it, expect } from 'vitest';
import { parsePrompt, mergeHints, normalizeDecade } from '../../src/intent/parsePrompt.js';
import { normalizeText, findPhrases } from '../../src/intent/text.js';

/**
 * @typedef {{
 *   prompt: string,
 *   mode?: 'random' | 'inferred',
 *   tags?: string[],          // must all be present
 *   primary?: string,         // tags[0]
 *   notTags?: string[],
 *   countries?: string[],     // exact
 *   languages?: string[],     // exact
 *   decade?: string | null,
 *   artists?: string[],
 *   moods?: string[],
 * }} Case
 */

/** @type {Case[]} */
const CASES = [
  // --- Required by CLAUDE.md §12 ---
  {
    prompt: 'pon jazz francés tranquilo',
    mode: 'inferred',
    primary: 'jazz',
    tags: ['jazz', 'smooth jazz', 'chillout'],
    countries: ['FR'],
    languages: ['french'],
    moods: ['relaxing'],
  },
  {
    prompt: 'algo como Soda Stereo',
    mode: 'inferred',
    primary: 'rock en español',
    tags: ['rock en español', 'rock', '80s'],
    countries: ['AR'],
    languages: ['spanish'],
    decade: '80s',
    artists: ['Soda Stereo'],
  },
  { prompt: 'sorpréndeme', mode: 'random', tags: [], countries: [], languages: [] },
  {
    prompt: 'música para estudiar',
    mode: 'inferred',
    primary: 'lofi',
    tags: ['lofi', 'ambient'],
    moods: ['study'],
  },
  {
    prompt: 'cumbia mexicana',
    mode: 'inferred',
    primary: 'cumbia',
    tags: ['cumbia'],
    countries: ['MX'],
    languages: [],
  },
  // --- Spanish ---
  {
    prompt: 'quiero rock argentino de los 80',
    primary: 'rock argentino',
    tags: ['rock argentino', 'rock nacional', '80s'],
    countries: ['AR'],
    decade: '80s',
  },
  { prompt: 'pon música', mode: 'random', tags: [] },
  {
    prompt: 'Pon música clásica',
    primary: 'classical',
    tags: ['classical'],
    countries: [],
    languages: [],
  },
  { prompt: 'algo de lo-fi para concentrarme', primary: 'lofi', moods: ['study'] },
  {
    prompt: 'música electrónica para correr',
    primary: 'electronic',
    tags: ['electronic', 'house', 'techno', 'dance', 'edm'],
    moods: ['workout'],
  },
  {
    prompt: 'rock en español',
    primary: 'rock en español',
    tags: ['rock en español', 'rock'],
    languages: ['spanish'],
    countries: [],
  },
  {
    prompt: 'música en inglés de los noventa',
    tags: ['90s'],
    languages: ['english'],
    countries: [],
    decade: '90s',
  },
  {
    prompt: 'radio española de noticias',
    primary: 'news',
    countries: ['ES'],
    languages: ['spanish'],
  },
  {
    prompt: 'baladas románticas ochenteras',
    tags: ['romantic', '80s'],
    decade: '80s',
    moods: ['romantic'],
  },
  {
    prompt: 'salsa cubana para bailar',
    primary: 'salsa',
    tags: ['salsa', 'dance'],
    countries: ['CU'],
    moods: ['party'],
  },
  { prompt: 'reggaetón para la fiesta', primary: 'reggaeton', moods: ['party'] },
  { prompt: 'tango argentino', primary: 'tango', countries: ['AR'] },
  { prompt: 'rancheras mexicanas', primary: 'regional mexicano', countries: ['MX'] },
  {
    prompt: 'algo tranquilo para dormir',
    tags: ['ambient', 'chillout'],
    moods: ['relaxing', 'sleep'],
  },
  {
    prompt: 'rock clásico de los 70',
    primary: 'classic rock',
    notTags: ['classical'],
    decade: '70s',
  },
  { prompt: 'heavy metal alemán', primary: 'metal', countries: ['DE'], languages: ['german'] },
  { prompt: 'bossa nova brasileña', primary: 'bossa nova', countries: ['BR'] },
  { prompt: 'lo que sea, me da igual', mode: 'random' },
  { prompt: 'sorpréndeme con algo de jazz', mode: 'random', primary: 'jazz' },
  { prompt: 'Una emisora de Colombia', mode: 'inferred', tags: [], countries: ['CO'] },
  { prompt: 'música en castellano', languages: ['spanish'], countries: [] },
  // --- English ---
  { prompt: 'play some smooth jazz', primary: 'smooth jazz', tags: ['smooth jazz', 'jazz'] },
  { prompt: 'surprise me', mode: 'random' },
  {
    prompt: 'something like Nirvana',
    primary: 'grunge',
    countries: ['US'],
    languages: ['english'],
    decade: '90s',
    artists: ['Nirvana'],
  },
  { prompt: 'chill lofi beats to study to', primary: 'lofi', moods: ['relaxing', 'study'] },
  { prompt: '80s hits', tags: ['hits', '80s'], decade: '80s' },
  { prompt: 'French music', countries: ['FR'], languages: ['french'] },
  { prompt: 'Brazilian samba', primary: 'samba', countries: ['BR'] },
  { prompt: 'gym workout music', tags: ['dance', 'edm'], moods: ['workout'] },
  { prompt: 'soft rock from the 70s', primary: 'soft rock', moods: [], decade: '70s' },
  { prompt: 'k-pop', primary: 'k-pop', tags: ['k-pop'] },
  { prompt: 'R&B and soul', tags: ['rnb', 'soul'] },
  { prompt: 'songs in spanish', languages: ['spanish'], countries: [] },
];

describe('parsePrompt', () => {
  it(`covers at least 25 cases`, () => {
    expect(CASES.length).toBeGreaterThanOrEqual(25);
  });

  it.each(CASES)('$prompt', (tc) => {
    const r = parsePrompt(tc.prompt);
    if (tc.mode) expect(r.mode).toBe(tc.mode);
    if (tc.primary) expect(r.tags[0]).toBe(tc.primary);
    // `tags` in the table means "anywhere in the criteria" (main or mood tags).
    const all = [...r.tags, ...r.softTags];
    if (tc.tags) {
      if (tc.tags.length === 0) expect(all).toEqual([]);
      for (const t of tc.tags) expect(all).toContain(t);
    }
    for (const t of tc.notTags ?? []) expect(all).not.toContain(t);
    if (tc.countries) expect(r.countryCodes).toEqual(tc.countries);
    if (tc.languages) expect(r.languages).toEqual(tc.languages);
    if (tc.decade !== undefined) expect(r.decade).toBe(tc.decade ?? undefined);
    if (tc.artists) expect(r.artists).toEqual(tc.artists);
    if (tc.moods) expect(r.moods).toEqual(tc.moods);
  });

  it('demotes mood tags to softTags when a genre is present', () => {
    const r = parsePrompt('pon jazz francés tranquilo');
    expect(r.tags).toEqual(['jazz', 'smooth jazz']);
    expect(r.softTags).toEqual(['chillout', 'ambient', 'lounge']);
  });

  it('keeps mood tags as main tags when there is no genre', () => {
    const r = parsePrompt('baladas románticas ochenteras');
    expect(r.tags[0]).toBe('romantic');
    expect(r.tags).toContain('80s');
    expect(r.softTags).toEqual([]);
  });

  it('flags demonym/language ambiguity', () => {
    expect(parsePrompt('música francesa').ambiguous).toEqual([
      { countryCode: 'FR', language: 'french' },
    ]);
    expect(parsePrompt('música en francés').ambiguous).toEqual([]);
    expect(parsePrompt('cumbia mexicana').ambiguous).toEqual([]);
  });

  it('respects word boundaries', () => {
    expect(parsePrompt('rapido popular').tags).toEqual([]);
    expect(parsePrompt('dubstep').tags).not.toContain('reggae');
  });

  it('never throws on odd input', () => {
    for (const p of ['', '   ', '!!!', '🎵🎶', 'a'.repeat(500)]) {
      expect(() => parsePrompt(p)).not.toThrow();
    }
  });
});

describe('normalizeDecade', () => {
  it.each([
    ['80s', '80s'],
    ['80', '80s'],
    ["80's", '80s'],
    ['1980s', '80s'],
    ['ochenta', '80s'],
    ['ochenteros', '80s'],
    ['eighties', '80s'],
    ['2000', '2000s'],
    ['00s', '2000s'],
    ['2010s', '2010s'],
    ['nope', undefined],
  ])('%s -> %s', (input, out) => {
    expect(normalizeDecade(input)).toBe(out);
  });
});

describe('mergeHints', () => {
  it('puts agent hints first and keeps parsed extras', () => {
    const r = mergeHints(parsePrompt('algo tranquilo'), {
      genres: ['Jazz'],
      countryCodes: ['fr'],
      languages: ['French'],
    });
    expect(r.mode).toBe('inferred');
    expect(r.tags[0]).toBe('jazz');
    expect(r.tags).toContain('smooth jazz'); // relaxing + jazz refinement
    expect(r.countryCodes).toEqual(['FR']);
    expect(r.languages).toEqual(['french']);
  });

  it('turns an unknown artist + structured hints into criteria', () => {
    const r = mergeHints(parsePrompt('algo como Los Prisioneros'), {
      genres: ['rock en español', 'new wave'],
      countryCodes: ['CL'],
      languages: ['es'],
      decade: '1980s',
      artist: 'Los Prisioneros',
    });
    expect(r.tags.slice(0, 3)).toEqual(['rock en español', 'rock', 'new wave']);
    expect(r.countryCodes).toEqual(['CL']);
    expect(r.languages).toEqual(['spanish']);
    expect(r.decade).toBe('80s');
  });

  it('uses the artist dictionary for hint.artist', () => {
    const r = mergeHints(parsePrompt('ponme algo'), { artist: 'Bob Marley' });
    expect(r.tags[0]).toBe('reggae');
    expect(r.countryCodes).toEqual(['JM']);
    expect(r.decade).toBe('70s');
  });

  it('accepts country names in countryCodes hints', () => {
    expect(mergeHints(parsePrompt('x'), { countryCodes: ['Argentina'] }).countryCodes).toEqual([
      'AR',
    ]);
  });

  it('stays random when explicitly requested', () => {
    expect(mergeHints(parsePrompt('sorpréndeme'), { genres: ['rock'] }).mode).toBe('random');
  });

  it('returns parsed unchanged without hints', () => {
    const p = parsePrompt('jazz');
    expect(mergeHints(p, undefined)).toBe(p);
  });
});

describe('text helpers', () => {
  it('normalizeText strips accents and punctuation', () => {
    expect(normalizeText("¡Rock en Español de los 80's!")).toBe('rock en espanol de los 80s');
    expect(normalizeText('Lo-Fi / AC/DC')).toBe('lo fi ac dc');
  });

  it('findPhrases prefers the longest match', () => {
    const { matches } = findPhrases(
      'rock en espanol y rock',
      [{ k: ['rock'] }, { k: ['rock en espanol'] }],
      (e) => e.k,
    );
    expect(matches.map((m) => m.key)).toEqual(['rock en espanol', 'rock']);
  });
});

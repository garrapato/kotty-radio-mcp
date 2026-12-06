// @ts-check
import { normalizeText, findPhrases, pushUnique } from './text.js';
import { GENRES, lookupGenre } from './dictionaries/genres.js';
import { MOODS, lookupMood } from './dictionaries/moods.js';
import { COUNTRIES, lookupCountry } from './dictionaries/countries.js';
import { LANGUAGES, lookupLanguage } from './dictionaries/languages.js';
import { ARTISTS, lookupArtist } from './dictionaries/artists.js';

/**
 * Structured criteria extracted from a free-text prompt.
 *
 * @typedef {object} Criteria
 * @property {'random' | 'inferred'} mode
 * @property {boolean} randomRequested  The user explicitly asked for something random.
 * @property {string[]} tags            radio-browser tags, most important first.
 * @property {string[]} softTags        Mood-derived tags when a genre is present: weak signal.
 * @property {string[]} genres          Matched genre ids.
 * @property {string[]} moods           Matched mood ids.
 * @property {string[]} countryCodes    ISO 3166-1 alpha-2.
 * @property {string[]} languages       radio-browser language names.
 * @property {string} [decade]          '50s' … '90s', '2000s', '2010s', '2020s'.
 * @property {string[]} artists         Canonical names of recognised artists.
 * @property {{ countryCode: string, language: string }[]} ambiguous
 *   Demonym/language ambiguities ("música francesa"): search both ways.
 */

const RANDOM_PHRASES = [
  'sorprendeme',
  'sorprendenos',
  'sorprendme',
  'surprise me',
  'lo que sea',
  'cualquier cosa',
  'cualquiera',
  'aleatorio',
  'aleatoria',
  'al azar',
  'random',
  'anything',
  'whatever',
  'shuffle',
  'me da igual',
  'da igual',
  'lo que quieras',
  'lo que tu quieras',
  'you choose',
  'tu eliges',
  'elige tu',
  'dealers choice',
].map(normalizeText);

const DECADE_WORDS = /** @type {Record<string, string>} */ ({
  cincuenta: '50s',
  sesenta: '60s',
  setenta: '70s',
  ochenta: '80s',
  noventa: '90s',
  cincuenter: '50s',
  sesenter: '60s',
  setenter: '70s',
  ochenter: '80s',
  noventer: '90s',
  fifties: '50s',
  sixties: '60s',
  seventies: '70s',
  eighties: '80s',
  nineties: '90s',
  dosmil: '2000s',
});

/**
 * Normalise any decade spelling to radio-browser's tag form.
 * "80", "80s", "1980s", "ochenta", "eighties" -> "80s"; "2000" -> "2000s".
 *
 * @param {string | undefined | null} value
 * @returns {string | undefined}
 */
export function normalizeDecade(value) {
  if (!value) return undefined;
  const t = normalizeText(value).replace(/\s+/g, '');
  let m = t.match(/^(?:19)?([5-9]0)s?$/);
  if (m) return `${m[1]}s`;
  m = t.match(/^(20[0-2]0)s?$/);
  if (m) return `${m[1]}s`;
  m = t.match(/^(00|10|20)s$/);
  if (m) return `20${m[1]}s`;
  // "ochenta" matches directly; "ochentero/as" -> "ochenter".
  return DECADE_WORDS[t] ?? DECADE_WORDS[t.replace(/[oa]s?$/, '')];
}

/**
 * @param {string} text  Normalised text.
 * @returns {string | undefined}
 */
function findDecade(text) {
  const patterns = [
    /\b(?:19)?([5-9]0)s\b/,
    /\b(?:de los|los|anos|decada de los|decada del|years|the)\s+(?:19)?([5-9]0)\b/,
    /\b(20[0-2]0)s\b/,
    /\b(?:de los|los|anos|decada de los|decada del|del)\s+(20[0-2]0)\b/,
    /\b(cincuenta|sesenta|setenta|ochenta|noventa|fifties|sixties|seventies|eighties|nineties|dosmil)\b/,
    /\b(cincuenter|sesenter|setenter|ochenter|noventer)[oa]s?\b/,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return normalizeDecade(m[1]);
  }
  return undefined;
}

/**
 * @param {string} text  Normalised text.
 */
function isRandomRequest(text) {
  const padded = ` ${text} `;
  return RANDOM_PHRASES.some((p) => padded.includes(` ${p} `));
}

/**
 * @typedef {{ kind: 'country', code: string, keys: string[] }
 *   | { kind: 'lang', name: string, country?: string, keys: string[] }} PlaceEntry
 */

/** @type {PlaceEntry[]} */
const PLACE_ENTRIES = [
  ...COUNTRIES.map(
    (c) => /** @type {PlaceEntry} */ ({ kind: 'country', code: c.code, keys: c.keys }),
  ),
  ...LANGUAGES.flatMap((l) => [
    /** @type {PlaceEntry} */ ({
      kind: 'lang',
      name: l.name,
      country: l.country,
      keys: l.ambiguousKeys,
    }),
    /** @type {PlaceEntry} */ ({ kind: 'lang', name: l.name, keys: l.onlyKeys }),
  ]),
];

/**
 * Deterministic fallback parser (CLAUDE.md §6.2): free text -> criteria,
 * using the ES/EN dictionaries. Never throws; unknown words are ignored.
 *
 * @param {string} prompt
 * @returns {Criteria}
 */
export function parsePrompt(prompt) {
  const text = normalizeText(prompt);

  // 1. Artists first, so their names don't trigger genre/country words.
  const artistPass = findPhrases(text, ARTISTS, (a) => a.keys);
  const artists = [...new Set(artistPass.matches.map((m) => m.entry))];

  // 2. Genres, then moods on what genres left (so "soft rock" isn't "soft").
  const genrePass = findPhrases(artistPass.rest, GENRES, (g) => g.keys);
  const genres = [...new Set(genrePass.matches.map((m) => m.entry))];
  const moodPass = findPhrases(genrePass.rest, MOODS, (m) => m.keys);
  const moods = [...new Set(moodPass.matches.map((m) => m.entry))];

  // 3. Places and languages run on the text before genre consumption, so
  //    "rock argentino" yields AR and "rock en español" yields spanish.
  /** @type {string[]} */
  const countryCodes = [];
  /** @type {string[]} */
  const languages = [];
  /** @type {Criteria['ambiguous']} */
  const ambiguous = [];

  const explicitLang = findPhrases(artistPass.rest, LANGUAGES, (l) => l.explicitKeys);
  for (const m of explicitLang.matches) pushUnique(languages, [m.entry.name]);

  const placePass = findPhrases(explicitLang.rest, PLACE_ENTRIES, (e) => e.keys);
  for (const { entry } of placePass.matches) {
    if (entry.kind === 'country') {
      pushUnique(countryCodes, [entry.code]);
    } else {
      pushUnique(languages, [entry.name]);
      if (entry.country) {
        pushUnique(countryCodes, [entry.country]);
        if (!ambiguous.some((a) => a.countryCode === entry.country)) {
          ambiguous.push({ countryCode: entry.country, language: entry.name });
        }
      }
    }
  }

  let decade = findDecade(text);

  // 4. Artists contribute whatever the prompt did not state explicitly.
  /** @type {string[]} */
  const artistGenres = [];
  for (const a of artists) {
    pushUnique(artistGenres, a.genres);
    if (a.country && countryCodes.length === 0) pushUnique(countryCodes, [a.country]);
    if (a.languages && languages.length === 0) pushUnique(languages, a.languages);
    if (a.decade && !decade) decade = a.decade;
  }

  const randomRequested = isRandomRequest(text);
  const criteria = buildCriteria({
    genreEntries: genres,
    extraGenreTags: artistGenres,
    moodEntries: moods,
    countryCodes,
    languages,
    decade,
    artists: artists.map((a) => a.name),
    ambiguous,
    randomRequested,
  });
  return criteria;
}

/**
 * @param {{
 *   genreEntries: import('./dictionaries/genres.js').PreparedGenre[],
 *   extraGenreTags: string[],
 *   moodEntries: import('./dictionaries/moods.js').PreparedMood[],
 *   countryCodes: string[], languages: string[], decade?: string,
 *   artists: string[], ambiguous: Criteria['ambiguous'], randomRequested: boolean,
 * }} p
 * @returns {Criteria}
 */
function buildCriteria(p) {
  /** @type {string[]} */
  const tags = [];
  for (const g of p.genreEntries) pushUnique(tags, g.tags);
  pushUnique(tags, p.extraGenreTags);

  const genreIds = p.genreEntries.map((g) => g.id);
  // Mood refinements depend on the genres present (relaxing + jazz -> smooth jazz).
  const genreIdsForRefine = new Set(genreIds);
  for (const t of p.extraGenreTags) {
    const g = lookupGenre(t);
    if (g) genreIdsForRefine.add(g.id);
  }
  for (const m of p.moodEntries) {
    for (const id of genreIdsForRefine) {
      if (m.refine?.[id]) pushUnique(tags, [m.refine[id]]);
    }
  }
  // With an explicit genre, mood tags are only a soft signal (+1 in ranking):
  // otherwise generic tags like chillout/ambient/lounge outweigh the genre.
  // Without a genre, the mood IS the main criterion.
  /** @type {string[]} */
  const softTags = [];
  const moodTags = p.moodEntries.flatMap((m) => m.tags);
  if (tags.length > 0) {
    if (p.decade) pushUnique(tags, [p.decade]);
    pushUnique(
      softTags,
      moodTags.filter((t) => !tags.includes(t)),
    );
  } else {
    pushUnique(tags, moodTags);
    if (p.decade) pushUnique(tags, [p.decade]);
  }

  const hasCriteria =
    tags.length > 0 || p.countryCodes.length > 0 || p.languages.length > 0 || !!p.decade;

  return {
    mode: p.randomRequested || !hasCriteria ? 'random' : 'inferred',
    randomRequested: p.randomRequested,
    tags,
    softTags,
    genres: genreIds,
    moods: p.moodEntries.map((m) => m.id),
    countryCodes: p.countryCodes,
    languages: p.languages,
    ...(p.decade ? { decade: p.decade } : {}),
    artists: p.artists,
    ambiguous: p.ambiguous,
  };
}

/**
 * Structured hints filled in by the calling agent (CLAUDE.md §6.1).
 *
 * @typedef {object} Hints
 * @property {string[]} [genres]
 * @property {string[]} [countryCodes]
 * @property {string[]} [languages]
 * @property {string[]} [moods]
 * @property {string | null} [decade]
 * @property {string | null} [artist]
 * @property {string | null} [album]
 */

/**
 * Merge agent hints (preferred) with the server-side parse of the prompt.
 * Hint values come first so they drive the primary tag and queries.
 *
 * @param {Criteria} parsed
 * @param {Hints | undefined} hints
 * @returns {Criteria}
 */
export function mergeHints(parsed, hints) {
  if (!hints) return parsed;

  /** @type {import('./dictionaries/genres.js').PreparedGenre[]} */
  const genreEntries = [];
  /** @type {string[]} */
  const rawGenreTags = [];
  for (const g of hints.genres ?? []) {
    const entry = lookupGenre(g);
    if (entry) genreEntries.push(entry);
    else if (g.trim()) rawGenreTags.push(g.trim().toLowerCase());
  }

  const artist = hints.artist ? lookupArtist(hints.artist) : undefined;

  /** @type {string[]} */
  const countryCodes = [];
  for (const c of hints.countryCodes ?? []) {
    const code = /^[a-z]{2}$/i.test(c.trim()) ? c.trim().toUpperCase() : lookupCountry(c)?.code;
    if (code) pushUnique(countryCodes, [code]);
  }

  /** @type {string[]} */
  const languages = [];
  for (const l of hints.languages ?? []) {
    pushUnique(languages, [lookupLanguage(l)?.name ?? l.trim().toLowerCase()]);
  }

  const moodEntries = (hints.moods ?? []).map((m) => lookupMood(m)).filter((m) => m !== undefined);

  const hintDecade = normalizeDecade(hints.decade ?? undefined);
  const hintsGaveSomething =
    genreEntries.length +
      rawGenreTags.length +
      countryCodes.length +
      languages.length +
      moodEntries.length >
      0 ||
    !!hintDecade ||
    !!artist;

  // Artist from hints only fills gaps.
  if (artist) {
    if (countryCodes.length === 0 && artist.country) countryCodes.push(artist.country);
    if (languages.length === 0 && artist.languages) pushUnique(languages, artist.languages);
  }

  const parsedGenreEntries = parsed.genres
    .map((id) => lookupGenre(id))
    .filter((g) => g !== undefined);
  const parsedMoodEntries = parsed.moods.map((id) => lookupMood(id)).filter((m) => m !== undefined);

  // Tags parsed from artists in the prompt (not tied to a genre entry).
  const parsedGenreTags = new Set(parsedGenreEntries.flatMap((g) => g.tags));
  const parsedMoodTags = new Set(
    parsedMoodEntries.flatMap((m) => [...m.tags, ...Object.values(m.refine ?? {})]),
  );
  const parsedOtherTags = parsed.tags.filter(
    (t) => !parsedGenreTags.has(t) && !parsedMoodTags.has(t) && t !== parsed.decade,
  );

  const merged = buildCriteria({
    genreEntries: uniqueBy([...genreEntries, ...parsedGenreEntries], (g) => g.id),
    extraGenreTags: [...rawGenreTags, ...(artist?.genres ?? []), ...parsedOtherTags],
    moodEntries: uniqueBy([...moodEntries, ...parsedMoodEntries], (m) => m.id),
    countryCodes: pushUnique(countryCodes, parsed.countryCodes),
    languages: pushUnique(languages, parsed.languages),
    decade: hintDecade ?? parsed.decade ?? artist?.decade,
    artists: pushUnique(artist ? [artist.name] : [], parsed.artists),
    ambiguous: parsed.ambiguous,
    randomRequested: parsed.randomRequested,
  });

  // Hints imply the agent saw real preferences: only stay random if asked.
  if (hintsGaveSomething && !parsed.randomRequested) merged.mode = 'inferred';
  return merged;
}

/**
 * @template T
 * @param {T[]} list
 * @param {(item: T) => string} key
 * @returns {T[]}
 */
function uniqueBy(list, key) {
  const seen = new Set();
  return list.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

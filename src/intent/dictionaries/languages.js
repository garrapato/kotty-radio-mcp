// @ts-check
import { normalizeText } from '../text.js';

/**
 * Languages as radio-browser names them (lowercase English).
 *
 * - `words`: adjectives/nouns that are BOTH a language and a demonym
 *   ("francés", "French"). Used bare, they are ambiguous: the parser applies
 *   the language AND `country`.
 * - `only`: words that can only mean the language ("castellano").
 * - `iso`: ISO 639-1 code, accepted in agent hints.
 *
 * "en <word>" / "in <word>" always means the language only.
 *
 * @typedef {{ name: string, iso: string, country?: string, words: string[], only?: string[] }} Language
 * @type {Language[]}
 */
const RAW = [
  {
    name: 'spanish',
    iso: 'es',
    country: 'ES',
    words: ['español', 'española', 'españoles', 'españolas', 'spanish'],
    only: ['castellano', 'hispanohablante', 'hispana', 'hispano'],
  },
  {
    name: 'english',
    iso: 'en',
    country: 'GB',
    words: ['inglés', 'inglesa', 'ingleses', 'inglesas', 'english'],
    only: ['anglosajona', 'anglo'],
  },
  {
    name: 'french',
    iso: 'fr',
    country: 'FR',
    words: ['francés', 'francesa', 'franceses', 'francesas', 'french', 'français', 'française'],
    only: ['francófona', 'francophone'],
  },
  {
    name: 'german',
    iso: 'de',
    country: 'DE',
    words: ['alemán', 'alemana', 'alemanes', 'alemanas', 'german', 'deutsch', 'deutsche'],
  },
  {
    name: 'italian',
    iso: 'it',
    country: 'IT',
    words: ['italiano', 'italiana', 'italianos', 'italianas', 'italian'],
  },
  {
    name: 'portuguese',
    iso: 'pt',
    country: 'PT',
    words: ['portugués', 'portuguesa', 'portugueses', 'portuguese'],
    only: ['lusófona'],
  },
  {
    name: 'japanese',
    iso: 'ja',
    country: 'JP',
    words: ['japonés', 'japonesa', 'japoneses', 'japanese'],
  },
  { name: 'korean', iso: 'ko', country: 'KR', words: ['coreano', 'coreana', 'coreanos', 'korean'] },
  {
    name: 'chinese',
    iso: 'zh',
    country: 'CN',
    words: ['chino', 'chinese'],
    only: ['mandarín', 'mandarin', 'cantonés', 'cantonese'],
  },
  { name: 'russian', iso: 'ru', country: 'RU', words: ['ruso', 'rusa', 'rusos', 'russian'] },
  { name: 'greek', iso: 'el', country: 'GR', words: ['griego', 'griega', 'greek'] },
  { name: 'turkish', iso: 'tr', country: 'TR', words: ['turco', 'turca', 'turkish'] },
  { name: 'polish', iso: 'pl', country: 'PL', words: ['polaco', 'polaca', 'polish'] },
  {
    name: 'dutch',
    iso: 'nl',
    country: 'NL',
    words: ['holandés', 'holandesa', 'neerlandés', 'neerlandesa', 'dutch'],
  },
  { name: 'swedish', iso: 'sv', country: 'SE', words: ['sueco', 'sueca', 'swedish'] },
  { name: 'ukrainian', iso: 'uk', country: 'UA', words: ['ucraniano', 'ucraniana', 'ukrainian'] },
  { name: 'arabic', iso: 'ar', words: [], only: ['árabe', 'arabe', 'arabic'] },
  { name: 'hindi', iso: 'hi', words: [], only: ['hindi'] },
  { name: 'catalan', iso: 'ca', words: [], only: ['catalán', 'catalana', 'catalan', 'català'] },
  { name: 'basque', iso: 'eu', words: [], only: ['euskera', 'vasco', 'vasca', 'basque'] },
  { name: 'galician', iso: 'gl', words: [], only: ['gallego', 'gallega', 'galician', 'galego'] },
  { name: 'hebrew', iso: 'he', words: [], only: ['hebreo', 'hebrew'] },
];

/**
 * @typedef {Language & { ambiguousKeys: string[], onlyKeys: string[], explicitKeys: string[] }} PreparedLanguage
 */

/** @param {string[]} list */
const norm = (list) => [...new Set(list.map(normalizeText).filter(Boolean))];

/** @type {PreparedLanguage[]} */
export const LANGUAGES = RAW.map((l) => {
  const ambiguousKeys = norm(l.words);
  const onlyKeys = norm(l.only ?? []);
  const all = [...ambiguousKeys, ...onlyKeys];
  return {
    ...l,
    ambiguousKeys,
    onlyKeys,
    explicitKeys: all.flatMap((w) => [
      `en ${w}`,
      `in ${w}`,
      `idioma ${w}`,
      `cantada en ${w}`,
      `sung in ${w}`,
    ]),
  };
});

/** @type {Map<string, PreparedLanguage>} */
const BY_KEY = new Map();
for (const l of LANGUAGES) {
  for (const k of [l.name, l.iso, ...l.ambiguousKeys, ...l.onlyKeys])
    BY_KEY.set(normalizeText(k), l);
}

/**
 * Lookup by API name, ISO 639-1 code or any ES/EN word.
 *
 * @param {string} name
 * @returns {PreparedLanguage | undefined}
 */
export function lookupLanguage(name) {
  return BY_KEY.get(normalizeText(name));
}

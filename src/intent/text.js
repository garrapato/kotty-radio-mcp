// @ts-check

/**
 * Normalise free text for dictionary matching: strip accents, lowercase,
 * drop apostrophes ("80's" -> "80s") and turn any other punctuation into a
 * single space ("lo-fi" -> "lo fi", "AC/DC" -> "ac dc").
 *
 * @param {string} s
 * @returns {string}
 */
export function normalizeText(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/['’`´]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * @template E
 * @typedef {{ entry: E, key: string, index: number }} PhraseMatch
 */

/**
 * Find whole-phrase occurrences of dictionary keys in `text` (already
 * normalised). Longer keys win: once a span matches it is blanked out so a
 * shorter key inside it ("rock" in "rock en espanol") does not match again.
 *
 * @template E
 * @param {string} text  Normalised text.
 * @param {E[]} entries
 * @param {(entry: E) => string[]} keysOf  Keys must be normalised already.
 * @returns {{ matches: PhraseMatch<E>[], rest: string }}
 *   Matches sorted by position, and the text with matched spans blanked.
 */
export function findPhrases(text, entries, keysOf) {
  /** @type {{ entry: E, key: string }[]} */
  const keyed = [];
  for (const entry of entries) {
    for (const key of keysOf(entry)) if (key) keyed.push({ entry, key });
  }
  keyed.sort((a, b) => b.key.length - a.key.length);

  let work = ` ${text} `;
  /** @type {PhraseMatch<E>[]} */
  const matches = [];
  for (const { entry, key } of keyed) {
    const needle = ` ${key} `;
    let from = 0;
    for (;;) {
      const at = work.indexOf(needle, from);
      if (at === -1) break;
      matches.push({ entry, key, index: at });
      // Blank the key but keep the surrounding spaces as word boundaries.
      work = work.slice(0, at + 1) + ' '.repeat(key.length) + work.slice(at + 1 + key.length);
      from = at + key.length;
    }
  }
  matches.sort((a, b) => a.index - b.index);
  return { matches, rest: work.trim() };
}

/**
 * Append values to a list keeping first-seen order and uniqueness.
 *
 * @template T
 * @param {T[]} target
 * @param {Iterable<T>} values
 * @returns {T[]}
 */
export function pushUnique(target, values) {
  for (const v of values) if (v !== undefined && v !== null && !target.includes(v)) target.push(v);
  return target;
}

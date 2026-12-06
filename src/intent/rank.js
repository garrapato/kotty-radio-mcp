// @ts-check
import { splitCsv, dedupeStations } from '../radio-browser/normalize.js';
import { normalizeText } from './text.js';

/**
 * @typedef {import('../radio-browser/normalize.js').RawStation} RawStation
 * @typedef {import('./parsePrompt.js').Criteria} Criteria
 * @typedef {import('../radio-browser/client.js').SearchParams} SearchParams
 */

/** Codecs a browser can play from a passthrough stream via MediaSource / <audio>. */
export const BROWSER_CODECS = new Set(['MP3', 'AAC', 'AAC+', 'OGG', 'OPUS']);

/** Max stations sharing the same normalised name in one result list. */
export const MAX_SAME_NAME = 2;

/**
 * Plan of searches with decreasing specificity (CLAUDE.md §6.3):
 * Q1 all criteria, Q2 tag + country, Q3 tag + language, Q4 tag by clickcount.
 * Identical parameter sets are dropped.
 *
 * @param {Criteria} c
 * @param {number} perQueryLimit
 * @returns {{ id: string, params: SearchParams }[]}
 */
export function buildQueries(c, perQueryLimit) {
  const primary = c.tags[0];
  const secondary = c.decade && c.decade !== primary ? c.decade : c.tags[1];
  const country = c.countryCodes[0];
  const language = c.languages[0];
  const base = { limit: perQueryLimit, hidebroken: true };
  const byVotes = { order: /** @type {const} */ ('votes'), reverse: true };

  /** @type {{ id: string, params: SearchParams }[]} */
  const plan = [];
  if (primary) {
    plan.push({
      id: 'Q1',
      params: {
        ...base,
        ...byVotes,
        tagList: secondary ? [primary, secondary] : [primary],
        countrycode: country,
        language,
      },
    });
    if (country)
      plan.push({
        id: 'Q2',
        params: { ...base, ...byVotes, tagList: [primary], countrycode: country },
      });
    if (language)
      plan.push({ id: 'Q3', params: { ...base, ...byVotes, tagList: [primary], language } });
    plan.push({
      id: 'Q4',
      params: { ...base, tagList: [primary], order: 'clickcount', reverse: true },
    });
  } else {
    // No tags: country and/or language only.
    if (country || language) {
      plan.push({ id: 'Q1', params: { ...base, ...byVotes, countrycode: country, language } });
    }
    if (country && language) {
      plan.push({ id: 'Q2', params: { ...base, ...byVotes, countrycode: country } });
      plan.push({ id: 'Q3', params: { ...base, ...byVotes, language } });
    }
  }

  const seen = new Set();
  return plan.filter((q) => {
    const key = JSON.stringify(q.params, Object.keys(q.params).sort());
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Relaxed queries used when the main plan returns nothing (§6.3.6).
 *
 * @param {Criteria} c
 * @param {number} perQueryLimit
 * @returns {{ id: string, params: SearchParams }[]}
 */
export function buildRelaxedQueries(c, perQueryLimit) {
  const base = {
    limit: perQueryLimit,
    hidebroken: true,
    order: /** @type {const} */ ('clickcount'),
    reverse: true,
  };
  /** @type {{ id: string, params: SearchParams }[]} */
  const plan = [];
  // Any other single tag on its own.
  for (const tag of [...c.tags.slice(1), ...(c.softTags ?? [])].slice(0, 3))
    plan.push({ id: `R-tag:${tag}`, params: { ...base, tagList: [tag] } });
  // Last resort: most clicked in the country / language.
  if (c.countryCodes[0])
    plan.push({ id: 'R-country', params: { ...base, countrycode: c.countryCodes[0] } });
  if (c.languages[0])
    plan.push({ id: 'R-language', params: { ...base, language: c.languages[0] } });
  return plan;
}

/**
 * @typedef {object} Scored
 * @property {RawStation} station
 * @property {number} score
 * @property {string} matchReason
 * @property {number} confidence  0–1
 */

/**
 * Score one station against the criteria (CLAUDE.md §6.3.3).
 *
 * @param {RawStation} s
 * @param {Criteria} c
 * @returns {Scored}
 */
/**
 * Score weights (CLAUDE.md §6.3, with two deliberate changes):
 * - country: 8 instead of 3. An explicitly requested (or artist-derived)
 *   country is a hard preference: with 3, a popular foreign station sharing
 *   the genre tags (secondary tag +3, popularity up to +3) outranked
 *   local ones, e.g. Bolivian/Mexican stations for "algo como Soda Stereo".
 *   8 > secondary tag + max popularity, so country wins among genre matches.
 * - softMood: 1 (mood tags next to an explicit genre, see parsePrompt).
 */
export const WEIGHTS = Object.freeze({
  primaryTag: 6,
  tag: 3,
  softMood: 1,
  country: 8,
  language: 2,
  bitrate: 1,
  https: 1,
  popularityCap: 3,
  unhealthy: -5,
});

export function scoreStation(s, c) {
  const stationTags = new Set(splitCsv(s.tags));
  const stationLangs = new Set(splitCsv(s.language));
  const cc = (s.countrycode ?? '').toUpperCase();

  let score = 0;
  /** @type {string[]} */
  const reasons = [];

  const matchedTags = c.tags.filter((t) => stationTags.has(t));
  for (const t of matchedTags) {
    score += t === c.tags[0] ? WEIGHTS.primaryTag : WEIGHTS.tag;
    reasons.push(`tag:${t}`);
  }
  // Mood-derived tags next to an explicit genre: weak signal, no confidence.
  for (const t of c.softTags ?? []) {
    if (stationTags.has(t)) {
      score += WEIGHTS.softMood;
      reasons.push(`mood:${t}`);
    }
  }
  const countryHit = c.countryCodes.length > 0 && c.countryCodes.includes(cc);
  if (countryHit) {
    score += WEIGHTS.country;
    reasons.push(`country:${cc}`);
  }
  const langHit = c.languages.find((l) => stationLangs.has(l));
  if (langHit) {
    score += WEIGHTS.language;
    reasons.push(`language:${langHit}`);
  }

  if (Number(s.bitrate) >= 128) score += WEIGHTS.bitrate;
  if (/^https:/i.test(s.url_resolved || s.url || '')) score += WEIGHTS.https;
  const clicks = Math.max(0, Number(s.clickcount) || 0);
  const votes = Math.max(0, Number(s.votes) || 0);
  score += Math.min(WEIGHTS.popularityCap, Math.log10(clicks + 1) + Math.log10(votes + 1));

  const healthy = Number(s.lastcheckok) === 1;
  if (!healthy) score += WEIGHTS.unhealthy;

  // Confidence: share of the requested dimensions this station satisfies.
  let wanted = 0;
  let got = 0;
  if (c.tags.length) {
    wanted += 0.45;
    if (stationTags.has(c.tags[0])) got += 0.45;
    if (c.tags.length > 1) {
      wanted += 0.15;
      if (matchedTags.some((t) => t !== c.tags[0])) got += 0.15;
    }
  }
  if (c.countryCodes.length) {
    wanted += 0.25;
    if (countryHit) got += 0.25;
  }
  if (c.languages.length) {
    wanted += 0.15;
    if (langHit) got += 0.15;
  }
  let confidence = wanted > 0 ? got / wanted : 0;
  if (!healthy) confidence *= 0.5;

  return {
    station: s,
    score: Math.round(score * 1000) / 1000,
    matchReason: reasons.join(' + ') || 'popular',
    confidence: Math.round(confidence * 100) / 100,
  };
}

/**
 * Score, sort (stable, deterministic), dedupe and diversify candidates.
 *
 * @param {RawStation[]} candidates
 * @param {Criteria} c
 * @param {{ limit: number, browser?: boolean }} opts
 * @returns {Scored[]}
 */
export function rankStations(candidates, c, { limit, browser = false }) {
  let pool = candidates.filter((s) => s && s.stationuuid);
  if (browser) {
    pool = pool.filter(
      (s) => Number(s.hls) !== 1 && BROWSER_CODECS.has((s.codec ?? '').trim().toUpperCase()),
    );
  }

  const scored = pool.map((s) => scoreStation(s, c));
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (Number(b.station.votes) || 0) - (Number(a.station.votes) || 0) ||
      (a.station.name ?? '').localeCompare(b.station.name ?? '') ||
      a.station.stationuuid.localeCompare(b.station.stationuuid),
  );

  // Dedupe after sorting so the best-scored copy survives.
  const unique = dedupeStations(scored.map((x) => x.station));
  const byStation = new Map(scored.map((x) => [x.station, x]));

  /** @type {Map<string, number>} */
  const nameCount = new Map();
  /** @type {Scored[]} */
  const out = [];
  for (const s of unique) {
    const name = normalizeText(s.name ?? '');
    const n = nameCount.get(name) ?? 0;
    if (n >= MAX_SAME_NAME) continue;
    nameCount.set(name, n + 1);
    out.push(/** @type {Scored} */ (byStation.get(s)));
    if (out.length >= limit) break;
  }
  return out;
}

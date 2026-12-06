// @ts-check
import { parsePrompt, mergeHints } from './parsePrompt.js';
import { buildQueries, buildRelaxedQueries, rankStations } from './rank.js';
import { toStationDto, dedupeStations } from '../radio-browser/normalize.js';

/** Tags with fewer working stations than this are dropped (§6.2). */
export const MIN_TAG_STATIONS = 3;
const MAX_TAGS_TO_VALIDATE = 8;

/**
 * @typedef {import('./parsePrompt.js').Criteria} Criteria
 * @typedef {import('./parsePrompt.js').Hints} Hints
 * @typedef {import('../radio-browser/client.js').RadioBrowserClient} Client
 */

/**
 * Keep only tags that exist on radio-browser with at least MIN_TAG_STATIONS
 * stations. Fails open: if the tag lookup itself errors, the tag is kept.
 *
 * @param {Client} client
 * @param {string[]} tags
 * @param {import('pino').Logger} [logger]
 * @returns {Promise<string[]>}
 */
export async function validateTags(client, tags, logger) {
  const candidates = tags.slice(0, MAX_TAGS_TO_VALIDATE);
  const results = await Promise.all(
    candidates.map(async (tag) => {
      try {
        const found = await client.listTags({ filter: tag, limit: 100 });
        const exact = found.find((t) => t?.name?.toLowerCase() === tag.toLowerCase());
        return exact && Number(exact.stationcount) >= MIN_TAG_STATIONS;
      } catch (err) {
        logger?.debug({ tag, err }, 'tag validation failed; keeping tag');
        return true;
      }
    }),
  );
  return candidates.filter((_, i) => results[i]);
}

/**
 * Run searches in parallel, tolerating partial failures. Throws only if
 * every query failed.
 *
 * @param {Client} client
 * @param {{ id: string, params: import('../radio-browser/client.js').SearchParams }[]} queries
 */
async function runQueries(client, queries) {
  if (queries.length === 0) return { stations: [], ran: [] };
  const settled = await Promise.allSettled(queries.map((q) => client.searchStations(q.params)));
  const ok = settled.filter((r) => r.status === 'fulfilled');
  if (ok.length === 0) {
    throw /** @type {PromiseRejectedResult} */ (settled[0]).reason;
  }
  return {
    stations: dedupeStations(ok.flatMap((r) => /** @type {any} */ (r).value)),
    ran: queries.filter((_, i) => settled[i].status === 'fulfilled').map((q) => q.id),
  };
}

/**
 * @param {Criteria} c
 */
function publicCriteria(c) {
  return {
    tags: c.tags,
    ...(c.softTags.length ? { moodTags: c.softTags } : {}),
    countryCodes: c.countryCodes,
    languages: c.languages,
    ...(c.decade ? { decade: c.decade } : {}),
    ...(c.moods.length ? { moods: c.moods } : {}),
    ...(c.artists.length ? { artists: c.artists } : {}),
  };
}

/**
 * Prompt (+ optional agent hints) -> ranked station recommendations.
 *
 * @param {{ client: Client, logger?: import('pino').Logger }} deps
 * @param {{ prompt: string, hints?: Hints, limit?: number, browser?: boolean }} input
 */
export async function recommend({ client, logger }, { prompt, hints, limit = 5, browser = false }) {
  const parsed = parsePrompt(prompt);
  /** @type {Criteria} */
  const criteria = { ...mergeHints(parsed, hints) };

  if (criteria.tags.length || criteria.softTags.length) {
    const [valid, validSoft] = await Promise.all([
      validateTags(client, criteria.tags, logger),
      validateTags(client, criteria.softTags, logger),
    ]);
    const dropped = [...criteria.tags, ...criteria.softTags].filter(
      (t) => !valid.includes(t) && !validSoft.includes(t),
    );
    if (dropped.length) logger?.debug({ dropped }, 'dropped unknown/rare tags');
    if (criteria.decade && !valid.includes(criteria.decade)) delete criteria.decade;
    // If every genre tag was unknown, the mood tags become the main criterion.
    criteria.tags = valid.length ? valid : validSoft;
    criteria.softTags = valid.length ? validSoft : [];
  }

  if (criteria.mode === 'random') {
    const raw = await client.searchStations({
      tagList: criteria.tags.length ? [criteria.tags[0]] : undefined,
      countrycode: criteria.countryCodes[0],
      language: criteria.languages[0],
      order: 'random',
      limit: Math.min(limit * 3 + 5, 100),
    });
    const healthy = raw.filter((s) => Number(s.lastcheckok) === 1);
    const ranked = rankStations(healthy, { ...criteria, tags: [] }, { limit, browser });
    const stations = ranked.map((r) => ({
      ...toStationDto(r.station, { matchReason: 'random' }),
      confidence: 0,
    }));
    return {
      mode: 'random',
      criteria: publicCriteria(criteria),
      relaxed: false,
      confidence: 0,
      stations,
    };
  }

  const perQuery = Math.min(50, Math.max(20, limit * 4));
  let { stations: candidates } = await runQueries(client, buildQueries(criteria, perQuery));
  let relaxed = false;

  if (candidates.length === 0) {
    relaxed = true;
    ({ stations: candidates } = await runQueries(client, buildRelaxedQueries(criteria, perQuery)));
    if (candidates.length === 0 && !criteria.countryCodes.length && !criteria.languages.length) {
      candidates = await client.topStations('topclick', perQuery);
    }
  }

  const ranked = rankStations(candidates, criteria, { limit, browser });
  const stations = ranked.map((r) => ({
    ...toStationDto(r.station, { matchReason: r.matchReason }),
    confidence: relaxed ? Math.round(r.confidence * 50) / 100 : r.confidence,
  }));

  return {
    mode: 'inferred',
    criteria: publicCriteria(criteria),
    relaxed,
    confidence: stations[0]?.confidence ?? 0,
    stations,
  };
}

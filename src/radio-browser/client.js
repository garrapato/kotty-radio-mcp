// @ts-check
import { getJson, buildQuery } from './http.js';
import { TtlLruCache } from './cache.js';
import { RadioBrowserError } from './errors.js';

export const SEARCH_TTL_MS = 5 * 60_000;
export const FACET_TTL_MS = 24 * 60 * 60_000;
export const STATS_TTL_MS = 60 * 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Parameters accepted by /json/stations/search, using the API's own names.
 *
 * @typedef {object} SearchParams
 * @property {string} [name]
 * @property {boolean} [nameExact]
 * @property {string} [country]
 * @property {boolean} [countryExact]
 * @property {string} [countrycode]
 * @property {string} [state]
 * @property {string} [language]
 * @property {boolean} [languageExact]
 * @property {string} [tag]
 * @property {boolean} [tagExact]
 * @property {string[]} [tagList]   AND-combined.
 * @property {string} [codec]
 * @property {number} [bitrateMin]
 * @property {number} [bitrateMax]
 * @property {boolean} [has_geo_info]
 * @property {boolean} [is_https]
 * @property {'name'|'url'|'homepage'|'favicon'|'tags'|'country'|'state'|'language'|'votes'|'codec'|'bitrate'|'lastcheckok'|'lastchecktime'|'clicktimestamp'|'clickcount'|'clicktrend'|'changetimestamp'|'random'} [order]
 * @property {boolean} [reverse]
 * @property {number} [offset]
 * @property {number} [limit]
 * @property {boolean} [hidebroken]  Defaults to true.
 */

/**
 * @typedef {object} FacetParams
 * @property {string} [filter]   Substring filter (path segment).
 * @property {number} [limit]
 * @property {'name'|'stationcount'} [order]  Defaults to stationcount (desc).
 */

/**
 * Lowercase and strip diacritics: "España" -> "espana".
 *
 * @param {string} s
 * @returns {string}
 */
export function foldText(s) {
  return s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
}

/**
 * @param {string} id
 * @returns {string}
 */
export function assertUuid(id) {
  if (typeof id !== 'string' || !UUID_RE.test(id.trim())) {
    throw new RadioBrowserError('INVALID_ARGUMENT', `Invalid station id: ${String(id)}`);
  }
  return id.trim().toLowerCase();
}

/**
 * @param {unknown} data
 * @param {string} what
 * @returns {any[]}
 */
function expectArray(data, what) {
  if (!Array.isArray(data)) {
    throw new RadioBrowserError('INVALID_RESPONSE', `Expected an array from ${what}`, {
      retryable: true,
    });
  }
  return data;
}

/**
 * radio-browser /json/stats: the directory's totals. Only the counts are kept.
 *
 * @param {unknown} data
 * @returns {{ stations: number, countries: number, languages: number, tags: number }}
 */
function expectStats(data) {
  const d = /** @type {Record<string, unknown>} */ (data ?? {});
  const keys = /** @type {const} */ (['stations', 'countries', 'languages', 'tags']);
  if (typeof data !== 'object' || keys.some((k) => !Number.isInteger(d[k]) || Number(d[k]) < 0)) {
    throw new RadioBrowserError('INVALID_RESPONSE', 'Expected counts from /json/stats', {
      retryable: true,
    });
  }
  return {
    stations: Number(d.stations),
    countries: Number(d.countries),
    languages: Number(d.languages),
    tags: Number(d.tags),
  };
}

/**
 * @typedef {object} ClientOptions
 * @property {import('./discovery.js').Discovery} discovery
 * @property {string} userAgent
 * @property {number} timeoutMs
 * @property {import('undici').Dispatcher} [dispatcher]
 * @property {import('pino').Logger} [logger]
 * @property {TtlLruCache<any>} [cache]
 */

/**
 * Thin wrapper over the radio-browser REST API. All network effects live here.
 *
 * @param {ClientOptions} opts
 */
export function createRadioBrowserClient({
  discovery,
  userAgent,
  timeoutMs,
  dispatcher,
  logger,
  cache = new TtlLruCache({ max: 500 }),
}) {
  const http = { userAgent, timeoutMs, dispatcher };

  /**
   * GET with mirror failover. `validate` runs inside the failover loop, so a
   * mirror returning a malformed body makes us try the next one.
   *
   * @template [T=unknown]
   * @param {string} path  Already URL-safe path, including query string.
   * @param {(data: unknown) => T} [validate]
   * @returns {Promise<T>}
   */
  function get(path, validate = (d) => /** @type {T} */ (d)) {
    return discovery.withFailover(async (base) => {
      const started = Date.now();
      const data = validate(await getJson(`${base}${path}`, http));
      logger?.debug({ path, server: base, ms: Date.now() - started }, 'radio-browser GET');
      return data;
    });
  }

  /**
   * @param {string} path
   */
  function getArray(path) {
    return get(path, (d) => expectArray(d, path));
  }

  /**
   * @param {string} path
   * @param {number} ttlMs
   */
  function getCachedArray(path, ttlMs) {
    return cache.wrap(path, () => getArray(path), ttlMs);
  }

  /**
   * @param {string} base
   * @param {FacetParams} params
   */
  function facetPath(base, { filter, limit, order = 'stationcount' }) {
    const seg =
      filter && filter.trim() ? `/${encodeURIComponent(filter.trim().toLowerCase())}` : '';
    const query = buildQuery({
      order,
      reverse: order === 'stationcount',
      hidebroken: true,
      limit,
    });
    return `/json/${base}${seg}${query}`;
  }

  return {
    /**
     * Advanced search. Cached 5 min unless order=random.
     *
     * @param {SearchParams} [params]
     * @returns {Promise<import('./normalize.js').RawStation[]>}
     */
    async searchStations(params = {}) {
      const path = `/json/stations/search${buildQuery({ hidebroken: true, ...params })}`;
      if (params.order === 'random') return getArray(path);
      return getCachedArray(path, SEARCH_TTL_MS);
    },

    /**
     * @param {string[]} ids
     * @returns {Promise<import('./normalize.js').RawStation[]>}
     */
    async getStationsByUuid(ids) {
      const uuids = [...new Set(ids.map(assertUuid))];
      if (uuids.length === 0) return [];
      return getCachedArray(`/json/stations/byuuid${buildQuery({ uuids })}`, SEARCH_TTL_MS);
    },

    /**
     * @param {string} id
     * @returns {Promise<import('./normalize.js').RawStation | undefined>}
     */
    async getStation(id) {
      const [station] = await this.getStationsByUuid([id]);
      return station;
    },

    /**
     * @param {'topclick' | 'topvote'} kind
     * @param {number} n
     * @param {{ hidebroken?: boolean }} [params]
     * @returns {Promise<import('./normalize.js').RawStation[]>}
     */
    async topStations(kind, n, params = {}) {
      if (kind !== 'topclick' && kind !== 'topvote') {
        throw new RadioBrowserError('INVALID_ARGUMENT', `Unknown top list: ${kind}`);
      }
      const count = Math.max(1, Math.min(500, Math.trunc(n) || 10));
      const path = `/json/stations/${kind}/${count}${buildQuery({ hidebroken: true, ...params })}`;
      return getCachedArray(path, SEARCH_TTL_MS);
    },

    /**
     * Count a click and get the resolved stream URL. Never cached: call it
     * once per play_station.
     *
     * @param {string} id
     * @returns {Promise<{ ok: boolean, url: string, name?: string, stationuuid: string }>}
     */
    async resolveStationUrl(id) {
      const uuid = assertUuid(id);
      const data = /** @type {any} */ (await get(`/json/url/${uuid}`));
      if (data && (data.ok === false || data.ok === 'false')) {
        throw new RadioBrowserError('NOT_FOUND', data.message || `Station not found: ${uuid}`);
      }
      if (!data || typeof data !== 'object' || typeof data.url !== 'string' || !data.url) {
        throw new RadioBrowserError('INVALID_RESPONSE', 'Unexpected /json/url response');
      }
      return { ok: true, url: data.url, name: data.name, stationuuid: data.stationuuid ?? uuid };
    },

    /**
     * Vote for a station. Only call when the user explicitly asks.
     *
     * @param {string} id
     * @returns {Promise<{ ok: boolean, message: string }>}
     */
    async vote(id) {
      const uuid = assertUuid(id);
      const data = /** @type {any} */ (await get(`/json/vote/${uuid}`));
      return {
        ok: data?.ok === true || data?.ok === 'true',
        message: String(data?.message ?? ''),
      };
    },

    /**
     * @param {FacetParams} [params]
     * @returns {Promise<{ name: string, stationcount: number }[]>}
     */
    listTags(params = {}) {
      return getCachedArray(facetPath('tags', params), FACET_TTL_MS);
    },

    /**
     * The API's `/json/countries/{filter}` path returns [] for every filter
     * (verified 2026-12), so we always fetch the full list (~240 entries,
     * cached 24 h) and filter locally by name substring or exact ISO code,
     * ignoring case and accents.
     *
     * @param {FacetParams} [params]
     * @returns {Promise<{ name: string, iso_3166_1: string, stationcount: number }[]>}
     */
    async listCountries({ filter, limit, order = 'stationcount' } = {}) {
      const all = await getCachedArray(facetPath('countries', { order }), FACET_TTL_MS);
      const needle = foldText(filter ?? '');
      const matched = needle
        ? all.filter(
            (c) =>
              foldText(c?.name ?? '').includes(needle) || foldText(c?.iso_3166_1 ?? '') === needle,
          )
        : all;
      return limit ? matched.slice(0, limit) : matched;
    },

    /**
     * @param {FacetParams} [params]
     * @returns {Promise<{ name: string, iso_639: string | null, stationcount: number }[]>}
     */
    listLanguages(params = {}) {
      return getCachedArray(facetPath('languages', params), FACET_TTL_MS);
    },

    /**
     * @param {FacetParams} [params]
     * @returns {Promise<{ name: string, stationcount: number }[]>}
     */
    listCodecs(params = {}) {
      return getCachedArray(facetPath('codecs', params), FACET_TTL_MS);
    },

    /**
     * Directory totals (stations, countries, languages, tags), cached 1 h.
     *
     * @returns {Promise<{ stations: number, countries: number, languages: number, tags: number }>}
     */
    getStats() {
      return cache.wrap('/json/stats', () => get('/json/stats', expectStats), STATS_TTL_MS);
    },

    getActiveServer: discovery.getActiveServer,
  };
}

/** @typedef {ReturnType<typeof createRadioBrowserClient>} RadioBrowserClient */

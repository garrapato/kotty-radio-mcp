// @ts-check

/**
 * Raw station as returned by radio-browser (only the fields we use).
 *
 * @typedef {object} RawStation
 * @property {string} stationuuid
 * @property {string} name
 * @property {string} [url]
 * @property {string} [url_resolved]
 * @property {string} [homepage]
 * @property {string} [favicon]
 * @property {string} [tags]
 * @property {string} [country]
 * @property {string} [countrycode]
 * @property {string} [state]
 * @property {string} [language]
 * @property {string} [codec]
 * @property {number} [bitrate]
 * @property {number} [hls]
 * @property {number} [lastcheckok]
 * @property {number} [votes]
 * @property {number} [clickcount]
 * @property {number} [clicktrend]
 */

/**
 * Compact DTO handed to the LLM (see CLAUDE.md §4.5).
 *
 * @typedef {object} StationDto
 * @property {string} id
 * @property {string} name
 * @property {string[]} tags
 * @property {string} [country]
 * @property {string} [countryCode]
 * @property {string[]} language
 * @property {string} [codec]
 * @property {number} bitrate
 * @property {boolean} hls
 * @property {{ votes: number, clicks: number }} popularity
 * @property {string} [homepage]
 * @property {string} [favicon]
 * @property {string} [matchReason]
 */

export const MAX_TAGS = 6;
/** Some stations stuff their name with keywords; cap it to save tokens. */
export const MAX_NAME_LENGTH = 80;

/**
 * @param {string | undefined} name
 * @returns {string}
 */
export function truncateName(name) {
  const n = (name ?? '').replace(/\s+/g, ' ').trim();
  return n.length > MAX_NAME_LENGTH ? `${n.slice(0, MAX_NAME_LENGTH - 1).trimEnd()}…` : n;
}

/**
 * Split a radio-browser CSV field into trimmed, lower-cased, unique values.
 *
 * @param {string | undefined | null} value
 * @returns {string[]}
 */
export function splitCsv(value) {
  if (!value) return [];
  const seen = new Set();
  for (const part of String(value).split(',')) {
    const v = part.trim().toLowerCase();
    if (v) seen.add(v);
  }
  return [...seen];
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function nonEmpty(value) {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  return v === '' ? undefined : v;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * Convert a raw station into the compact DTO. Empty optional fields are
 * omitted so the JSON stays small.
 *
 * @param {RawStation} raw
 * @param {{ matchReason?: string }} [extra]
 * @returns {StationDto}
 */
export function toStationDto(raw, extra = {}) {
  /** @type {StationDto} */
  const dto = {
    id: raw.stationuuid,
    name: truncateName(raw.name),
    tags: splitCsv(raw.tags).slice(0, MAX_TAGS),
    country: nonEmpty(raw.country),
    countryCode: nonEmpty(raw.countrycode)?.toUpperCase(),
    language: splitCsv(raw.language),
    codec: nonEmpty(raw.codec),
    bitrate: toInt(raw.bitrate),
    hls: Number(raw.hls) === 1,
    popularity: { votes: toInt(raw.votes), clicks: toInt(raw.clickcount) },
    homepage: nonEmpty(raw.homepage),
    favicon: nonEmpty(raw.favicon),
  };
  if (extra.matchReason) dto.matchReason = extra.matchReason;

  for (const key of /** @type {(keyof StationDto)[]} */ (Object.keys(dto))) {
    if (dto[key] === undefined) delete dto[key];
  }
  return dto;
}

/**
 * Drop duplicate stations (same stationuuid or same resolved stream URL),
 * keeping the first occurrence so callers' ordering is preserved.
 *
 * @template {RawStation} T
 * @param {T[]} stations
 * @returns {T[]}
 */
export function dedupeStations(stations) {
  const ids = new Set();
  const urls = new Set();
  /** @type {T[]} */
  const out = [];
  for (const s of stations) {
    if (!s?.stationuuid || ids.has(s.stationuuid)) continue;
    const url = (s.url_resolved || s.url || '').trim().toLowerCase();
    if (url && urls.has(url)) continue;
    ids.add(s.stationuuid);
    if (url) urls.add(url);
    out.push(s);
  }
  return out;
}

/**
 * @param {{ name: string, stationcount?: number }} raw
 * @returns {{ name: string, stations: number }}
 */
export function toTagDto(raw) {
  return { name: raw.name, stations: toInt(raw.stationcount) };
}

/**
 * @param {{ name: string, iso_3166_1?: string, stationcount?: number }} raw
 * @returns {{ name: string, code: string, stations: number }}
 */
export function toCountryDto(raw) {
  return {
    name: raw.name,
    code: (raw.iso_3166_1 ?? '').toUpperCase(),
    stations: toInt(raw.stationcount),
  };
}

/**
 * @param {{ name: string, iso_639?: string | null, stationcount?: number }} raw
 * @returns {{ name: string, code?: string, stations: number }}
 */
export function toLanguageDto(raw) {
  const code = nonEmpty(raw.iso_639);
  return code
    ? { name: raw.name, code, stations: toInt(raw.stationcount) }
    : { name: raw.name, stations: toInt(raw.stationcount) };
}

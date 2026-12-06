// @ts-check
import { z } from 'zod';
import { sendJson } from '../httpServer.js';
import {
  toStationDto,
  dedupeStations,
  toTagDto,
  toCountryDto,
  toLanguageDto,
} from '../radio-browser/normalize.js';
import { RadioBrowserError } from '../radio-browser/errors.js';
import { StreamError } from '../stream/errors.js';
import { SessionError } from '../stream/sessionManager.js';
import { ToolError } from '../mcp/result.js';
import { startPlayback, stationSummary } from '../mcp/tools/playStation.js';
import { MAX_RECOMMEND } from '../mcp/tools/recommendStations.js';
import { ARTISTS, lookupArtist } from '../intent/dictionaries/artists.js';
import { recommend } from '../intent/recommend.js';
import { createRateLimiter } from './rateLimit.js';

export const API_PREFIX = '/api/v1/';
const MAX_BODY_BYTES = 4 * 1024;
const SESSION_PATH = /^sessions\/([0-9a-f-]{36})$/i;
/** Browsers play MP3 natively everywhere (including iOS in the background). */
export const WEB_FORMAT = 'mp3';

const facetQuery = z.object({
  filter: z.string().trim().min(1).max(60).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const stationsQuery = z.object({
  tag: z.string().trim().toLowerCase().min(1).max(60).optional(),
  countryCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2}$/)
    .transform((v) => v.toUpperCase())
    .optional(),
  language: z.string().trim().toLowerCase().min(2).max(40).optional(),
  name: z.string().trim().min(1).max(100).optional(),
  order: z.enum(['clickcount', 'votes', 'clicktrend', 'random', 'name']).default('clickcount'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});

const artistsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// Browsers send one global list size (up to 100); recommendations stop at
// MAX_RECOMMEND, so larger values are clamped instead of rejected.
const recommendQuery = z.object({
  artist: z.string().trim().min(1).max(100),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(MAX_RECOMMEND)
    .transform((v) => Math.min(v, MAX_RECOMMEND)),
});

const playBody = z.object({ id: z.string().uuid() });

/** Error code -> HTTP status for the browser. */
const STATUS = {
  INVALID_ARGUMENT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  SESSION_NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  PAYLOAD_TOO_LARGE: 413,
  NO_STREAM_URL: 422,
  UNSAFE_UPSTREAM: 422,
  HLS_REQUIRES_FFMPEG: 422,
  RATE_LIMITED: 429,
  NO_SERVER_AVAILABLE: 502,
  UPSTREAM_TIMEOUT: 504,
  UPSTREAM_NETWORK: 502,
  UPSTREAM_HTTP: 502,
  INVALID_RESPONSE: 502,
  SESSION_LIMIT: 503,
  FFMPEG_NOT_AVAILABLE: 503,
};

class HttpError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, string>} [headers]
   */
  constructor(code, message, headers) {
    super(message);
    this.code = code;
    this.headers = headers;
  }
}

/**
 * @param {unknown} err
 * @returns {{ status: number, code: string, message: string, headers?: Record<string, string> }}
 */
function describeError(err) {
  if (err instanceof z.ZodError) {
    const issue = err.issues[0];
    return {
      status: 400,
      code: 'INVALID_ARGUMENT',
      message: `${issue.path.join('.') || 'request'}: ${issue.message}`,
    };
  }
  const known =
    err instanceof HttpError ||
    err instanceof ToolError ||
    err instanceof RadioBrowserError ||
    err instanceof StreamError ||
    err instanceof SessionError;
  const code = known ? /** @type {any} */ (err).code : undefined;
  if (code && code in STATUS) {
    return {
      status: STATUS[/** @type {keyof typeof STATUS} */ (code)],
      code,
      message: /** @type {Error} */ (err).message,
      headers: err instanceof HttpError ? err.headers : undefined,
    };
  }
  return { status: 500, code: 'INTERNAL_ERROR', message: 'Unexpected error' };
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<unknown>}
 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError('PAYLOAD_TOO_LARGE', 'Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new HttpError('INVALID_ARGUMENT', 'Body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * @param {import('node:http').IncomingMessage} req
 */
function bearer(req) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '');
  return m ? m[1] : null;
}

/**
 * @typedef {object} WebApiOptions
 * @property {import('../radio-browser/client.js').RadioBrowserClient} client
 * @property {import('../stream/index.js').Streaming} streaming
 * @property {(format: string) => void} [assertFormatAvailable]
 * @property {string[]} allowedOrigins  Browser origins allowed (CORS). Others get 403.
 * @property {boolean} [trustProxy]     Take the client IP from X-Real-IP (set by nginx).
 * @property {number} [requestsPerMinute]
 * @property {number} [playsPerMinute]
 * @property {number} [sessionsPerClient]  Active web sessions per IP; the oldest is closed.
 * @property {import('../stream/sessionManager.js').AudioFormat} [format]  Session format (tests only).
 * @property {import('pino').Logger} [logger]
 */

/**
 * Public, read-mostly HTTP API for browser players (e.g. Kotty Player):
 *
 *   GET    /api/v1/tags | countries | languages   ?filter=&limit=
 *   GET    /api/v1/stations   ?tag=&countryCode=&language=&name=&order=&limit=&offset=
 *   GET    /api/v1/artists    ?limit=  -> artists the server can map to stations
 *   GET    /api/v1/recommend  ?artist=&limit=  -> stations like that artist (≤ 20)
 *   GET    /api/v1/stats      -> {stations, countries, languages, tags} of the directory
 *   POST   /api/v1/play       {id} -> {sessionId, token, listenUrl, station, expiresAt}
 *   GET    /api/v1/sessions/:id   (Bearer <token>) -> {state, title, since, station}
 *   DELETE /api/v1/sessions/:id   (Bearer <token>)
 *
 * Sessions are created in MP3 and played with GET /listen/:id?token=. Only
 * stations looked up by UUID are ever streamed, as with play_station.
 *
 * @param {WebApiOptions} opts
 */
export function createWebApi({
  client,
  streaming,
  assertFormatAvailable,
  allowedOrigins,
  trustProxy = false,
  requestsPerMinute = 120,
  playsPerMinute = 10,
  sessionsPerClient = 2,
  format = WEB_FORMAT,
  logger,
}) {
  const origins = new Set(allowedOrigins);
  const requests = createRateLimiter({ limit: requestsPerMinute });
  const plays = createRateLimiter({ limit: playsPerMinute });
  /** Active web sessions per client IP, oldest first. */
  /** @type {Map<string, string[]>} */
  const sessionsByClient = new Map();

  streaming.sessions.on('closed', (/** @type {{ id: string }} */ s) => {
    for (const [ip, ids] of sessionsByClient) {
      const left = ids.filter((id) => id !== s.id);
      if (left.length === ids.length) continue;
      if (left.length) sessionsByClient.set(ip, left);
      else sessionsByClient.delete(ip);
    }
  });

  /** @param {import('node:http').IncomingMessage} req */
  function clientIp(req) {
    const real = trustProxy ? req.headers['x-real-ip'] : undefined;
    return (typeof real === 'string' && real.trim()) || req.socket.remoteAddress || 'unknown';
  }

  /**
   * @param {string} token
   * @param {string} id
   */
  function sessionFor(id, token) {
    const sessionId = id.toLowerCase();
    if (!streaming.sessions.get(sessionId))
      throw new HttpError('SESSION_NOT_FOUND', 'No such session');
    if (!streaming.sessions.verify(sessionId, token))
      throw new HttpError('UNAUTHORIZED', 'Bad session token');
    return /** @type {import('../stream/sessionManager.js').Session} */ (
      streaming.sessions.get(sessionId)
    );
  }

  const listenBase = streaming.sessions
    .wsUrl('x', 'x')
    .replace(/^ws/, 'http')
    .replace(/\/stream\/x\?token=x$/, '');

  /**
   * @param {string} method
   * @param {string} route
   * @param {URL} url
   * @param {import('node:http').IncomingMessage} req
   */
  async function dispatch(method, route, url, req) {
    const query = Object.fromEntries(url.searchParams);
    const facet = {
      tags: [client.listTags, toTagDto],
      countries: [client.listCountries, toCountryDto],
      languages: [client.listLanguages, toLanguageDto],
    }[route];
    if (facet) {
      if (method !== 'GET') throw new HttpError('METHOD_NOT_ALLOWED', 'Use GET');
      const { filter, limit } = facetQuery.parse(query);
      const [list, map] = /** @type {[Function, (raw: any) => object]} */ (facet);
      const items = (await list.call(client, { filter, limit }))
        .filter((/** @type {any} */ r) => r && typeof r.name === 'string' && r.name.trim() !== '')
        .slice(0, limit)
        .map(map);
      return { [route]: items };
    }
    if (route === 'stations') {
      if (method !== 'GET') throw new HttpError('METHOD_NOT_ALLOWED', 'Use GET');
      const q = stationsQuery.parse(query);
      const raw = await client.searchStations({
        tag: q.tag,
        tagExact: q.tag ? true : undefined,
        countrycode: q.countryCode,
        language: q.language,
        languageExact: q.language ? true : undefined,
        name: q.name,
        order: q.order,
        reverse: q.order !== 'name' && q.order !== 'random',
        limit: q.limit,
        offset: q.offset || undefined,
      });
      return {
        stations: dedupeStations(raw)
          .slice(0, q.limit)
          .map((s) => toStationDto(s)),
      };
    }
    if (route === 'artists') {
      if (method !== 'GET') throw new HttpError('METHOD_NOT_ALLOWED', 'Use GET');
      const { limit } = artistsQuery.parse(query);
      return {
        artists: ARTISTS.slice(0, limit).map((a) => ({
          name: a.name,
          ...(a.country ? { country: a.country } : {}),
          genres: a.genres,
          ...(a.decade ? { decade: a.decade } : {}),
        })),
      };
    }
    if (route === 'recommend') {
      if (method !== 'GET') throw new HttpError('METHOD_NOT_ALLOWED', 'Use GET');
      const q = recommendQuery.parse(query);
      const artist = lookupArtist(q.artist);
      if (!artist) throw new HttpError('NOT_FOUND', 'Unknown artist');
      const result = await recommend(
        { client, logger },
        { prompt: artist.name, hints: { artist: artist.name }, limit: q.limit },
      );
      return {
        artist: artist.name,
        stations: result.stations.map((/** @type {any} */ station) => {
          const { confidence: _c, matchReason: _m, ...dto } = station;
          return dto;
        }),
      };
    }
    if (route === 'stats') {
      if (method !== 'GET') throw new HttpError('METHOD_NOT_ALLOWED', 'Use GET');
      const { stations, countries, languages, tags } = await client.getStats();
      return { stations, countries, languages, tags };
    }
    if (route === 'play') {
      if (method !== 'POST') throw new HttpError('METHOD_NOT_ALLOWED', 'Use POST');
      const ip = clientIp(req);
      const rate = plays.hit(ip);
      if (!rate.ok)
        throw new HttpError('RATE_LIMITED', 'Too many stations started', {
          'retry-after': String(rate.retryAfterS),
        });
      const { id } = playBody.parse(await readJson(req));
      const { session, token } = await startPlayback(
        { client, streaming, assertFormatAvailable, logger },
        { id, format },
      );
      // Cap the sessions one client keeps open (the player normally stops the
      // previous one itself; this covers reloads and misbehaving clients).
      const ids = [...(sessionsByClient.get(ip) ?? []), session.id];
      while (ids.length > sessionsPerClient)
        streaming.sessions.close(/** @type {string} */ (ids.shift()), 'replaced');
      sessionsByClient.set(ip, ids);
      return {
        sessionId: session.id,
        token,
        listenUrl: `${listenBase}/listen/${session.id}?token=${encodeURIComponent(token)}`,
        mime: format === WEB_FORMAT ? 'audio/mpeg' : undefined,
        expiresAt: new Date(session.expiresAt).toISOString(),
        station: stationSummary(session),
      };
    }
    const m = route.match(SESSION_PATH);
    if (m) {
      const session = sessionFor(m[1], bearer(req) ?? '');
      if (method === 'GET') {
        const st = streaming.hub.status(session);
        return {
          state: st.state,
          title: st.nowPlaying?.title ?? null,
          since: st.nowPlaying ? new Date(st.nowPlaying.at).toISOString() : null,
          station: stationSummary(session),
          expiresAt: new Date(session.expiresAt).toISOString(),
        };
      }
      if (method === 'DELETE') {
        streaming.sessions.close(session.id, 'stopped');
        return { stopped: true };
      }
      throw new HttpError('METHOD_NOT_ALLOWED', 'Use GET or DELETE');
    }
    throw new HttpError('NOT_FOUND', 'Unknown endpoint');
  }

  /**
   * Route hook for createHttpServer: returns true if the request was handled.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith(API_PREFIX)) return false;
    const method = req.method ?? 'GET';

    const origin = req.headers.origin;
    if (origin) {
      if (!origins.has(origin)) {
        sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Origin not allowed' } });
        return true;
      }
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
    }
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET, POST, DELETE',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-max-age': '600',
      });
      res.end();
      return true;
    }

    const started = Date.now();
    const route = url.pathname.slice(API_PREFIX.length).replace(/\/+$/, '');
    try {
      const rate = requests.hit(clientIp(req));
      if (!rate.ok)
        throw new HttpError('RATE_LIMITED', 'Too many requests', {
          'retry-after': String(rate.retryAfterS),
        });
      const body = await dispatch(method, route, url, req);
      sendJson(res, 200, body);
      logger?.debug(
        { method, route: route.replace(SESSION_PATH, 'sessions/:id'), ms: Date.now() - started },
        'web api',
      );
    } catch (err) {
      const e = describeError(err);
      if (e.status >= 500 && e.code === 'INTERNAL_ERROR')
        logger?.error({ err, route }, 'web api error');
      else
        logger?.info(
          { route: route.replace(SESSION_PATH, 'sessions/:id'), code: e.code },
          'web api request failed',
        );
      for (const [k, v] of Object.entries(e.headers ?? {})) res.setHeader(k, v);
      sendJson(res, e.status, { error: { code: e.code, message: e.message } });
    }
    return true;
  }

  return { handle };
}

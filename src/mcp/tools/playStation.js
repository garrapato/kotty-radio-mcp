// @ts-check
import { z } from 'zod';
import { toolHandler, ToolError } from '../result.js';
import { stationId } from '../schemas.js';
import { AUDIO_FORMATS } from '../../config.js';
import { splitCsv, truncateName } from '../../radio-browser/normalize.js';
import { passthroughMime } from '../../stream/hub.js';
import { StreamError } from '../../stream/errors.js';
import { OUTPUTS } from '../../stream/transcoder.js';

/** MIME per transcoded format (single source of truth: the transcoder's OUTPUTS). */
export const FORMAT_MIME = Object.freeze(
  /** @type {Record<import('../../stream/transcoder.js').TranscodedFormat, string>} */ (
    Object.fromEntries(Object.entries(OUTPUTS).map(([k, v]) => [k, v.mime]))
  ),
);

/**
 * @typedef {object} PlayDeps
 * @property {import('../../radio-browser/client.js').RadioBrowserClient} client
 * @property {import('../../stream/index.js').Streaming} streaming
 * @property {import('../../stream/sessionManager.js').AudioFormat} defaultFormat
 * @property {(format: import('../../stream/sessionManager.js').AudioFormat) => void} [assertFormatAvailable]
 *   Throws if the format needs ffmpeg and it is not available.
 * @property {import('pino').Logger} [logger]
 */

/**
 * Keep only candidate stream URLs that pass the SSRF guard. Hosts that fail
 * to resolve right now are kept (the connector re-checks at connect time);
 * if every candidate is unsafe the whole request is refused.
 *
 * @param {import('../../security/urlGuard.js').UrlGuard} guard
 * @param {string[]} urls
 * @returns {Promise<string[]>}
 */
export async function safeStreamUrls(guard, urls) {
  const candidates = [...new Set(urls.map((u) => (u ?? '').trim()).filter(Boolean))];
  if (candidates.length === 0) {
    throw new ToolError('NO_STREAM_URL', 'This station has no stream URL');
  }
  const checks = await Promise.allSettled(candidates.map((u) => guard.check(u)));
  const safe = candidates.filter((_, i) => {
    const r = checks[i];
    if (r.status === 'fulfilled') return true;
    return !(r.reason instanceof StreamError && r.reason.code === 'UNSAFE_UPSTREAM');
  });
  if (safe.length === 0) {
    throw new StreamError('UNSAFE_UPSTREAM', 'The station stream points to a non-public address');
  }
  return safe;
}

/**
 * Create a playback session for a station (shared by play_station and the web
 * API): look it up by UUID, count the click, keep only safe stream URLs.
 *
 * @param {Omit<PlayDeps, 'defaultFormat'>} deps
 * @param {{ id: string, format: import('../../stream/sessionManager.js').AudioFormat }} args
 */
export async function startPlayback(
  { client, streaming, assertFormatAvailable, logger },
  { id, format },
) {
  assertFormatAvailable?.(format);

  const station = await client.getStation(id);
  if (!station) throw new ToolError('NOT_FOUND', `Station not found: ${id}`);

  const hls = Number(station.hls) === 1;
  if (hls && format === 'passthrough') {
    throw new StreamError(
      'HLS_REQUIRES_FFMPEG',
      'This station streams HLS: request format "mp3" or "opus" (needs ffmpeg)',
    );
  }

  // Counts the click (once per call; never retried in a loop) and gives
  // the freshest resolved URL.
  const resolved = await client.resolveStationUrl(id);
  const streamUrls = await safeStreamUrls(streaming.guard, [
    resolved.url,
    station.url_resolved ?? '',
    station.url ?? '',
  ]);

  const { session, token, wsUrl } = streaming.sessions.create({
    station: {
      id: station.stationuuid,
      name: truncateName(station.name),
      country: station.country || undefined,
      tags: splitCsv(station.tags).slice(0, 6),
      codec: station.codec || undefined,
      hls,
    },
    streamUrls,
    format,
  });
  logger?.info({ sessionId: session.id, station: station.stationuuid, format }, 'session created');
  const mime = format === 'passthrough' ? passthroughMime('', station.codec) : FORMAT_MIME[format];
  return { session, token, wsUrl, mime };
}

/** @param {import('../../stream/sessionManager.js').Session} session */
export function stationSummary(session) {
  return {
    id: session.station.id,
    name: session.station.name,
    ...(session.station.country ? { country: session.station.country } : {}),
    tags: session.station.tags ?? [],
  };
}

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {PlayDeps} deps
 */
export function registerPlayStation(server, deps) {
  const { defaultFormat, logger } = deps;

  server.registerTool(
    'play_station',
    {
      title: 'Play a radio station',
      description:
        'Start streaming a radio station (by "id" from the search/recommend tools) and return a ' +
        'WebSocket URL (wsUrl) the client player connects to. The server does not play audio ' +
        'itself: hand wsUrl to the player. Binary WS frames carry the audio; JSON text frames ' +
        'carry {type:"ready"|"metadata"|"reconnecting"|"error"|"ended"}. format: "passthrough" ' +
        '(original codec, default) or "mp3"/"opus"/"pcm16" (48 kHz stereo)/"pcm16_24k_mono" ' +
        '(transcoded, need ffmpeg). Use ' +
        'now_playing for the current song and stop_stream when done.',
      inputSchema: {
        id: stationId,
        format: z
          .enum(AUDIO_FORMATS)
          .optional()
          .describe(`Audio format (default "${defaultFormat}")`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    toolHandler('play_station', logger, async ({ id, format: requested }) => {
      const { session, wsUrl, mime } = await startPlayback(deps, {
        id,
        format: requested ?? defaultFormat,
      });
      return {
        sessionId: session.id,
        wsUrl,
        format: session.format,
        mime,
        expiresAt: new Date(session.expiresAt).toISOString(),
        station: stationSummary(session),
      };
    }),
  );
}

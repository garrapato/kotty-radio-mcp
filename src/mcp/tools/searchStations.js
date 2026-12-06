// @ts-check
import { z } from 'zod';
import { toStationDto, dedupeStations } from '../../radio-browser/normalize.js';
import { toolHandler } from '../result.js';
import { countryCode, language, tags, limit, upper, lower, normalizeTags } from '../schemas.js';

export const ORDERS = /** @type {const} */ ([
  'votes',
  'clickcount',
  'clicktrend',
  'bitrate',
  'name',
  'random',
]);

export const inputSchema = {
  name: z.string().min(1).max(100).optional().describe('Substring of the station name'),
  tags: tags.optional(),
  countryCode: countryCode.optional(),
  language: language.optional(),
  codec: z.string().min(2).max(20).optional().describe('Codec, e.g. "MP3", "AAC", "OGG"'),
  minBitrate: z.number().int().min(0).max(1024).optional().describe('Minimum bitrate in kbps'),
  order: z
    .enum(ORDERS)
    .default('votes')
    .describe('Sort order; numeric orders are descending (most popular first)'),
  limit: limit(),
  offset: z.number().int().min(0).max(10_000).default(0).describe('Pagination offset'),
};

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ client: import('../../radio-browser/client.js').RadioBrowserClient, logger?: import('pino').Logger }} deps
 */
export function registerSearchStations(server, { client, logger }) {
  server.registerTool(
    'search_stations',
    {
      title: 'Search radio stations',
      description:
        'Search internet radio stations on radio-browser.info with EXPLICIT filters (name, tags, ' +
        'country, language, codec, bitrate). Use this when the user names a station or gives ' +
        'concrete filters. For vague requests ("something like Soda Stereo", "music to study") ' +
        'use recommend_stations instead; for "surprise me" use get_random_stations. ' +
        'Returns compact station objects; pass a station "id" to play_station to listen.',
      inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    toolHandler('search_stations', logger, async (args) => {
      const raw = await client.searchStations({
        name: args.name?.trim() || undefined,
        tagList: normalizeTags(args.tags),
        countrycode: upper(args.countryCode),
        language: lower(args.language),
        codec: args.codec?.trim() || undefined,
        bitrateMin: args.minBitrate,
        order: args.order,
        reverse: args.order !== 'name' && args.order !== 'random',
        limit: args.limit,
        offset: args.offset || undefined,
      });
      const stations = dedupeStations(raw)
        .slice(0, args.limit)
        .map((s) => toStationDto(s));
      return { count: stations.length, stations };
    }),
  );
}

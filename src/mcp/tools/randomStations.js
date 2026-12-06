// @ts-check
import { z } from 'zod';
import { toStationDto, dedupeStations } from '../../radio-browser/normalize.js';
import { toolHandler } from '../result.js';
import { countryCode, language, tags, upper, lower, normalizeTags, MAX_LIMIT } from '../schemas.js';

export const inputSchema = {
  count: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .default(5)
    .describe(`How many stations (default 5, max ${MAX_LIMIT})`),
  tags: tags.optional(),
  countryCode: countryCode.optional(),
  language: language.optional(),
};

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ client: import('../../radio-browser/client.js').RadioBrowserClient, logger?: import('pino').Logger }} deps
 */
export function registerRandomStations(server, { client, logger }) {
  server.registerTool(
    'get_random_stations',
    {
      title: 'Random radio stations',
      description:
        'Get random, currently working internet radio stations, optionally filtered by tags, ' +
        'country or language. Use when the user says "surprise me", "play something", ' +
        '"anything" or gives no real preference. Offer up to 3 of them to the user, then call ' +
        'play_station with the chosen "id".',
      inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    toolHandler('get_random_stations', logger, async (args) => {
      // Over-fetch so that filtering out broken/duplicate stations still
      // leaves enough results.
      const raw = await client.searchStations({
        tagList: normalizeTags(args.tags),
        countrycode: upper(args.countryCode),
        language: lower(args.language),
        order: 'random',
        limit: Math.min(args.count * 2 + 5, 100),
      });
      const stations = dedupeStations(raw.filter((s) => Number(s.lastcheckok) === 1))
        .slice(0, args.count)
        .map((s) => toStationDto(s));
      return { count: stations.length, stations };
    }),
  );
}

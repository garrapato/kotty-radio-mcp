// @ts-check
import { z } from 'zod';
import { recommend } from '../../intent/recommend.js';
import { toolHandler } from '../result.js';

export const MAX_RECOMMEND = 20;

export const inputSchema = {
  prompt: z
    .string()
    .min(1)
    .max(500)
    .describe(
      'The user\'s original request, verbatim (any language), e.g. "quiero rock argentino de los 80"',
    ),
  hints: z
    .object({
      genres: z
        .array(z.string().min(1).max(60))
        .max(6)
        .optional()
        .describe(
          'Genre tags, most important first, lowercase English or radio-browser tags: ["rock en español", "rock"]',
        ),
      countryCodes: z
        .array(z.string().min(2).max(40))
        .max(3)
        .optional()
        .describe('ISO 3166-1 alpha-2 codes, e.g. ["AR"]'),
      languages: z
        .array(z.string().min(2).max(40))
        .max(3)
        .optional()
        .describe('Language names in English, e.g. ["spanish"]'),
      moods: z
        .array(z.string().min(2).max(40))
        .max(3)
        .optional()
        .describe(
          'relaxing | study | sleep | workout | party | energetic | romantic | melancholic | happy',
        ),
      decade: z.string().max(10).nullable().optional().describe('e.g. "80s", "90s", "2000s"'),
      artist: z
        .string()
        .max(100)
        .nullable()
        .optional()
        .describe('Artist the user mentioned (informative)'),
      album: z
        .string()
        .max(100)
        .nullable()
        .optional()
        .describe('Album the user mentioned (informative)'),
    })
    .optional()
    .describe('Structured criteria YOU infer from the prompt. Strongly recommended.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_RECOMMEND)
    .default(5)
    .describe(`Max stations (default 5, max ${MAX_RECOMMEND})`),
  browser: z
    .boolean()
    .default(false)
    .describe(
      'Set true if the audio will be played in a web browser in passthrough format (drops codecs browsers cannot play)',
    ),
};

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ client: import('../../radio-browser/client.js').RadioBrowserClient, logger?: import('pino').Logger }} deps
 */
export function registerRecommendStations(server, deps) {
  server.registerTool(
    'recommend_stations',
    {
      title: 'Recommend radio stations from a request',
      description:
        'Recommend internet radio stations that fit a free-form music request ("jazz francés ' +
        'tranquilo", "something like Soda Stereo", "music to study"). radio-browser has NO ' +
        'artist or album search, so BEFORE calling, translate any artist/album/song into hints: ' +
        'genres (radio-browser tags), countryCodes, languages, decade and moods. E.g. "algo como ' +
        'Soda Stereo" -> hints {genres:["rock en español","rock"], countryCodes:["AR"], ' +
        'languages:["spanish"], decade:"80s", artist:"Soda Stereo"}. Always pass the original ' +
        'prompt too; the server also parses it as a fallback. Returns ranked stations with ' +
        'matchReason and confidence (0–1): if the top confidence is high (≥0.8) you may play the ' +
        'first one directly with play_station, otherwise offer up to 3 options. If the user just ' +
        'wants anything, prefer get_random_stations.',
      inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    toolHandler('recommend_stations', deps.logger, async (args) =>
      recommend(deps, {
        prompt: args.prompt,
        hints: args.hints,
        limit: args.limit,
        browser: args.browser,
      }),
    ),
  );
}

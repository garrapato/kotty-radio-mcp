// @ts-check
import { z } from 'zod';

/**
 * Guidance text for the `play-music` prompt (CLAUDE.md §5).
 *
 * @param {string | undefined} request
 * @returns {string}
 */
export function playMusicGuide(request) {
  const req = request?.trim();
  return [
    'You are helping the user listen to internet radio through the radio-browser MCP tools.',
    req
      ? `The user's request: "${req}"`
      : 'Ask the user what they would like to hear if it is unclear.',
    '',
    'Follow these steps:',
    '1. If the user asks for something random ("surprise me", "sorpréndeme", "anything", "pon ' +
      'música") or gives no real preference, call get_random_stations (count 3) and offer the 3 ' +
      'options.',
    '2. Otherwise call recommend_stations with the ORIGINAL prompt AND the hints you can infer: ' +
      'genres (radio-browser tags), countryCodes (ISO alpha-2), languages (English names), moods, ' +
      'decade. radio-browser cannot search artists or albums, so translate them yourself: e.g. ' +
      '"algo como Soda Stereo" -> genres ["rock en español","rock"], countryCodes ["AR"], ' +
      'languages ["spanish"], decade "80s", artist "Soda Stereo".',
    '3. Present at most 3 options with name, country, genre and why each fits (matchReason). If ' +
      'the top result has confidence >= 0.8 you may play it directly instead.',
    '4. Call play_station with the chosen station id and give the returned wsUrl to the client ' +
      'player. Use now_playing to tell the user the current song and stop_stream when they are done.',
    '5. Only call vote_station if the user explicitly asks to vote for/like a station.',
  ].join('\n');
}

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 */
export function registerPrompts(server) {
  server.registerPrompt(
    'play-music',
    {
      title: 'Play music',
      description: 'Guide the assistant to find and play an internet radio station for a request.',
      argsSchema: {
        request: z
          .string()
          .optional()
          .describe('What the user wants to hear, e.g. "jazz francés tranquilo"'),
      },
    },
    ({ request }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: playMusicGuide(request) } }],
    }),
  );
}

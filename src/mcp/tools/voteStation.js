// @ts-check
import { toolHandler } from '../result.js';
import { stationId } from '../schemas.js';

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ client: import('../../radio-browser/client.js').RadioBrowserClient, logger?: import('pino').Logger }} deps
 */
export function registerVoteStation(server, { client, logger }) {
  server.registerTool(
    'vote_station',
    {
      title: 'Vote for a station',
      description:
        'Upvote a station on radio-browser.info (public, community-visible). ONLY call this when ' +
        'the user explicitly asks to vote for / like the station. radio-browser allows one vote ' +
        'per station per IP every few minutes; ok=false with a message means it was not counted.',
      inputSchema: { id: stationId },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    toolHandler('vote_station', logger, async ({ id }) => {
      const result = await client.vote(id);
      return { id, ...result };
    }),
  );
}

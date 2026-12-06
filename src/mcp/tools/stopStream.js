// @ts-check
import { z } from 'zod';
import { toolHandler } from '../result.js';
import { SessionError } from '../../stream/sessionManager.js';

export const sessionIdSchema = z.string().uuid().describe('sessionId returned by play_station');

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ streaming: import('../../stream/index.js').Streaming, logger?: import('pino').Logger }} deps
 */
export function registerStopStream(server, { streaming, logger }) {
  server.registerTool(
    'stop_stream',
    {
      title: 'Stop a stream',
      description:
        'Stop a playback session started with play_station: connected players receive ' +
        '{type:"ended"} and are disconnected, and the wsUrl stops working.',
      inputSchema: { sessionId: sessionIdSchema },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    toolHandler('stop_stream', logger, async ({ sessionId }) => {
      if (!streaming.sessions.close(sessionId.toLowerCase(), 'stopped')) {
        throw new SessionError('SESSION_NOT_FOUND', `No active session ${sessionId}`);
      }
      return { sessionId, stopped: true };
    }),
  );
}

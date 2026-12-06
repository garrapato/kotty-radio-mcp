// @ts-check
import { toolHandler } from '../result.js';
import { SessionError } from '../../stream/sessionManager.js';
import { sessionIdSchema } from './stopStream.js';

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ streaming: import('../../stream/index.js').Streaming, logger?: import('pino').Logger }} deps
 */
export function registerNowPlaying(server, { streaming, logger }) {
  server.registerTool(
    'now_playing',
    {
      title: 'Now playing',
      description:
        "Current song of a playback session, from the station's ICY metadata (StreamTitle, " +
        'usually "Artist - Title"). title is null if the station sends no metadata or no player ' +
        'is connected yet (the stream only starts when a player connects to wsUrl).',
      inputSchema: { sessionId: sessionIdSchema },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    toolHandler('now_playing', logger, async ({ sessionId }) => {
      const session = streaming.sessions.get(sessionId.toLowerCase());
      if (!session) throw new SessionError('SESSION_NOT_FOUND', `No active session ${sessionId}`);
      const status = streaming.hub.status(session);
      return {
        sessionId: session.id,
        station: { id: session.station.id, name: session.station.name },
        state: status.state,
        title: status.nowPlaying?.title ?? null,
        since: status.nowPlaying ? new Date(status.nowPlaying.at).toISOString() : null,
        listeners: status.listeners,
        expiresAt: new Date(session.expiresAt).toISOString(),
      };
    }),
  );
}

// @ts-check
import { WebSocketServer } from 'ws';
import { CLOSE_CODES } from './hub.js';

const STREAM_PATH = /^\/stream\/([0-9a-f-]{36})\/?$/i;

/**
 * @param {import('node:stream').Duplex} socket
 * @param {number} status
 * @param {string} message
 */
function rejectUpgrade(socket, status, message) {
  const body = JSON.stringify({ error: message });
  socket.end(
    `HTTP/1.1 ${status} ${message}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
  );
}

/**
 * @typedef {object} WsServerOptions
 * @property {import('./sessionManager.js').SessionManager} sessions
 * @property {import('./hub.js').Hub} hub
 * @property {string[]} allowedOrigins     Browser origins allowed to connect.
 * @property {number} maxClientsPerSession
 * @property {number} [heartbeatMs]
 * @property {import('pino').Logger} [logger]
 */

/**
 * WebSocket endpoint `/stream/:sessionId?token=…`. Attach it to the HTTP
 * server with `attach(server)`.
 *
 * @param {WsServerOptions} opts
 */
export function createWsServer({
  sessions,
  hub,
  allowedOrigins,
  maxClientsPerSession,
  heartbeatMs = 30_000,
  logger,
}) {
  // Clients only send tiny control messages.
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 4 * 1024,
    perMessageDeflate: false,
  });
  /** @type {WeakMap<import('ws').WebSocket, boolean>} */
  const alive = new WeakMap();

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        logger?.debug('terminating WS client without pong');
        hub.leave(ws);
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  // stop_stream / TTL expiry: disconnect the session's clients.
  const onSessionClosed = (
    /** @type {import('./sessionManager.js').Session} */ s,
    /** @type {string} */ reason,
  ) => hub.endSession(s.id, reason);
  sessions.on('closed', onSessionClosed);

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} head
   * @returns {boolean} whether this server handled the upgrade
   */
  function handleUpgrade(req, socket, head) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const match = url.pathname.match(STREAM_PATH);
    if (!match) return false;
    const sessionId = match[1].toLowerCase();
    // Never log the token: only the path.
    const log = logger?.child({ path: url.pathname });

    const origin = req.headers.origin;
    if (origin && !allowedOrigins.includes(origin)) {
      log?.info({ origin }, 'WS upgrade rejected: origin not allowed');
      rejectUpgrade(socket, 403, 'Forbidden');
      return true;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      rejectUpgrade(socket, 404, 'Not Found');
      return true;
    }
    if (!sessions.verify(sessionId, url.searchParams.get('token'))) {
      log?.info('WS upgrade rejected: bad token');
      rejectUpgrade(socket, 401, 'Unauthorized');
      return true;
    }
    if (hub.clientCount(sessionId) >= maxClientsPerSession) {
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return true;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      sessions.touch(sessionId);
      alive.set(ws, true);
      ws.on('pong', () => alive.set(ws, true));
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        /** @type {any} */
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (msg?.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', at: Date.now() }));
        } else if (msg?.type === 'stop') {
          hub.leave(ws, { code: CLOSE_CODES.NORMAL, reason: 'stopped', ended: 'stopped' });
        }
      });
      ws.on('close', () => hub.leave(ws));
      ws.on('error', (err) => log?.debug({ err: err.message }, 'WS client error'));
      log?.info('WS client connected');
      hub.join(session, ws);
    });
    return true;
  }

  return {
    /**
     * @param {import('node:http').Server} server
     */
    attach(server) {
      server.on('upgrade', (req, socket, head) => {
        if (!handleUpgrade(req, socket, head)) rejectUpgrade(socket, 404, 'Not Found');
      });
    },
    handleUpgrade,
    close() {
      clearInterval(heartbeat);
      sessions.off('closed', onSessionClosed);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

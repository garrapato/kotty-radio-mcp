// @ts-check
import { sendJson } from '../httpServer.js';

const LISTEN_PATH = /^\/listen\/([0-9a-f-]{36})\/?$/i;
const OPEN = 1;
const CLOSED = 3;

/**
 * Plain HTTP audio endpoint `GET /listen/:sessionId?token=…`, for players
 * that cannot speak our WebSocket protocol: an `<audio src>` in a browser
 * (which on iOS keeps playing in the background and on the lock screen).
 *
 * The response joins the same hub as a WebSocket client (one upstream per
 * station+format, shared): the object handed to the hub mimics the parts of
 * a WebSocket it uses (readyState, bufferedAmount, send, close). JSON control
 * messages have no channel here: `ready` sends the response headers, an error
 * before that becomes a JSON error response, and the rest is dropped (the
 * current title is available from the session API instead).
 *
 * Meant for continuous formats (mp3): a chunked 200 response, no ranges.
 *
 * @param {{ sessions: import('./sessionManager.js').SessionManager,
 *           hub: import('./hub.js').Hub, maxClientsPerSession: number,
 *           logger?: import('pino').Logger }} opts
 */
export function createHttpListener({ sessions, hub, maxClientsPerSession, logger }) {
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @returns {boolean} whether the request was handled
   */
  function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const match = url.pathname.match(LISTEN_PATH);
    if (!match) return false;
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET');
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return true;
    }
    const sessionId = match[1].toLowerCase();
    const session = sessions.get(sessionId);
    if (!session) {
      sendJson(res, 404, { error: 'Not Found' });
      return true;
    }
    // Never log the token: only the session id.
    if (!sessions.verify(sessionId, url.searchParams.get('token'))) {
      logger?.info({ sessionId }, 'listen rejected: bad token');
      sendJson(res, 401, { error: 'Unauthorized' });
      return true;
    }
    if (hub.clientCount(sessionId) >= maxClientsPerSession) {
      sendJson(res, 429, { error: 'Too Many Requests' });
      return true;
    }

    /** @type {{ code: string, message: string } | undefined} */
    let lastError;
    const client = {
      readyState: OPEN,
      get bufferedAmount() {
        return res.writableLength;
      },
      /**
       * @param {Buffer | string} data
       * @param {{ binary?: boolean }} [opts]
       */
      send(data, opts) {
        if (client.readyState !== OPEN) return;
        if (opts?.binary) {
          if (res.headersSent) res.write(data);
          return;
        }
        /** @type {any} */
        let msg;
        try {
          msg = JSON.parse(String(data));
        } catch {
          return;
        }
        if (msg.type === 'ready' && !res.headersSent) {
          res.writeHead(200, {
            'content-type': msg.mime,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
        } else if (msg.type === 'error') {
          lastError = { code: msg.code, message: msg.message };
        }
      },
      /** Hub-initiated close: upstream failed, session stopped, server shutdown. */
      close() {
        if (client.readyState === CLOSED) return;
        client.readyState = CLOSED;
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: lastError ?? { code: 'UPSTREAM_FAILED', message: 'Stream ended' },
          });
        } else {
          res.end();
        }
      },
    };

    res.on('close', () => {
      client.readyState = CLOSED;
      hub.leave(/** @type {any} */ (client));
    });
    sessions.touch(sessionId);
    logger?.info({ sessionId }, 'HTTP listener connected');
    hub.join(session, /** @type {any} */ (client));
    return true;
  }

  return { handle };
}

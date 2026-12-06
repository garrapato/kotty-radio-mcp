// @ts-check
import { createUrlGuard } from '../security/urlGuard.js';
import { createUpstreamConnector } from './upstream.js';
import { SessionManager } from './sessionManager.js';
import { createHub } from './hub.js';
import { createWsServer } from './wsServer.js';
import { createHttpListener } from './httpListener.js';
import { startTranscoder, detectFfmpeg, assertFormatSupported } from './transcoder.js';

export { StreamError } from './errors.js';

/**
 * @typedef {object} StreamingOverrides  For tests only.
 * @property {import('../security/urlGuard.js').UrlGuard} [guard]
 * @property {number[]} [retryDelaysMs]
 * @property {number} [idleCloseMs]
 * @property {number} [dropCloseMs]
 * @property {number} [heartbeatMs]
 * @property {number} [idleTimeoutMs]
 * @property {string} [publicBaseUrl]
 * @property {import('./transcoder.js').FfmpegInfo} [ffmpegInfo]  Skip detection.
 */

/**
 * Wire URL guard + upstream connector + sessions + hub + WS server.
 *
 * @param {import('../config.js').Config} config
 * @param {{ logger?: import('pino').Logger } & StreamingOverrides} [deps]
 */
export function createStreaming(config, deps = {}) {
  const { logger } = deps;
  const guard = deps.guard ?? createUrlGuard();
  const connector = createUpstreamConnector({
    guard,
    userAgent: config.radioBrowser.userAgent,
    idleTimeoutMs: deps.idleTimeoutMs,
    logger: logger?.child({ component: 'upstream' }),
  });
  const sessions = new SessionManager({
    ttlSeconds: config.sessions.ttlSeconds,
    maxSessions: config.sessions.maxSessions,
    publicBaseUrl: deps.publicBaseUrl ?? config.publicBaseUrl,
  });
  const ffmpegPath = config.stream.ffmpegPath;
  /** @type {import('./transcoder.js').FfmpegInfo | undefined} */
  let ffmpegInfo = deps.ffmpegInfo;

  const hub = createHub({
    connector,
    transcoderFactory: (format) =>
      startTranscoder({ ffmpegPath, format, logger: logger?.child({ component: 'ffmpeg' }) }),
    maxBuffer: config.stream.wsMaxBuffer,
    retryDelaysMs: deps.retryDelaysMs,
    idleCloseMs: deps.idleCloseMs,
    dropCloseMs: deps.dropCloseMs,
    logger: logger?.child({ component: 'hub' }),
  });
  // Sessions with listeners never expire under them (see SessionManager.sweep).
  sessions.isActive = (id) => hub.clientCount(id) > 0;
  const ws = createWsServer({
    sessions,
    hub,
    allowedOrigins: config.allowedOrigins,
    maxClientsPerSession: config.sessions.maxClientsPerSession,
    heartbeatMs: deps.heartbeatMs,
    logger: logger?.child({ component: 'ws' }),
  });

  // GET /listen/:id?token= — the same audio over plain HTTP (for <audio>).
  const listener = createHttpListener({
    sessions,
    hub,
    maxClientsPerSession: config.sessions.maxClientsPerSession,
    logger: logger?.child({ component: 'listen' }),
  });

  return {
    guard,
    connector,
    sessions,
    hub,
    ws,
    listener,
    /**
     * Detect ffmpeg once (at startup). Never throws.
     *
     * @returns {Promise<import('./transcoder.js').FfmpegInfo>}
     */
    async detectFfmpeg() {
      ffmpegInfo = await detectFfmpeg(ffmpegPath);
      return ffmpegInfo;
    },
    /** @returns {import('./transcoder.js').FfmpegInfo | undefined} */
    get ffmpeg() {
      return ffmpegInfo;
    },
    /**
     * Throws FFMPEG_NOT_AVAILABLE if `format` cannot be produced.
     *
     * @param {import('./sessionManager.js').AudioFormat} format
     */
    assertFormatAvailable(format) {
      assertFormatSupported(ffmpegInfo, format);
    },
    /** Close WS clients (1001), upstreams and timers. */
    shutdown() {
      hub.shutdown();
      ws.close();
      sessions.closeAll('shutdown');
      sessions.dispose();
    },
  };
}

/** @typedef {ReturnType<typeof createStreaming>} Streaming */

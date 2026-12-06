// @ts-check
import { pipeline } from 'node:stream';
import { IcyParser } from './icyParser.js';
import { StreamError } from './errors.js';
import { OUTPUTS } from './transcoder.js';
import { createFramer } from './framing.js';

/** WebSocket readyState OPEN (avoid importing ws here). */
const OPEN = 1;

/** Custom WS close codes (4000–4999 are application-defined). */
export const CLOSE_CODES = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  UPSTREAM_FAILED: 4002,
  TOO_SLOW: 4008,
});

const MIME_BY_CODEC = /** @type {Record<string, string>} */ ({
  MP3: 'audio/mpeg',
  AAC: 'audio/aac',
  'AAC+': 'audio/aac',
  OGG: 'audio/ogg',
  OPUS: 'audio/ogg',
  FLAC: 'audio/flac',
});
const MIME_ALIASES = /** @type {Record<string, string>} */ ({
  'audio/mp3': 'audio/mpeg',
  'audio/mpeg3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'audio/aacp': 'audio/aac',
  'audio/x-aac': 'audio/aac',
  'application/ogg': 'audio/ogg',
});

/**
 * MIME type for a passthrough stream: upstream Content-Type when it is an
 * audio type, otherwise derived from radio-browser's codec field.
 *
 * @param {string} contentType
 * @param {string | undefined} codec
 * @returns {string}
 */
export function passthroughMime(contentType, codec) {
  const ct = MIME_ALIASES[contentType] ?? contentType;
  if (ct.startsWith('audio/')) return ct;
  return MIME_BY_CODEC[(codec ?? '').toUpperCase()] ?? 'application/octet-stream';
}

/**
 * @typedef {import('ws').WebSocket} WebSocket
 * @typedef {import('./sessionManager.js').Session} Session
 *
 * @typedef {object} ClientState
 * @property {string} sessionId
 * @property {boolean} ready
 * @property {number | null} droppingSince
 * @property {number} dropped
 * @property {boolean} synced  Has received the stream from a decodable start.
 *
 * @typedef {object} Channel
 * @property {string} key
 * @property {string} stationId
 * @property {import('./sessionManager.js').AudioFormat} format
 * @property {string[]} streamUrls
 * @property {string | undefined} codec
 * @property {Map<WebSocket, ClientState>} clients
 * @property {'connecting' | 'live' | 'reconnecting' | 'closed'} state
 * @property {string | undefined} mime
 * @property {{ title: string, at: number } | undefined} nowPlaying
 * @property {number} attempt
 * @property {number} gen            Incremented per upstream connection.
 * @property {import('./framing.js').Framer} framer  Per upstream connection.
 * @property {AbortController | undefined} abort
 * @property {(() => void) | undefined} closeUpstream
 * @property {NodeJS.Timeout | undefined} idleTimer
 * @property {NodeJS.Timeout | undefined} retryTimer
 */

/**
 * @typedef {object} HubOptions
 * @property {import('./upstream.js').UpstreamConnector} connector
 * @property {number} maxBuffer          WS_MAX_BUFFER: drop audio above this.
 * @property {number} [dropCloseMs]      Close a client that stays slow this long.
 * @property {number} [idleCloseMs]      Close upstream after the last client leaves.
 * @property {number[]} [retryDelaysMs]  Backoff schedule; its length is the max attempts.
 * @property {() => number} [now]
 * @property {import('pino').Logger} [logger]
 * @property {(format: import('./transcoder.js').TranscodedFormat) => import('./transcoder.js').Transcoder} [transcoderFactory]
 *   Spawns ffmpeg for non-passthrough formats.
 */

/**
 * Fan-out hub: ONE upstream connection per (stationId, format), shared by
 * every WebSocket client listening to it.
 *
 * @param {HubOptions} opts
 */
export function createHub({
  connector,
  maxBuffer,
  dropCloseMs = 10_000,
  idleCloseMs = 15_000,
  retryDelaysMs = [1000, 2000, 4000, 8000, 16_000],
  transcoderFactory,
  now = Date.now,
  logger,
}) {
  /** @type {Map<string, Channel>} */
  const channels = new Map();
  /** @type {Map<WebSocket, Channel>} */
  const channelOf = new Map();
  let upstreamConnections = 0;

  /**
   * @param {WebSocket} ws
   * @param {Record<string, unknown>} msg
   */
  function sendJson(ws, msg) {
    if (ws.readyState === OPEN) ws.send(JSON.stringify(msg));
  }

  /**
   * @param {Channel} ch
   * @param {Record<string, unknown>} msg
   */
  function broadcastJson(ch, msg) {
    for (const ws of ch.clients.keys()) sendJson(ws, msg);
  }

  /**
   * @param {Channel} ch
   * @param {WebSocket} ws
   * @param {ClientState} st
   */
  function sendReady(ch, ws, st) {
    if (st.ready || !ch.mime) return;
    st.ready = true;
    const out = ch.format === 'passthrough' ? undefined : OUTPUTS[ch.format];
    sendJson(ws, {
      type: 'ready',
      format: ch.format,
      mime: ch.mime,
      ...(out?.sampleRate ? { sampleRate: out.sampleRate, channels: out.channels } : {}),
    });
    if (ch.nowPlaying) sendJson(ws, { type: 'metadata', ...ch.nowPlaying });
  }

  /**
   * @param {Channel} ch
   * @param {Buffer} chunk
   */
  function broadcastAudio(ch, chunk) {
    const t = now();
    for (const seg of ch.framer.push(chunk)) {
      for (const [ws, st] of ch.clients) {
        if (ws.readyState !== OPEN || !st.ready) continue;
        if (ws.bufferedAmount > maxBuffer) {
          // Live radio: skipping is better than piling up latency/memory.
          // The client resumes at the next point where it can decode again.
          st.dropped += 1;
          st.synced = false;
          st.droppingSince ??= t;
          if (t - st.droppingSince > dropCloseMs) {
            logger?.info({ dropped: st.dropped }, 'closing slow WS client');
            removeClient(ws, { code: CLOSE_CODES.TOO_SLOW, reason: 'Client too slow' });
          }
          continue;
        }
        st.droppingSince = null;
        if (!st.synced) {
          if (!seg.sync) continue;
          if (ch.framer.header) ws.send(ch.framer.header, { binary: true });
          st.synced = true;
        }
        ws.send(seg.data, { binary: true });
      }
    }
  }

  /**
   * @param {Channel} ch
   */
  function teardownUpstream(ch) {
    ch.gen += 1;
    ch.abort?.abort();
    ch.abort = undefined;
    ch.closeUpstream?.();
    ch.closeUpstream = undefined;
    if (ch.retryTimer) clearTimeout(ch.retryTimer);
    ch.retryTimer = undefined;
  }

  /**
   * @param {Channel} ch
   */
  function destroyChannel(ch) {
    if (ch.state === 'closed') return;
    ch.state = 'closed';
    teardownUpstream(ch);
    if (ch.idleTimer) clearTimeout(ch.idleTimer);
    channels.delete(ch.key);
    logger?.debug({ channel: ch.key }, 'channel closed');
  }

  /**
   * @param {Channel} ch
   * @param {StreamError} err
   */
  function failChannel(ch, err) {
    logger?.warn({ channel: ch.key, code: err.code, msg: err.message }, 'upstream failed');
    broadcastJson(ch, { type: 'error', code: err.code, message: err.message });
    broadcastJson(ch, { type: 'ended', reason: 'upstream_failed' });
    for (const ws of [...ch.clients.keys()]) {
      ch.clients.delete(ws);
      channelOf.delete(ws);
      ws.close(CLOSE_CODES.UPSTREAM_FAILED, 'Upstream failed');
    }
    destroyChannel(ch);
  }

  /**
   * @param {Channel} ch
   * @param {unknown} error
   * @param {number} gen
   */
  function onUpstreamFailure(ch, error, gen) {
    if (gen !== ch.gen || ch.state === 'closed') return; // stale connection
    teardownUpstream(ch);
    const err =
      error instanceof StreamError
        ? error
        : new StreamError(
            'UPSTREAM_NETWORK',
            String(/** @type {any} */ (error)?.message ?? error),
            {
              retryable: true,
            },
          );
    if (!err.retryable || ch.attempt >= retryDelaysMs.length) {
      failChannel(
        ch,
        err.retryable
          ? new StreamError(
              'UPSTREAM_FAILED',
              `Gave up after ${ch.attempt} reconnection attempts: ${err.message}`,
            )
          : err,
      );
      return;
    }
    const delay = retryDelaysMs[ch.attempt];
    ch.attempt += 1;
    ch.state = 'reconnecting';
    logger?.info(
      { channel: ch.key, attempt: ch.attempt, delay, code: err.code },
      'upstream reconnecting',
    );
    broadcastJson(ch, { type: 'reconnecting', attempt: ch.attempt });
    ch.retryTimer = setTimeout(() => {
      ch.retryTimer = undefined;
      void connect(ch);
    }, delay);
    ch.retryTimer.unref?.();
  }

  /**
   * @param {Channel} ch
   */
  async function connect(ch) {
    if (ch.state === 'closed') return;
    const gen = ++ch.gen;
    const abort = new AbortController();
    ch.abort = abort;
    if (ch.state !== 'reconnecting') ch.state = 'connecting';

    /** @type {import('./upstream.js').UpstreamResponse} */
    let res;
    try {
      // HLS is only accepted when ffmpeg will remux/transcode it.
      res = await connector.open(ch.streamUrls, {
        signal: abort.signal,
        hls: ch.format !== 'passthrough',
      });
    } catch (err) {
      onUpstreamFailure(ch, err, gen);
      return;
    }
    if (gen !== ch.gen || ch.state === 'closed') {
      res.close();
      return;
    }
    upstreamConnections += 1;
    ch.framer = createFramer(ch.format);
    ch.closeUpstream = res.close;
    ch.mime =
      ch.format === 'passthrough'
        ? passthroughMime(res.contentType, ch.codec)
        : OUTPUTS[ch.format].mime;
    ch.state = 'live';
    logger?.info(
      {
        channel: ch.key,
        mime: ch.mime,
        icy: !!res.icyMetaInt,
        hls: res.contentType.includes('mpegurl'),
      },
      'upstream connected',
    );

    /** @type {import('node:stream').Readable} */
    let audio = res.body;
    if (res.icyMetaInt) {
      const parser = new IcyParser(res.icyMetaInt);
      parser.on('metadata', (/** @type {{ title?: string }} */ { title }) => {
        if (gen !== ch.gen || !title || title === ch.nowPlaying?.title) return;
        ch.nowPlaying = { title, at: now() };
        broadcastJson(ch, { type: 'metadata', ...ch.nowPlaying });
      });
      pipeline(res.body, parser, () => {});
      audio = parser;
    }

    if (ch.format !== 'passthrough') {
      if (!transcoderFactory) {
        onUpstreamFailure(
          ch,
          new StreamError('FFMPEG_NOT_AVAILABLE', `Format "${ch.format}" needs ffmpeg`),
          gen,
        );
        return;
      }
      const tx = transcoderFactory(ch.format);
      // If the upstream fails, ffmpeg's stdin is closed: it flushes and exits,
      // and the end of its output triggers the normal reconnect path.
      // A source failure (HTTP error, SSRF refusal, bad HLS) is reported as
      // itself, not as the "invalid data" ffmpeg would see on a truncated stdin.
      pipeline(audio, tx.input, (err) => {
        if (err && err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          onUpstreamFailure(ch, err, gen);
        }
      });
      audio = tx.output;
      const closeSource = res.close;
      ch.closeUpstream = () => {
        closeSource();
        tx.kill();
      };
    }

    for (const [ws, st] of ch.clients) sendReady(ch, ws, st);

    audio.on('data', (/** @type {Buffer} */ chunk) => {
      if (gen !== ch.gen) return;
      ch.attempt = 0; // data flowing again: reset the retry budget
      broadcastAudio(ch, chunk);
    });
    audio.once('error', (err) => onUpstreamFailure(ch, err, gen));
    audio.once('end', () =>
      onUpstreamFailure(
        ch,
        new StreamError('UPSTREAM_NETWORK', 'Upstream ended', { retryable: true }),
        gen,
      ),
    );
    audio.once('close', () =>
      onUpstreamFailure(
        ch,
        new StreamError('UPSTREAM_NETWORK', 'Upstream closed', { retryable: true }),
        gen,
      ),
    );
    // The connector leaves the socket explicitly paused after reading the
    // headers, and a 'data' listener alone does not resume such a stream.
    audio.resume();
  }

  /**
   * @param {WebSocket} ws
   * @param {{ code?: number, reason?: string, ended?: string }} [opts]
   */
  function removeClient(ws, { code, reason, ended } = {}) {
    const ch = channelOf.get(ws);
    channelOf.delete(ws);
    if (ch) {
      ch.clients.delete(ws);
      if (ch.clients.size === 0 && ch.state !== 'closed' && !ch.idleTimer) {
        ch.idleTimer = setTimeout(() => {
          ch.idleTimer = undefined;
          if (ch.clients.size === 0) destroyChannel(ch);
        }, idleCloseMs);
        ch.idleTimer.unref?.();
      }
    }
    if (ended) sendJson(ws, { type: 'ended', reason: ended });
    if (code !== undefined && ws.readyState === OPEN) ws.close(code, reason);
  }

  return {
    /**
     * Attach a WebSocket to the session's channel, opening the upstream if
     * needed.
     *
     * @param {Session} session
     * @param {WebSocket} ws
     */
    join(session, ws) {
      const key = `${session.station.id}:${session.format}`;
      let ch = channels.get(key);
      if (!ch) {
        ch = {
          key,
          stationId: session.station.id,
          format: session.format,
          streamUrls: session.streamUrls,
          codec: session.station.codec,
          clients: new Map(),
          state: 'connecting',
          mime: undefined,
          nowPlaying: undefined,
          attempt: 0,
          gen: 0,
          framer: createFramer(session.format),
          abort: undefined,
          closeUpstream: undefined,
          idleTimer: undefined,
          retryTimer: undefined,
        };
        channels.set(key, ch);
        void connect(ch);
      }
      if (ch.idleTimer) {
        clearTimeout(ch.idleTimer);
        ch.idleTimer = undefined;
      }
      /** @type {ClientState} */
      const st = {
        sessionId: session.id,
        ready: false,
        droppingSince: null,
        dropped: 0,
        synced: false,
      };
      ch.clients.set(ws, st);
      channelOf.set(ws, ch);
      if (ch.state === 'live') sendReady(ch, ws, st);
    },

    /**
     * Detach a client (it disconnected or asked to stop).
     *
     * @param {WebSocket} ws
     * @param {{ code?: number, reason?: string, ended?: string }} [opts]
     */
    leave(ws, opts) {
      removeClient(ws, opts);
    },

    /**
     * Disconnect every client of a session (stop_stream / expiry).
     *
     * @param {string} sessionId
     * @param {string} reason
     */
    endSession(sessionId, reason) {
      for (const ch of channels.values()) {
        for (const [ws, st] of [...ch.clients]) {
          if (st.sessionId === sessionId) {
            removeClient(ws, { code: CLOSE_CODES.NORMAL, reason, ended: reason });
          }
        }
      }
    },

    /**
     * @param {string} sessionId
     * @returns {number}
     */
    clientCount(sessionId) {
      let n = 0;
      for (const ch of channels.values()) {
        for (const st of ch.clients.values()) if (st.sessionId === sessionId) n += 1;
      }
      return n;
    },

    /**
     * Current state of the channel a session plays.
     *
     * @param {Session} session
     */
    status(session) {
      const ch = channels.get(`${session.station.id}:${session.format}`);
      return {
        state: ch?.state ?? 'idle',
        mime: ch?.mime,
        nowPlaying: ch?.nowPlaying,
        listeners: ch?.clients.size ?? 0,
      };
    },

    stats() {
      let clients = 0;
      for (const ch of channels.values()) clients += ch.clients.size;
      return { channels: channels.size, clients, upstreamConnections };
    },

    /** Close every client (1001) and upstream. */
    shutdown() {
      for (const ch of [...channels.values()]) {
        for (const ws of [...ch.clients.keys()]) {
          removeClient(ws, {
            code: CLOSE_CODES.GOING_AWAY,
            reason: 'Server shutting down',
            ended: 'shutdown',
          });
        }
        destroyChannel(ch);
      }
    },
  };
}

/** @typedef {ReturnType<typeof createHub>} Hub */

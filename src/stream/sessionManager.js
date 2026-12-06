// @ts-check
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';

/**
 * @typedef {'passthrough' | import('./transcoder.js').TranscodedFormat} AudioFormat
 *
 * @typedef {object} SessionStation
 * @property {string} id
 * @property {string} name
 * @property {string} [country]
 * @property {string[]} [tags]
 * @property {string} [codec]
 * @property {boolean} [hls]
 *
 * @typedef {object} Session
 * @property {string} id
 * @property {AudioFormat} format
 * @property {SessionStation} station
 * @property {string[]} streamUrls  Resolved URLs from radio-browser, never user input.
 * @property {number} createdAt
 * @property {number} expiresAt
 */

export class SessionError extends Error {
  /**
   * @param {'SESSION_LIMIT' | 'SESSION_NOT_FOUND'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}

/** @param {string} s */
const digest = (s) => createHash('sha256').update(s).digest();

/**
 * Playback sessions: random id + secret token, TTL, renewal on reconnect.
 * Emits 'closed' (session, reason) when a session ends for any reason.
 */
export class SessionManager extends EventEmitter {
  /** @type {Map<string, Session & { tokenDigest: Buffer }>} */
  #sessions = new Map();
  #ttlMs;
  #maxSessions;
  #publicBaseUrl;
  #now;
  /** @type {NodeJS.Timeout | undefined} */
  #sweeper;

  /**
   * @param {{ ttlSeconds: number, maxSessions: number, publicBaseUrl: string,
   *           now?: () => number, sweepIntervalMs?: number }} opts
   */
  constructor({
    ttlSeconds,
    maxSessions,
    publicBaseUrl,
    now = Date.now,
    sweepIntervalMs = 60_000,
  }) {
    super();
    this.#ttlMs = ttlSeconds * 1000;
    this.#maxSessions = maxSessions;
    this.#publicBaseUrl = publicBaseUrl.replace(/\/+$/, '');
    this.#now = now;
    if (sweepIntervalMs > 0) {
      this.#sweeper = setInterval(() => this.sweep(), sweepIntervalMs);
      this.#sweeper.unref();
    }
  }

  get size() {
    return this.#sessions.size;
  }

  /**
   * @param {{ station: SessionStation, streamUrls: string[], format: AudioFormat }} input
   * @returns {{ session: Session, token: string, wsUrl: string }}
   */
  create({ station, streamUrls, format }) {
    this.sweep();
    if (this.#sessions.size >= this.#maxSessions) {
      throw new SessionError('SESSION_LIMIT', `Too many open sessions (max ${this.#maxSessions})`);
    }
    const token = randomBytes(24).toString('base64url');
    const now = this.#now();
    const session = {
      id: randomUUID(),
      format,
      station,
      streamUrls: [...streamUrls],
      createdAt: now,
      expiresAt: now + this.#ttlMs,
    };
    this.#sessions.set(session.id, { ...session, tokenDigest: digest(token) });
    return { session, token, wsUrl: this.wsUrl(session.id, token) };
  }

  /**
   * @param {string} id
   * @param {string} token
   */
  wsUrl(id, token) {
    return `${this.#publicBaseUrl}/stream/${id}?token=${encodeURIComponent(token)}`;
  }

  /**
   * @param {string} id
   * @returns {Session | undefined}
   */
  get(id) {
    const s = this.#sessions.get(id);
    if (!s) return undefined;
    if (s.expiresAt <= this.#now()) {
      this.close(id, 'expired');
      return undefined;
    }
    const { tokenDigest: _omit, ...pub } = s;
    return pub;
  }

  /**
   * Constant-time token check. Digests make lengths equal for timingSafeEqual.
   *
   * @param {string} id
   * @param {string | null | undefined} token
   * @returns {boolean}
   */
  verify(id, token) {
    const s = this.#sessions.get(id);
    if (!s || typeof token !== 'string' || token.length === 0) return false;
    if (s.expiresAt <= this.#now()) {
      this.close(id, 'expired');
      return false;
    }
    return timingSafeEqual(s.tokenDigest, digest(token));
  }

  /**
   * Renew the TTL (called when a client (re)connects).
   *
   * @param {string} id
   * @returns {number | undefined} New expiry timestamp.
   */
  touch(id) {
    const s = this.#sessions.get(id);
    if (!s) return undefined;
    s.expiresAt = this.#now() + this.#ttlMs;
    return s.expiresAt;
  }

  /**
   * @param {string} id
   * @param {string} [reason]
   * @returns {boolean}
   */
  close(id, reason = 'stopped') {
    const s = this.#sessions.get(id);
    if (!s) return false;
    this.#sessions.delete(id);
    const { tokenDigest: _omit, ...pub } = s;
    this.emit('closed', pub, reason);
    return true;
  }

  /**
   * Close expired sessions. A session with connected listeners is renewed
   * instead: a radio can play for hours, longer than SESSION_TTL.
   */
  sweep() {
    const now = this.#now();
    for (const [id, s] of this.#sessions) {
      if (s.expiresAt > now) continue;
      if (this.isActive?.(id)) this.touch(id);
      else this.close(id, 'expired');
    }
  }

  /** @type {((id: string) => boolean) | undefined} Set by the streaming wiring. */
  isActive = undefined;

  /** @returns {Session[]} */
  list() {
    return [...this.#sessions.keys()].map((id) => this.get(id)).filter((s) => s !== undefined);
  }

  /** @param {string} [reason] */
  closeAll(reason = 'shutdown') {
    for (const id of [...this.#sessions.keys()]) this.close(id, reason);
  }

  dispose() {
    if (this.#sweeper) clearInterval(this.#sweeper);
  }
}

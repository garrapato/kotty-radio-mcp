// @ts-check

/**
 * @typedef {'UNSAFE_UPSTREAM' | 'UPSTREAM_HTTP' | 'UPSTREAM_TIMEOUT' | 'UPSTREAM_NETWORK' | 'UPSTREAM_TLS'
 *   | 'TOO_MANY_REDIRECTS' | 'NOT_AUDIO' | 'HLS_REQUIRES_FFMPEG' | 'PLAYLIST_EMPTY'
 *   | 'INVALID_RESPONSE' | 'UPSTREAM_FAILED'} StreamErrorCode
 */

export class StreamError extends Error {
  /**
   * @param {StreamErrorCode} code
   * @param {string} message
   * @param {{ retryable?: boolean, status?: number, cause?: unknown }} [opts]
   */
  constructor(code, message, { retryable = false, status, cause } = {}) {
    super(message, { cause });
    this.name = 'StreamError';
    this.code = code;
    /** Whether reconnecting to the same upstream might succeed later. */
    this.retryable = retryable;
    this.status = status;
  }
}

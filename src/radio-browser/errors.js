// @ts-check

/**
 * @typedef {'UPSTREAM_TIMEOUT' | 'UPSTREAM_NETWORK' | 'UPSTREAM_HTTP' | 'INVALID_RESPONSE'
 *   | 'NOT_FOUND' | 'INVALID_ARGUMENT' | 'NO_SERVER_AVAILABLE'} RadioBrowserErrorCode
 */

export class RadioBrowserError extends Error {
  /**
   * @param {RadioBrowserErrorCode} code
   * @param {string} message
   * @param {{ retryable?: boolean, status?: number, server?: string, cause?: unknown }} [opts]
   */
  constructor(code, message, { retryable = false, status, server, cause } = {}) {
    super(message, { cause });
    this.name = 'RadioBrowserError';
    this.code = code;
    /** Whether another mirror might succeed. */
    this.retryable = retryable;
    this.status = status;
    this.server = server;
  }
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryable(err) {
  return err instanceof RadioBrowserError && err.retryable;
}

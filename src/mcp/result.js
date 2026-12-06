// @ts-check
import { RadioBrowserError } from '../radio-browser/errors.js';
import { StreamError } from '../stream/errors.js';
import { SessionError } from '../stream/sessionManager.js';

/**
 * @typedef {import('@modelcontextprotocol/sdk/types.js').CallToolResult} CallToolResult
 */

/**
 * Successful tool result: JSON text for clients that only read `content`,
 * plus `structuredContent` for those that support it.
 *
 * @param {Record<string, unknown>} data
 * @returns {CallToolResult}
 */
export function jsonResult(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

/**
 * Error codes we are willing to surface to the LLM verbatim. Anything else is
 * reported as INTERNAL_ERROR so we never leak stack traces or internals.
 */
const PUBLIC_CODES = new Set([
  'NOT_FOUND',
  'INVALID_ARGUMENT',
  'NO_SERVER_AVAILABLE',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_NETWORK',
  'UPSTREAM_HTTP',
  'INVALID_RESPONSE',
  'UNSAFE_UPSTREAM',
  'HLS_REQUIRES_FFMPEG',
  'FFMPEG_NOT_AVAILABLE',
  'NO_STREAM_URL',
  'SESSION_LIMIT',
  'SESSION_NOT_FOUND',
]);

/**
 * @param {unknown} err
 * @returns {err is ToolError | RadioBrowserError | StreamError | SessionError}
 */
function isExpected(err) {
  return (
    err instanceof ToolError ||
    err instanceof RadioBrowserError ||
    err instanceof StreamError ||
    err instanceof SessionError
  );
}

/**
 * @param {unknown} err
 * @returns {CallToolResult}
 */
export function errorResult(err) {
  const code = isExpected(err) && PUBLIC_CODES.has(err.code) ? err.code : 'INTERNAL_ERROR';
  const message =
    code === 'INTERNAL_ERROR'
      ? 'Unexpected error while handling the request'
      : /** @type {Error} */ (err).message;
  const error = { code, message };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error }) }],
    structuredContent: { error },
  };
}

export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

/**
 * Wrap a tool handler so every exception becomes an `isError` result (and
 * gets logged) instead of a protocol-level error.
 *
 * @template A
 * @param {string} name
 * @param {import('pino').Logger | undefined} logger
 * @param {(args: A) => Promise<Record<string, unknown>>} handler
 * @returns {(args: A) => Promise<CallToolResult>}
 */
export function toolHandler(name, logger, handler) {
  return async (args) => {
    const started = Date.now();
    try {
      const data = await handler(args);
      logger?.debug({ tool: name, ms: Date.now() - started }, 'tool ok');
      return jsonResult(data);
    } catch (err) {
      logger?.[isExpected(err) ? 'info' : 'error']({ tool: name, err }, 'tool failed');
      return errorResult(err);
    }
  };
}

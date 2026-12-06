// @ts-check
import pino from 'pino';

/**
 * Paths whose values must never appear in logs (session tokens, auth headers).
 */
export const REDACT_PATHS = [
  'token',
  '*.token',
  'authorization',
  '*.authorization',
  'headers.authorization',
  '*.headers.authorization',
  'mcpAuthToken',
  '*.mcpAuthToken',
];

/**
 * Create a pino logger that ALWAYS writes to stderr (fd 2). stdout is reserved
 * for the MCP stdio transport; any stray byte there corrupts the protocol.
 *
 * @param {{ level?: string, destination?: import('pino').DestinationStream }} [opts]
 * @returns {import('pino').Logger}
 */
export function createLogger({ level = 'info', destination } = {}) {
  return pino(
    {
      name: 'kotty-radio-mcp',
      level,
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    },
    destination ?? pino.destination({ dest: 2, sync: true }),
  );
}

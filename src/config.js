// @ts-check
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** @type {string} */
export const VERSION = pkg.version;

export const DEFAULT_USER_AGENT = `kotty-radio-mcp/${VERSION} (+https://github.com/garrapato/kotty-radio-mcp)`;

/**
 * Static fallback list of radio-browser mirrors, used only when DNS discovery
 * and /json/servers both fail.
 */
// Checked 2026-12-03: de1 and de2 resolve to the same IP; fi1 and nl1 no longer
// exist. all.api is the round-robin name (valid certificate) and keeps working
// if the per-mirror names change.
export const FALLBACK_SERVERS = Object.freeze([
  'de1.api.radio-browser.info',
  'de2.api.radio-browser.info',
  'all.api.radio-browser.info',
]);

export const AUDIO_FORMATS = /** @type {const} */ ([
  'passthrough',
  'mp3',
  'opus',
  'pcm16',
  'pcm16_24k_mono',
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * @param {string} host
 * @returns {boolean}
 */
export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
}

const csv = z.string().transform((s) =>
  s
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean),
);

const positiveInt = z.coerce.number().int().positive();

const envSchema = z
  .object({
    MCP_TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
    HTTP_HOST: z.string().min(1).default('127.0.0.1'),
    HTTP_PORT: z.coerce.number().int().min(0).max(65535).default(8787),
    PUBLIC_BASE_URL: z
      .string()
      .url()
      .refine((u) => /^wss?:\/\//.test(u), 'PUBLIC_BASE_URL must start with ws:// or wss://')
      .optional(),
    MCP_AUTH_TOKEN: z.string().min(16, 'MCP_AUTH_TOKEN must be at least 16 characters').optional(),
    ALLOWED_ORIGINS: csv.default([]),
    MCP_ALLOWED_HOSTS: csv.default([]),
    RB_USER_AGENT: z.string().min(1).default(DEFAULT_USER_AGENT),
    RB_TIMEOUT_MS: positiveInt.default(5000),
    SESSION_TTL: positiveInt.default(7200),
    MAX_SESSIONS: positiveInt.default(50),
    MAX_CLIENTS_PER_SESSION: positiveInt.default(5),
    WS_MAX_BUFFER: positiveInt.default(1024 * 1024),
    FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
    DEFAULT_FORMAT: z.enum(AUDIO_FORMATS).default('passthrough'),
    WEB_API: z.enum(['true', 'false', '1', '0']).default('false'),
    WEB_ALLOWED_ORIGINS: csv.default([]),
    WEB_TRUST_PROXY: z.enum(['true', 'false', '1', '0']).default('false'),
    WEB_RATE_LIMIT: positiveInt.default(120),
    WEB_PLAY_RATE_LIMIT: positiveInt.default(10),
    WEB_SESSIONS_PER_CLIENT: positiveInt.default(2),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
  })
  .superRefine((env, ctx) => {
    if (env.MCP_TRANSPORT === 'http' && !isLoopbackHost(env.HTTP_HOST) && !env.MCP_AUTH_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['MCP_AUTH_TOKEN'],
        message: 'MCP_AUTH_TOKEN is required when MCP_TRANSPORT=http and HTTP_HOST is not loopback',
      });
    }
  });

/**
 * @typedef {object} Config
 * @property {'stdio' | 'http'} transport
 * @property {{ host: string, port: number }} http
 * @property {string} publicBaseUrl
 * @property {string | undefined} mcpAuthToken
 * @property {string[]} allowedOrigins
 * @property {string[]} mcpAllowedHosts  If set, the only Host names (besides loopback) /mcp accepts.
 * @property {{ userAgent: string, timeoutMs: number, fallbackServers: readonly string[] }} radioBrowser
 * @property {{ ttlSeconds: number, maxSessions: number, maxClientsPerSession: number }} sessions
 * @property {{ wsMaxBuffer: number, ffmpegPath: string, defaultFormat: typeof AUDIO_FORMATS[number] }} stream
 * @property {{ enabled: boolean, allowedOrigins: string[], trustProxy: boolean,
 *   requestsPerMinute: number, playsPerMinute: number, sessionsPerClient: number }} web
 *   Public browser API (/api/v1) — off unless WEB_API=true.
 * @property {string} logLevel
 * @property {string} version
 */

/**
 * Build a validated config object from an env-like record. Pure: does not read
 * process.env unless passed in, so it is easy to test.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Config}
 */
export function loadConfig(env = process.env) {
  // Treat empty strings as "unset" so `FOO=` in .env falls back to defaults.
  /** @type {Record<string, string>} */
  const cleaned = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && v.trim() !== '') cleaned[k] = v.trim();
  }

  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${details}`);
  }
  const e = result.data;

  const displayHost = isLoopbackHost(e.HTTP_HOST) ? 'localhost' : e.HTTP_HOST;
  const publicBaseUrl = (e.PUBLIC_BASE_URL ?? `ws://${displayHost}:${e.HTTP_PORT}`).replace(
    /\/+$/,
    '',
  );

  return Object.freeze({
    transport: e.MCP_TRANSPORT,
    http: { host: e.HTTP_HOST, port: e.HTTP_PORT },
    publicBaseUrl,
    mcpAuthToken: e.MCP_AUTH_TOKEN,
    allowedOrigins: e.ALLOWED_ORIGINS,
    mcpAllowedHosts: e.MCP_ALLOWED_HOSTS.map((h) => h.toLowerCase()),
    radioBrowser: {
      userAgent: e.RB_USER_AGENT,
      timeoutMs: e.RB_TIMEOUT_MS,
      fallbackServers: FALLBACK_SERVERS,
    },
    sessions: {
      ttlSeconds: e.SESSION_TTL,
      maxSessions: e.MAX_SESSIONS,
      maxClientsPerSession: e.MAX_CLIENTS_PER_SESSION,
    },
    stream: {
      wsMaxBuffer: e.WS_MAX_BUFFER,
      ffmpegPath: e.FFMPEG_PATH,
      defaultFormat: e.DEFAULT_FORMAT,
    },
    web: {
      enabled: e.WEB_API === 'true' || e.WEB_API === '1',
      allowedOrigins: e.WEB_ALLOWED_ORIGINS,
      trustProxy: e.WEB_TRUST_PROXY === 'true' || e.WEB_TRUST_PROXY === '1',
      requestsPerMinute: e.WEB_RATE_LIMIT,
      playsPerMinute: e.WEB_PLAY_RATE_LIMIT,
      sessionsPerClient: e.WEB_SESSIONS_PER_CLIENT,
    },
    logLevel: e.LOG_LEVEL,
    version: VERSION,
  });
}

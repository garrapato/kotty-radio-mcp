#!/usr/bin/env node
// @ts-check
import './checkNode.js'; // must stay the first import
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createRadioBrowser } from './radio-browser/index.js';
import { createMcpServer } from './mcp/server.js';
import { startStdio, createHttpMcpHandler, allowedHostnames, MCP_PATH } from './mcp/transports.js';
import { createStreaming } from './stream/index.js';
import { createHttpServer, listen } from './httpServer.js';
import { createWebApi } from './web/api.js';

// Load .env if present. Real env vars take precedence.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

/** @type {import('./config.js').Config} */
let config;
try {
  config = loadConfig();
} catch (err) {
  // Logger is not configured yet; stderr only.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const logger = createLogger({ level: config.logLevel });

logger.info(
  {
    version: config.version,
    transport: config.transport,
    http: config.http,
    publicBaseUrl: config.publicBaseUrl,
  },
  'kotty-radio-mcp starting',
);

const { client } = createRadioBrowser(config, { logger });
const streaming = createStreaming(config, { logger });
const newMcpServer = () =>
  createMcpServer({
    client,
    logger,
    streaming,
    defaultFormat: config.stream.defaultFormat,
    assertFormatAvailable: (format) => streaming.assertFormatAvailable(format),
  });

const ffmpeg = await streaming.detectFfmpeg();
if (ffmpeg.available) {
  logger.info({ version: ffmpeg.version, formats: ffmpeg.formats }, 'ffmpeg detected');
} else {
  logger.warn(
    { path: ffmpeg.path, error: ffmpeg.error },
    'ffmpeg not found: only "passthrough" format (no HLS stations) will be available',
  );
}

const httpMcp =
  config.transport === 'http'
    ? createHttpMcpHandler({
        createServer: newMcpServer,
        authToken: config.mcpAuthToken,
        allowedHosts: allowedHostnames({
          bindHost: config.http.host,
          publicBaseUrl: config.publicBaseUrl,
          only: config.mcpAllowedHosts,
        }),
        allowedOrigins: config.allowedOrigins,
        logger: logger.child({ component: 'mcp-http' }),
      })
    : undefined;
if (httpMcp && !config.mcpAuthToken) {
  logger.warn('MCP over HTTP without MCP_AUTH_TOKEN: only acceptable on a loopback address');
}

const webApi = config.web.enabled
  ? createWebApi({
      client,
      streaming,
      assertFormatAvailable: (format) =>
        streaming.assertFormatAvailable(/** @type {any} */ (format)),
      allowedOrigins: config.web.allowedOrigins,
      trustProxy: config.web.trustProxy,
      requestsPerMinute: config.web.requestsPerMinute,
      playsPerMinute: config.web.playsPerMinute,
      sessionsPerClient: config.web.sessionsPerClient,
      logger: logger.child({ component: 'web-api' }),
    })
  : undefined;
if (webApi) {
  logger.info({ origins: config.web.allowedOrigins }, 'public web API enabled at /api/v1');
}

// HTTP/WS audio server; also hosts /health, /listen, and optionally /mcp and /api/v1.
const httpServer = createHttpServer({
  logger,
  routes: async (req, res) =>
    streaming.listener.handle(req, res) ||
    (webApi ? await webApi.handle(req, res) : false) ||
    (httpMcp ? await httpMcp.handle(req, res) : false),
  health: () => ({
    status: 'ok',
    version: config.version,
    transport: config.transport,
    ...(httpMcp ? { mcpSessions: httpMcp.size } : {}),
    radioBrowserServer: client.getActiveServer() ?? null,
    ffmpeg: streaming.ffmpeg
      ? {
          available: streaming.ffmpeg.available,
          version: streaming.ffmpeg.version ?? null,
          formats: streaming.ffmpeg.formats,
        }
      : null,
    sessions: streaming.sessions.size,
    ...streaming.hub.stats(),
  }),
});
streaming.ws.attach(httpServer);
try {
  const addr = await listen(httpServer, config.http.port, config.http.host);
  logger.info({ host: addr.address, port: addr.port }, 'HTTP/WS audio server listening');
} catch (err) {
  logger.fatal({ err }, 'cannot start HTTP/WS server');
  process.exit(1);
}

if (httpMcp) {
  logger.info(
    { path: MCP_PATH, auth: !!config.mcpAuthToken },
    'MCP server listening on Streamable HTTP',
  );
}
const stdio = httpMcp ? undefined : await startStdio(newMcpServer(), { logger });

let shuttingDown = false;
/**
 * @param {string} reason
 */
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason }, 'shutting down');
  const force = setTimeout(() => process.exit(1), 5000);
  force.unref();
  try {
    streaming.shutdown();
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(() => resolve(undefined)));
    await httpMcp?.close();
    await stdio?.close();
  } catch (err) {
    logger.error({ err }, 'error during shutdown');
  }
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
// The MCP client closed our stdin: nobody is listening any more.
if (stdio) process.stdin.on('end', () => void shutdown('stdin closed'));
process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled rejection'));

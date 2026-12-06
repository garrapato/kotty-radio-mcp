// @ts-check
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { sendJson } from '../httpServer.js';

/**
 * Connect the MCP server over stdio. stdout belongs to the protocol from here
 * on: nothing else may write to it.
 *
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ logger?: import('pino').Logger }} [opts]
 */
export async function startStdio(server, { logger } = {}) {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger?.info('MCP server listening on stdio');
  return {
    close: () => server.close(),
  };
}

export const MCP_PATH = '/mcp';
const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]', '::1'];

/** @param {string} s */
const digest = (s) => createHash('sha256').update(s).digest();

/**
 * Constant-time Bearer token check (hashing first makes lengths equal).
 *
 * @param {string | undefined} header  Authorization header value.
 * @param {string} expected
 */
export function checkBearer(header, expected) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  if (!m) return false;
  return timingSafeEqual(digest(m[1]), digest(expected));
}

/**
 * Host header -> hostname without port, lower-cased.
 *
 * @param {string | undefined} host
 */
export function hostnameOf(host) {
  if (!host) return '';
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.replace(/:\d+$/, '');
}

/**
 * Hostnames the HTTP endpoint answers to: loopback names, the bind address
 * (unless it is a wildcard) and the PUBLIC_BASE_URL host. Rejecting others
 * defeats DNS-rebinding attacks from a browser against a local server.
 *
 * With `only` (MCP_ALLOWED_HOSTS), the accepted names are exactly loopback +
 * `only`: e.g. a Docker service name, so /mcp answers on the internal network
 * but not through the public hostname even if the proxy forwards it.
 *
 * @param {{ bindHost: string, publicBaseUrl?: string, extra?: string[], only?: string[] }} opts
 */
export function allowedHostnames({ bindHost, publicBaseUrl, extra = [], only = [] }) {
  const set = new Set(LOOPBACK_NAMES);
  if (only.length) {
    for (const h of only) set.add(h.toLowerCase());
    return set;
  }
  if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') {
    set.add(bindHost.includes(':') && !bindHost.startsWith('[') ? `[${bindHost}]` : bindHost);
  }
  if (publicBaseUrl) {
    try {
      set.add(new URL(publicBaseUrl).hostname.toLowerCase());
    } catch {
      /* validated by config */
    }
  }
  for (const h of extra) set.add(h.toLowerCase());
  return set;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<unknown>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Parse error'), { status: 400, rpcCode: -32700 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {number} code
 * @param {string} message
 * @param {Record<string, string>} [headers]
 */
function rpcError(res, status, code, message, headers = {}) {
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  sendJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null });
}

/**
 * @typedef {object} HttpMcpOptions
 * @property {() => import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} createServer
 *   Called once per MCP session (an McpServer serves a single transport).
 * @property {string} [authToken]       Required Bearer token, if set.
 * @property {Set<string>} allowedHosts  Hostnames accepted in the Host header.
 * @property {string[]} [allowedOrigins] Browser origins allowed to call /mcp.
 * @property {number} [maxSessions]
 * @property {number} [idleTtlMs]       Close sessions idle for this long.
 * @property {import('pino').Logger} [logger]
 */

/**
 * Streamable HTTP transport (stateful: one session per client) mounted on
 * our own node:http server at POST/GET/DELETE /mcp.
 *
 * @param {HttpMcpOptions} opts
 */
export function createHttpMcpHandler({
  createServer,
  authToken,
  allowedHosts,
  allowedOrigins = [],
  maxSessions = 100,
  idleTtlMs = 30 * 60_000,
  logger,
}) {
  /** @type {Map<string, { transport: StreamableHTTPServerTransport,
   *   server: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer, lastSeen: number }>} */
  const sessions = new Map();
  const origins = new Set(allowedOrigins);

  const sweep = setInterval(
    () => {
      const cutoff = Date.now() - idleTtlMs;
      for (const [id, s] of sessions) {
        if (s.lastSeen < cutoff) {
          logger?.info({ mcpSession: id }, 'closing idle MCP session');
          void closeSession(id);
        }
      }
    },
    Math.min(idleTtlMs, 60_000),
  );
  sweep.unref();

  /** @param {string} id */
  async function closeSession(id) {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    await s.transport.close().catch(() => {});
    await s.server.close().catch(() => {});
  }

  /**
   * Route hook for createHttpServer: returns true if the request was handled.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @returns {Promise<boolean>}
   */
  async function handle(req, res) {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname !== MCP_PATH) return false;

    if (!allowedHosts.has(hostnameOf(req.headers.host))) {
      rpcError(res, 403, -32000, 'Host not allowed');
      return true;
    }
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) {
      rpcError(res, 403, -32000, 'Origin not allowed');
      return true;
    }
    if (authToken && !checkBearer(req.headers.authorization, authToken)) {
      rpcError(res, 401, -32001, 'Unauthorized', { 'www-authenticate': 'Bearer' });
      return true;
    }
    if (!['POST', 'GET', 'DELETE'].includes(req.method ?? '')) {
      rpcError(res, 405, -32000, 'Method not allowed', { allow: 'GET, POST, DELETE' });
      return true;
    }

    /** @type {unknown} */
    let body;
    if (req.method === 'POST') {
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const e = /** @type {any} */ (err);
        rpcError(res, e.status ?? 400, e.rpcCode ?? -32000, e.message);
        return true;
      }
    }

    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string') {
      const s = sessions.get(sessionId);
      if (!s) {
        // Per spec: the client must start a new session.
        rpcError(res, 404, -32001, 'Session not found');
        return true;
      }
      s.lastSeen = Date.now();
      await s.transport.handleRequest(req, res, body);
      return true;
    }

    const isInit = Array.isArray(body)
      ? body.some((m) => isInitializeRequest(m))
      : isInitializeRequest(body);
    if (req.method !== 'POST' || !isInit) {
      rpcError(res, 400, -32000, 'Missing Mcp-Session-Id header (send initialize first)');
      return true;
    }
    if (sessions.size >= maxSessions) {
      rpcError(res, 503, -32000, 'Too many MCP sessions');
      return true;
    }

    const server = createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, server, lastSeen: Date.now() });
        logger?.info({ mcpSession: id }, 'MCP session opened');
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
        logger?.info({ mcpSession: id }, 'MCP session closed by client');
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    return true;
  }

  return {
    handle,
    get size() {
      return sessions.size;
    },
    async close() {
      clearInterval(sweep);
      await Promise.all([...sessions.keys()].map(closeSession));
    },
  };
}

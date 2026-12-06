// @ts-check
import http from 'node:http';

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

/**
 * Minimal HTTP server: GET /health. The WS server attaches to its 'upgrade'
 * event and the Streamable HTTP MCP transport (step 8) will add /mcp.
 *
 * @param {{ health: () => Record<string, unknown>, logger?: import('pino').Logger,
 *           routes?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean | Promise<boolean> }} opts
 */
export function createHttpServer({ health, logger, routes }) {
  const server = http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url ?? '/', 'http://localhost');
      if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
        sendJson(res, 200, health());
        return;
      }
      if (routes && (await routes(req, res))) return;
      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      logger?.error({ err }, 'HTTP handler error');
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal Server Error' });
      else res.destroy();
    }
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  return server;
}

/**
 * @param {http.Server} server
 * @param {number} port
 * @param {string} host
 * @returns {Promise<import('node:net').AddressInfo>}
 */
export function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(/** @type {import('node:net').AddressInfo} */ (server.address()));
    });
  });
}

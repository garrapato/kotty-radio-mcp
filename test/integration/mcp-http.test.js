// @ts-check
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpServer } from '../../src/mcp/server.js';
import {
  createHttpMcpHandler,
  allowedHostnames,
  checkBearer,
  hostnameOf,
} from '../../src/mcp/transports.js';
import { createHttpServer, listen } from '../../src/httpServer.js';
import { fakeRadioClient, rawStation } from '../helpers/fakeClient.js';

const TOKEN = 'test-token-0123456789abcdef';

describe('helpers', () => {
  it('checkBearer', () => {
    expect(checkBearer(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(checkBearer(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(checkBearer(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(checkBearer('Bearer', TOKEN)).toBe(false);
    expect(checkBearer(TOKEN, TOKEN)).toBe(false);
    expect(checkBearer(undefined, TOKEN)).toBe(false);
  });

  it('hostnameOf / allowedHostnames', () => {
    expect(hostnameOf('LocalHost:8787')).toBe('localhost');
    expect(hostnameOf('[::1]:8787')).toBe('[::1]');
    expect(hostnameOf('radio.example.com')).toBe('radio.example.com');
    const hosts = allowedHostnames({
      bindHost: '0.0.0.0',
      publicBaseUrl: 'wss://radio.example.com',
    });
    expect(hosts.has('radio.example.com')).toBe(true);
    expect(hosts.has('127.0.0.1')).toBe(true);
    expect(hosts.has('0.0.0.0')).toBe(false);
    expect(hosts.has('evil.example')).toBe(false);
  });

  it('allowedHostnames with "only" (MCP_ALLOWED_HOSTS) drops the public host', () => {
    const hosts = allowedHostnames({
      bindHost: '0.0.0.0',
      publicBaseUrl: 'wss://radio.example.com',
      only: ['kotty-radio-mcp'],
    });
    expect(hosts.has('kotty-radio-mcp')).toBe(true);
    expect(hosts.has('localhost')).toBe(true); // healthchecks / local tools
    expect(hosts.has('radio.example.com')).toBe(false);
  });
});

describe('Streamable HTTP transport', () => {
  /** @type {import('node:http').Server} */
  let http;
  /** @type {ReturnType<typeof createHttpMcpHandler>} */
  let handler;
  /** @type {string} */
  let base;
  const radio = fakeRadioClient();
  radio.searchStations.mockResolvedValue([rawStation({ name: 'Jazz FM' })]);

  beforeAll(async () => {
    handler = createHttpMcpHandler({
      createServer: () => createMcpServer({ client: radio }),
      authToken: TOKEN,
      allowedHosts: allowedHostnames({ bindHost: '127.0.0.1' }),
      allowedOrigins: ['http://localhost:5173'],
      maxSessions: 2,
    });
    http = createHttpServer({ health: () => ({ ok: true }), routes: handler.handle });
    const { port } = await listen(http, 0, '127.0.0.1');
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await handler.close();
    http.closeAllConnections();
    await new Promise((r) => http.close(r));
  });

  /** @param {string} [token] */
  async function connect(token = TOKEN) {
    const client = new Client({ name: 'test', version: '0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    return { client, transport };
  }

  const initBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'raw', version: '0' },
    },
  });
  const jsonHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };

  it('SDK client: list tools and call one, then close the session', async () => {
    const { client, transport } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('recommend_stations');
    const res = await client.callTool({ name: 'search_stations', arguments: { name: 'jazz' } });
    expect(JSON.parse(/** @type {any} */ (res.content)[0].text).stations[0].name).toBe('Jazz FM');
    expect(handler.size).toBe(1);
    await transport.terminateSession(); // DELETE /mcp
    await client.close();
    expect(handler.size).toBe(0);
  });

  it('rejects a missing or wrong token with 401', async () => {
    const none = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: jsonHeaders,
      body: initBody,
    });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe('Bearer');
    await expect(connect('wrong-token-0123456789')).rejects.toThrow();
    expect(handler.size).toBe(0);
  });

  it('rejects foreign Host (DNS rebinding) and Origin headers with 403', async () => {
    const auth = { ...jsonHeaders, authorization: `Bearer ${TOKEN}` };
    // fetch forbids overriding Host, so use node:http directly.
    const { request } = await import('node:http');
    const status = await new Promise((resolve, reject) => {
      const req = request(
        `${base}/mcp`,
        { method: 'POST', headers: { ...auth, host: 'evil.example:80' } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end(initBody);
    });
    expect(status).toBe(403);

    const bad = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...auth, origin: 'https://evil.example' },
      body: initBody,
    });
    expect(bad.status).toBe(403);
    const good = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...auth, origin: 'http://localhost:5173' },
      body: initBody,
    });
    expect(good.status).toBe(200);
    const id = good.headers.get('mcp-session-id');
    expect(id).toBeTruthy();
    await good.text();
    await fetch(`${base}/mcp`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': /** @type {string} */ (id) },
    });
  });

  it('unknown session -> 404, no session and not initialize -> 400, bad JSON -> 400', async () => {
    const auth = { ...jsonHeaders, authorization: `Bearer ${TOKEN}` };
    const listTools = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const unknown = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...auth, 'mcp-session-id': 'nope' },
      body: listTools,
    });
    expect(unknown.status).toBe(404);
    const noSession = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: auth,
      body: listTools,
    });
    expect(noSession.status).toBe(400);
    const badJson = await fetch(`${base}/mcp`, { method: 'POST', headers: auth, body: '{' });
    expect(badJson.status).toBe(400);
    expect((await badJson.json()).error.code).toBe(-32700);
  });

  it('enforces the session limit with 503', async () => {
    const a = await connect();
    const b = await connect();
    await expect(connect()).rejects.toThrow(/503|Too many/);
    for (const c of [a, b]) {
      await c.transport.terminateSession();
      await c.client.close();
    }
    expect(handler.size).toBe(0);
  });

  it('/health and other paths are not affected', async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });
});

describe('index.js with MCP_TRANSPORT=http', () => {
  it('serves /mcp, writes nothing to stdout and shuts down on SIGTERM', async () => {
    const child = spawn(process.execPath, ['src/index.js'], {
      env: {
        ...process.env,
        MCP_TRANSPORT: 'http',
        HTTP_HOST: '127.0.0.1',
        HTTP_PORT: '0',
        MCP_AUTH_TOKEN: TOKEN,
        LOG_LEVEL: 'info',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    const port = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no listen: ${stderr}`)), 10_000);
      child.stderr.on('data', (d) => {
        stderr += d;
        const m = /"port":([1-9]\d*).*"HTTP\/WS audio server listening"/.exec(stderr);
        if (m) {
          clearTimeout(t);
          resolve(Number(m[1]));
        }
      });
    });
    const client = new Client({ name: 'test', version: '0' });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('play_station');
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    expect(health).toMatchObject({ transport: 'http', mcpSessions: 1 });
    await client.close();

    const code = await new Promise((r) => {
      child.on('exit', r);
      child.kill('SIGTERM');
    });
    expect(code).toBe(0);
    expect(stdout).toBe('');
    expect(stderr).not.toContain(TOKEN);
  });
});

#!/usr/bin/env node
// @ts-check
/**
 * Asks a running kotty-radio-mcp (Streamable HTTP transport) for a station and
 * opens a streaming session. Prints the wsUrl on stdout (station and details on
 * stderr), so it composes with the example players:
 *
 *   node examples/cli-player.js "$(node examples/get-ws-url.js 'jazz francés')" | ffplay -nodisp -i -
 *
 * Usage: node examples/get-ws-url.js ["prompt"] [--format mp3] [--mcp http://127.0.0.1:8787/mcp]
 *   - No prompt: a random station (get_random_stations).
 *   - Formats: passthrough, mp3 (default), opus, pcm16, pcm16_24k_mono.
 *   - MCP_AUTH_TOKEN in the environment is sent as a Bearer token, if set.
 * The server must run with MCP_TRANSPORT=http; the wsUrl only works with the
 * server that created it and expires with its session (SESSION_TTL).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const FORMATS = ['passthrough', 'mp3', 'opus', 'pcm16', 'pcm16_24k_mono'];

function parseArgs(argv) {
  const opts = { prompt: '', format: 'mp3', mcp: 'http://127.0.0.1:8787/mcp' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--format' || arg === '--mcp') {
      const value = argv[++i];
      if (!value) fail(`Missing value for ${arg}`);
      opts[arg.slice(2)] = value;
    } else if (arg === '-h' || arg === '--help') {
      fail('Usage: node examples/get-ws-url.js ["prompt"] [--format mp3] [--mcp <url>]', 0);
    } else {
      opts.prompt = opts.prompt ? `${opts.prompt} ${arg}` : arg;
    }
  }
  if (!FORMATS.includes(opts.format))
    fail(`Unknown format "${opts.format}" (${FORMATS.join(', ')})`);
  return opts;
}

function fail(message, code = 2) {
  console.error(message);
  process.exit(code);
}

/** Tool result -> structured payload; tool errors become exceptions. */
function payload(result) {
  if (result.isError) {
    const text = result.content?.find((c) => c.type === 'text')?.text;
    throw new Error(text || 'Tool call failed');
  }
  return /** @type {any} */ (result.structuredContent);
}

const opts = parseArgs(process.argv.slice(2));
const token = process.env.MCP_AUTH_TOKEN;
const transport = new StreamableHTTPClientTransport(new URL(opts.mcp), {
  requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
});
const client = new Client({ name: 'get-ws-url', version: '1.0.0' });

try {
  await client.connect(transport);
  const found = opts.prompt
    ? payload(
        await client.callTool({
          name: 'recommend_stations',
          arguments: { prompt: opts.prompt, limit: 1 },
        }),
      )
    : payload(await client.callTool({ name: 'get_random_stations', arguments: { count: 1 } }));
  const station = found?.stations?.[0];
  if (!station) fail(opts.prompt ? `No station for "${opts.prompt}"` : 'No station found', 1);

  const play = payload(
    await client.callTool({
      name: 'play_station',
      arguments: { id: station.id, format: opts.format },
    }),
  );
  const where = [station.country, station.tags?.slice(0, 3).join(', ')].filter(Boolean).join(' · ');
  console.error(`♪ ${station.name.trim()}${where ? ` (${where})` : ''}`);
  console.error(`  ${play.format} · ${play.mime} · expires ${play.expiresAt}`);
  console.log(play.wsUrl);
} catch (err) {
  const reason =
    /** @type {any} */ (err)?.cause?.code === 'ECONNREFUSED'
      ? `Cannot reach ${opts.mcp}: start the server with MCP_TRANSPORT=http npm start`
      : /** @type {Error} */ (err).message;
  fail(reason, 1);
} finally {
  await client.close().catch(() => {});
}

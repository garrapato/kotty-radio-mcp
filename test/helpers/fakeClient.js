// @ts-check
import { vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp/server.js';

let seq = 0;

/**
 * Build a raw radio-browser station with sensible defaults.
 *
 * @param {Partial<import('../../src/radio-browser/normalize.js').RawStation>} [over]
 * @returns {import('../../src/radio-browser/normalize.js').RawStation}
 */
export function rawStation(over = {}) {
  seq += 1;
  const hex = seq.toString(16).padStart(12, '0');
  return {
    stationuuid: `00000000-0000-4000-8000-${hex}`,
    name: `Station ${seq}`,
    url: `http://stream.example.com/${seq}`,
    url_resolved: `https://stream.example.com/${seq}.mp3`,
    homepage: '',
    favicon: '',
    tags: 'jazz',
    country: 'France',
    countrycode: 'FR',
    state: '',
    language: 'french',
    codec: 'MP3',
    bitrate: 128,
    hls: 0,
    lastcheckok: 1,
    votes: 10,
    clickcount: 5,
    clicktrend: 0,
    ...over,
  };
}

/**
 * A radio-browser client stub whose methods are vi.fn()s.
 *
 * @returns {any}
 */
export function fakeRadioClient() {
  return {
    searchStations: vi.fn(async () => []),
    getStationsByUuid: vi.fn(async () => []),
    getStation: vi.fn(async () => undefined),
    topStations: vi.fn(async () => []),
    resolveStationUrl: vi.fn(),
    vote: vi.fn(),
    listTags: vi.fn(async () => []),
    listCountries: vi.fn(async () => []),
    listLanguages: vi.fn(async () => []),
    listCodecs: vi.fn(async () => []),
    getStats: vi.fn(async () => ({ stations: 0, countries: 0, languages: 0, tags: 0 })),
    getActiveServer: vi.fn(() => 'de1.api.radio-browser.info'),
  };
}

/**
 * Start an MCP server in-process and connect an SDK client to it.
 *
 * @param {any} radioClient
 * @param {Partial<import('../../src/mcp/server.js').McpDeps>} [extraDeps]
 */
export async function connectMcp(radioClient, extraDeps = {}) {
  const server = createMcpServer({ client: radioClient, ...extraDeps });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
  return {
    mcp,
    /**
     * Call a tool and parse its JSON text content.
     *
     * @param {string} name
     * @param {Record<string, unknown>} [args]
     */
    async call(name, args = {}) {
      const res = /** @type {any} */ (await mcp.callTool({ name, arguments: args }));
      const text = res.content?.[0]?.text;
      // Input-validation failures come from the SDK as plain text, not JSON.
      let data;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        data = { rawText: text };
      }
      return { res, data };
    },
    close: async () => {
      await mcp.close();
      await server.close();
    },
  };
}

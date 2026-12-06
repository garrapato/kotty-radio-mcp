// @ts-check
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { VERSION } from '../config.js';
import { registerSearchStations } from './tools/searchStations.js';
import { registerRandomStations } from './tools/randomStations.js';
import { registerGetStation } from './tools/getStation.js';
import { registerListFacets } from './tools/listFacets.js';
import { registerRecommendStations } from './tools/recommendStations.js';
import { registerPlayStation } from './tools/playStation.js';
import { registerStopStream } from './tools/stopStream.js';
import { registerNowPlaying } from './tools/nowPlaying.js';
import { registerVoteStation } from './tools/voteStation.js';
import { registerResources } from './resources.js';
import { registerPrompts } from './prompts.js';

export const SERVER_INSTRUCTIONS = [
  'Internet radio search and playback via radio-browser.info.',
  'Use get_random_stations for "surprise me"/no preference, recommend_stations for vague or',
  'descriptive requests (style, mood, artist: translate artists into genre/country/decade hints),',
  'search_stations for explicit',
  "filters, and list_tags/list_countries/list_languages to map the user's words to real values.",
  'To listen, call play_station and give its wsUrl to the player; now_playing gives the current',
  'song and stop_stream ends playback. Station ids are radio-browser stationuuids; never invent',
  'them. See the "play-music" prompt for the full flow.',
].join(' ');

/**
 * @typedef {object} McpDeps
 * @property {import('../radio-browser/client.js').RadioBrowserClient} client
 * @property {import('pino').Logger} [logger]
 * @property {import('../stream/index.js').Streaming} [streaming]
 *   When present, the playback tools (play_station, stop_stream, now_playing) are registered.
 * @property {import('../stream/sessionManager.js').AudioFormat} [defaultFormat]
 * @property {(format: import('../stream/sessionManager.js').AudioFormat) => void} [assertFormatAvailable]
 */

/**
 * Build a fully registered MCP server (not yet connected to a transport).
 *
 * @param {McpDeps} deps
 * @returns {McpServer}
 */
export function createMcpServer(deps) {
  const server = new McpServer(
    { name: 'kotty-radio-mcp', version: VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  registerSearchStations(server, deps);
  registerRandomStations(server, deps);
  registerRecommendStations(server, deps);
  registerGetStation(server, deps);
  registerListFacets(server, deps);
  registerVoteStation(server, deps);
  if (deps.streaming) {
    const playDeps = {
      ...deps,
      streaming: deps.streaming,
      defaultFormat: deps.defaultFormat ?? 'passthrough',
    };
    registerPlayStation(server, playDeps);
    registerStopStream(server, playDeps);
    registerNowPlaying(server, playDeps);
  }
  registerResources(server, deps);
  registerPrompts(server);

  return server;
}

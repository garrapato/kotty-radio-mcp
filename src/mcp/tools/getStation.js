// @ts-check
import { toStationDto } from '../../radio-browser/normalize.js';
import { toolHandler, ToolError } from '../result.js';
import { stationId } from '../schemas.js';

export const inputSchema = { id: stationId };

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ client: import('../../radio-browser/client.js').RadioBrowserClient, logger?: import('pino').Logger }} deps
 */
export function registerGetStation(server, { client, logger }) {
  server.registerTool(
    'get_station',
    {
      title: 'Get station details',
      description:
        'Get the details of one radio station by its "id" (stationuuid), including whether it ' +
        'passed the last health check and its click trend.',
      inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    toolHandler('get_station', logger, async ({ id }) => {
      const raw = await client.getStation(id);
      if (!raw) throw new ToolError('NOT_FOUND', `Station not found: ${id}`);
      const station = {
        ...toStationDto(raw),
        ...(raw.state?.trim() ? { state: raw.state.trim() } : {}),
        lastCheckOk: Number(raw.lastcheckok) === 1,
        clickTrend: Number(raw.clicktrend) || 0,
      };
      return { station };
    }),
  );
}

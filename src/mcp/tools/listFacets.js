// @ts-check
import { z } from 'zod';
import { toTagDto, toCountryDto, toLanguageDto } from '../../radio-browser/normalize.js';
import { toolHandler } from '../result.js';
import { limit } from '../schemas.js';

export const inputSchema = {
  filter: z
    .string()
    .min(1)
    .max(60)
    .optional()
    .describe('Case-insensitive substring to filter by name (e.g. "rock", "argen", "span")'),
  limit: limit(),
};

/**
 * @typedef {import('../../radio-browser/client.js').RadioBrowserClient} Client
 * @typedef {{ filter?: string, limit: number }} FacetArgs
 */

/**
 * @type {{
 *   name: string, title: string, description: string, key: string,
 *   fetch: (client: Client, args: FacetArgs) => Promise<any[]>,
 *   map: (raw: any) => Record<string, unknown>,
 * }[]}
 */
export const FACETS = [
  {
    name: 'list_tags',
    title: 'List genre tags',
    key: 'tags',
    description:
      'List radio-browser genre/style tags with how many working stations use each, most used ' +
      'first. Use it to map the user\'s words to real tags before searching (e.g. filter "rock" ' +
      '-> "rock en español", "classic rock").',
    fetch: (client, { filter, limit }) => client.listTags({ filter, limit }),
    map: toTagDto,
  },
  {
    name: 'list_countries',
    title: 'List countries',
    key: 'countries',
    description:
      'List countries (English name + ISO 3166-1 alpha-2 code) with their station counts. ' +
      'Filter matches the English country name, e.g. "argen" -> Argentina (AR).',
    fetch: (client, { filter, limit }) => client.listCountries({ filter, limit }),
    map: toCountryDto,
  },
  {
    name: 'list_languages',
    title: 'List languages',
    key: 'languages',
    description:
      'List station languages as radio-browser names them (lowercase English, e.g. "spanish", ' +
      '"french") with station counts. Use these names for the "language" filter of other tools.',
    fetch: (client, { filter, limit }) => client.listLanguages({ filter, limit }),
    map: toLanguageDto,
  },
  {
    name: 'list_codecs',
    title: 'List audio codecs',
    key: 'codecs',
    description: 'List audio codecs used by stations (MP3, AAC, OGG…) with station counts.',
    fetch: (client, { filter, limit }) => client.listCodecs({ filter, limit }),
    map: toTagDto,
  },
];

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ client: Client, logger?: import('pino').Logger }} deps
 */
export function registerListFacets(server, { client, logger }) {
  for (const facet of FACETS) {
    server.registerTool(
      facet.name,
      {
        title: facet.title,
        description: facet.description,
        inputSchema,
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      toolHandler(facet.name, logger, async (args) => {
        const items = (await facet.fetch(client, args))
          .filter((r) => r && typeof r.name === 'string' && r.name.trim() !== '')
          .slice(0, args.limit)
          .map(facet.map);
        return { count: items.length, [facet.key]: items };
      }),
    );
  }
}

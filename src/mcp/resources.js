// @ts-check
import { toTagDto, toCountryDto, toLanguageDto } from '../radio-browser/normalize.js';

export const TOP_TAGS_LIMIT = 100;
export const TOP_LANGUAGES_LIMIT = 100;

/**
 * Cached reference lists the agent can read as context. The client already
 * caches facets for 24 h, so reads are cheap.
 *
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ client: import('../radio-browser/client.js').RadioBrowserClient }} deps
 */
export function registerResources(server, { client }) {
  /**
   * @param {string} name
   * @param {string} uri
   * @param {string} description
   * @param {() => Promise<unknown>} load
   */
  const register = (name, uri, description, load) =>
    server.registerResource(
      name,
      uri,
      { title: name, description, mimeType: 'application/json' },
      async () => ({
        contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(await load()) }],
      }),
    );

  register(
    'top-tags',
    'radio://tags/top',
    `The ${TOP_TAGS_LIMIT} most used genre/style tags with station counts.`,
    async () => (await client.listTags({ limit: TOP_TAGS_LIMIT })).map(toTagDto),
  );

  register(
    'countries',
    'radio://countries',
    'All countries with stations: English name, ISO 3166-1 alpha-2 code and station count.',
    async () =>
      (await client.listCountries()).map(toCountryDto).filter((c) => c.code && c.stations > 0),
  );

  register(
    'languages',
    'radio://languages',
    `The ${TOP_LANGUAGES_LIMIT} most common station languages (names to use in "language" filters).`,
    async () => (await client.listLanguages({ limit: TOP_LANGUAGES_LIMIT })).map(toLanguageDto),
  );
}

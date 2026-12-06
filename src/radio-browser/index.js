// @ts-check
import { createDiscovery } from './discovery.js';
import { createRadioBrowserClient } from './client.js';

export { RadioBrowserError } from './errors.js';
export * from './normalize.js';

/**
 * Wire discovery + client from the app config.
 *
 * @param {import('../config.js').Config} config
 * @param {{ logger?: import('pino').Logger, dispatcher?: import('undici').Dispatcher, resolver?: import('./discovery.js').Resolver }} [deps]
 */
export function createRadioBrowser(config, { logger, dispatcher, resolver } = {}) {
  const { userAgent, timeoutMs, fallbackServers } = config.radioBrowser;
  const discovery = createDiscovery({
    userAgent,
    timeoutMs,
    fallbackServers,
    resolver,
    dispatcher,
    logger,
  });
  const client = createRadioBrowserClient({ discovery, userAgent, timeoutMs, dispatcher, logger });
  return { discovery, client };
}

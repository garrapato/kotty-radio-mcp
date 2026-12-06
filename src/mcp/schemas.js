// @ts-check
import { z } from 'zod';

// NOTE: no .transform() here: transforms cannot be represented in the JSON
// Schema the SDK publishes to clients. Normalise values in the handlers.

export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 50;

export const stationId = z
  .string()
  .uuid()
  .describe('Station id (radio-browser stationuuid), as returned by the search tools');

export const countryCode = z
  .string()
  .regex(/^[A-Za-z]{2}$/, 'Must be an ISO 3166-1 alpha-2 code')
  .describe('ISO 3166-1 alpha-2 country code, e.g. "AR", "FR", "US"');

export const language = z
  .string()
  .min(2)
  .max(40)
  .describe('Language name in English as radio-browser stores it, lowercase: "spanish", "french"');

export const tags = z
  .array(z.string().min(1).max(60))
  .max(5)
  .describe('Genre/style tags, AND-combined (e.g. ["jazz"], ["rock", "80s"]). Lowercase English.');

/**
 * @param {number} [def]
 * @param {number} [max]
 */
export const limit = (def = DEFAULT_LIMIT, max = MAX_LIMIT) =>
  z
    .number()
    .int()
    .min(1)
    .max(max)
    .default(def)
    .describe(`Max results (default ${def}, max ${max})`);

/**
 * @param {string | undefined} v
 */
export const upper = (v) => v?.trim().toUpperCase() || undefined;

/**
 * @param {string | undefined} v
 */
export const lower = (v) => v?.trim().toLowerCase() || undefined;

/**
 * @param {string[] | undefined} list
 * @returns {string[] | undefined}
 */
export function normalizeTags(list) {
  if (!list) return undefined;
  const out = [...new Set(list.map((t) => t.trim().toLowerCase()).filter(Boolean))];
  return out.length ? out : undefined;
}

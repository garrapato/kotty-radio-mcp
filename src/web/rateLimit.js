// @ts-check

/**
 * Fixed-window counter per key (client IP). Small and good enough to stop a
 * browser loop or a naive script; it is not a substitute for limits at the
 * proxy.
 *
 * @param {{ limit: number, windowMs?: number, maxKeys?: number, now?: () => number }} opts
 */
export function createRateLimiter({ limit, windowMs = 60_000, maxKeys = 10_000, now = Date.now }) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const windows = new Map();

  return {
    /**
     * Count one request for `key`.
     *
     * @param {string} key
     * @returns {{ ok: boolean, retryAfterS: number }}
     */
    hit(key) {
      const t = now();
      let w = windows.get(key);
      if (!w || w.resetAt <= t) {
        if (!w && windows.size >= maxKeys) {
          // Drop expired windows first; if still full, the oldest entry.
          for (const [k, v] of windows) if (v.resetAt <= t) windows.delete(k);
          if (windows.size >= maxKeys)
            windows.delete(/** @type {string} */ (windows.keys().next().value));
        }
        w = { count: 0, resetAt: t + windowMs };
        windows.set(key, w);
      }
      w.count += 1;
      return { ok: w.count <= limit, retryAfterS: Math.max(1, Math.ceil((w.resetAt - t) / 1000)) };
    },
    get size() {
      return windows.size;
    },
  };
}

// @ts-check

/**
 * Small LRU cache with per-entry TTL. Relies on Map insertion order for LRU:
 * every hit re-inserts the key at the end, eviction removes the first key.
 *
 * @template V
 */
export class TtlLruCache {
  /** @type {Map<string, { value: V, expiresAt: number }>} */
  #entries = new Map();
  /** @type {Map<string, Promise<V>>} */
  #inflight = new Map();
  #max;
  #defaultTtlMs;
  #now;

  /**
   * @param {{ max?: number, ttlMs?: number, now?: () => number }} [opts]
   */
  constructor({ max = 500, ttlMs = 5 * 60_000, now = Date.now } = {}) {
    if (!(max > 0)) throw new RangeError('max must be > 0');
    this.#max = max;
    this.#defaultTtlMs = ttlMs;
    this.#now = now;
  }

  get size() {
    return this.#entries.size;
  }

  /**
   * @param {string} key
   * @returns {V | undefined}
   */
  get(key) {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    return this.get(key) !== undefined;
  }

  /**
   * @param {string} key
   * @param {V} value
   * @param {number} [ttlMs]
   */
  set(key, value, ttlMs = this.#defaultTtlMs) {
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt: this.#now() + ttlMs });
    while (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    return this;
  }

  /**
   * @param {string} key
   */
  delete(key) {
    return this.#entries.delete(key);
  }

  clear() {
    this.#entries.clear();
    this.#inflight.clear();
  }

  /**
   * Return the cached value or compute it once. Concurrent callers for the
   * same key share a single in-flight promise. Rejections are not cached.
   *
   * @param {string} key
   * @param {() => Promise<V>} compute
   * @param {number} [ttlMs]
   * @returns {Promise<V>}
   */
  async wrap(key, compute, ttlMs) {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    const pending = this.#inflight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const value = await compute();
        this.set(key, value, ttlMs);
        return value;
      } finally {
        this.#inflight.delete(key);
      }
    })();
    this.#inflight.set(key, promise);
    return promise;
  }
}

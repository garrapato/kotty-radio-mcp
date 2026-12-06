// @ts-check
import { describe, it, expect, vi } from 'vitest';
import { TtlLruCache } from '../../src/radio-browser/cache.js';

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (/** @type {number} */ ms) => (t += ms) };
}

describe('TtlLruCache', () => {
  it('returns values until they expire', () => {
    const c = clock();
    const cache = new TtlLruCache({ ttlMs: 1000, now: c.now });
    cache.set('a', 1);
    c.advance(999);
    expect(cache.get('a')).toBe(1);
    c.advance(1);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('supports per-entry TTL', () => {
    const c = clock();
    const cache = new TtlLruCache({ ttlMs: 1000, now: c.now });
    cache.set('long', 1, 10_000);
    c.advance(5000);
    expect(cache.get('long')).toBe(1);
  });

  it('evicts the least recently used entry', () => {
    const cache = new TtlLruCache({ max: 2 });
    cache.set('a', 1).set('b', 2);
    cache.get('a'); // a is now most recent
    cache.set('c', 3);
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
    expect(cache.has('c')).toBe(true);
  });

  it('wrap() computes once for concurrent callers', async () => {
    const cache = new TtlLruCache();
    const compute = vi.fn(async () => 42);
    const [a, b] = await Promise.all([cache.wrap('k', compute), cache.wrap('k', compute)]);
    expect(a).toBe(42);
    expect(b).toBe(42);
    expect(await cache.wrap('k', compute)).toBe(42);
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it('wrap() does not cache rejections', async () => {
    const cache = new TtlLruCache();
    const compute = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce('ok');
    await expect(cache.wrap('k', compute)).rejects.toThrow('boom');
    await expect(cache.wrap('k', compute)).resolves.toBe('ok');
    expect(compute).toHaveBeenCalledTimes(2);
  });
});

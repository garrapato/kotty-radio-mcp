// @ts-check
import { describe, it, expect } from 'vitest';
import {
  alignedFramer,
  webmFramer,
  passthroughFramer,
  createFramer,
  WEBM_CLUSTER_ID as ID,
} from '../../src/stream/framing.js';

/**
 * @param {import('../../src/stream/framing.js').Framer} f
 * @param {Buffer} data
 * @param {number[]} cuts  chunk boundaries
 */
function feed(f, data, cuts) {
  const segs = [];
  let prev = 0;
  for (const c of [...cuts, data.length]) {
    segs.push(...f.push(data.subarray(prev, c)));
    prev = c;
  }
  return segs;
}

describe('alignedFramer', () => {
  it('only emits whole 4-byte frames and carries the rest', () => {
    const f = alignedFramer(4);
    expect(f.push(Buffer.from([1, 2, 3]))).toEqual([]);
    const [seg] = f.push(Buffer.from([4, 5, 6, 7, 8, 9]));
    expect([...seg.data]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(seg.sync).toBe(true);
    // 9 was carried over: 9,10,11 is still not a whole frame.
    expect(f.push(Buffer.from([10, 11]))).toEqual([]);
    const [last] = f.push(Buffer.from([12]));
    expect([...last.data]).toEqual([9, 10, 11, 12]);
  });

  it('total output is a multiple of 4 for any chunking', () => {
    const data = Buffer.from(Array.from({ length: 103 }, (_, i) => i));
    for (let cut = 1; cut < 103; cut += 7) {
      const segs = feed(alignedFramer(4), data, [cut, cut + 5]);
      const out = Buffer.concat(segs.map((s) => s.data));
      expect(out.length).toBe(100);
      expect(out.equals(data.subarray(0, 100))).toBe(true);
      for (const s of segs) expect(s.data.length % 4).toBe(0);
    }
  });
});

describe('webmFramer', () => {
  const header = Buffer.from('EBMLHEADER+TRACKS');
  const c1 = Buffer.concat([ID, Buffer.from('cluster-one-data')]);
  const c2 = Buffer.concat([ID, Buffer.from('cluster-two')]);
  const c3 = Buffer.concat([ID, Buffer.from('c3')]);
  const stream = Buffer.concat([header, c1, c2, c3]);

  it('captures the header and marks every cluster start as sync, for every split point', () => {
    for (let a = 1; a < stream.length - 1; a += 1) {
      const f = webmFramer();
      const segs = feed(f, stream, [a]);
      expect(f.header?.equals(header)).toBe(true);
      // Everything except the 3 held-back bytes is emitted, in order.
      const out = Buffer.concat(segs.map((s) => s.data));
      expect(out.equals(stream.subarray(0, stream.length - 3))).toBe(true);
      // Sync segments start exactly at cluster IDs of the original stream.
      /** @type {number[]} */
      const syncOffsets = [];
      let off = 0;
      for (const seg of segs) {
        if (seg.sync) syncOffsets.push(off);
        off += seg.data.length;
      }
      for (const o of syncOffsets) expect(stream.subarray(o, o + 4).equals(ID)).toBe(true);
      const syncStarts = syncOffsets;
      expect(syncStarts.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('a late joiner can start from header + any sync segment', () => {
    const f = webmFramer();
    const segs = feed(f, stream, [5, 20, 30, 41]);
    const i = segs.findIndex((s, k) => s.sync && k > 0 && segs.slice(0, k).some((p) => p.sync));
    const joined = Buffer.concat([
      /** @type {Buffer} */ (f.header),
      ...segs.slice(i).map((s) => s.data),
    ]);
    expect(joined.subarray(0, header.length).equals(header)).toBe(true);
    expect(joined.subarray(header.length, header.length + 4).equals(ID)).toBe(true);
  });

  it('header bytes are never marked sync', () => {
    const f = webmFramer();
    const segs = f.push(Buffer.from('only header bytes so far'));
    expect(segs.every((s) => !s.sync)).toBe(true);
    expect(f.header).toBeUndefined();
  });
});

describe('createFramer', () => {
  it('pcm16_24k_mono is cut on 2-byte mono frames', () => {
    const f = createFramer('pcm16_24k_mono');
    expect(f.push(Buffer.from([1]))).toEqual([]);
    expect([...f.push(Buffer.from([2, 3]))[0].data]).toEqual([1, 2]);
  });
});

describe('passthroughFramer', () => {
  it('every chunk is a sync point', () => {
    expect(passthroughFramer().push(Buffer.from('x'))).toEqual([
      { data: Buffer.from('x'), sync: true },
    ]);
  });
});

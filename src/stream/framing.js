// @ts-check

/**
 * Framers split an output byte stream into segments and mark the ones where a
 * client may start (or resume after dropping data) and still decode:
 *
 * - mp3 / passthrough: decoders resync on their own, every chunk is a start.
 * - pcm16 / pcm16_24k_mono: chunks are cut on whole s16 frames (4 / 2 bytes), otherwise a
 *   client joining mid-stream would hear byte-shifted noise.
 * - opus (WebM): a client needs the EBML header + Tracks (the "init segment")
 *   and must start at a Cluster. The header is remembered and replayed to
 *   late joiners; Cluster starts are the sync points.
 *
 * @typedef {{ data: Buffer, sync: boolean }} Segment
 * @typedef {object} Framer
 * @property {(chunk: Buffer) => Segment[]} push
 * @property {Buffer | undefined} header  Bytes to send before the first sync segment.
 */

/** @returns {Framer} */
export function passthroughFramer() {
  return { push: (chunk) => [{ data: chunk, sync: true }], header: undefined };
}

/**
 * @param {number} frameBytes
 * @returns {Framer}
 */
export function alignedFramer(frameBytes) {
  /** @type {Buffer} */
  let rest = Buffer.alloc(0);
  return {
    header: undefined,
    push(chunk) {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const cut = buf.length - (buf.length % frameBytes);
      rest = Buffer.from(buf.subarray(cut));
      return cut ? [{ data: buf.subarray(0, cut), sync: true }] : [];
    },
  };
}

export const WEBM_CLUSTER_ID = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);

/** @returns {Framer} */
export function webmFramer() {
  const ID = WEBM_CLUSTER_ID;
  const HOLD = ID.length - 1; // bytes held back so an ID never straddles chunks
  /** @type {Buffer[]} */
  const headerParts = [];
  let inHeader = true;
  /** @type {Buffer} */
  let carry = Buffer.alloc(0);

  /** @type {Framer} */
  const framer = {
    header: undefined,
    push(chunk) {
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const limit = Math.max(0, buf.length - HOLD); // only scan bytes we will emit now
      /** @type {Segment[]} */
      const out = [];
      let start = 0;
      let at = buf.indexOf(ID);
      while (at !== -1 && at < limit) {
        if (at > start) {
          const piece = buf.subarray(start, at);
          if (inHeader) headerParts.push(Buffer.from(piece));
          // Data before the first cluster is the header: not a valid start.
          out.push({ data: piece, sync: false });
        }
        if (inHeader) {
          inHeader = false;
          framer.header = Buffer.concat(headerParts);
        }
        // The segment from this cluster start runs to the next ID (or end).
        const next = buf.indexOf(ID, at + ID.length);
        const end = next !== -1 && next < limit ? next : limit;
        out.push({ data: buf.subarray(at, end), sync: true });
        start = end;
        at = next !== -1 && next < limit ? next : -1;
      }
      if (start < limit) {
        const piece = buf.subarray(start, limit);
        if (inHeader) headerParts.push(Buffer.from(piece));
        out.push({ data: piece, sync: false });
      }
      carry = Buffer.from(buf.subarray(limit));
      return out;
    },
  };
  return framer;
}

/**
 * @param {import('./sessionManager.js').AudioFormat} format
 * @returns {Framer}
 */
export function createFramer(format) {
  if (format === 'opus') return webmFramer();
  if (format === 'pcm16') return alignedFramer(4);
  if (format === 'pcm16_24k_mono') return alignedFramer(2);
  return passthroughFramer();
}

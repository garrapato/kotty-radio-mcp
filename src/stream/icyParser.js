// @ts-check
import { Transform } from 'node:stream';

const utf8Strict = new TextDecoder('utf-8', { fatal: true });
const latin1 = new TextDecoder('latin1');

/**
 * Decode ICY metadata bytes: UTF-8 when valid, latin1 otherwise (many
 * Shoutcast servers still send ISO-8859-1). Trailing NUL padding is removed.
 *
 * @param {Buffer} buf
 * @returns {string}
 */
export function decodeMetadata(buf) {
  let end = buf.length;
  while (end > 0 && buf[end - 1] === 0) end -= 1;
  const bytes = buf.subarray(0, end);
  try {
    return utf8Strict.decode(bytes);
  } catch {
    return latin1.decode(bytes);
  }
}

/**
 * Extract StreamTitle from an ICY metadata string. Titles may contain single
 * quotes ("Guns N' Roses"), so the closing quote is the one followed by ';'
 * and then another `Key='` pair or the end of the string.
 *
 * @param {string} meta
 * @returns {string | undefined}
 */
export function parseStreamTitle(meta) {
  const m = meta.match(/StreamTitle='([\s\S]*?)';(?=\s*(?:[A-Za-z]+=|$))/);
  if (!m) return undefined;
  return m[1].trim();
}

/**
 * Transform stream that strips interleaved ICY metadata from an audio stream.
 *
 * Layout: `metaint` bytes of audio, then 1 length byte N, then N×16 bytes of
 * metadata (N may be 0), repeated. Audio is pushed downstream; every
 * non-empty metadata block emits `'metadata'` with `{ title, raw }`.
 */
export class IcyParser extends Transform {
  #metaint;
  /** @type {'audio' | 'length' | 'meta'} */
  #state = 'audio';
  #audioLeft;
  #metaLeft = 0;
  /** @type {Buffer[]} */
  #metaChunks = [];

  /**
   * @param {number} metaint  Value of the `icy-metaint` response header.
   */
  constructor(metaint) {
    super();
    if (!Number.isInteger(metaint) || metaint <= 0) {
      throw new RangeError(`Invalid icy-metaint: ${metaint}`);
    }
    this.#metaint = metaint;
    this.#audioLeft = metaint;
  }

  /**
   * @param {Buffer} chunk
   * @param {BufferEncoding} _enc
   * @param {(err?: Error | null) => void} callback
   */
  _transform(chunk, _enc, callback) {
    let pos = 0;
    while (pos < chunk.length) {
      if (this.#state === 'audio') {
        const n = Math.min(this.#audioLeft, chunk.length - pos);
        this.push(chunk.subarray(pos, pos + n));
        pos += n;
        this.#audioLeft -= n;
        if (this.#audioLeft === 0) this.#state = 'length';
      } else if (this.#state === 'length') {
        this.#metaLeft = chunk[pos] * 16;
        pos += 1;
        if (this.#metaLeft === 0) {
          this.#resetToAudio();
        } else {
          this.#metaChunks = [];
          this.#state = 'meta';
        }
      } else {
        const n = Math.min(this.#metaLeft, chunk.length - pos);
        this.#metaChunks.push(chunk.subarray(pos, pos + n));
        pos += n;
        this.#metaLeft -= n;
        if (this.#metaLeft === 0) {
          this.#emitMetadata(Buffer.concat(this.#metaChunks));
          this.#metaChunks = [];
          this.#resetToAudio();
        }
      }
    }
    callback();
  }

  #resetToAudio() {
    this.#state = 'audio';
    this.#audioLeft = this.#metaint;
  }

  /**
   * @param {Buffer} buf
   */
  #emitMetadata(buf) {
    const raw = decodeMetadata(buf);
    if (!raw.trim()) return;
    const title = parseStreamTitle(raw);
    this.emit('metadata', { title, raw });
  }
}

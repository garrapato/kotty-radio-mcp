// @ts-check
import { describe, it, expect } from 'vitest';
import { IcyParser, parseStreamTitle, decodeMetadata } from '../../src/stream/icyParser.js';
import { withIcy, icyBlock } from '../helpers/fakeRadio.js';

/**
 * Feed `input` through a parser in pieces of the given sizes and collect
 * audio + metadata.
 *
 * @param {number} metaint
 * @param {Buffer} input
 * @param {number[]} pieceSizes  Cycled over.
 */
async function run(metaint, input, pieceSizes) {
  const parser = new IcyParser(metaint);
  /** @type {Buffer[]} */
  const audio = [];
  /** @type {(string | undefined)[]} */
  const titles = [];
  parser.on('data', (c) => audio.push(c));
  parser.on('metadata', (m) => titles.push(m.title));
  let pos = 0;
  let i = 0;
  while (pos < input.length) {
    const n = pieceSizes[i++ % pieceSizes.length];
    parser.write(input.subarray(pos, pos + n));
    pos += n;
  }
  parser.end();
  await new Promise((r) => parser.on('end', r));
  return { audio: Buffer.concat(audio), titles };
}

describe('IcyParser', () => {
  const METAINT = 16000;
  const audio = Buffer.alloc(METAINT * 4, 0).map((_, i) => i % 251);
  const titles = ['A - One', null, 'B - Two', null];
  const stream = withIcy(audio, METAINT, (i) => titles[i] ?? null);

  it('separates audio and metadata with metaint=16000 in one chunk', async () => {
    const r = await run(METAINT, stream, [stream.length]);
    expect(r.audio.equals(audio)).toBe(true);
    expect(r.titles).toEqual(['A - One', 'B - Two']);
  });

  it('handles metadata split across chunk boundaries (odd piece sizes)', async () => {
    for (const sizes of [[1], [7, 13], [15999, 2, 30], [16001], [16000, 1, 5, 9]]) {
      const r = await run(METAINT, stream, sizes);
      expect(r.audio.equals(audio)).toBe(true);
      expect(r.titles).toEqual(['A - One', 'B - Two']);
    }
  });

  it('treats a 0 length byte as an empty block (no event, no audio loss)', async () => {
    const onlyEmpty = withIcy(audio, METAINT, () => null);
    expect(onlyEmpty.length).toBe(audio.length + 4);
    const r = await run(METAINT, onlyEmpty, [5000]);
    expect(r.audio.equals(audio)).toBe(true);
    expect(r.titles).toEqual([]);
  });

  it('decodes latin1 metadata when it is not valid UTF-8', async () => {
    const payload = Buffer.from("StreamTitle='Caf\xe9 Tacvba - Eres';", 'latin1');
    const block = Buffer.alloc(1 + 16 * Math.ceil(payload.length / 16));
    block[0] = (block.length - 1) / 16;
    payload.copy(block, 1);
    const r = await run(4, Buffer.concat([Buffer.alloc(4), block, Buffer.alloc(2)]), [3]);
    expect(r.titles).toEqual(['Café Tacvba - Eres']);
    expect(r.audio.length).toBe(6);
  });

  it('decodes UTF-8 metadata', async () => {
    const r = await run(4, Buffer.concat([Buffer.alloc(4), icyBlock('Ñu – 東京')]), [100]);
    expect(r.titles).toEqual(['Ñu – 東京']);
  });

  it('rejects an invalid metaint', () => {
    expect(() => new IcyParser(0)).toThrow(RangeError);
  });
});

describe('parseStreamTitle', () => {
  it('keeps quotes inside titles', () => {
    expect(parseStreamTitle("StreamTitle='Guns N' Roses - Don't Cry';StreamUrl='';")).toBe(
      "Guns N' Roses - Don't Cry",
    );
    expect(parseStreamTitle("StreamTitle='Simple';")).toBe('Simple');
    expect(parseStreamTitle("StreamUrl='x';")).toBeUndefined();
  });

  it('decodeMetadata strips NUL padding', () => {
    expect(decodeMetadata(Buffer.from('abc\0\0\0'))).toBe('abc');
  });
});

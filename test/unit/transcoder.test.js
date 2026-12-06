// @ts-check
import { describe, it, expect } from 'vitest';
import {
  ffmpegArgs,
  detectFfmpeg,
  assertFormatSupported,
  startTranscoder,
} from '../../src/stream/transcoder.js';
import { hasFfmpeg, makeMp3, FFMPEG } from '../helpers/media.js';

describe('ffmpegArgs', () => {
  it('reads stdin, writes stdout and never gets a network URL', () => {
    for (const f of /** @type {const} */ (['mp3', 'opus', 'pcm16', 'pcm16_24k_mono'])) {
      const args = ffmpegArgs(f);
      expect(args[args.indexOf('-i') + 1]).toBe('pipe:0');
      expect(args.at(-1)).toBe('pipe:1');
      expect(args.join(' ')).not.toMatch(/https?:/);
    }
  });

  it('uses the §7.5 encoder settings', () => {
    expect(ffmpegArgs('mp3').join(' ')).toContain('-c:a libmp3lame -b:a 128k -f mp3');
    expect(ffmpegArgs('opus').join(' ')).toContain('-c:a libopus -b:a 96k -f webm');
    expect(ffmpegArgs('pcm16').join(' ')).toContain('-f s16le -ar 48000 -ac 2');
    expect(ffmpegArgs('pcm16_24k_mono').join(' ')).toContain('-f s16le -ar 24000 -ac 1');
  });
});

describe('detectFfmpeg / assertFormatSupported', () => {
  it('reports a missing binary without throwing', async () => {
    const info = await detectFfmpeg('/nonexistent/ffmpeg-xyz');
    expect(info).toMatchObject({
      available: false,
      formats: { mp3: false, opus: false, pcm16: false },
    });
    expect(() => assertFormatSupported(info, 'mp3')).toThrow(/needs ffmpeg/);
    expect(() => assertFormatSupported(info, 'passthrough')).not.toThrow();
  });

  it('reports a missing encoder', () => {
    const info = {
      available: true,
      path: 'ffmpeg',
      formats: { mp3: true, opus: false, pcm16: true },
    };
    expect(() => assertFormatSupported(info, 'opus')).toThrow(/libopus/);
    expect(() => assertFormatSupported(info, 'mp3')).not.toThrow();
  });

  it.skipIf(!hasFfmpeg)('detects the local ffmpeg and its encoders', async () => {
    const info = await detectFfmpeg(FFMPEG);
    expect(info.available).toBe(true);
    expect(info.version).toBeTruthy();
    expect(info.formats.pcm16).toBe(true);
  });
});

describe.skipIf(!hasFfmpeg)('startTranscoder (real ffmpeg)', () => {
  it('turns MP3 from stdin into 48 kHz stereo PCM on stdout', async () => {
    const mp3 = makeMp3(1);
    const tx = startTranscoder({ ffmpegPath: FFMPEG, format: 'pcm16' });
    /** @type {Buffer[]} */
    const out = [];
    tx.output.on('data', (c) => out.push(c));
    const done = new Promise((r) => tx.output.on('end', r));
    tx.input.end(mp3);
    await done;
    const pcm = Buffer.concat(out);
    // ~1 s * 48000 Hz * 2 ch * 2 bytes = 192000 (MP3 padding adds a little).
    expect(pcm.length).toBeGreaterThan(180_000);
    expect(pcm.length).toBeLessThan(220_000);
    tx.kill();
  });

  it('turns MP3 into 24 kHz mono PCM (pcm16_24k_mono)', async () => {
    const tx = startTranscoder({ ffmpegPath: FFMPEG, format: 'pcm16_24k_mono' });
    /** @type {Buffer[]} */
    const out = [];
    tx.output.on('data', (c) => out.push(c));
    const done = new Promise((r) => tx.output.on('end', r));
    tx.input.end(makeMp3(1));
    await done;
    // ~1 s * 24000 Hz * 1 ch * 2 bytes = 48000.
    const n = Buffer.concat(out).length;
    expect(n).toBeGreaterThan(45_000);
    expect(n).toBeLessThan(55_000);
    tx.kill();
  });

  it('reports a crash on undecodable input as an error on the output', async () => {
    const tx = startTranscoder({ ffmpegPath: FFMPEG, format: 'mp3' });
    const err = new Promise((r) => tx.output.on('error', r));
    tx.output.resume();
    tx.input.end(Buffer.from('this is not audio at all'.repeat(100)));
    expect(await err).toMatchObject({ code: 'UPSTREAM_FAILED' });
  });

  it('reports a missing binary as FFMPEG_NOT_AVAILABLE', async () => {
    const tx = startTranscoder({ ffmpegPath: '/nonexistent/ffmpeg-xyz', format: 'mp3' });
    const err = await new Promise((r) => tx.output.on('error', r));
    expect(err).toMatchObject({ code: 'FFMPEG_NOT_AVAILABLE' });
  });
});

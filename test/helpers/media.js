// @ts-check
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

/** Whether a usable ffmpeg is on this machine (transcoding tests skip otherwise). */
export const hasFfmpeg = (() => {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-version'], { stdio: 'ignore' });
  return r.status === 0;
})();

/**
 * @param {string[]} args
 * @returns {Buffer}
 */
function ffmpeg(args) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr?.toString()}`);
  return r.stdout;
}

/**
 * A real MP3 (sine tone), so ffmpeg can decode what the fake radio sends.
 *
 * @param {number} seconds
 */
export function makeMp3(seconds = 4) {
  return ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${seconds}`,
    '-c:a',
    'libmp3lame',
    '-b:a',
    '64k',
    '-f',
    'mp3',
    'pipe:1',
  ]);
}

/**
 * Generate an HLS rendition (MPEG-TS segments, AAC audio) and return the
 * files keyed by URL path, plus a master playlist. ENDLIST is stripped so the
 * reader treats it as a live stream.
 *
 * @param {string} prefix  URL path prefix, e.g. "/hls"
 * @returns {Record<string, { contentType: string, body: Buffer | string }>}
 */
export function makeHls(prefix = '/hls') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbmcp-hls-'));
  try {
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330:duration=8',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_list_size',
      '0',
      '-hls_segment_filename',
      path.join(dir, 'seg%d.ts'),
      path.join(dir, 'audio.m3u8'),
    ]);
    /** @type {Record<string, { contentType: string, body: Buffer | string }>} */
    const files = {};
    for (const name of fs.readdirSync(dir)) {
      const body = fs.readFileSync(path.join(dir, name));
      if (name.endsWith('.m3u8')) {
        files[`${prefix}/${name}`] = {
          contentType: 'application/vnd.apple.mpegurl',
          body: body.toString().replace('#EXT-X-ENDLIST', ''),
        };
      } else {
        files[`${prefix}/${name}`] = { contentType: 'video/mp2t', body };
      }
    }
    files[`${prefix}/master.m3u8`] = {
      contentType: 'application/vnd.apple.mpegurl',
      body:
        '#EXTM3U\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=1500000,CODECS="avc1.4d401f,mp4a.40.2"\nvideo.m3u8\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=70000,CODECS="mp4a.40.2"\naudio.m3u8\n',
    };
    return files;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

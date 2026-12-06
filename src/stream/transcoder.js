// @ts-check
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { StreamError } from './errors.js';

/**
 * @typedef {'mp3' | 'opus' | 'pcm16' | 'pcm16_24k_mono'} TranscodedFormat
 */

/**
 * Output settings per format (CLAUDE.md §7.5, plus pcm16_24k_mono: the native
 * output of devices such as the Kotty, which play 24 kHz mono and have no decoder).
 *
 * @type {Record<TranscodedFormat, { args: string[], mime: string, encoder?: string,
 *   sampleRate?: number, channels?: number }>}
 */
export const OUTPUTS = {
  mp3: {
    args: ['-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3'],
    mime: 'audio/mpeg',
    encoder: 'libmp3lame',
  },
  opus: {
    // Small clusters so MediaSource clients get data with ~1 s latency.
    args: ['-c:a', 'libopus', '-b:a', '96k', '-f', 'webm', '-cluster_time_limit', '1000'],
    mime: 'audio/webm;codecs=opus',
    encoder: 'libopus',
  },
  pcm16: {
    args: ['-f', 's16le', '-ar', '48000', '-ac', '2'],
    mime: 'audio/L16;rate=48000;channels=2',
    sampleRate: 48000,
    channels: 2,
  },
  pcm16_24k_mono: {
    args: ['-f', 's16le', '-ar', '24000', '-ac', '1'],
    mime: 'audio/L16;rate=24000;channels=1',
    sampleRate: 24000,
    channels: 1,
  },
};

/**
 * Arguments for an ffmpeg process that reads any audio container from stdin
 * and writes the requested format to stdout. ffmpeg never opens network
 * URLs: input bytes come from our SSRF-guarded connector.
 *
 * @param {TranscodedFormat} format
 * @returns {string[]}
 */
export function ffmpegArgs(format) {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    // Start quickly on live input.
    '-probesize',
    '128k',
    '-analyzeduration',
    '2000000',
    '-fflags',
    '+discardcorrupt',
    '-i',
    'pipe:0',
    '-vn',
    '-map',
    '0:a:0',
    ...OUTPUTS[format].args,
    '-flush_packets',
    '1',
    'pipe:1',
  ];
}

/**
 * @typedef {object} FfmpegInfo
 * @property {boolean} available
 * @property {string} path
 * @property {string} [version]
 * @property {Record<TranscodedFormat, boolean>} formats
 * @property {string} [error]
 */

/**
 * Run a command and collect stdout (bounded), with a timeout.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} timed out`));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (out.length < 1_000_000) out += d;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} exited with code ${code}`));
    });
  });
}

/**
 * Detect ffmpeg and which output formats it can produce.
 *
 * @param {string} ffmpegPath
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<FfmpegInfo>}
 */
export async function detectFfmpeg(ffmpegPath, { timeoutMs = 5000 } = {}) {
  const none = { mp3: false, opus: false, pcm16: false, pcm16_24k_mono: false };
  try {
    const versionOut = await run(ffmpegPath, ['-hide_banner', '-version'], timeoutMs);
    const version = versionOut.match(/ffmpeg version (\S+)/)?.[1];
    const encoders = await run(ffmpegPath, ['-hide_banner', '-encoders'], timeoutMs);
    const has = (/** @type {string} */ name) =>
      new RegExp(`^\\s*A\\S*\\s+${name}\\b`, 'm').test(encoders);
    return {
      available: true,
      path: ffmpegPath,
      version,
      formats: {
        mp3: has('libmp3lame'),
        opus: has('libopus'),
        pcm16: has('pcm_s16le'),
        pcm16_24k_mono: has('pcm_s16le'),
      },
    };
  } catch (err) {
    return {
      available: false,
      path: ffmpegPath,
      formats: none,
      error: /** @type {Error} */ (err).message,
    };
  }
}

/**
 * Throw a descriptive error if `format` cannot be produced.
 *
 * @param {FfmpegInfo | undefined} info
 * @param {import('./sessionManager.js').AudioFormat} format
 */
export function assertFormatSupported(info, format) {
  if (format === 'passthrough') return;
  if (!info?.available) {
    throw new StreamError(
      'FFMPEG_NOT_AVAILABLE',
      `Format "${format}" needs ffmpeg, which was not found (FFMPEG_PATH=${info?.path ?? 'ffmpeg'}). ` +
        'Install ffmpeg or use format "passthrough".',
    );
  }
  if (!info.formats[format]) {
    throw new StreamError(
      'FFMPEG_NOT_AVAILABLE',
      `This ffmpeg build cannot encode "${format}" (missing ${OUTPUTS[format].encoder}).`,
    );
  }
}

/**
 * @typedef {object} Transcoder
 * @property {import('node:stream').Writable} input
 * @property {import('node:stream').Readable} output
 * @property {() => void} kill
 * @property {import('node:events').EventEmitter} events  Emits 'error' (StreamError) once.
 */

/**
 * Spawn ffmpeg for one channel. Any failure (missing binary, crash, input
 * it cannot decode) is reported once via `events.on('error')`.
 *
 * @param {{ ffmpegPath: string, format: TranscodedFormat, logger?: import('pino').Logger }} opts
 * @returns {Transcoder}
 */
export function startTranscoder({ ffmpegPath, format, logger }) {
  const child = spawn(ffmpegPath, ffmpegArgs(format), { stdio: ['pipe', 'pipe', 'pipe'] });
  // ffmpeg's stdout can emit 'end' before we know the exit code; route it
  // through our own stream that ends normally ONLY on exit code 0 and fails
  // otherwise, so crashes are never mistaken for a normal end of stream.
  const output = new PassThrough();
  child.stdout.pipe(output, { end: false });
  let stderrTail = '';
  let killed = false;
  let settled = false;

  /** @param {StreamError | null} err */
  const settle = (err) => {
    if (settled) return;
    settled = true;
    if (killed) return;
    if (err) output.destroy(err);
    else output.end();
  };

  child.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-2000);
  });
  child.on('error', (err) => {
    const missing = /** @type {any} */ (err).code === 'ENOENT';
    settle(
      new StreamError(
        missing ? 'FFMPEG_NOT_AVAILABLE' : 'UPSTREAM_FAILED',
        missing ? `ffmpeg not found at "${ffmpegPath}"` : `ffmpeg failed: ${err.message}`,
        { retryable: !missing },
      ),
    );
  });
  child.on('close', (code, sig) => {
    if (killed) return;
    if (code === 0) {
      settle(null);
      return;
    }
    const tail = stderrTail.trim().split('\n').slice(-3);
    logger?.warn({ code, sig, stderr: tail }, 'ffmpeg exited with an error');
    settle(
      new StreamError(
        'UPSTREAM_FAILED',
        `ffmpeg exited (${code ?? sig}): ${tail.at(-1) ?? ''}`.trim(),
        {
          retryable: true,
        },
      ),
    );
  });
  // Writes after ffmpeg dies raise EPIPE: the 'close' handler reports it.
  child.stdin.on('error', () => {});

  return {
    input: child.stdin,
    output,
    events: child,
    kill() {
      if (killed) return;
      killed = true;
      child.stdin.destroy();
      child.kill('SIGKILL');
      output.destroy();
    },
  };
}

#!/usr/bin/env node
// @ts-check
/**
 * Minimal WS client for kotty-radio-mcp: audio to stdout, events to stderr.
 *
 *   node examples/cli-player.js "<wsUrl>" | ffplay -nodisp -autoexit -i -
 *   node examples/cli-player.js "<wsUrl>" | mpv -
 *
 * For format "pcm16" tell the player the raw layout, e.g.:
 *   node examples/cli-player.js "<wsUrl>" | ffplay -nodisp -f s16le -ar 48000 -ch_layout stereo -i -
 * and for "pcm16_24k_mono":
 *   node examples/cli-player.js "<wsUrl>" | ffplay -nodisp -f s16le -ar 24000 -ch_layout mono -i -
 */
import WebSocket from 'ws';

const url = process.argv[2];
if (!url || !/^wss?:\/\//.test(url)) {
  console.error('Usage: node examples/cli-player.js "<wsUrl>" | ffplay -nodisp -i -');
  process.exit(2);
}
if (process.stdout.isTTY) {
  console.error('stdout is a terminal: pipe it into a player (ffplay, mpv, vlc -).');
  process.exit(2);
}

const ws = new WebSocket(url);
let bytes = 0;
let stopping = false;

ws.on('open', () => console.error('[connected]'));

ws.on('message', (data, isBinary) => {
  if (isBinary) {
    bytes += /** @type {Buffer} */ (data).length;
    // Respect the player's pace: pause the socket while stdout is full.
    if (!process.stdout.write(data)) {
      ws.pause();
      process.stdout.once('drain', () => ws.resume());
    }
    return;
  }
  /** @type {any} */
  let msg;
  try {
    msg = JSON.parse(data.toString());
  } catch {
    return;
  }
  switch (msg.type) {
    case 'ready':
      console.error(
        `[ready] ${msg.format} (${msg.mime})` +
          (msg.sampleRate ? ` ${msg.sampleRate} Hz, ${msg.channels} ch` : ''),
      );
      break;
    case 'metadata':
      console.error(`♪ ${msg.title}`);
      break;
    case 'reconnecting':
      console.error(`[reconnecting… attempt ${msg.attempt}]`);
      break;
    case 'error':
      console.error(`[error] ${msg.code}: ${msg.message}`);
      break;
    case 'ended':
      console.error(`[ended] ${msg.reason}`);
      break;
    default:
  }
});

ws.on('close', (code, reason) => {
  console.error(
    `[closed ${code}${reason.length ? ` ${reason}` : ''}] ${(bytes / 1024).toFixed(0)} KiB received`,
  );
  process.exit(code === 1000 || code === 1001 || stopping ? 0 : 1);
});

ws.on('error', (err) => {
  console.error(`[ws error] ${err.message}`);
  process.exit(1);
});

// The player went away (e.g. ffplay window closed): stop cleanly.
process.stdout.on('error', () => stop());

function stop() {
  if (stopping) return;
  stopping = true;
  if (ws.readyState === WebSocket.OPEN) {
    // The socket may be paused by stdout backpressure: resume it so we read
    // the server's close frame (audio is discarded from now on).
    ws.removeAllListeners('message');
    ws.resume();
    ws.send(JSON.stringify({ type: 'stop' }));
    setTimeout(() => ws.terminate(), 1000);
  } else {
    process.exit(0);
  }
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

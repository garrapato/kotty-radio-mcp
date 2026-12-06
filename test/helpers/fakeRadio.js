// @ts-check
import net from 'node:net';

/**
 * Build one ICY metadata block (length byte + padded payload).
 *
 * @param {string | null} title  null -> empty block (single 0 byte).
 * @returns {Buffer}
 */
export function icyBlock(title) {
  if (title === null) return Buffer.from([0]);
  const payload = Buffer.from(`StreamTitle='${title}';`, 'utf8');
  const n = Math.ceil(payload.length / 16);
  const block = Buffer.alloc(1 + n * 16);
  block[0] = n;
  payload.copy(block, 1);
  return block;
}

/**
 * Interleave ICY metadata into raw audio bytes.
 *
 * @param {Buffer} audio
 * @param {number} metaint
 * @param {(index: number) => string | null} titleAt  Title for the i-th block.
 */
export function withIcy(audio, metaint, titleAt) {
  /** @type {Buffer[]} */
  const parts = [];
  let i = 0;
  for (let pos = 0; pos < audio.length; pos += metaint) {
    const slice = audio.subarray(pos, pos + metaint);
    parts.push(slice);
    if (slice.length === metaint) parts.push(icyBlock(titleAt(i++)));
  }
  return Buffer.concat(parts);
}

/**
 * Fake radio server over raw TCP, so it can answer "ICY 200 OK" like
 * Shoutcast v1. Routes:
 *   /stream          endless MP3-ish audio with ICY metadata
 *   /icy-status      same, but status line "ICY 200 OK"
 *   /plain           audio without ICY metadata
 *   /chunked         HTTP/1.1 chunked audio
 *   /redirect        302 -> /stream
 *   /redirect-loop   302 -> itself
 *   /to-private      302 -> http://10.0.0.1/stream
 *   /to-metadata     302 -> http://169.254.169.254/latest/meta-data
 *   /list.pls        PLS playlist -> /stream
 *   /list.m3u        M3U playlist -> /stream
 *   /hls.m3u8        HLS playlist
 *   /html            HTML page
 *   /404             404
 *
 * @param {{ metaint?: number, chunkSize?: number, intervalMs?: number,
 *   audio?: Buffer, files?: Record<string, { contentType: string, body: Buffer | string }> }} [opts]
 *   audio: real audio bytes to loop instead of 0xAA filler (needed for ffmpeg).
 *   files: extra static routes (e.g. HLS playlists and segments).
 */
export async function startFakeRadio({
  metaint = 1000,
  chunkSize = 400,
  intervalMs = 5,
  audio: source,
  files = {},
} = {}) {
  /** @type {Set<net.Socket>} */
  const sockets = new Set();
  /** @type {{ path: string, headers: Record<string, string> }[]} */
  const requests = [];
  let title = 'Soda Stereo - De Música Ligera';
  let streamConnections = 0;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let head = '';
    const onData = (/** @type {Buffer} */ chunk) => {
      head += chunk.toString('latin1');
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.off('data', onData);
      const [reqLine, ...lines] = head.slice(0, end).split('\r\n');
      const path = reqLine.split(' ')[1] ?? '/';
      /** @type {Record<string, string>} */
      const headers = {};
      for (const l of lines) {
        const i = l.indexOf(':');
        if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
      }
      requests.push({ path, headers });
      route(socket, path, headers);
    };
    socket.on('data', onData);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {net.AddressInfo} */ (server.address()).port;
  const base = `http://127.0.0.1:${port}`;

  /**
   * @param {net.Socket} socket
   * @param {string} status
   * @param {Record<string, string | number>} headers
   * @param {string} [body]
   */
  function respond(socket, status, headers, body) {
    const h = Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('');
    socket.end(`${status}\r\n${h}\r\n${body ?? ''}`);
  }

  /**
   * @param {net.Socket} socket
   * @param {{ icy: boolean, chunked?: boolean }} mode
   */
  function streamAudio(socket, { icy, chunked = false }) {
    streamConnections += 1;
    let audioSinceMeta = 0;
    let offset = 0;
    const nextAudio = () => {
      if (!source) return Buffer.alloc(chunkSize, 0xaa);
      const out = Buffer.alloc(chunkSize);
      for (let i = 0; i < chunkSize; i += 1) out[i] = source[(offset + i) % source.length];
      offset = (offset + chunkSize) % source.length;
      return out;
    };
    let lastSentTitle = /** @type {string | null} */ (null);
    const timer = setInterval(() => {
      if (socket.destroyed) return clearInterval(timer);
      // Audio bytes are 0xAA so tests can tell them from metadata text.
      const audio = nextAudio();
      /** @type {Buffer[]} */
      const out = [];
      let pos = 0;
      while (pos < audio.length) {
        if (!icy) {
          out.push(audio);
          break;
        }
        const n = Math.min(metaint - audioSinceMeta, audio.length - pos);
        out.push(audio.subarray(pos, pos + n));
        pos += n;
        audioSinceMeta += n;
        if (audioSinceMeta === metaint) {
          audioSinceMeta = 0;
          const send = title !== lastSentTitle ? title : null;
          lastSentTitle = title;
          out.push(icyBlock(send));
        }
      }
      const data = Buffer.concat(out);
      socket.write(
        chunked
          ? Buffer.concat([
              Buffer.from(`${data.length.toString(16)}\r\n`),
              data,
              Buffer.from('\r\n'),
            ])
          : data,
      );
    }, intervalMs);
    socket.on('close', () => clearInterval(timer));
  }

  /**
   * @param {net.Socket} socket
   * @param {string} path
   * @param {Record<string, string>} headers
   */
  function route(socket, path, headers) {
    const wantsIcy = headers['icy-metadata'] === '1';
    const icyHeaders = wantsIcy ? { 'icy-metaint': metaint, 'icy-name': 'Fake FM' } : {};
    switch (path) {
      case '/stream':
        socket.write(
          `HTTP/1.0 200 OK\r\nContent-Type: audio/mpeg\r\n${Object.entries(icyHeaders)
            .map(([k, v]) => `${k}: ${v}\r\n`)
            .join('')}\r\n`,
        );
        return streamAudio(socket, { icy: wantsIcy });
      case '/icy-status':
        socket.write(
          `ICY 200 OK\r\ncontent-type: audio/mpeg\r\n${Object.entries(icyHeaders)
            .map(([k, v]) => `${k}: ${v}\r\n`)
            .join('')}\r\n`,
        );
        return streamAudio(socket, { icy: wantsIcy });
      case '/plain':
        socket.write('HTTP/1.0 200 OK\r\nContent-Type: audio/aacp\r\n\r\n');
        return streamAudio(socket, { icy: false });
      case '/chunked':
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: audio/ogg\r\nTransfer-Encoding: chunked\r\n\r\n',
        );
        return streamAudio(socket, { icy: false, chunked: true });
      case '/redirect':
        return respond(socket, 'HTTP/1.0 302 Found', { Location: '/stream' });
      case '/redirect-loop':
        return respond(socket, 'HTTP/1.0 302 Found', { Location: '/redirect-loop' });
      case '/to-private':
        return respond(socket, 'HTTP/1.0 302 Found', { Location: 'http://10.0.0.1/stream' });
      case '/to-metadata':
        return respond(socket, 'HTTP/1.0 302 Found', {
          Location: 'http://169.254.169.254/latest/meta-data',
        });
      case '/list.pls':
        return respond(
          socket,
          'HTTP/1.0 200 OK',
          { 'Content-Type': 'audio/x-scpls' },
          `[playlist]\nNumberOfEntries=1\nFile1=${base}/stream\nTitle1=Fake\n`,
        );
      case '/list.m3u':
        return respond(
          socket,
          'HTTP/1.0 200 OK',
          { 'Content-Type': 'audio/x-mpegurl' },
          `#EXTM3U\n#EXTINF:-1,Fake\n${base}/stream\n`,
        );
      case '/hls.m3u8':
        return respond(
          socket,
          'HTTP/1.0 200 OK',
          { 'Content-Type': 'application/vnd.apple.mpegurl' },
          '#EXTM3U\n#EXT-X-TARGETDURATION:10\n',
        );
      case '/html':
        return respond(
          socket,
          'HTTP/1.0 200 OK',
          { 'Content-Type': 'text/html; charset=utf-8' },
          '<html></html>',
        );
      default:
        if (files[path]) {
          const f = files[path];
          const body = Buffer.isBuffer(f.body) ? f.body : Buffer.from(f.body);
          socket.end(
            Buffer.concat([
              Buffer.from(
                `HTTP/1.0 200 OK\r\nContent-Type: ${f.contentType}\r\nContent-Length: ${body.length}\r\n\r\n`,
              ),
              body,
            ]),
          );
          return;
        }
        return respond(socket, 'HTTP/1.0 404 Not Found', { 'Content-Type': 'text/plain' }, 'nope');
    }
  }

  return {
    base,
    /** @param {string} t */
    setTitle(t) {
      title = t;
    },
    get streamConnections() {
      return streamConnections;
    },
    requests,
    /** Abruptly drop every open connection (simulates an upstream outage). */
    dropAll() {
      for (const s of sockets) s.destroy();
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(() => r(undefined)));
    },
  };
}

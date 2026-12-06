// @ts-check
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Readable } from 'node:stream';
import { createUrlGuard } from '../../src/security/urlGuard.js';
import {
  createUpstreamConnector,
  parsePlaylist,
  classify,
  ChunkedDecoder,
} from '../../src/stream/upstream.js';
import { startFakeRadio } from '../helpers/fakeRadio.js';

/** @type {Awaited<ReturnType<typeof startFakeRadio>>} */
let radio;
/** @type {ReturnType<typeof createUpstreamConnector>} */
let connector;

beforeAll(async () => {
  radio = await startFakeRadio();
  connector = createUpstreamConnector({
    guard: createUrlGuard({ allowLoopback: true }),
    userAgent: 'kotty-radio-mcp/test',
    headerTimeoutMs: 2000,
  });
});
afterAll(async () => {
  await radio.close();
});

/**
 * @param {import('node:stream').Readable} body
 * @param {number} bytes
 */
async function readSome(body, bytes) {
  let n = 0;
  for await (const chunk of body) {
    n += chunk.length;
    if (n >= bytes) break;
  }
  return n;
}

describe('upstream connector', () => {
  it('sends User-Agent and Icy-MetaData, returns icy-metaint', async () => {
    const res = await connector.open([`${radio.base}/stream`]);
    expect(res.status).toBe(200);
    expect(res.contentType).toBe('audio/mpeg');
    expect(res.icyMetaInt).toBe(1000);
    expect(res.icyName).toBe('Fake FM');
    expect(await readSome(res.body, 2000)).toBeGreaterThanOrEqual(2000);
    res.close();
    const req = radio.requests.at(-1);
    expect(req?.headers['user-agent']).toBe('kotty-radio-mcp/test');
    expect(req?.headers['icy-metadata']).toBe('1');
  });

  it('accepts the Shoutcast v1 "ICY 200 OK" status line', async () => {
    const res = await connector.open([`${radio.base}/icy-status`]);
    expect(res.status).toBe(200);
    expect(res.icyMetaInt).toBe(1000);
    res.close();
  });

  it('follows redirects', async () => {
    const res = await connector.open([`${radio.base}/redirect`]);
    expect(res.url).toBe(`${radio.base}/stream`);
    res.close();
  });

  it('gives up on redirect loops', async () => {
    await expect(connector.open([`${radio.base}/redirect-loop`])).rejects.toMatchObject({
      code: 'TOO_MANY_REDIRECTS',
    });
  });

  it.each(['/list.pls', '/list.m3u'])('resolves playlist %s to its first stream', async (p) => {
    const res = await connector.open([`${radio.base}${p}`]);
    expect(res.url).toBe(`${radio.base}/stream`);
    res.close();
  });

  it('reports HLS as HLS_REQUIRES_FFMPEG', async () => {
    await expect(connector.open([`${radio.base}/hls.m3u8`])).rejects.toMatchObject({
      code: 'HLS_REQUIRES_FFMPEG',
    });
  });

  it('refuses HTML pages', async () => {
    await expect(connector.open([`${radio.base}/html`])).rejects.toMatchObject({
      code: 'NOT_AUDIO',
    });
  });

  it('falls back to the next candidate URL', async () => {
    const res = await connector.open([`${radio.base}/404`, `${radio.base}/plain`]);
    expect(res.contentType).toBe('audio/aacp');
    expect(res.icyMetaInt).toBeUndefined();
    res.close();
  });

  it('decodes chunked transfer-encoding', async () => {
    const res = await connector.open([`${radio.base}/chunked`]);
    /** @type {Buffer[]} */
    const chunks = [];
    for await (const c of res.body) {
      chunks.push(c);
      if (Buffer.concat(chunks).length >= 1200) break;
    }
    const data = Buffer.concat(chunks);
    expect(data.every((b) => b === 0xaa)).toBe(true);
    res.close();
  });

  it('maps a non-2xx response to a non-retryable UPSTREAM_HTTP for 404', async () => {
    await expect(connector.open([`${radio.base}/404`])).rejects.toMatchObject({
      code: 'UPSTREAM_HTTP',
      status: 404,
      retryable: false,
    });
  });
});

describe('helpers', () => {
  it('parsePlaylist reads PLS and M3U', () => {
    expect(parsePlaylist('[playlist]\nFile1=http://a/1\nFile2=http://a/2')).toEqual([
      'http://a/1',
      'http://a/2',
    ]);
    expect(parsePlaylist('#EXTM3U\n#EXTINF:-1,X\nhttps://b/x\n\nfile:///etc/passwd')).toEqual([
      'https://b/x',
    ]);
  });

  it('classify uses content-type and extension', () => {
    const u = (/** @type {string} */ p) => new URL(`http://x${p}`);
    expect(classify('audio/mpeg', u('/live'))).toBe('audio');
    expect(classify('', u('/live.m3u8'))).toBe('hls');
    expect(classify('audio/x-scpls', u('/x'))).toBe('playlist');
    expect(classify('text/html', u('/'))).toBe('html');
  });

  it('ChunkedDecoder handles chunks split anywhere', async () => {
    const encoded = Buffer.from('5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n');
    const pieces = [...encoded].map((b) => Buffer.from([b]));
    const out = [];
    for await (const c of Readable.from(pieces).pipe(new ChunkedDecoder())) out.push(c);
    expect(Buffer.concat(out).toString()).toBe('hello world');
  });
});

// @ts-check
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  parseAttributes,
  parseMaster,
  parseMedia,
  chooseVariant,
  createHlsReader,
} from '../../src/stream/hls.js';
import { createUpstreamConnector } from '../../src/stream/upstream.js';
import { createUrlGuard } from '../../src/security/urlGuard.js';
import { startFakeRadio } from '../helpers/fakeRadio.js';

describe('playlist parsing', () => {
  it('parseAttributes handles quoted commas', () => {
    expect(parseAttributes('BANDWIDTH=64000,CODECS="mp4a.40.2,avc1.4d401f",X=1')).toEqual({
      BANDWIDTH: '64000',
      CODECS: 'mp4a.40.2,avc1.4d401f',
      X: '1',
    });
  });

  it('chooses an audio rendition, then audio-only variant, then lowest bandwidth', () => {
    const withAudio = parseMaster(
      '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,URI="aud.m3u8"\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1,mp4a.40.2",AUDIO="a"\nvid.m3u8\n',
    );
    expect(chooseVariant(withAudio)).toBe('aud.m3u8');

    const audioOnly = parseMaster(
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.4d401f,mp4a.40.2"\nvid.m3u8\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.5"\nlow.m3u8\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"\nhigh.m3u8\n',
    );
    expect(chooseVariant(audioOnly)).toBe('high.m3u8');

    const noCodecs = parseMaster(
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nbig.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nsmall.m3u8\n',
    );
    expect(chooseVariant(noCodecs)).toBe('small.m3u8');
  });

  it('parses a media playlist', () => {
    const pl = parseMedia(
      '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-MAP:URI="init.mp4"\n' +
        '#EXTINF:4.0,\na.aac\n#EXTINF:3.9,\nb.aac\n',
    );
    expect(pl).toMatchObject({
      targetDuration: 4,
      mediaSequence: 100,
      endList: false,
      mapUri: 'init.mp4',
      encrypted: false,
    });
    expect(pl.segments).toEqual([
      { uri: 'a.aac', duration: 4, seq: 100 },
      { uri: 'b.aac', duration: 3.9, seq: 101 },
    ]);
    expect(parseMedia('#EXT-X-KEY:METHOD=AES-128,URI="k"\n').encrypted).toBe(true);
    expect(parseMedia('#EXT-X-KEY:METHOD=NONE\n').encrypted).toBe(false);
  });
});

describe('createHlsReader', () => {
  /**
   * @param {Record<string, string[]>} versions  url -> successive bodies
   */
  function fakeFetch(versions) {
    /** @type {string[]} */
    const calls = [];
    /** @type {Record<string, number>} */
    const n = {};
    /** @type {import('../../src/stream/hls.js').FetchBuffer} */
    const fetchBuffer = async (url) => {
      calls.push(url);
      const list = versions[url];
      if (!list) throw new Error(`unexpected fetch ${url}`);
      const i = Math.min(n[url] ?? 0, list.length - 1);
      n[url] = (n[url] ?? 0) + 1;
      return { url, buffer: Buffer.from(list[i]) };
    };
    return { fetchBuffer, calls };
  }

  /**
   * @param {import('node:stream').Readable} r
   * @param {number} count
   */
  async function take(r, count) {
    /** @type {string[]} */
    const out = [];
    for await (const chunk of r) {
      out.push(chunk.toString());
      if (out.length >= count) break;
    }
    return out;
  }

  const B = 'http://cdn.test/live/';

  it('starts near the live edge, sends the init segment once, then follows new segments', async () => {
    const pl1 = `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-MAP:URI="init"\n#EXTINF:1,\ns10\n#EXTINF:1,\ns11\n#EXTINF:1,\ns12\n#EXTINF:1,\ns13\n`;
    const pl2 = `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:12\n#EXT-X-MAP:URI="init"\n#EXTINF:1,\ns12\n#EXTINF:1,\ns13\n#EXTINF:1,\ns14\n`;
    const { fetchBuffer } = fakeFetch({
      [`${B}media.m3u8`]: [pl2],
      [`${B}init`]: ['INIT'],
      [`${B}s11`]: ['S11'],
      [`${B}s12`]: ['S12'],
      [`${B}s13`]: ['S13'],
      [`${B}s14`]: ['S14'],
    });
    const abort = new AbortController();
    const r = createHlsReader({
      fetchBuffer,
      playlistUrl: `${B}media.m3u8`,
      initialText: pl1,
      signal: abort.signal,
      minReloadMs: 10,
    });
    expect(await take(r, 5)).toEqual(['INIT', 'S11', 'S12', 'S13', 'S14']);
    abort.abort();
    r.destroy();
  });

  it('resolves a master playlist to the audio variant', async () => {
    const { fetchBuffer, calls } = fakeFetch({
      [`${B}audio.m3u8`]: ['#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\na0\n#EXT-X-ENDLIST\n'],
      [`${B}a0`]: ['A0'],
    });
    const r = createHlsReader({
      fetchBuffer,
      playlistUrl: `${B}master.m3u8`,
      initialText:
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1,mp4a"\nvideo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"\naudio.m3u8\n',
    });
    expect(await take(r, 1)).toEqual(['A0']);
    expect(calls).not.toContain(`${B}video.m3u8`);
  });

  it('skips a single missing segment but gives up after 3 in a row', async () => {
    const notFound = () =>
      Object.assign(new Error('HTTP 404'), { code: 'UPSTREAM_HTTP', status: 404 });
    /** @type {import('../../src/stream/hls.js').FetchBuffer} */
    const fetchBuffer = async (u) => {
      if (u.endsWith('/ok')) return { url: u, buffer: Buffer.from('OK') };
      throw notFound();
    };
    const one = createHlsReader({
      fetchBuffer,
      playlistUrl: `${B}a.m3u8`,
      initialText: '#EXTM3U\n#EXTINF:1,\ngone\n#EXTINF:1,\nok\n#EXT-X-ENDLIST\n',
    });
    expect(await take(one, 1)).toEqual(['OK']);

    const dead = createHlsReader({
      fetchBuffer,
      playlistUrl: `${B}b.m3u8`,
      initialText: '#EXTM3U\n#EXTINF:1,\nx1\n#EXTINF:1,\nx2\n#EXTINF:1,\nx3\n#EXT-X-ENDLIST\n',
    });
    await expect(take(dead, 1)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses encrypted streams', async () => {
    const { fetchBuffer } = fakeFetch({});
    const r = createHlsReader({
      fetchBuffer,
      playlistUrl: `${B}x.m3u8`,
      initialText: '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:1,\ns\n',
    });
    await expect(take(r, 1)).rejects.toMatchObject({ code: 'UPSTREAM_FAILED' });
  });
});

describe('HLS segments go through the SSRF guard', () => {
  /** @type {Awaited<ReturnType<typeof startFakeRadio>>} */
  let radio;
  beforeAll(async () => {
    radio = await startFakeRadio({
      files: {
        '/evil.m3u8': {
          contentType: 'application/vnd.apple.mpegurl',
          body: '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nhttp://169.254.169.254/latest/meta-data\n',
        },
      },
    });
  });
  afterAll(() => radio.close());

  it('a segment pointing at the metadata IP fails with UNSAFE_UPSTREAM', async () => {
    const connector = createUpstreamConnector({
      guard: createUrlGuard({ allowLoopback: true }),
      userAgent: 'test',
    });
    const res = await connector.open([`${radio.base}/evil.m3u8`], { hls: true });
    const err = await new Promise((resolve) => {
      res.body.on('error', resolve);
      res.body.resume();
    });
    expect(err).toMatchObject({ code: 'UNSAFE_UPSTREAM' });
    res.close();
  });

  it('without hls:true the connector still refuses HLS', async () => {
    const connector = createUpstreamConnector({
      guard: createUrlGuard({ allowLoopback: true }),
      userAgent: 'test',
    });
    await expect(connector.open([`${radio.base}/evil.m3u8`])).rejects.toMatchObject({
      code: 'HLS_REQUIRES_FFMPEG',
    });
  });
});

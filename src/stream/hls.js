// @ts-check
import { Readable } from 'node:stream';
import { StreamError } from './errors.js';

/**
 * Minimal HLS reader for live radio. Playlists and segments are fetched by
 * the caller-supplied `fetchBuffer`, which goes through the SSRF guard on
 * every request and redirect: ffmpeg never touches the network, it only
 * reads the concatenated segments from stdin.
 */

/**
 * Parse `KEY=value,KEY2="quoted, value"` attribute lists.
 *
 * @param {string} s
 * @returns {Record<string, string>}
 */
export function parseAttributes(s) {
  /** @type {Record<string, string>} */
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

/**
 * @typedef {{ uri: string, bandwidth: number, codecs: string }} Variant
 * @typedef {{ uri: string, isDefault: boolean }} AudioRendition
 * @typedef {{ variants: Variant[], audio: AudioRendition[] }} MasterPlaylist
 * @typedef {{ uri: string, duration: number, seq: number }} Segment
 * @typedef {{ targetDuration: number, mediaSequence: number, segments: Segment[],
 *             endList: boolean, mapUri?: string, encrypted: boolean }} MediaPlaylist
 */

/**
 * @param {string} text
 */
export function isMasterPlaylist(text) {
  return /#EXT-X-STREAM-INF/i.test(text);
}

/**
 * @param {string} text
 * @returns {MasterPlaylist}
 */
export function parseMaster(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  /** @type {Variant[]} */
  const variants = [];
  /** @type {AudioRendition[]} */
  const audio = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
      if (uri) {
        variants.push({
          uri,
          bandwidth: Number(attrs.BANDWIDTH) || 0,
          codecs: (attrs.CODECS ?? '').toLowerCase(),
        });
      }
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE === 'AUDIO' && attrs.URI) {
        audio.push({ uri: attrs.URI, isDefault: attrs.DEFAULT === 'YES' });
      }
    }
  }
  return { variants, audio };
}

/**
 * Pick what to download from a master playlist: a separate audio rendition
 * if there is one, else the best audio-only variant, else the lowest-bandwidth
 * variant (we only need its audio).
 *
 * @param {MasterPlaylist} master
 * @returns {string | undefined}
 */
export function chooseVariant(master) {
  if (master.audio.length) return (master.audio.find((a) => a.isDefault) ?? master.audio[0]).uri;
  const isVideo = (/** @type {Variant} */ v) => /avc|hvc|hev|vp0?9|av01/.test(v.codecs);
  const audioOnly = master.variants.filter((v) => v.codecs && !isVideo(v));
  if (audioOnly.length) return audioOnly.sort((a, b) => b.bandwidth - a.bandwidth)[0].uri;
  return [...master.variants].sort((a, b) => a.bandwidth - b.bandwidth)[0]?.uri;
}

/**
 * @param {string} text
 * @returns {MediaPlaylist}
 */
export function parseMedia(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let targetDuration = 6;
  let mediaSequence = 0;
  let endList = false;
  let encrypted = false;
  /** @type {string | undefined} */
  let mapUri;
  /** @type {Segment[]} */
  const segments = [];
  let pendingDuration = 0;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.split(':')[1]) || targetDuration;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.split(':')[1]) || 0;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      endList = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const method = parseAttributes(line.slice('#EXT-X-KEY:'.length)).METHOD;
      if (method && method !== 'NONE') encrypted = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      mapUri = parseAttributes(line.slice('#EXT-X-MAP:'.length)).URI;
    } else if (line.startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(line.slice('#EXTINF:'.length)) || 0;
    } else if (line && !line.startsWith('#')) {
      segments.push({ uri: line, duration: pendingDuration, seq: mediaSequence + segments.length });
      pendingDuration = 0;
    }
  }
  return { targetDuration, mediaSequence, segments, endList, mapUri, encrypted };
}

/**
 * @typedef {(url: string, opts: { signal?: AbortSignal, maxBytes: number })
 *   => Promise<{ url: string, buffer: Buffer }>} FetchBuffer
 */

/**
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve(undefined);
      },
      { once: true },
    );
  });
}

/**
 * @typedef {object} HlsOptions
 * @property {FetchBuffer} fetchBuffer
 * @property {string} playlistUrl     URL of the (master or media) playlist.
 * @property {string} [initialText]   Playlist body if already downloaded.
 * @property {AbortSignal} [signal]
 * @property {number} [liveEdgeSegments]  Segments to start behind the live edge (default 3).
 * @property {number} [maxSegmentBytes]
 * @property {number} [minReloadMs]
 * @property {import('pino').Logger} [logger]
 */

/**
 * Readable stream of the concatenated media segments of a live HLS stream.
 *
 * @param {HlsOptions} opts
 * @returns {Readable}
 */
export function createHlsReader({
  fetchBuffer,
  playlistUrl,
  initialText,
  signal,
  liveEdgeSegments = 3,
  maxSegmentBytes = 20 * 1024 * 1024,
  minReloadMs = 1000,
  logger,
}) {
  const PLAYLIST_MAX = 1024 * 1024;
  const MAX_MISSING = 3;

  async function* generate() {
    let url = playlistUrl;
    let text =
      initialText ??
      (await fetchBuffer(url, { signal, maxBytes: PLAYLIST_MAX })).buffer.toString('utf8');

    if (isMasterPlaylist(text)) {
      const chosen = chooseVariant(parseMaster(text));
      if (!chosen) throw new StreamError('INVALID_RESPONSE', 'HLS master playlist has no variants');
      url = new URL(chosen, url).href;
      const media = await fetchBuffer(url, { signal, maxBytes: PLAYLIST_MAX });
      url = media.url;
      text = media.buffer.toString('utf8');
    }

    let lastSeq = -1;
    let missing = 0;
    let mapSent = false;
    let first = true;
    while (!signal?.aborted) {
      const pl = parseMedia(text);
      if (pl.encrypted) {
        throw new StreamError('UPSTREAM_FAILED', 'Encrypted HLS streams are not supported');
      }
      if (pl.mapUri && !mapSent) {
        const init = await fetchBuffer(new URL(pl.mapUri, url).href, {
          signal,
          maxBytes: maxSegmentBytes,
        });
        yield init.buffer;
        mapSent = true;
      }
      let segs = pl.segments.filter((s) => s.seq > lastSeq);
      if (first && !pl.endList) segs = segs.slice(-liveEdgeSegments);
      first = false;
      for (const seg of segs) {
        if (signal?.aborted) return;
        /** @type {{ url: string, buffer: Buffer }} */
        let res;
        try {
          res = await fetchBuffer(new URL(seg.uri, url).href, {
            signal,
            maxBytes: maxSegmentBytes,
          });
          missing = 0;
        } catch (err) {
          // Live CDNs sometimes drop a single segment: skip it, but give up
          // when they keep failing (stale playlist, dead stream).
          const e = /** @type {any} */ (err);
          if (e?.code !== 'UPSTREAM_HTTP' || e.status !== 404 || ++missing >= MAX_MISSING)
            throw err;
          logger?.debug({ seq: seg.seq }, 'HLS segment missing, skipping');
          lastSeq = seg.seq;
          continue;
        }
        lastSeq = seg.seq;
        yield res.buffer;
      }
      if (pl.endList) return;
      // Reload sooner when we are caught up, per RFC 8216 §6.3.4 guidance.
      const wait = segs.length ? (pl.targetDuration * 1000) / 2 : pl.targetDuration * 1000;
      await sleep(Math.max(minReloadMs, wait), signal);
      if (signal?.aborted) return;
      const reload = await fetchBuffer(url, { signal, maxBytes: PLAYLIST_MAX });
      text = reload.buffer.toString('utf8');
      logger?.trace({ lastSeq }, 'HLS playlist reloaded');
    }
  }

  return Readable.from(generate(), { objectMode: false });
}

// @ts-check
import dns from 'node:dns/promises';
import net from 'node:net';
import { StreamError } from '../stream/errors.js';

/**
 * Address ranges an upstream must never resolve to (anti-SSRF).
 */
const BLOCKED_V4 = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];
const BLOCKED_V6 = [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
  ['2001:db8::', 32], // documentation
  ['100::', 64], // discard-only
];

const blockList = new net.BlockList();
for (const [addr, prefix] of BLOCKED_V4) blockList.addSubnet(String(addr), Number(prefix), 'ipv4');
for (const [addr, prefix] of BLOCKED_V6) blockList.addSubnet(String(addr), Number(prefix), 'ipv6');

/**
 * If an IPv6 address embeds an IPv4 one (IPv4-mapped ::ffff:a.b.c.d or NAT64
 * 64:ff9b::/96), return the embedded IPv4.
 *
 * @param {string} ip
 * @returns {string | undefined}
 */
function embeddedIPv4(ip) {
  const lower = ip.toLowerCase();
  const dotted = lower.match(/^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return undefined;
}

/**
 * @param {string} ip
 * @returns {boolean} true if the address is loopback.
 */
export function isLoopbackAddress(ip) {
  const v4 = net.isIPv4(ip) ? ip : embeddedIPv4(ip);
  if (v4) return v4.startsWith('127.');
  return ip === '::1';
}

/**
 * @param {string} ip
 * @returns {boolean} true if the address is private, loopback, link-local,
 *   CGNAT, multicast, reserved or otherwise not a public unicast address.
 */
export function isBlockedAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) return blockList.check(ip, 'ipv4');
  if (family === 6) {
    const v4 = embeddedIPv4(ip);
    if (v4) return blockList.check(v4, 'ipv4');
    return blockList.check(ip, 'ipv6');
  }
  return true; // not an IP at all: refuse
}

/**
 * @typedef {{ address: string, family: 4 | 6 }} ResolvedAddress
 * @typedef {(host: string) => Promise<ResolvedAddress[]>} Lookup
 */

/** @type {Lookup} */
const defaultLookup = async (host) =>
  /** @type {ResolvedAddress[]} */ (await dns.lookup(host, { all: true, verbatim: true }));

/**
 * @param {{ lookup?: Lookup, allowLoopback?: boolean }} [opts]
 *   `allowLoopback` exists only so tests can stream from a local fake server;
 *   it is never set from configuration.
 */
export function createUrlGuard({ lookup = defaultLookup, allowLoopback = false } = {}) {
  /**
   * @param {string} ip
   */
  const blocked = (ip) => isBlockedAddress(ip) && !(allowLoopback && isLoopbackAddress(ip));

  /**
   * Parse and validate a URL: http(s) only, no credentials.
   *
   * @param {string | URL} input
   * @returns {URL}
   */
  function parse(input) {
    /** @type {URL} */
    let url;
    try {
      url = new URL(String(input));
    } catch {
      throw new StreamError('UNSAFE_UPSTREAM', 'Invalid upstream URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new StreamError('UNSAFE_UPSTREAM', `Protocol not allowed: ${url.protocol}`);
    }
    if (url.username || url.password) {
      throw new StreamError('UNSAFE_UPSTREAM', 'Credentials in upstream URL are not allowed');
    }
    return url;
  }

  /**
   * Resolve a URL's host and make sure EVERY address is public. The caller
   * must connect to one of the returned addresses (never re-resolve), which
   * closes the DNS-rebinding window.
   *
   * @param {string | URL} input
   * @returns {Promise<{ url: URL, addresses: ResolvedAddress[] }>}
   */
  async function check(input) {
    const url = parse(input);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    /** @type {ResolvedAddress[]} */
    let addresses;
    const literal = net.isIP(host);
    if (literal) {
      addresses = [{ address: host, family: /** @type {4 | 6} */ (literal) }];
    } else {
      try {
        addresses = await lookup(host);
      } catch (err) {
        throw new StreamError('UPSTREAM_NETWORK', `Cannot resolve ${host}`, {
          retryable: true,
          cause: err,
        });
      }
      if (addresses.length === 0) {
        throw new StreamError('UPSTREAM_NETWORK', `No addresses for ${host}`, { retryable: true });
      }
    }
    const bad = addresses.find((a) => blocked(a.address));
    if (bad) {
      throw new StreamError('UNSAFE_UPSTREAM', `Upstream ${host} resolves to a non-public address`);
    }
    return { url, addresses };
  }

  return { parse, check };
}

/** @typedef {ReturnType<typeof createUrlGuard>} UrlGuard */

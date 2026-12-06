// @ts-check
import { describe, it, expect } from 'vitest';
import { loadConfig, isLoopbackHost, VERSION, FALLBACK_SERVERS } from '../../src/config.js';

describe('loadConfig', () => {
  it('applies defaults on an empty env', () => {
    const c = loadConfig({});
    expect(c.transport).toBe('stdio');
    expect(c.http).toEqual({ host: '127.0.0.1', port: 8787 });
    expect(c.publicBaseUrl).toBe('ws://localhost:8787');
    expect(c.radioBrowser.timeoutMs).toBe(5000);
    expect(c.radioBrowser.userAgent).toMatch(new RegExp(`^kotty-radio-mcp/${VERSION} \\(\\+`));
    expect(c.radioBrowser.fallbackServers).toEqual(FALLBACK_SERVERS);
    expect(c.sessions).toEqual({ ttlSeconds: 7200, maxSessions: 50, maxClientsPerSession: 5 });
    expect(c.stream).toEqual({
      wsMaxBuffer: 1048576,
      ffmpegPath: 'ffmpeg',
      defaultFormat: 'passthrough',
    });
    expect(c.allowedOrigins).toEqual([]);
    expect(c.mcpAuthToken).toBeUndefined();
    expect(c.logLevel).toBe('info');
  });

  it('coerces numbers and splits CSV lists', () => {
    const c = loadConfig({
      HTTP_PORT: '9000',
      SESSION_TTL: '60',
      ALLOWED_ORIGINS: 'http://a.test, http://b.test ,',
    });
    expect(c.http.port).toBe(9000);
    expect(c.sessions.ttlSeconds).toBe(60);
    expect(c.allowedOrigins).toEqual(['http://a.test', 'http://b.test']);
  });

  it('parses MCP_ALLOWED_HOSTS (lower-cased) and accepts the new pcm16_24k_mono format', () => {
    const c = loadConfig({
      MCP_ALLOWED_HOSTS: 'Kotty-Radio-MCP, localhost',
      DEFAULT_FORMAT: 'pcm16_24k_mono',
    });
    expect(c.mcpAllowedHosts).toEqual(['kotty-radio-mcp', 'localhost']);
    expect(c.stream.defaultFormat).toBe('pcm16_24k_mono');
    expect(loadConfig({}).mcpAllowedHosts).toEqual([]);
  });

  it('treats empty strings as unset', () => {
    const c = loadConfig({ MCP_AUTH_TOKEN: '', HTTP_PORT: '  ' });
    expect(c.mcpAuthToken).toBeUndefined();
    expect(c.http.port).toBe(8787);
  });

  it('strips trailing slashes from PUBLIC_BASE_URL', () => {
    const c = loadConfig({ PUBLIC_BASE_URL: 'wss://radio.example.com/' });
    expect(c.publicBaseUrl).toBe('wss://radio.example.com');
  });

  it('rejects a non-ws PUBLIC_BASE_URL', () => {
    expect(() => loadConfig({ PUBLIC_BASE_URL: 'http://localhost:8787' })).toThrow(
      /PUBLIC_BASE_URL/,
    );
  });

  it('rejects invalid enums and numbers', () => {
    expect(() => loadConfig({ MCP_TRANSPORT: 'sse' })).toThrow(/MCP_TRANSPORT/);
    expect(() => loadConfig({ DEFAULT_FORMAT: 'flac' })).toThrow(/DEFAULT_FORMAT/);
    expect(() => loadConfig({ HTTP_PORT: 'abc' })).toThrow(/HTTP_PORT/);
    expect(() => loadConfig({ MAX_SESSIONS: '0' })).toThrow(/MAX_SESSIONS/);
  });

  it('requires MCP_AUTH_TOKEN for http transport on a non-loopback host', () => {
    expect(() => loadConfig({ MCP_TRANSPORT: 'http', HTTP_HOST: '0.0.0.0' })).toThrow(
      /MCP_AUTH_TOKEN/,
    );
    const c = loadConfig({
      MCP_TRANSPORT: 'http',
      HTTP_HOST: '0.0.0.0',
      MCP_AUTH_TOKEN: 'x'.repeat(32),
    });
    expect(c.mcpAuthToken).toHaveLength(32);
  });

  it('does not require MCP_AUTH_TOKEN for http transport on loopback', () => {
    expect(loadConfig({ MCP_TRANSPORT: 'http' }).transport).toBe('http');
  });

  it('returns a frozen object', () => {
    expect(Object.isFrozen(loadConfig({}))).toBe(true);
  });
});

describe('isLoopbackHost', () => {
  it.each(['127.0.0.1', '127.1.2.3', '::1', 'localhost'])('%s is loopback', (h) => {
    expect(isLoopbackHost(h)).toBe(true);
  });
  it.each(['0.0.0.0', '192.168.1.1', 'example.com'])('%s is not loopback', (h) => {
    expect(isLoopbackHost(h)).toBe(false);
  });
});

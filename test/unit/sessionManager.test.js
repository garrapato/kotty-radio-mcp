// @ts-check
import { describe, it, expect, vi } from 'vitest';
import { SessionManager } from '../../src/stream/sessionManager.js';

const station = { id: '96202f73-0601-11e8-ae97-52543be04c81', name: 'X' };

/** @param {Partial<ConstructorParameters<typeof SessionManager>[0]>} [o] */
function make(o = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (/** @type {number} */ ms) => (t += ms) };
  const sm = new SessionManager({
    ttlSeconds: 60,
    maxSessions: 2,
    publicBaseUrl: 'wss://radio.example.com/',
    now: clock.now,
    sweepIntervalMs: 0,
    ...o,
  });
  return { sm, clock };
}

describe('SessionManager', () => {
  it('creates sessions with a random token and a wsUrl from PUBLIC_BASE_URL', () => {
    const { sm } = make();
    const a = sm.create({ station, streamUrls: ['https://s/1'], format: 'passthrough' });
    const b = sm.create({ station, streamUrls: ['https://s/1'], format: 'passthrough' });
    expect(a.session.id).not.toBe(b.session.id);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{32}$/); // 24 bytes base64url
    expect(a.token).not.toBe(b.token);
    expect(a.wsUrl).toBe(`wss://radio.example.com/stream/${a.session.id}?token=${a.token}`);
    expect(JSON.stringify(sm.get(a.session.id))).not.toContain(a.token);
  });

  it('verifies tokens', () => {
    const { sm } = make();
    const { session, token } = sm.create({ station, streamUrls: [], format: 'mp3' });
    expect(sm.verify(session.id, token)).toBe(true);
    expect(sm.verify(session.id, `${token}x`)).toBe(false);
    expect(sm.verify(session.id, '')).toBe(false);
    expect(sm.verify(session.id, null)).toBe(false);
    expect(sm.verify('nope', token)).toBe(false);
  });

  it('enforces MAX_SESSIONS', () => {
    const { sm } = make();
    sm.create({ station, streamUrls: [], format: 'mp3' });
    sm.create({ station, streamUrls: [], format: 'mp3' });
    expect(() => sm.create({ station, streamUrls: [], format: 'mp3' })).toThrow(/max 2/);
  });

  it('a session with listeners is renewed by the sweep instead of expiring', () => {
    const { sm, clock } = make();
    const listening = sm.create({ station, streamUrls: ['https://s/1'], format: 'passthrough' });
    const idle = sm.create({ station, streamUrls: ['https://s/1'], format: 'passthrough' });
    sm.isActive = (id) => id === listening.session.id;
    clock.advance(61_000);
    sm.sweep();
    expect(sm.get(listening.session.id)).toBeDefined();
    expect(sm.get(idle.session.id)).toBeUndefined();
    // Hours later, still listening: still alive.
    for (let i = 0; i < 300; i += 1) {
      clock.advance(61_000);
      sm.sweep();
    }
    expect(sm.get(listening.session.id)).toBeDefined();
    // Listener gone: expires normally after the TTL.
    sm.isActive = () => false;
    clock.advance(61_000);
    sm.sweep();
    expect(sm.get(listening.session.id)).toBeUndefined();
  });

  it('expires after the TTL, emits closed, and touch() renews', () => {
    const { sm, clock } = make();
    const closed = vi.fn();
    sm.on('closed', closed);
    const { session, token } = sm.create({ station, streamUrls: [], format: 'mp3' });
    clock.advance(50_000);
    sm.touch(session.id);
    clock.advance(50_000);
    expect(sm.verify(session.id, token)).toBe(true);
    clock.advance(60_000);
    expect(sm.get(session.id)).toBeUndefined();
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }), 'expired');
  });

  it('close() emits closed with the reason', () => {
    const { sm } = make();
    const closed = vi.fn();
    sm.on('closed', closed);
    const { session } = sm.create({ station, streamUrls: [], format: 'mp3' });
    expect(sm.close(session.id, 'stopped')).toBe(true);
    expect(sm.close(session.id)).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(sm.size).toBe(0);
  });
});

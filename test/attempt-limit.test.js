import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  addressKey,
  createAttemptLimiter,
  ATTEMPT_LIMIT,
  ATTEMPT_WINDOW_MS,
  MAX_TRACKED_ADDRESSES,
} from '../src/attempt-limit.js';

const MIN = 60 * 1000;
const WINDOW = 15 * MIN;

function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, set: (v) => (t = v), advance: (ms) => (t += ms) };
}

describe('limits', () => {
  it('are 20 attempts per 15 minutes, with 10,000 tracked addresses', () => {
    expect(ATTEMPT_LIMIT).toBe(20);
    expect(ATTEMPT_WINDOW_MS).toBe(WINDOW);
    expect(MAX_TRACKED_ADDRESSES).toBe(10_000);
  });
});

describe('addressKey', () => {
  it('keeps IPv4 addresses as they are', () => {
    expect(addressKey('203.0.113.7')).toBe('203.0.113.7');
  });

  it('counts an IPv4-mapped IPv6 address as its IPv4 address', () => {
    expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(addressKey('::FFFF:cb00:7107')).toBe('203.0.113.7');
    expect(addressKey('0:0:0:0:0:ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  it('counts any other IPv6 address by its /64 prefix', () => {
    const a = addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(a).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:db8:1:2::1')).toBe(a);
    expect(addressKey('2001:0DB8:0001:0002:ffff:0:0:1')).toBe(a);
    expect(addressKey('2001:db8:1:2::1%eth0')).toBe(a);
    expect(addressKey('2001:db8:1:3::1')).not.toBe(a);
    expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
    // Not a mapped address: the IPv4-compatible form still counts by /64.
    expect(addressKey('::203.0.113.7')).toBe('0:0:0:0::/64');
  });
});

describe('createAttemptLimiter', () => {
  it('lets 20 attempts through, refuses the 21st, and keeps other keys apart', () => {
    const clock = fakeClock();
    const limiter = createAttemptLimiter({ now: clock.now });
    for (let i = 0; i < 20; i++) expect(limiter.hit('a').allowed).toBe(true);
    const refused = limiter.hit('a');
    expect(refused.allowed).toBe(false);
    expect(limiter.hit('b').allowed).toBe(true);
    expect(limiter.count('a')).toBe(20);
    expect(limiter.count('b')).toBe(1);
  });

  it('never lets more than 20 attempts through in any 15-minute span, across a quarter-hour mark', () => {
    const clock = fakeClock();
    const limiter = createAttemptLimiter({ now: clock.now });
    const allowedAt = [];
    // 20 attempts in the last second before the 15-minute mark ...
    for (let i = 0; i < 20; i++) {
      clock.set(WINDOW - 1000 + i * 10);
      if (limiter.hit('a').allowed) allowedAt.push(clock.now());
    }
    // ... and 20 more just after it.
    for (let i = 0; i < 20; i++) {
      clock.set(WINDOW + 1 + i * 10);
      if (limiter.hit('a').allowed) allowedAt.push(clock.now());
    }
    expect(allowedAt).toHaveLength(20);
    // Then an attempt every 7 seconds for an hour.
    for (let t = WINDOW + 1000; t < 5 * WINDOW; t += 7000) {
      clock.set(t);
      if (limiter.hit('a').allowed) allowedAt.push(t);
    }
    for (let i = 0; i < allowedAt.length; i++) {
      const inSpan = allowedAt.filter((t) => t >= allowedAt[i] && t < allowedAt[i] + WINDOW);
      expect(inSpan.length).toBeLessThanOrEqual(20);
    }
    // The limit slides: attempts become allowed again as old ones leave.
    expect(allowedAt.length).toBeGreaterThan(40);
  });

  it('gives Retry-After as the whole seconds until the oldest counted attempt is 15 minutes old', () => {
    const clock = fakeClock(1_000_000);
    const limiter = createAttemptLimiter({ now: clock.now });
    limiter.hit('a'); // oldest, at 1,000,000
    clock.advance(2 * MIN);
    for (let i = 0; i < 19; i++) limiter.hit('a');
    clock.advance(500); // 2 min 0.5 s after the oldest
    expect(limiter.hit('a')).toEqual({ allowed: false, retryAfter: 13 * 60 }); // 12 min 59.5 s, rounded up
    clock.set(1_000_000 + WINDOW - 1);
    expect(limiter.hit('a')).toEqual({ allowed: false, retryAfter: 1 });
    // Once the oldest leaves the window, one more attempt is allowed.
    clock.set(1_000_000 + WINDOW);
    expect(limiter.hit('a').allowed).toBe(true);
    const next = limiter.hit('a');
    expect(next.allowed).toBe(false);
    // The next oldest was at 1,000,000 + 2 min: it leaves the window in 2 minutes.
    expect(next.retryAfter).toBe(2 * 60);
  });

  it('refused attempts are not recorded, so they do not extend the wait', () => {
    const clock = fakeClock();
    const limiter = createAttemptLimiter({ now: clock.now });
    for (let i = 0; i < 20; i++) limiter.hit('a');
    for (let i = 0; i < 100; i++) {
      clock.advance(1000);
      expect(limiter.hit('a').allowed).toBe(false);
    }
    expect(limiter.count('a')).toBe(20);
    clock.set(WINDOW);
    expect(limiter.hit('a').allowed).toBe(true);
  });

  it('drops a key whose attempts have all left the window when it is next seen', () => {
    const clock = fakeClock();
    const limiter = createAttemptLimiter({ now: clock.now });
    for (let i = 0; i < 20; i++) limiter.hit('a');
    clock.advance(WINDOW);
    expect(limiter.hit('a').allowed).toBe(true);
    expect(limiter.count('a')).toBe(1);
  });

  it('never tracks more keys than the cap, and lets a new key through untracked when full of active keys', () => {
    const clock = fakeClock();
    const warn = vi.fn();
    const limiter = createAttemptLimiter({ now: clock.now, maxAddresses: 3, warn });
    for (const key of ['a', 'b', 'c']) for (let i = 0; i < 5; i++) limiter.hit(key);
    expect(limiter.size).toBe(3);
    clock.advance(1000);
    for (let i = 0; i < 30; i++) expect(limiter.hit('d')).toEqual({ allowed: true, tracked: false });
    expect(limiter.size).toBe(3);
    // Each tracked key keeps its own count, untouched by the newcomer.
    expect(['a', 'b', 'c'].map((k) => limiter.count(k))).toEqual([5, 5, 5]);
    expect(limiter.count('d')).toBe(0);
    for (let i = 0; i < 15; i++) expect(limiter.hit('a').allowed).toBe(true);
    expect(limiter.hit('a').allowed).toBe(false);
    expect(limiter.count('b')).toBe(5);
    // One warning per 15 minutes while it lasts.
    expect(warn).toHaveBeenCalledTimes(1);
    clock.advance(WINDOW - 2000);
    limiter.hit('e');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns again after 15 minutes if the table is still full', () => {
    const clock = fakeClock();
    const warn = vi.fn();
    const limiter = createAttemptLimiter({ now: clock.now, maxAddresses: 1, warn });
    limiter.hit('a');
    limiter.hit('b');
    expect(warn).toHaveBeenCalledTimes(1);
    clock.advance(WINDOW - 1);
    limiter.hit('a'); // keeps 'a' active
    limiter.hit('b');
    expect(warn).toHaveBeenCalledTimes(1);
    clock.advance(1);
    limiter.hit('b');
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('drops expired keys to make room when full and a new key arrives', () => {
    const clock = fakeClock();
    const warn = vi.fn();
    const limiter = createAttemptLimiter({ now: clock.now, maxAddresses: 3, warn });
    limiter.hit('a');
    clock.advance(MIN);
    limiter.hit('b');
    limiter.hit('c');
    clock.set(WINDOW + 1); // 'a' has expired, 'b' and 'c' are still active
    expect(limiter.hit('d')).toEqual({ allowed: true, tracked: true });
    expect(limiter.size).toBe(3);
    expect(limiter.count('a')).toBe(0);
    expect(limiter.count('b')).toBe(1);
    expect(limiter.count('d')).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('prunes in bounded work: an active key at the front stops the scan', () => {
    const clock = fakeClock();
    const limiter = createAttemptLimiter({ now: clock.now, maxAddresses: 2000 });
    for (let i = 0; i < 2000; i++) limiter.hit(`k${i}`);
    clock.advance(MIN);
    // Full of active keys: a newcomer is let through without a full scan or eviction.
    const start = performance.now();
    for (let i = 0; i < 2000; i++) limiter.hit(`new${i}`);
    expect(performance.now() - start).toBeLessThan(500);
    expect(limiter.size).toBe(2000);
    expect(limiter.count('k0')).toBe(1);
  });

  it('forgets an idle address 15 minutes after its last attempt, with no further attempts', () => {
    const clock = fakeClock();
    const timers = [];
    const schedule = (fn, ms) => {
      const timer = { fn, at: clock.now() + ms, cancelled: false };
      timers.push(timer);
      return () => (timer.cancelled = true);
    };
    // Runs every timer due by `to`, as a real event loop would while idle.
    const runUntil = (to) => {
      for (;;) {
        const due = timers.filter((t) => !t.cancelled && !t.ran && t.at <= to).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        clock.set(Math.max(clock.now(), due.at));
        due.ran = true;
        due.fn();
      }
      clock.set(to);
    };
    const limiter = createAttemptLimiter({ now: clock.now, schedule });
    limiter.hit('a');
    runUntil(5 * MIN);
    limiter.hit('b');
    limiter.hit('b');
    runUntil(WINDOW - 1);
    expect(limiter.size).toBe(2);
    // 'a' goes at 15 minutes after its only attempt, 'b' 15 minutes after its last.
    runUntil(WINDOW);
    expect([...limiter.keys()]).toEqual(['b']);
    runUntil(5 * MIN + WINDOW);
    expect(limiter.size).toBe(0);
    expect([...limiter.keys()]).toEqual([]);
    // No timer is left waiting once nothing is tracked.
    expect(timers.filter((t) => !t.cancelled && !t.ran)).toHaveLength(0);
  });

  it('removes each attempt 15 minutes after it was made, even while its address stays active', () => {
    const clock = fakeClock();
    const timers = [];
    const schedule = (fn, ms) => timers.push({ fn, at: clock.now() + ms });
    // Runs every timer due by `to`, in time order, as an idle event loop would.
    const runUntil = (to) => {
      for (;;) {
        timers.sort((x, y) => x.at - y.at);
        if (!timers.length || timers[0].at > to) break;
        const due = timers.shift();
        clock.set(Math.max(clock.now(), due.at));
        due.fn();
      }
      clock.set(to);
    };
    const limiter = createAttemptLimiter({ now: clock.now, schedule });
    // Raw timestamps, read without any cleanup.
    const raw = () => Object.fromEntries([...limiter.keys()].map((k) => [k, [...limiter.timestamps(k)]]));

    limiter.hit('a'); // minute 0
    runUntil(2 * MIN);
    limiter.hit('b'); // minute 2
    runUntil(14 * MIN);
    limiter.hit('a'); // minute 14
    runUntil(WINDOW - 1);
    expect(raw()).toEqual({ b: [2 * MIN], a: [0, 14 * MIN] });
    // The minute-0 attempt goes at minute 15 although 'a' was hit at minute 14.
    runUntil(WINDOW);
    expect(raw()).toEqual({ b: [2 * MIN], a: [14 * MIN] });
    runUntil(2 * MIN + WINDOW);
    expect(raw()).toEqual({ a: [14 * MIN] });
    // A related case: several attempts by one address, each dropped on its own time.
    runUntil(20 * MIN);
    limiter.hit('c');
    runUntil(21 * MIN);
    limiter.hit('c');
    runUntil(22 * MIN);
    limiter.hit('c');
    runUntil(14 * MIN + WINDOW);
    expect(raw()).toEqual({ c: [20 * MIN, 21 * MIN, 22 * MIN] });
    runUntil(20 * MIN + WINDOW);
    expect(raw()).toEqual({ c: [21 * MIN, 22 * MIN] });
    runUntil(21 * MIN + WINDOW);
    expect(raw()).toEqual({ c: [22 * MIN] });
    // Attempts still inside the window keep counting toward the limit.
    expect(limiter.count('c')).toBe(1);
    runUntil(22 * MIN + WINDOW);
    expect(raw()).toEqual({});
    expect(timers).toHaveLength(0);
  });

  it('holds no expired address or attempt time anywhere in memory, even while other attempts are still queued', () => {
    const clock = fakeClock();
    const timers = [];
    const schedule = (fn, ms) => timers.push({ fn, at: clock.now() + ms });
    const runUntil = (to) => {
      for (;;) {
        timers.sort((x, y) => x.at - y.at);
        if (!timers.length || timers[0].at > to) break;
        const due = timers.shift();
        clock.set(Math.max(clock.now(), due.at));
        due.fn();
      }
      clock.set(to);
    };
    const limiter = createAttemptLimiter({ now: clock.now, schedule });

    limiter.hit('198.51.100.7'); // minute 0
    runUntil(14 * MIN);
    limiter.hit('203.0.113.9'); // minute 14, still queued at minute 15
    runUntil(WINDOW - 1);
    expect(limiter.held()).toEqual({ keys: ['198.51.100.7', '203.0.113.9'], times: [0, 14 * MIN] });
    // At minute 15 the first address and its time are gone from memory,
    // though the minute-14 attempt keeps the queue from emptying.
    runUntil(WINDOW);
    expect(limiter.held()).toEqual({ keys: ['203.0.113.9'], times: [14 * MIN] });
    // Same with one address hit twice: its minute-0 time goes at minute 15.
    runUntil(14 * MIN + WINDOW);
    expect(limiter.held()).toEqual({ keys: [], times: [] });
    clock.set(30 * MIN);
    limiter.hit('192.0.2.1');
    clock.set(31 * MIN);
    limiter.hit('192.0.2.2');
    clock.set(44 * MIN);
    limiter.hit('192.0.2.2');
    runUntil(30 * MIN + WINDOW);
    expect(limiter.held()).toEqual({ keys: ['192.0.2.2'], times: [31 * MIN, 44 * MIN] });
    runUntil(31 * MIN + WINDOW);
    expect(limiter.held()).toEqual({ keys: ['192.0.2.2'], times: [44 * MIN] });
    runUntil(44 * MIN + WINDOW);
    expect(limiter.held()).toEqual({ keys: [], times: [] });
  });

  it('still refuses the 21st attempt in 15 minutes when the timer has pruned older ones', () => {
    const clock = fakeClock();
    const timers = [];
    const schedule = (fn, ms) => timers.push({ fn, at: clock.now() + ms });
    const limiter = createAttemptLimiter({ now: clock.now, schedule });
    for (let i = 0; i < 20; i++) {
      clock.set(i * 1000);
      expect(limiter.hit('a').allowed).toBe(true);
    }
    expect(limiter.hit('a')).toEqual({ allowed: false, retryAfter: 900 - 19 });
    clock.set(WINDOW);
    timers.sort((x, y) => x.at - y.at).shift().fn();
    expect([...limiter.timestamps('a')]).toHaveLength(19);
    expect(limiter.hit('a').allowed).toBe(true);
    expect(limiter.hit('a').allowed).toBe(false);
  });

  it('drops expired addresses when its size or counts are read, even with no timer', () => {
    const clock = fakeClock();
    const limiter = createAttemptLimiter({ now: clock.now });
    limiter.hit('203.0.113.1');
    limiter.hit('203.0.113.2');
    clock.set(WINDOW - 1);
    limiter.hit('203.0.113.2');
    expect(limiter.size).toBe(2);
    clock.set(16 * MIN);
    expect(limiter.size).toBe(1);
    expect(limiter.count('203.0.113.1')).toBe(0);
    expect(limiter.count('203.0.113.2')).toBe(1);
    clock.set(WINDOW - 1 + WINDOW);
    expect(limiter.size).toBe(0);
  });

  it('keeps at most 20 timestamps for a key', () => {
    const clock = fakeClock();
    const limiter = createAttemptLimiter({ now: clock.now });
    for (let i = 0; i < 1000; i++) limiter.hit('a');
    expect(limiter.count('a')).toBe(20);
  });

  it('uses no file, database or process handler', () => {
    const src = readFileSync(new URL('../src/attempt-limit.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/node:fs|node:sqlite|node:os|process\.on|process\.once|setInterval|setTimeout/);
    const before = ['exit', 'SIGTERM', 'SIGINT', 'beforeExit'].map((e) => process.listenerCount(e));
    createAttemptLimiter().hit('a');
    expect(['exit', 'SIGTERM', 'SIGINT', 'beforeExit'].map((e) => process.listenerCount(e))).toEqual(before);
  });
});

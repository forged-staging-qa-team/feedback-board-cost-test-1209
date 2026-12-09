import { isIPv4, isIPv6 } from 'node:net';
import { performance } from 'node:perf_hooks';

// Sign-up and sign-in attempt limit, kept only in this process's memory.
// Each app gets its own limiter (see createApp), nothing is written to disk
// and no process handlers are registered.

export const ATTEMPT_LIMIT = 20;
export const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
export const MAX_TRACKED_ADDRESSES = 10_000;

// Expands an IPv6 address (without zone) into its 8 16-bit groups, or null.
function ipv6Groups(address) {
  let text = address;
  const tail = [];
  const lastColon = text.lastIndexOf(':');
  const last = text.slice(lastColon + 1);
  if (last.includes('.')) {
    if (!isIPv4(last)) return null;
    const [a, b, c, d] = last.split('.').map(Number);
    tail.push((a << 8) | b, (c << 8) | d);
    text = text.slice(0, lastColon + 1) + '0:0'; // placeholder groups 6 and 7
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':').map((g) => parseInt(g, 16)));
  let groups;
  if (halves.length === 2) {
    const head = parse(halves[0]);
    const rest = parse(halves[1]);
    groups = [...head, ...new Array(8 - head.length - rest.length).fill(0), ...rest];
  } else {
    groups = parse(text);
  }
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  if (tail.length) groups.splice(6, 2, ...tail);
  return groups;
}

// The key an attempt is counted under: an IPv4 address as is, an
// IPv4-mapped IPv6 address as its IPv4 address, and any other IPv6 address
// by its /64 prefix, so cycling addresses inside one network block does not
// dodge the limit.
export function addressKey(ip) {
  if (typeof ip !== 'string' || ip === '') return 'unknown';
  if (isIPv4(ip)) return ip;
  const address = ip.split('%')[0];
  if (!isIPv6(address)) return ip;
  const groups = ipv6Groups(address);
  if (!groups) return ip;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

// A sliding-window limiter: no key gets more than `limit` attempts through in
// any `windowMs` span. Each tracked key keeps at most `limit` timestamps.
//
// Memory rule: at most `maxAddresses` keys are tracked. A key whose attempts
// have all left the window is dropped when it is next seen, and when the
// table is full and a new key arrives. If the table is still full of active
// keys, the new key's attempt is allowed without being tracked (nobody is
// refused or evicted), and one warning is logged per window while that lasts.
//
// Retention rule: a key is forgotten `windowMs` after its last recorded
// attempt, even if it is never seen again. `schedule(fn, ms)` runs fn once
// after ms (createApp passes an unref'd timer); one call is pending at a time,
// for the key at the front of the table, which expires first. Reading `size`
// or `count` also drops expired keys, so no expired key is ever reported.
export function createAttemptLimiter({
  limit = ATTEMPT_LIMIT,
  windowMs = ATTEMPT_WINDOW_MS,
  maxAddresses = MAX_TRACKED_ADDRESSES,
  now = () => performance.now(),
  warn = (message) => console.warn(message),
  schedule = null,
} = {}) {
  // key -> ascending attempt times. The Map is kept in order of each key's
  // latest recorded attempt (a key is re-inserted whenever it records one),
  // so keys that have expired are always at the front.
  const table = new Map();
  let lastWarnedAt = null;

  const expired = (time, at) => at - time >= windowMs;

  // Drops expired keys from the front only, stopping at the first active
  // one: each key is dropped at most once, so the work stays bounded.
  function dropExpiredFront(at) {
    for (const [key, times] of table) {
      if (!expired(times[times.length - 1], at)) break;
      table.delete(key);
    }
  }

  // One pending expiry call at a time, timed for the front key. A front key
  // that is hit again moves to the back, so the new front expires no sooner:
  // a call that finds nothing expired just schedules the next one.
  let expiryPending = false;
  function scheduleExpiry() {
    if (!schedule || expiryPending || table.size === 0) return;
    const [times] = table.values();
    const delay = Math.max(0, times[times.length - 1] + windowMs - now());
    expiryPending = true;
    schedule(() => {
      expiryPending = false;
      dropExpiredFront(now());
      scheduleExpiry();
    }, Math.ceil(delay));
  }

  function hit(key) {
    const at = now();
    dropExpiredFront(at);
    let times = table.get(key);
    if (times) {
      while (times.length > 0 && expired(times[0], at)) times.shift();
      if (times.length === 0) {
        table.delete(key);
        times = undefined;
      }
    }

    if (times) {
      if (times.length >= limit) {
        const retryAfter = Math.max(1, Math.ceil((times[0] + windowMs - at) / 1000));
        return { allowed: false, retryAfter };
      }
      times.push(at);
      table.delete(key);
      table.set(key, times);
      scheduleExpiry();
      return { allowed: true, tracked: true };
    }

    if (table.size >= maxAddresses) {
      if (lastWarnedAt === null || at - lastWarnedAt >= windowMs) {
        lastWarnedAt = at;
        warn(`Sign-in attempt limit is tracking its maximum of ${maxAddresses} addresses; new addresses are not limited until some expire.`);
      }
      return { allowed: true, tracked: false };
    }
    table.set(key, [at]);
    scheduleExpiry();
    return { allowed: true, tracked: true };
  }

  return {
    hit,
    get size() {
      dropExpiredFront(now());
      return table.size;
    },
    // Tracked keys as they are, without dropping expired ones (for tests).
    keys() {
      return table.keys();
    },
    // A key's recorded attempt times as they are, without dropping expired
    // ones (for tests).
    timestamps(key) {
      return [...(table.get(key) ?? [])];
    },
    // Recorded attempts still in the window for a key (for tests).
    count(key) {
      const at = now();
      dropExpiredFront(at);
      return (table.get(key) ?? []).filter((time) => !expired(time, at)).length;
    },
  };
}

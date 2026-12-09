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
// Memory rule: at most `maxAddresses` keys are tracked, and a key whose
// attempts have all left the window is dropped (see the retention rule). If the table is still full of active
// keys, the new key's attempt is allowed without being tracked (nobody is
// refused or evicted), and one warning is logged per window while that lasts.
//
// Retention rule: every recorded attempt is forgotten `windowMs` after it
// was made, even while its address keeps trying, and an address is forgotten
// with its last attempt, even if it is never seen again. `schedule(fn, ms)`
// runs fn once after ms (createApp passes an unref'd timer); one call is
// pending at a time, for the oldest recorded attempt, which expires first.
// Every hit and every read of `size` or `count` also drops expired attempts
// first, so no expired attempt is ever counted or reported.
export function createAttemptLimiter({
  limit = ATTEMPT_LIMIT,
  windowMs = ATTEMPT_WINDOW_MS,
  maxAddresses = MAX_TRACKED_ADDRESSES,
  now = () => performance.now(),
  warn = (message) => console.warn(message),
  schedule = null,
} = {}) {
  // key -> ascending attempt times. The Map is kept in order of each key's
  // latest recorded attempt (a key is re-inserted whenever it records one).
  const table = new Map();
  let lastWarnedAt = null;

  // Every recorded attempt in the order it was made (oldest first), as
  // parallel arrays read from `head`. Attempt times never go down, so the
  // entry at `head` is the oldest attempt still tracked. Each entry is one
  // recorded attempt inside the window, so the queue is bounded by
  // limit * maxAddresses entries. Slots before `head` are cleared as they are
  // consumed and hold nothing.
  let queueKeys = [];
  let queueTimes = [];
  let head = 0;

  const expired = (time, at) => at - time >= windowMs;

  // Drops every expired attempt, oldest first, and any key left with none.
  // Each attempt is dropped once, so the work stays bounded.
  function dropExpired(at) {
    while (head < queueTimes.length && expired(queueTimes[head], at)) {
      const key = queueKeys[head];
      const time = queueTimes[head];
      // Release the consumed slot at once, so the address and its time are
      // not left in the queue's backing arrays until it is emptied or
      // compacted.
      queueKeys[head] = undefined;
      queueTimes[head] = undefined;
      head += 1;
      const times = table.get(key);
      if (!times) continue;
      while (times.length > 0 && times[0] <= time) times.shift();
      if (times.length === 0) table.delete(key);
    }
    if (head === queueTimes.length) {
      queueKeys = [];
      queueTimes = [];
      head = 0;
    } else if (head > 1024 && head * 2 > queueTimes.length) {
      queueKeys = queueKeys.slice(head);
      queueTimes = queueTimes.slice(head);
      head = 0;
    }
  }

  function record(key, at) {
    queueKeys.push(key);
    queueTimes.push(at);
    scheduleExpiry();
  }

  // One pending expiry call at a time, timed for the oldest recorded attempt.
  // Newer attempts expire no sooner, and a call that finds nothing expired
  // (its attempt was already dropped) just schedules the next one.
  let expiryPending = false;
  function scheduleExpiry() {
    if (!schedule || expiryPending || head >= queueTimes.length) return;
    const delay = Math.max(0, queueTimes[head] + windowMs - now());
    expiryPending = true;
    schedule(() => {
      expiryPending = false;
      dropExpired(now());
      scheduleExpiry();
    }, Math.ceil(delay));
  }

  function hit(key) {
    const at = now();
    dropExpired(at);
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
      record(key, at);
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
    record(key, at);
    return { allowed: true, tracked: true };
  }

  return {
    hit,
    get size() {
      dropExpired(now());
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
    // Every address and attempt time this limiter still holds anywhere in
    // memory, read as it is without any cleanup: the table and the whole
    // backing store of the expiry queue, consumed slots included (for tests).
    held() {
      const keys = new Set(table.keys());
      const times = [...table.values()].flat();
      for (const key of queueKeys) if (key !== undefined) keys.add(key);
      for (const time of queueTimes) if (time !== undefined) times.push(time);
      return { keys: [...keys].sort(), times: [...new Set(times)].sort((x, y) => x - y) };
    },
    // Recorded attempts still in the window for a key (for tests).
    count(key) {
      const at = now();
      dropExpired(at);
      return (table.get(key) ?? []).filter((time) => !expired(time, at)).length;
    },
  };
}

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp, ATTEMPT_LIMIT, ATTEMPT_WINDOW_MS } from '../src/app.js';
import { hashToken } from '../src/auth.js';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, readdirSync, readlinkSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const HOST = '127.0.0.1';
const ORIGIN = `http://${HOST}`;
const TOO_MANY = 'Too many attempts. Please wait a few minutes and try again.';

let db, app, clock;
beforeEach(() => {
  db = openDatabase(':memory:');
  clock = { t: Date.UTC(2026, 0, 1) };
  app = createApp({ db, now: () => clock.t });
});

// Same-origin JSON POST, as the page sends it.
const postJson = (path, body, { cookie, ip } = {}) => {
  let req = request(app).post(path).set('Host', HOST).set('Origin', ORIGIN).set('Content-Type', 'application/json');
  if (cookie) req = req.set('Cookie', cookie);
  if (ip) req = req.set('X-Forwarded-For', ip);
  return req.send(typeof body === 'string' ? body : JSON.stringify(body));
};
const signup = (body, opts) => postJson('/api/signup', body, opts);
const signin = (body, opts) => postJson('/api/signin', body, opts);
const me = (cookie) => {
  const req = request(app).get('/api/me');
  return cookie ? req.set('Cookie', cookie) : req;
};
// The "session=<token>" pair from a response's Set-Cookie header.
const sessionPair = (res) => {
  const header = [res.headers['set-cookie']].flat().find((c) => c?.startsWith('session='));
  return header?.split(';')[0];
};

const ACCOUNT = { email: 'Ada@Example.com', password: 'correct horse' };

describe('POST /api/signup', () => {
  it('returns the same email from sign-up and /api/me when it has a broken character', async () => {
    for (const [email, stored] of [['a\ud800@example.com', 'a\ufffd@example.com'], ['B\udfff@Example.com', 'b\ufffd@example.com'], ['c😀@example.com', 'c😀@example.com']]) {
      const res = await signup({ email, password: ACCOUNT.password });
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ email: stored });
      expect((await me(sessionPair(res))).body).toEqual({ email: stored });
      expect((await signin({ email, password: ACCOUNT.password })).body).toEqual({ email: stored });
    }
  });
  it('creates the account, signs in at once and /api/me returns the email', async () => {
    const res = await signup(ACCOUNT);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ email: 'ada@example.com' });
    const setCookie = [res.headers['set-cookie']].flat()[0];
    expect(setCookie).toMatch(/^session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+/);
    const cookie = sessionPair(res);

    const who = await me(cookie);
    expect(who.status).toBe(200);
    expect(who.body).toEqual({ email: 'ada@example.com' });

    const users = db.prepare('SELECT email, password_hash FROM users').all();
    expect(users).toHaveLength(1);
    expect(users[0].password_hash).toMatch(/^scrypt\$/);
    expect(users[0].password_hash).not.toContain(ACCOUNT.password);
    // Only the token's hash is stored, never the token itself.
    const token = cookie.slice('session='.length);
    expect(db.prepare('SELECT token_hash FROM sessions').all()).toEqual([{ token_hash: hashToken(token) }]);
  });

  it('refuses the same email in different letter case with 409 and an email error', async () => {
    expect((await signup(ACCOUNT)).status).toBe(201);
    const again = await signup({ email: 'ADA@example.COM', password: 'another password' });
    expect(again.status).toBe(409);
    expect(Object.keys(again.body.errors)).toEqual(['email']);
    expect(typeof again.body.errors.email).toBe('string');
    expect(again.headers['set-cookie']).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(1);
  });

  it('refuses a non-ASCII email that differs only in letter case', async () => {
    expect((await signup({ email: 'élodie@example.com', password: 'password1' })).status).toBe(201);
    expect((await signup({ email: 'ÉLODIE@example.com', password: 'password1' })).status).toBe(409);
  });

  it.each([
    ['a short password', { email: 'a@example.com', password: 'x'.repeat(7) }, ['password']],
    ['a long password', { email: 'a@example.com', password: 'x'.repeat(129) }, ['password']],
    ['a long email', { email: `${'a'.repeat(243)}@example.com`, password: 'password1' }, ['email']],
    ['a blank body', {}, ['email', 'password']],
  ])('refuses %s with 400 and a field error', async (_name, body, fields) => {
    const res = await signup(body);
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.errors).sort()).toEqual(fields);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(0);
  });

  it('accepts passwords of exactly 8 and 128 characters and an email of exactly 254', async () => {
    expect((await signup({ email: 'a@example.com', password: 'x'.repeat(8) })).status).toBe(201);
    expect((await signup({ email: 'b@example.com', password: 'x'.repeat(128) })).status).toBe(201);
    const email = `${'c'.repeat(242)}@example.com`;
    expect(email).toHaveLength(254);
    expect((await signup({ email, password: 'password1' })).status).toBe(201);
  });
});

describe('POST /api/signin and /api/signout', () => {
  beforeEach(async () => {
    expect((await signup(ACCOUNT)).status).toBe(201);
  });

  it('signs in with the right password and returns a working cookie', async () => {
    const res = await signin({ email: 'ada@EXAMPLE.com', password: ACCOUNT.password });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ email: 'ada@example.com' });
    const cookie = sessionPair(res);
    expect(cookie).toMatch(/^session=[A-Za-z0-9_-]{43}$/);
    expect((await me(cookie)).body).toEqual({ email: 'ada@example.com' });
  });

  it('gives the same 401 message for a wrong password and an unknown email', async () => {
    const wrong = await signin({ email: ACCOUNT.email, password: 'wrong password' });
    const unknown = await signin({ email: 'nobody@example.com', password: ACCOUNT.password });
    for (const res of [wrong, unknown]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'Wrong email or password.' });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
  });

  it('signs out: the session is deleted, the cookie cleared and /api/me returns null', async () => {
    const cookie = sessionPair(await signin(ACCOUNT));
    const out = await postJson('/api/signout', {}, { cookie });
    expect(out.status).toBe(204);
    expect([out.headers['set-cookie']].flat()[0]).toMatch(/^session=; HttpOnly; SameSite=Lax; Path=\/; Max-Age=0/);
    const after = await me(cookie);
    expect(after.status).toBe(200);
    expect(after.body).toEqual({ email: null });
    // The sign-up session is still there; the signed-out one is gone.
    const token = cookie.slice('session='.length);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?').get(hashToken(token)).n).toBe(0);
  });

  it('signs out with 204 even when already signed out', async () => {
    const res = await postJson('/api/signout', {});
    expect(res.status).toBe(204);
    expect([res.headers['set-cookie']].flat()[0]).toMatch(/Max-Age=0/);
  });
});

describe('GET /api/me', () => {
  it('returns { email: null } when signed out or with a bad cookie, never cached', async () => {
    for (const cookie of [undefined, 'session=nonsense', `session=${'a'.repeat(43)}`]) {
      const res = await me(cookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ email: null });
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('is not cached when signed in either', async () => {
    const res = await me(sessionPair(await signup(ACCOUNT)));
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('request guard and body limits on account POSTs', () => {
  it.each(['/api/signup', '/api/signin', '/api/signout'])('%s refuses another origin with 403', async (path) => {
    const res = await request(app).post(path).set('Host', HOST).set('Origin', 'https://evil.example')
      .set('Content-Type', 'application/json').send(JSON.stringify(ACCOUNT));
    expect(res.status).toBe(403);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(0);
  });

  it.each(['/api/signup', '/api/signin', '/api/signout'])('%s refuses a non-JSON body with 415', async (path) => {
    const res = await request(app).post(path).set('Host', HOST).set('Origin', ORIGIN)
      .set('Content-Type', 'application/x-www-form-urlencoded').send('email=a%40example.com&password=password1');
    expect(res.status).toBe(415);
    expect(res.headers['content-type']).toMatch(/json/);
  });

  it.each(['/api/signup', '/api/signin', '/api/signout'])('%s refuses a body over 10 kb with a JSON 413', async (path) => {
    const res = await postJson(path, { ...ACCOUNT, pad: 'x'.repeat(11 * 1024) });
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(typeof res.body.error).toBe('string');
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(0);
  });

  it.each(['/api/signup', '/api/signin', '/api/signout'])('%s refuses an Origin with another scheme or port with 403', async (path) => {
    for (const origin of [`https://${HOST}`, `https://${HOST}:80`, `http://${HOST}:443`, `http://${HOST}:8080`, `ws://${HOST}`]) {
      const res = await request(app).post(path).set('Host', HOST).set('Origin', origin)
        .set('Content-Type', 'application/json').send(JSON.stringify(ACCOUNT));
      expect(res.status, origin).toBe(403);
      expect(res.headers['set-cookie'], origin).toBeUndefined();
    }
    const referer = await request(app).post(path).set('Host', HOST).set('Referer', `https://${HOST}/`)
      .set('Content-Type', 'application/json').send(JSON.stringify(ACCOUNT));
    expect(referer.status).toBe(403);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(0);
  });

  it('accepts a same-origin Origin with an explicit default port or a Referer', async () => {
    expect((await request(app).post('/api/signup').set('Host', HOST).set('Origin', `http://${HOST}:80`)
      .set('Content-Type', 'application/json').send(JSON.stringify(ACCOUNT))).status).toBe(201);
    expect((await request(app).post('/api/signin').set('Host', HOST).set('Referer', `${ORIGIN}/`)
      .set('Content-Type', 'application/json').send(JSON.stringify(ACCOUNT))).status).toBe(200);
  });

  it('ignores X-Forwarded-Proto and X-Forwarded-Host unless the proxy is trusted', async () => {
    const forwarded = () => request(app).post('/api/signup').set('Host', HOST).set('Origin', 'https://ideas.example')
      .set('X-Forwarded-Proto', 'https').set('X-Forwarded-Host', 'ideas.example')
      .set('Content-Type', 'application/json').send(JSON.stringify(ACCOUNT));
    expect((await forwarded()).status).toBe(403);
    app.set('trust proxy', true);
    expect((await forwarded()).status).toBe(201);
    // A trusted proxy that says the visitor used https still refuses an http Origin.
    const mismatch = await request(app).post('/api/signin').set('Host', HOST).set('Origin', ORIGIN)
      .set('X-Forwarded-Proto', 'https').set('Content-Type', 'application/json').send(JSON.stringify(ACCOUNT));
    expect(mismatch.status).toBe(403);
  });

  it.each(['/api/signup', '/api/signin', '/api/signout'])('%s refuses an oversized body with 413 whatever its type', async (path) => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/octet-stream']) {
      const res = await request(app).post(path).set('Host', HOST).set('Origin', ORIGIN)
        .set('Content-Type', type).send('x'.repeat(11 * 1024));
      expect(res.status, type).toBe(413);
      expect(res.headers['content-type']).toMatch(/json/);
    }
    // With no Content-Type at all.
    const none = await request(app).post(path).set('Host', HOST).set('Origin', ORIGIN)
      .serialize((b) => b).send(Buffer.alloc(11 * 1024, 120));
    expect(none.status).toBe(413);
    // Exactly at the cap, a non-JSON body is still 415.
    const atCap = await request(app).post(path).set('Host', HOST).set('Origin', ORIGIN)
      .set('Content-Type', 'text/plain').send('x'.repeat(10 * 1024));
    expect(atCap.status).toBe(415);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(0);
  });

  it('answers invalid JSON with a JSON 400', async () => {
    const res = await signup('{"email":');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/json/);
  });

  it('never returns the password hash or session token in a body', async () => {
    const up = await signup(ACCOUNT);
    const token = sessionPair(up).slice('session='.length);
    const inn = await signin(ACCOUNT);
    const who = await me(sessionPair(inn));
    const hash = db.prepare('SELECT password_hash FROM users').get().password_hash;
    for (const res of [up, inn, who]) {
      expect(res.text).not.toContain(hash);
      expect(res.text).not.toContain(token);
      expect(res.text).not.toContain(ACCOUNT.password);
      expect(Object.keys(res.body)).toEqual(['email']);
    }
  });
});

describe('attempt limit', () => {
  beforeEach(() => {
    // Lets tests pose as different client addresses via X-Forwarded-For.
    app.set('trust proxy', true);
  });

  it('allows 20 signup/signin attempts per IP in 15 minutes and refuses the 21st with 429', async () => {
    expect(ATTEMPT_LIMIT).toBe(20);
    expect(ATTEMPT_WINDOW_MS).toBe(15 * 60 * 1000);
    const ip = '203.0.113.1';
    expect((await signup(ACCOUNT, { ip })).status).toBe(201);
    for (let i = 2; i <= 20; i++) {
      const res = i % 2 ? await signup({ email: `u${i}@example.com`, password: 'password1' }, { ip })
        : await signin({ email: ACCOUNT.email, password: i === 20 ? ACCOUNT.password : 'wrong password' }, { ip });
      expect(res.status, `attempt ${i}`).toBe(i % 2 ? 201 : i === 20 ? 200 : 401);
    }
    for (const send of [signin, signup]) {
      const res = await send(ACCOUNT, { ip });
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: TOO_MANY });
      expect(res.headers['content-type']).toMatch(/json/);
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(15 * 60);
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    // Another address is not affected.
    expect((await signin(ACCOUNT, { ip: '198.51.100.7' })).status).toBe(200);

    // Signing out and /api/me are not limited.
    expect((await postJson('/api/signout', {}, { ip })).status).toBe(204);
    expect((await me()).status).toBe(200);
  });

  it('counts refused and invalid attempts too, and lets the address in again after the window', async () => {
    const ip = '203.0.113.2';
    for (let i = 0; i < 20; i++) expect((await signin({}, { ip })).status).toBe(400);
    const blocked = await signin(ACCOUNT, { ip });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBe(String(15 * 60));

    clock.t += 10 * 60 * 1000;
    const later = await signin(ACCOUNT, { ip });
    expect(later.status).toBe(429);
    expect(later.headers['retry-after']).toBe(String(5 * 60));

    clock.t += 5 * 60 * 1000;
    expect((await signin({ email: 'nobody@example.com', password: 'password1' }, { ip })).status).toBe(401);
  });

  it('keeps the limit across any 15 minutes, not per fixed window', async () => {
    const ip = '203.0.113.4';
    const start = clock.t;
    expect((await signin({}, { ip })).status).toBe(400);
    clock.t = start + ATTEMPT_WINDOW_MS - 1;
    for (let i = 0; i < 18; i++) expect((await signin({}, { ip })).status).toBe(400);
    // 20th attempt in the past 15 minutes, just before the first one ages out.
    expect((await signin({}, { ip })).status).toBe(400);
    expect((await signin({}, { ip })).status).toBe(429);
    // The first attempt ages out exactly 15 minutes after it was made: one more is allowed.
    clock.t = start + ATTEMPT_WINDOW_MS;
    expect((await signin({}, { ip })).status).toBe(400);
    const blocked = await signin(ACCOUNT, { ip });
    expect(blocked.status).toBe(429);
    // The other 19 were made at start + window - 1, so they age out 1 ms short of 15 minutes from now.
    expect(blocked.headers['retry-after']).toBe(String(15 * 60));
    clock.t = start + 2 * ATTEMPT_WINDOW_MS - 2;
    expect((await signup({}, { ip })).status).toBe(429);
    clock.t = start + 2 * ATTEMPT_WINDOW_MS - 1;
    expect((await signup({}, { ip })).status).toBe(400);
  });

  it('spreads 20 attempts over 15 minutes and still refuses the 21st', async () => {
    const ip = '203.0.113.5';
    const start = clock.t;
    for (let i = 0; i < 20; i++) {
      clock.t = start + i * 45 * 1000;
      expect((await signin({}, { ip })).status, `attempt ${i + 1}`).toBe(400);
    }
    clock.t = start + ATTEMPT_WINDOW_MS - 1;
    expect((await signin({}, { ip })).status).toBe(429);
    clock.t = start + ATTEMPT_WINDOW_MS;
    expect((await signin({}, { ip })).status).toBe(400);
    expect((await signin({}, { ip })).status).toBe(429);
  });

  // Calls the limiter directly, as a client at `ip`; returns the response stub.
  const limiterAttempt = (ip) => {
    const res = { code: 200, headers: {}, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json() { return this; } };
    app.locals.attemptLimiter({ ip }, res, () => {});
    return res;
  };

  it('keeps a blocked address blocked when many other addresses try in the same window', () => {
    for (let i = 0; i < 20; i++) expect(limiterAttempt('2001:db8::1').code).toBe(200);
    expect(limiterAttempt('2001:db8::1').code).toBe(429);
    for (let i = 0; i < 19; i++) expect(limiterAttempt('2001:db8::2').code).toBe(200);
    for (let i = 3; i <= 12_002; i++) limiterAttempt(`2001:db8::${i.toString(16)}`);
    // Neither the blocked address nor the one with 19 attempts gets a fresh count.
    const blocked = limiterAttempt('2001:db8::1');
    expect(blocked.code).toBe(429);
    expect(blocked.headers['Retry-After']).toBe(String(15 * 60));
    expect(limiterAttempt('2001:db8::2').code).toBe(200);
    expect(limiterAttempt('2001:db8::2').code).toBe(429);
    // Once the window passes, everything is pruned and addresses start fresh.
    clock.t += ATTEMPT_WINDOW_MS;
    expect(limiterAttempt('2001:db8::1').code).toBe(200);
    expect(app.locals.attemptLimiter.size()).toBe(1);
  });

  it('keeps every address independent, however many addresses are trying', () => {
    const start = clock.t;
    // 10,000 addresses with one attempt each, then 1,024 more that use up all 20.
    for (let i = 0; i < 10_000; i++) expect(limiterAttempt(`10.${i >> 8}.${i & 255}.1`).code).toBe(200);
    clock.t = start + 60_000;
    for (let i = 0; i < 1024; i++) {
      const ip = `172.16.${i >> 8}.${i & 255}`;
      for (let n = 0; n < 20; n++) expect(limiterAttempt(ip).code).toBe(200);
      expect(limiterAttempt(ip).code).toBe(429);
    }
    // 4,096 new addresses each get their first attempt and their own 20.
    for (let i = 0; i < 4096; i++) {
      expect(limiterAttempt(`2001:db8:aaaa::${i.toString(16)}`).code, `new address ${i}`).toBe(200);
    }
    for (let i = 0; i < 64; i++) {
      const ip = `2001:db8:aaaa::${i.toString(16)}`;
      for (let n = 1; n < 20; n++) expect(limiterAttempt(ip).code).toBe(200);
      expect(limiterAttempt(ip).code).toBe(429);
    }
    // The first 10,000 still have 19 attempts left each.
    for (let n = 0; n < 19; n++) expect(limiterAttempt('10.0.0.1').code).toBe(200);
    expect(limiterAttempt('10.0.0.1').code).toBe(429);

    // The first 10,000 age out and are dropped; the blocked addresses do not
    // get a fresh count until their own attempts are 15 minutes old.
    clock.t = start + ATTEMPT_WINDOW_MS;
    expect(limiterAttempt('172.16.0.0').code).toBe(429);
    expect(app.locals.attemptLimiter.size()).toBe(1 + 1024 + 4096);
    clock.t = start + 60_000 + ATTEMPT_WINDOW_MS - 1;
    expect(limiterAttempt('172.16.0.0').code).toBe(429);
    clock.t = start + 60_000 + ATTEMPT_WINDOW_MS;
    expect(limiterAttempt('172.16.0.0').code).toBe(200);
  });

  it('keeps memory small while a flood of addresses is still counting', () => {
    const flood = 200_000;
    const ip = (i) => `2001:db8:1234:5678::${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}`;
    globalThis.gc?.();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < flood; i++) expect(limiterAttempt(ip(i)).code).toBe(200);
    globalThis.gc?.();
    const grown = process.memoryUsage().heapUsed - before;
    // One JS object per address would hold tens of MiB here.
    expect(grown / 1024 / 1024).toBeLessThan(25);
    // Every address in the flood still has its own count, none was dropped.
    expect(app.locals.attemptLimiter.size()).toBe(flood);
    for (const i of [0, 1, 65_536, flood - 1]) {
      for (let n = 1; n < 20; n++) expect(limiterAttempt(ip(i)).code).toBe(200);
      const blocked = limiterAttempt(ip(i));
      expect(blocked.code).toBe(429);
      expect(blocked.headers['Retry-After']).toBe(String(15 * 60));
    }
    // An address outside the flood is unaffected, with its own 20.
    for (let n = 0; n < 20; n++) expect(limiterAttempt('192.0.2.77').code).toBe(200);
    expect(limiterAttempt('192.0.2.77').code).toBe(429);
    // Once the window passes, the flood ages out and is forgotten.
    clock.t += ATTEMPT_WINDOW_MS;
    expect(app.locals.attemptLimiter.size()).toBe(0);
    expect(limiterAttempt(ip(0)).code).toBe(200);
  }, 60_000);

  // Bytes this process holds open in SQLite temporary files ("etilqs_*",
  // kept in the temp folder, which is often memory-backed).
  const sqliteTempBytes = () => {
    let bytes = 0;
    for (const fd of readdirSync('/proc/self/fd')) {
      try {
        if (readlinkSync(`/proc/self/fd/${fd}`).includes('etilqs')) bytes += statSync(`/proc/self/fd/${fd}`).size;
      } catch {
        // fd closed while listing
      }
    }
    return bytes;
  };

  it('keeps its counts in a file next to the app database, never in the temp folder', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fb-limiter-'));
    const fileApp = createApp({ db: openDatabase(path.join(dir, 'ideas.db')) });
    expect(path.dirname(fileApp.locals.attemptLimiter.storeFile)).toBe(dir);
    // An in-memory app database (as in tests) uses the default database folder.
    expect(path.dirname(app.locals.attemptLimiter.storeFile)).toBe(path.resolve('data'));
    expect(app.locals.attemptLimiter.storeFile.startsWith(tmpdir() + path.sep)).toBe(false);
  });

  it('holds a flood of addresses on disk and gives the space back once it expires', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fb-limiter-'));
    app = createApp({ db, now: () => clock.t, limiterDir: dir });
    const limiter = app.locals.attemptLimiter;
    const file = limiter.storeFile;
    expect(path.dirname(file)).toBe(dir);
    const tempBefore = sqliteTempBytes();
    const flood = 50_000;
    const ip = (i) => `2001:db8:1234:5678::${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}`;
    for (let i = 0; i < flood; i++) expect(limiterAttempt(ip(i)).code).toBe(200);
    expect(limiter.size()).toBe(flood);
    // The flood is in the limiter's own file, and nothing went to the temp folder.
    expect(statSync(file).size).toBeGreaterThan(1024 * 1024);
    expect(sqliteTempBytes()).toBe(tempBefore);
    // Counts stay independent: a flooded address and a fresh one each get 20.
    for (let n = 1; n < 20; n++) expect(limiterAttempt(ip(7)).code).toBe(200);
    expect(limiterAttempt(ip(7)).code).toBe(429);
    for (let n = 0; n < 20; n++) expect(limiterAttempt('192.0.2.88').code).toBe(200);
    expect(limiterAttempt('192.0.2.88').code).toBe(429);
    // Once the window passes, pruning empties the table and the file shrinks
    // back (deleted rows alone would leave the file at full size).
    clock.t += ATTEMPT_WINDOW_MS;
    for (let i = 0; i < 300; i++) limiterAttempt('192.0.2.1');
    expect(limiter.size()).toBe(1);
    expect(statSync(file).size).toBeLessThan(64 * 1024);
    expect(limiter.storeBytes()).toBe(statSync(file).size);
    expect(sqliteTempBytes()).toBe(tempBefore);
    expect(limiterAttempt('192.0.2.1').code).toBe(429);
    expect(limiterAttempt(ip(7)).code).toBe(200);
  }, 60_000);

  it('removes limiter files left by a stopped server, but not one in use', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fb-limiter-'));
    const live = createApp({ db, limiterDir: dir }).locals.attemptLimiter;
    const stale = path.join(dir, '.attempts-0123456789abcdef.db');
    writeFileSync(stale, '');
    const unrelated = path.join(dir, 'ideas.db');
    writeFileSync(unrelated, '');
    const next = createApp({ db, limiterDir: dir }).locals.attemptLimiter;
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(live.storeFile)).toBe(true);
    expect(next.storeFile).not.toBe(live.storeFile);
    // The live limiter still works after the second one started.
    expect(live({ ip: '192.0.2.9' }, { set() { return this; }, status() { return this; }, json() { return this; } }, () => {})).toBeUndefined();
    expect(live.size()).toBe(1);
  });

  it('forgets an address once its newest attempt is 15 minutes old', () => {
    const start = clock.t;
    limiterAttempt('192.0.2.1');
    clock.t = start + 1000;
    limiterAttempt('192.0.2.2');
    clock.t = start + 2000;
    limiterAttempt('192.0.2.1');
    expect(app.locals.attemptLimiter.size()).toBe(2);
    // 192.0.2.2's only attempt has aged out; 192.0.2.1's newest has not.
    clock.t = start + 1000 + ATTEMPT_WINDOW_MS;
    limiterAttempt('192.0.2.3');
    expect(app.locals.attemptLimiter.size()).toBe(2);
    clock.t = start + 2000 + ATTEMPT_WINDOW_MS;
    limiterAttempt('192.0.2.3');
    expect(app.locals.attemptLimiter.size()).toBe(1);
  });

  // A small gzip body that decompresses to more than the 10 KB cap.
  const gzipBomb = (path, ip) => request(app).post(path).set('Host', HOST).set('Origin', ORIGIN)
    .set('X-Forwarded-For', ip).set('Content-Type', 'application/json').set('Content-Encoding', 'gzip')
    .serialize((b) => b).send(gzipSync(JSON.stringify({ ...ACCOUNT, pad: 'x'.repeat(11 * 1024) })));

  it('answers an oversized compressed body with 413, before and after the limit is reached', async () => {
    const ip = '203.0.113.11';
    expect((await gzipBomb('/api/signup', ip)).status).toBe(413);
    for (let i = 0; i < 20; i++) expect((await signin({}, { ip })).status).toBe(400);
    expect((await signin({}, { ip })).status).toBe(429);
    for (const path of ['/api/signup', '/api/signin']) {
      const res = await gzipBomb(path, ip);
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ error: 'That request is too large.' });
    }
  });

  it('counts malformed sign-up and sign-in bodies as attempts', async () => {
    const ip = '203.0.113.9';
    const gzipJunk = (path) => request(app).post(path).set('Host', HOST).set('Origin', ORIGIN)
      .set('X-Forwarded-For', ip).set('Content-Type', 'application/json').set('Content-Encoding', 'gzip')
      .serialize((b) => b).send(Buffer.from('not gzip at all'));
    for (let i = 0; i < 10; i++) expect((await signin('{', { ip })).status).toBe(400);
    for (let i = 0; i < 5; i++) expect((await signup('{"email":', { ip })).status).toBe(400);
    for (let i = 0; i < 4; i++) expect((await gzipJunk('/api/signin')).status).toBe(400);
    expect((await signup('not json', { ip })).status).toBe(400);
    // 20 malformed attempts: the 21st is refused whatever its body.
    for (const res of [await signin('{', { ip }), await signup('[', { ip }), await gzipJunk('/api/signup'), await signin(ACCOUNT, { ip })]) {
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: TOO_MANY });
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    }
    // The size, type and origin checks still answer first and are not attempts.
    expect((await signin({ ...ACCOUNT, pad: 'x'.repeat(11 * 1024) }, { ip })).status).toBe(413);
    expect((await gzipBomb('/api/signin', ip)).status).toBe(413);
    expect((await gzipBomb('/api/signup', ip)).status).toBe(413);
    expect((await request(app).post('/api/signin').set('Host', HOST).set('Origin', ORIGIN).set('X-Forwarded-For', ip)
      .set('Content-Type', 'text/plain').send('{}')).status).toBe(415);
    // Another address is not affected, and well-formed attempts still work.
    const other = '198.51.100.9';
    expect((await signin('{', { ip: other })).status).toBe(400);
    expect((await signup(ACCOUNT, { ip: other })).status).toBe(201);
  });

  it('does not count requests refused for size, type or origin', async () => {
    const ip = '203.0.113.10';
    for (let i = 0; i < 25; i++) {
      expect((await signin({ ...ACCOUNT, pad: 'x'.repeat(11 * 1024) }, { ip })).status).toBe(413);
      expect((await gzipBomb(i % 2 ? '/api/signin' : '/api/signup', ip)).status).toBe(413);
      expect((await request(app).post('/api/signup').set('Host', HOST).set('Origin', ORIGIN).set('X-Forwarded-For', ip)
        .set('Content-Type', 'text/plain').send('{}')).status).toBe(415);
      expect((await request(app).post('/api/signup').set('Host', HOST).set('Origin', 'https://evil.example').set('X-Forwarded-For', ip)
        .set('Content-Type', 'application/json').send(JSON.stringify(ACCOUNT))).status).toBe(403);
    }
    expect((await signup(ACCOUNT, { ip })).status).toBe(201);
  });

  it('prunes expired entries so memory does not grow', async () => {
    for (let i = 0; i < 5; i++) await signin({}, { ip: `192.0.2.${i}` });
    expect(app.locals.attemptLimiter.size()).toBe(5);
    clock.t += ATTEMPT_WINDOW_MS;
    await signin({}, { ip: '192.0.2.200' });
    expect(app.locals.attemptLimiter.size()).toBe(1);
  });

  it('keeps a separate limit per app instance', async () => {
    const ip = '203.0.113.3';
    for (let i = 0; i < 21; i++) await signin({}, { ip });
    expect((await signin({}, { ip })).status).toBe(429);
    const other = createApp({ db: openDatabase(':memory:') });
    other.set('trust proxy', true);
    const res = await request(other).post('/api/signin').set('Host', HOST).set('Origin', ORIGIN)
      .set('X-Forwarded-For', ip).set('Content-Type', 'application/json').send('{}');
    expect(res.status).toBe(400);
  });

  it('does not trust X-Forwarded-For by default', async () => {
    const plain = createApp({ db: openDatabase(':memory:') });
    expect(plain.get('trust proxy')).toBe(false);
  });
});

describe('posting ideas stays anonymous', () => {
  it('POST /api/ideas with no cookie still returns 201', async () => {
    const res = await request(app).post('/api/ideas').send({ title: 'Dark mode', description: 'Please.' });
    expect(res.status).toBe(201);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

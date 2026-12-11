import { describe, it, expect, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import {
  hashPassword,
  verifyPassword,
  createSession,
  getSessionUser,
  deleteSession,
  hashToken,
  readSessionCookie,
  sessionCookie,
  clearSessionCookie,
  cookieSecure,
  attachUser,
  sameOriginGuard,
  SESSION_MAX_AGE_SECONDS,
  SESSION_METHODS,
} from '../src/auth.js';

const DAY = 24 * 60 * 60 * 1000;

function dbWithUser(email = 'a@example.com') {
  const db = openDatabase(':memory:');
  const { lastInsertRowid } = db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES (?, 'h', 'now')").run(email);
  return { db, userId: Number(lastInsertRowid) };
}

describe('password hashing', () => {
  it('salts each hash, verifies the right password and refuses a different one', async () => {
    const a = await hashPassword('correct horse');
    const b = await hashPassword('correct horse');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(a).not.toContain('correct horse');
    expect(await verifyPassword('correct horse', a)).toBe(true);
    expect(await verifyPassword('correct horse', b)).toBe(true);
    expect(await verifyPassword('correct horsE', a)).toBe(false);
    expect(await verifyPassword('correct horse ', b)).toBe(false);
  });

  it.each([
    ['composed vs decomposed é (canonically equivalent)', 'caf\u00e9pass', 'cafe\u0301pass'],
    ['decomposed vs composed é', 'cafe\u0301pass', 'caf\u00e9pass'],
    ['Angstrom sign vs Å (NFC-equivalent)', '\u212bngstrom', '\u00c5ngstrom'],
    ['ﬁ ligature vs fi (NFKC-equivalent)', '\ufb01nance', 'finance'],
    ['two distinct lone high surrogates', 'password\ud800', 'password\ud801'],
    ['lone high vs lone low surrogate', 'password\ud800', 'password\udc00'],
    ['lone surrogate vs the replacement character', 'password\ud800', 'password\ufffd'],
    ['lone surrogate vs nothing', 'pass\udfffword', 'password'],
    ['reversed surrogate pair vs a real pair', 'pw\ude00\ud83d', 'pw\ud83d\ude00'],
  ])('keeps distinct Unicode passwords distinct: %s', async (_name, original, other) => {
    expect(original).not.toBe(other);
    const stored = await hashPassword(original);
    expect(await verifyPassword(original, stored)).toBe(true);
    expect(await verifyPassword(other, stored)).toBe(false);
  });

  it.each([
    ['ASCII', 'correct horse battery'],
    ['accented letters', 'caf\u00e9 cr\u00e8me br\u00fbl\u00e9e'],
    ['an emoji (a valid surrogate pair)', 'secret \ud83d\ude00 pass'],
    ['CJK', '\u5bc6\u7801\u5bc6\u7801\u5bc6\u7801'],
    ['a lone surrogate', 'password\ud800'],
  ])('verifies the exact password it hashed: %s', async (_name, password) => {
    const stored = await hashPassword(password);
    expect(await verifyPassword(password, stored)).toBe(true);
  });

  it('hashes well-formed passwords as their UTF-8 bytes', async () => {
    const { scryptSync } = await import('node:crypto');
    const password = 'caf\u00e9 \ud83d\ude00';
    const [, N, r, p, salt, hash] = (await hashPassword(password)).split('$');
    const expected = scryptSync(Buffer.from(password, 'utf8'), Buffer.from(salt, 'base64'), 64, { N: Number(N), r: Number(r), p: Number(p) });
    expect(expected.toString('base64')).toBe(hash);
  });

  it('treats malformed stored strings and non-string passwords as a mismatch', async () => {
    const good = await hashPassword('pw12345678');
    for (const stored of [undefined, null, '', 'h', 'scrypt$1$2$3', good.replace('scrypt', 'bcrypt'), good.replace('$16384$', '$1000$'), good.replace('$16384$', `$${2 ** 30}$`), good.replace(/\$[^$]+$/, '$')]) {
      expect(await verifyPassword('pw12345678', stored)).toBe(false);
    }
    expect(await verifyPassword(undefined, good)).toBe(false);
  });

  it('compares with timingSafeEqual', async () => {
    const src = (await import('node:fs')).readFileSync(new URL('../src/auth.js', import.meta.url), 'utf8');
    expect(src).toMatch(/timingSafeEqual\(actual, expected\)/);
  });
});

describe('sessions', () => {
  it('stores only a hash of the token and resolves the token to its user', () => {
    const { db, userId } = dbWithUser();
    const { token, expiresAt } = createSession(db, userId);
    expect(Buffer.from(token, 'base64url').length).toBeGreaterThanOrEqual(32);
    const rows = db.prepare('SELECT * FROM sessions').all();
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).not.toBe(token);
    expect(rows[0].token_hash).toBe(hashToken(token));
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(rows[0].user_id).toBe(userId);
    expect(new Date(expiresAt) - new Date(rows[0].created_at)).toBe(30 * DAY);
    expect(getSessionUser(db, token)).toEqual({ id: userId, email: 'a@example.com', isAdmin: false });
  });

  it('resolves an expired session to no user and removes it', () => {
    const { db, userId } = dbWithUser();
    const { token } = createSession(db, userId, 'password', new Date(Date.now() - 31 * DAY));
    expect(getSessionUser(db, token)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) c FROM sessions').get().c).toBe(0);
  });

  it('resolves just before expiry and not at expiry', () => {
    const { db, userId } = dbWithUser();
    const start = new Date('2025-01-01T00:00:00.000Z');
    const { token } = createSession(db, userId, 'password', start);
    expect(getSessionUser(db, token, new Date(start.getTime() + 30 * DAY - 1))).toEqual({ id: userId, email: 'a@example.com', isAdmin: false });
    expect(getSessionUser(db, token, new Date(start.getTime() + 30 * DAY))).toBeNull();
  });

  it('prunes expired rows when a session is created', () => {
    const { db, userId } = dbWithUser();
    createSession(db, userId, 'password', new Date(Date.now() - 31 * DAY));
    const { token } = createSession(db, userId);
    expect(db.prepare('SELECT token_hash FROM sessions').all()).toEqual([{ token_hash: hashToken(token) }]);
  });

  it('deletes a session by token', () => {
    const { db, userId } = dbWithUser();
    const keep = createSession(db, userId).token;
    const { token } = createSession(db, userId);
    deleteSession(db, token);
    expect(getSessionUser(db, token)).toBeNull();
    expect(getSessionUser(db, keep)).not.toBeNull();
  });

  it('treats unknown or malformed tokens as signed out', () => {
    const { db, userId } = dbWithUser();
    createSession(db, userId);
    for (const t of [undefined, null, '', 'x', 'a'.repeat(43), 'é'.repeat(43), {}]) expect(getSessionUser(db, t)).toBeNull();
    expect(() => deleteSession(db, 'junk')).not.toThrow();
  });
});

describe('session cookie', () => {
  const token = 'A'.repeat(43);

  it('reads the session cookie from a Cookie header, or null', () => {
    expect(readSessionCookie(`theme=dark; session=${token}; x=1`)).toBe(token);
    expect(readSessionCookie(`session="${token}"`)).toBe(token);
    expect(readSessionCookie(`session=bad; session=${token}`)).toBe(token);
    for (const h of [undefined, '', 'session=', 'session=not a token', 'sessionx=' + token, '=;;=', '%E0%A4%A']) expect(readSessionCookie(h)).toBeNull();
  });

  it('is HttpOnly, SameSite=Lax, Path=/ and lasts 30 days', () => {
    const c = sessionCookie(token, {});
    const attrs = c.split('; ');
    expect(attrs[0]).toBe(`session=${token}`);
    expect(attrs).toEqual(expect.arrayContaining(['HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=2592000']));
    expect(SESSION_MAX_AGE_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(attrs).not.toContain('Secure');
  });

  it('is Secure in production and the setting overrides NODE_ENV either way', () => {
    const secure = (env) => sessionCookie(token, env).split('; ').includes('Secure');
    expect(secure({ NODE_ENV: 'production' })).toBe(true);
    expect(secure({ NODE_ENV: 'development' })).toBe(false);
    expect(secure({ NODE_ENV: 'production', COOKIE_SECURE: 'false' })).toBe(false);
    expect(secure({ NODE_ENV: 'development', COOKIE_SECURE: 'true' })).toBe(true);
    expect(secure({ COOKIE_SECURE: 'TRUE' })).toBe(true);
    expect(clearSessionCookie({ NODE_ENV: 'production' }).split('; ')).toContain('Secure');
    expect(clearSessionCookie({ NODE_ENV: 'production', COOKIE_SECURE: 'false' }).split('; ')).not.toContain('Secure');
  });

  it('reads process.env by default', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('COOKIE_SECURE', '');
    expect(cookieSecure()).toBe(true);
    expect(sessionCookie(token)).toContain('; Secure');
    vi.stubEnv('COOKIE_SECURE', 'false');
    expect(cookieSecure()).toBe(false);
    vi.unstubAllEnvs();
  });

  it('has a clearing variant that expires the cookie', () => {
    const attrs = clearSessionCookie({}).split('; ');
    expect(attrs[0]).toBe('session=');
    expect(attrs).toEqual(expect.arrayContaining(['HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0']));
  });

  it('refuses to build a cookie from a malformed token', () => {
    expect(() => sessionCookie('a;b', {})).toThrow();
  });
});

describe('session method and admin rights', () => {
  const adminIs = (db, userId, token) => getSessionUser(db, token).isAdmin;

  it('stores the method, defaulting to password, and refuses an unknown one', () => {
    const { db, userId } = dbWithUser();
    createSession(db, userId);
    createSession(db, userId, 'clerk');
    expect(db.prepare('SELECT method FROM sessions ORDER BY rowid').all().map((r) => r.method)).toEqual(['password', 'clerk']);
    expect(() => createSession(db, userId, 'magic')).toThrow(TypeError);
    expect(() => createSession(db, userId, 'auth0')).toThrow(TypeError);
    expect(SESSION_METHODS).toEqual(['password', 'clerk']);
  });

  it('binds a clerk session to the given Clerk user id, else to the account link at that moment; a password session never', () => {
    const { db, userId } = dbWithUser();
    const binding = (token) => db.prepare('SELECT clerk_user_id FROM sessions WHERE token_hash = ?').get(hashToken(token)).clerk_user_id;
    expect(binding(createSession(db, userId, 'clerk').token)).toBe(null);
    db.prepare("UPDATE users SET clerk_user_id = 'user_1' WHERE id = ?").run(userId);
    expect(binding(createSession(db, userId, 'clerk').token)).toBe('user_1');
    expect(binding(createSession(db, userId, 'clerk', new Date(), 'user_2').token)).toBe('user_2');
    expect(binding(createSession(db, userId, 'password').token)).toBe(null);
  });

  it('gives admin rights only to a clerk session of the linked admin account', () => {
    const { db, userId } = dbWithUser();
    const password = createSession(db, userId, 'password').token;
    const clerk = createSession(db, userId, 'clerk', new Date(), 'user_1').token;
    // Not admin yet: neither session is.
    expect([adminIs(db, userId, password), adminIs(db, userId, clerk)]).toEqual([false, false]);
    // Admin flag without a Clerk link: still no rights.
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(userId);
    expect([adminIs(db, userId, password), adminIs(db, userId, clerk)]).toEqual([false, false]);
    // Linked admin: only the clerk session; the password session of the admin account never.
    db.prepare("UPDATE users SET clerk_user_id = 'user_1' WHERE id = ?").run(userId);
    expect([adminIs(db, userId, password), adminIs(db, userId, clerk)]).toEqual([false, true]);
    expect(adminIs(db, userId, createSession(db, userId, 'password').token)).toBe(false);
    // Admin removed: lost on the next read.
    db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(userId);
    expect(adminIs(db, userId, clerk)).toBe(false);
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(userId);
    expect(adminIs(db, userId, clerk)).toBe(true);
    // Link cleared: lost on the next read.
    db.prepare('UPDATE users SET clerk_user_id = NULL WHERE id = ?').run(userId);
    expect(adminIs(db, userId, clerk)).toBe(false);
  });

  it('a password session row carrying the linked id still never counts', () => {
    const { db, userId } = dbWithUser();
    db.prepare("UPDATE users SET is_admin = 1, clerk_user_id = 'user_1' WHERE id = ?").run(userId);
    const { token } = createSession(db, userId, 'password');
    db.prepare("UPDATE sessions SET clerk_user_id = 'user_1' WHERE token_hash = ?").run(hashToken(token));
    expect(adminIs(db, userId, token)).toBe(false);
  });

  it('an empty Clerk link never counts', () => {
    const { db, userId } = dbWithUser();
    db.prepare("UPDATE users SET is_admin = 1, clerk_user_id = '' WHERE id = ?").run(userId);
    expect(adminIs(db, userId, createSession(db, userId, 'clerk').token)).toBe(false);
  });

  it('binds a clerk session to the Clerk user id it started as: no rights for another id, none after any link change', () => {
    const { db, userId } = dbWithUser();
    const { lastInsertRowid } = db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('b@example.com', 'h', 'now')").run();
    const bobId = Number(lastInsertRowid);
    db.prepare("UPDATE users SET is_admin = 1, clerk_user_id = 'user_old' WHERE id = ?").run(userId);
    const old = createSession(db, userId, 'clerk').token; // bound to the current link
    const otherId = createSession(db, userId, 'clerk', new Date(), 'user_other').token;
    expect([adminIs(db, userId, old), adminIs(db, userId, otherId)]).toEqual([true, false]);
    // Same link set again: nothing changes.
    db.prepare("UPDATE users SET clerk_user_id = 'user_old' WHERE id = ?").run(userId);
    expect(adminIs(db, userId, old)).toBe(true);
    // Relinked to a new id: the old identity's session loses rights; a new session as the new id has them.
    db.prepare("UPDATE users SET clerk_user_id = 'user_new' WHERE id = ?").run(userId);
    expect(adminIs(db, userId, old)).toBe(false);
    const fresh = createSession(db, userId, 'clerk', new Date(), 'user_new').token;
    expect(adminIs(db, userId, fresh)).toBe(true);
    // Linked back to the old id: the old session stays without rights for good.
    db.prepare("UPDATE users SET clerk_user_id = 'user_old' WHERE id = ?").run(userId);
    expect([adminIs(db, userId, old), adminIs(db, userId, fresh)]).toEqual([false, false]);
    // Cleared and restored: a session made before the clear never regains rights.
    const beforeClear = createSession(db, userId, 'clerk').token;
    expect(adminIs(db, userId, beforeClear)).toBe(true);
    db.prepare('UPDATE users SET clerk_user_id = NULL WHERE id = ?').run(userId);
    db.prepare("UPDATE users SET clerk_user_id = 'user_old' WHERE id = ?").run(userId);
    expect(adminIs(db, userId, beforeClear)).toBe(false);
    // Transfer away and back: a session made before the transfer never regains rights.
    const beforeTransfer = createSession(db, userId, 'clerk').token;
    expect(adminIs(db, userId, beforeTransfer)).toBe(true);
    db.prepare('UPDATE users SET is_admin = 0, clerk_user_id = NULL WHERE id = ?').run(userId);
    db.prepare("UPDATE users SET is_admin = 1, clerk_user_id = 'user_b' WHERE id = ?").run(bobId);
    db.prepare('UPDATE users SET is_admin = 0, clerk_user_id = NULL WHERE id = ?').run(bobId);
    db.prepare("UPDATE users SET is_admin = 1, clerk_user_id = 'user_old' WHERE id = ?").run(userId);
    expect(adminIs(db, userId, beforeTransfer)).toBe(false);
    // Unbound sessions still sign their person in, as a voter.
    for (const token of [old, fresh, beforeClear, beforeTransfer]) {
      expect(getSessionUser(db, token)).toEqual({ id: userId, email: 'a@example.com', isAdmin: false });
    }
    // A session started after the transfer back works.
    expect(adminIs(db, userId, createSession(db, userId, 'clerk').token)).toBe(true);
  });

  it('refuses a Clerk user id on a password session', () => {
    const { db, userId } = dbWithUser();
    expect(() => createSession(db, userId, 'password', new Date(), 'user_1')).toThrow(TypeError);
    expect(() => createSession(db, userId, 'clerk', new Date(), '')).toThrow(TypeError);
    expect(() => createSession(db, userId, 'clerk', new Date(), 42)).toThrow(TypeError);
    expect(db.prepare('SELECT COUNT(*) c FROM sessions').get().c).toBe(0);
  });
});

describe('attachUser', () => {
  afterEach(() => vi.restoreAllMocks());

  function appFor(db) {
    const app = express();
    app.use(attachUser(db));
    app.get('/me', (req, res) => res.json({ user: req.user }));
    return app;
  }

  it('attaches the signed-in user from the cookie', async () => {
    const { db, userId } = dbWithUser();
    const { token } = createSession(db, userId);
    const res = await request(appFor(db)).get('/me').set('Cookie', `session=${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: { id: userId, email: 'a@example.com', isAdmin: false } });
  });

  it('attaches no user for a missing, malformed, unknown or expired cookie', async () => {
    const { db, userId } = dbWithUser();
    const expired = createSession(db, userId, 'password', new Date(Date.now() - 31 * DAY)).token;
    const app = appFor(db);
    for (const cookie of [null, 'session=', 'session=%%%;', `session=${'B'.repeat(43)}`, `session=${expired}`]) {
      const req = request(app).get('/me');
      if (cookie) req.set('Cookie', cookie);
      const res = await req;
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ user: null });
    }
  });
});

describe('sameOriginGuard', () => {
  const app = express();
  app.post('/x', sameOriginGuard, (req, res) => res.status(201).json({ ok: true }));
  const post = () => request(app).post('/x');

  it('lets a same-origin JSON POST through', async () => {
    const res = await post().set('Host', 'ideas.test').set('Origin', 'http://ideas.test').set('Content-Type', 'application/json; charset=utf-8').send('{}');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true });
  });

  it('uses Referer when Origin is absent', async () => {
    const ok = await post().set('Host', 'ideas.test:3000').set('Referer', 'http://ideas.test:3000/page?q=1').set('Content-Type', 'application/json').send('{}');
    expect(ok.status).toBe(201);
    const bad = await post().set('Host', 'ideas.test').set('Referer', 'http://evil.test/').set('Content-Type', 'application/json').send('{}');
    expect(bad.status).toBe(403);
  });

  it('refuses a different-host Origin with JSON 403', async () => {
    for (const origin of ['http://evil.test', 'http://ideas.test.evil.test', 'http://ideas.test:4000', 'null', 'not a url']) {
      const res = await post().set('Host', 'ideas.test').set('Origin', origin).set('Content-Type', 'application/json').send('{}');
      expect(res.status).toBe(403);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.body).toEqual({ error: expect.any(String) });
    }
  });

  it('refuses an Origin or Referer with another scheme on the same host', async () => {
    for (const origin of ['https://ideas.test', 'https://ideas.test:80', 'ws://ideas.test']) {
      const res = await post().set('Host', 'ideas.test').set('Origin', origin).set('Content-Type', 'application/json').send('{}');
      expect(res.status, origin).toBe(403);
    }
    const referer = await post().set('Host', 'ideas.test').set('Referer', 'https://ideas.test/').set('Content-Type', 'application/json').send('{}');
    expect(referer.status).toBe(403);
    const ok = await post().set('Host', 'ideas.test:80').set('Origin', 'http://ideas.test').set('Content-Type', 'application/json').send('{}');
    expect(ok.status).toBe(201);
  });

  it('refuses when both Origin and Referer are missing', async () => {
    const res = await post().set('Host', 'ideas.test').set('Content-Type', 'application/json').send('{}');
    expect(res.status).toBe(403);
  });

  it('refuses a non-JSON body with JSON 415', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx']) {
      const res = await post().set('Host', 'ideas.test').set('Origin', 'http://ideas.test').set('Content-Type', type).send('a=1');
      expect(res.status).toBe(415);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.body).toEqual({ error: expect.any(String) });
    }
    const none = await post().set('Host', 'ideas.test').set('Origin', 'http://ideas.test');
    expect(none.status).toBe(415);
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { gzipSync } from 'node:zlib';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';

let db, app;
beforeEach(() => {
  db = openDatabase(':memory:');
  app = createApp({ db });
});

const creds = { email: 'Ada@Example.com', password: 'correct horse' };
const own = (req) => req.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
const post = (url, body) => own(request(app).post(url)).send(body);
const cookieOf = (res) => (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('session='));
const pair = (res) => cookieOf(res).split(';')[0];

describe('POST /api/signup', () => {
  it('creates the account, sets a session cookie and signs the person in', async () => {
    const res = await post('/api/signup', creds);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ email: 'ada@example.com' });
    expect(cookieOf(res)).toMatch(/^session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+/);
    const me = await request(app).get('/api/me').set('Cookie', pair(res));
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ email: 'ada@example.com' });
    expect(me.headers['cache-control']).toBe('no-store');
  });

  it('never exposes the password hash or the session token in the body', async () => {
    const res = await post('/api/signup', creds);
    const token = pair(res).slice('session='.length);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/scrypt|hash|password/i);
    expect(db.prepare('SELECT password_hash FROM users').get().password_hash).toMatch(/^scrypt\$/);
  });

  it('refuses the same email in any letter case with 409 and an email error', async () => {
    await post('/api/signup', creds);
    for (const email of ['ada@example.com', 'ADA@EXAMPLE.COM']) {
      const res = await post('/api/signup', { email, password: 'another pass' });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ errors: { email: 'An account with this email already exists. Sign in instead.' } });
      expect(cookieOf(res)).toBeUndefined();
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(1);
  });

  it('refuses non-ASCII letter case duplicates too', async () => {
    await post('/api/signup', { email: 'é@example.com', password: 'correct horse' });
    const res = await post('/api/signup', { email: 'É@example.com', password: 'correct horse' });
    expect(res.status).toBe(409);
  });

  it('returns 400 with field errors for bad input and creates nothing', async () => {
    const short = await post('/api/signup', { email: 'a@b.co', password: 'x'.repeat(7) });
    expect(short.status).toBe(400);
    expect(Object.keys(short.body.errors)).toEqual(['password']);
    const long = await post('/api/signup', { email: 'a@b.co', password: 'x'.repeat(129) });
    expect(long.status).toBe(400);
    expect(long.body.errors.password).toBeDefined();
    const ok = await post('/api/signup', { email: 'z@b.co', password: 'x'.repeat(128) });
    expect(ok.status).toBe(201);
    const bigEmail = await post('/api/signup', { email: `${'a'.repeat(250)}@b.co`, password: 'correct horse' });
    expect(bigEmail.status).toBe(400);
    expect(Object.keys(bigEmail.body.errors)).toEqual(['email']);
    const bad = await post('/api/signup', { email: 'nope', password: 'correct horse' });
    expect(bad.body.errors.email).toBeDefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(1);
  });
});

describe('POST /api/signin', () => {
  beforeEach(() => post('/api/signup', creds));

  it('signs in with the right password, in any email letter case', async () => {
    const res = await post('/api/signin', { email: 'ADA@example.com', password: creds.password });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ email: 'ada@example.com' });
    const me = await request(app).get('/api/me').set('Cookie', pair(res));
    expect(me.body).toEqual({ email: 'ada@example.com' });
  });

  it('gives the same 401 message for a wrong password and an unknown email', async () => {
    const wrong = await post('/api/signin', { email: creds.email, password: 'wrong password' });
    const unknown = await post('/api/signin', { email: 'nobody@example.com', password: 'wrong password' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual({ error: 'Wrong email or password.' });
    expect(unknown.body).toEqual(wrong.body);
    expect(cookieOf(wrong)).toBeUndefined();
    expect(cookieOf(unknown)).toBeUndefined();
  });

  it('returns 400 with field errors for out-of-range input', async () => {
    const res = await post('/api/signin', { email: creds.email, password: 'x'.repeat(129) });
    expect(res.status).toBe(400);
    expect(res.body.errors.password).toBeDefined();
  });
});

describe('POST /api/signout and GET /api/me', () => {
  it('deletes the session and clears the cookie', async () => {
    const up = await post('/api/signup', creds);
    const out = await post('/api/signout').set('Cookie', pair(up)).set('Content-Type', 'application/json').send({});
    expect(out.status).toBe(204);
    expect(cookieOf(out)).toMatch(/^session=; .*Max-Age=0/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n).toBe(0);
    const me = await request(app).get('/api/me').set('Cookie', pair(up));
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ email: null });
  });

  it('returns 204 when already signed out', async () => {
    const out = await post('/api/signout', {});
    expect(out.status).toBe(204);
  });

  it('GET /api/me is { email: null } with no cookie, and not cached', async () => {
    const me = await request(app).get('/api/me');
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ email: null });
    expect(me.headers['cache-control']).toBe('no-store');
  });

  it('ignores a made-up cookie', async () => {
    const me = await request(app).get('/api/me').set('Cookie', `session=${'a'.repeat(43)}`);
    expect(me.body).toEqual({ email: null });
  });
});

describe('guards on the account POSTs', () => {
  const routes = ['/api/signup', '/api/signin', '/api/signout'];

  it('returns 403 from another origin', async () => {
    for (const url of routes) {
      const res = await request(app).post(url).set('Host', '127.0.0.1').set('Origin', 'http://evil.example').send(creds);
      expect(res.status).toBe(403);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(0);
  });

  it('returns 403 with no Origin or Referer', async () => {
    const res = await request(app).post('/api/signup').send(creds);
    expect(res.status).toBe(403);
  });

  it('returns 415 for a body that is not JSON', async () => {
    for (const url of routes) {
      const res = await own(request(app).post(url)).type('form').send('email=a@b.co&password=correct+horse');
      expect(res.status).toBe(415);
      expect(res.headers['content-type']).toMatch(/json/);
    }
  });

  it('returns 413 over the 10 KB cap whatever the content type or encoding', async () => {
    const big = JSON.stringify({ email: creds.email, password: 'x'.repeat(11 * 1024) });
    for (const url of routes) {
      const json = await post(url, big).set('Content-Type', 'application/json');
      expect(json.status).toBe(413);
      const text = await own(request(app).post(url)).type('text/plain').send(big);
      expect(text.status).toBe(413);
      expect(text.headers['content-type']).toMatch(/json/);
      const gz = await own(request(app).post(url)).set('Content-Type', 'application/json').set('Content-Encoding', 'gzip').serialize((b) => b).send(gzipSync(big));
      expect(gz.status).toBe(413); // small on the wire, but the decompressed output is capped too
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(0);
  });

  it('returns 400 JSON for malformed JSON', async () => {
    const res = await own(request(app).post('/api/signup')).set('Content-Type', 'application/json').send('{nope');
    expect(res.status).toBe(400);
    expect(res.body.error).toBeDefined();
  });
});

describe('anonymous posting is unchanged', () => {
  it('POST /api/ideas with no cookie or origin still returns 201', async () => {
    const res = await request(app).post('/api/ideas').send({ title: 'Dark mode', description: 'Please.' });
    expect(res.status).toBe(201);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

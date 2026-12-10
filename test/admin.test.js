import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { attachUser, requireAdmin } from '../src/auth.js';
import { setAdmin } from '../scripts/set-admin.js';

let db, app;
beforeEach(() => {
  db = openDatabase(':memory:');
  app = createApp({ db });
});

const own = (req) => req.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
const post = (url, body) => own(request(app).post(url)).send(body);
const pair = (res) => (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('session=')).split(';')[0];
const ada = { email: 'ada@example.com', password: 'correct horse' };
const bob = { email: 'bob@example.com', password: 'battery staple' };

// Two accounts signed up; returns their session cookies.
async function twoAccounts() {
  const a = await post('/api/signup', ada);
  const b = await post('/api/signup', bob);
  return { a: pair(a), b: pair(b) };
}
const asCookie = (path, cookie) => {
  const r = request(app).get(path);
  return cookie ? r.set('Cookie', cookie) : r;
};

// A test-only route behind requireAdmin, with the real attachUser in front.
function guardedApp() {
  const t = express();
  t.use('/api', attachUser(db));
  t.get('/api/secret', requireAdmin, (req, res) => res.json({ ok: true, user: req.user.email }));
  return t;
}

describe('requireAdmin', () => {
  it('answers 401 JSON with no session, 403 JSON for a non-admin and passes the admin', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email);
    const t = guardedApp();

    const none = await request(t).get('/api/secret');
    expect(none.status).toBe(401);
    expect(none.headers['content-type']).toMatch(/json/);
    expect(none.body).toEqual({ error: 'Sign in to continue.' });

    const other = await request(t).get('/api/secret').set('Cookie', b);
    expect(other.status).toBe(403);
    expect(other.headers['content-type']).toMatch(/json/);
    expect(other.body).toEqual({ error: 'Only the admin can do this.' });

    const admin = await request(t).get('/api/secret').set('Cookie', a);
    expect(admin.status).toBe(200);
    expect(admin.body).toEqual({ ok: true, user: 'ada@example.com' });
  });

  it('ignores admin hints sent by the client', async () => {
    const { b } = await twoAccounts();
    setAdmin(db, ada.email);
    const t = guardedApp();
    const res = await request(t)
      .get('/api/secret?admin=true&isAdmin=1')
      .set('Cookie', `${b}; admin=true; isAdmin=1`)
      .set('X-Admin', 'true');
    expect(res.status).toBe(403);
  });
});

describe('GET /api/me admin flag', () => {
  it('is false for signed-out visitors, with email null and no-store', async () => {
    const res = await request(app).get('/api/me');
    expect(res.body).toEqual({ email: null, admin: false });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('is true only for the admin, and keeps email and no-store', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email);
    const admin = await asCookie('/api/me', a);
    expect(admin.body).toEqual({ email: 'ada@example.com', admin: true });
    expect(admin.headers['cache-control']).toBe('no-store');
    const other = await asCookie('/api/me', b);
    expect(other.body).toEqual({ email: 'bob@example.com', admin: false });
    expect(other.headers['cache-control']).toBe('no-store');
  });

  it('ignores admin hints from the client', async () => {
    const { b } = await twoAccounts();
    const res = await request(app).get('/api/me?admin=true').set('Cookie', `${b}; admin=true`).set('X-Admin', 'true');
    expect(res.body.admin).toBe(false);
  });
});

describe('sign-in and sign-up bodies', () => {
  it('sign-up answers admin: false', async () => {
    const res = await post('/api/signup', ada);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ email: 'ada@example.com', admin: false });
  });

  it('sign-in answers admin: true for the admin and false for others', async () => {
    await twoAccounts();
    setAdmin(db, ada.email);
    const a = await post('/api/signin', ada);
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ email: 'ada@example.com', admin: true });
    const b = await post('/api/signin', bob);
    expect(b.status).toBe(200);
    expect(b.body).toEqual({ email: 'bob@example.com', admin: false });
  });
});

describe('GET /admin', () => {
  it('serves the Admin page to the admin, uncached, with a link back to Ideas', async () => {
    const { a } = await twoAccounts();
    setAdmin(db, ada.email);
    const res = await asCookie('/admin', a);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('<title>Admin</title>');
    expect(res.text).toContain('<h1>Admin</h1>');
    expect(res.text).toContain('<link rel="stylesheet" href="/styles.css">');
    expect(res.text).toContain('<a href="/">');
    expect(res.text).toContain('site-footer');
  });

  it('gives a signed-out visitor 401 with no admin content', async () => {
    const res = await request(app).get('/admin');
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).not.toContain('<h1>Admin</h1>');
    expect(res.text).not.toContain('Admin tools');
  });

  it('gives a non-admin account 403 with no admin content', async () => {
    const { b } = await twoAccounts();
    setAdmin(db, ada.email);
    const res = await asCookie('/admin', b);
    expect(res.status).toBe(403);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).not.toContain('<h1>Admin</h1>');
    expect(res.text).not.toContain('Admin tools');
  });

  it('is not served as a static file', async () => {
    const res = await request(app).get('/admin');
    expect(res.status).toBe(401);
  });
});

describe('moving admin to another account', () => {
  it('changes every result on the next request without signing in again', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email);
    expect((await asCookie('/admin', a)).status).toBe(200);
    expect((await asCookie('/admin', b)).status).toBe(403);

    setAdmin(db, bob.email);

    expect((await asCookie('/admin', a)).status).toBe(403);
    expect((await asCookie('/api/me', a)).body.admin).toBe(false);
    expect((await asCookie('/admin', b)).status).toBe(200);
    expect((await asCookie('/api/me', b)).body.admin).toBe(true);
  });

  it('applies to the guard on the next request too', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email);
    const t = guardedApp();
    expect((await request(t).get('/api/secret').set('Cookie', a)).status).toBe(200);
    setAdmin(db, bob.email);
    expect((await request(t).get('/api/secret').set('Cookie', a)).status).toBe(403);
    expect((await request(t).get('/api/secret').set('Cookie', b)).status).toBe(200);
  });
});

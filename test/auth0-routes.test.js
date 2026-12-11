import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';

let app;
beforeEach(() => {
  app = createApp({ db: openDatabase(':memory:') });
});

describe('GET /auth/login while admin sign-in is closed', () => {
  it('answers 503 with a not set up page that does not mention Auth0, and no-store', async () => {
    const res = await request(app).get('/auth/login');
    expect(res.status).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('Admin sign-in');
    expect(res.text).toMatch(/isn(&#39;|&#x27;|')t set up yet/);
    expect(res.text.toLowerCase()).not.toContain('auth0');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('counts against the per-address attempt limit and answers 429 with Retry-After', async () => {
    let t = 0;
    app = createApp({ db: openDatabase(':memory:'), attemptLimit: { now: () => t } });
    for (let i = 0; i < 20; i += 1) {
      expect((await request(app).get('/auth/login')).status).toBe(503);
    }
    const over = await request(app).get('/auth/login');
    expect(over.status).toBe(429);
    expect(over.headers['cache-control']).toBe('no-store');
    expect(over.headers['retry-after']).toBe('900');
    expect(over.text).toContain('Too many attempts');
  });

  // The limit is one per-address count shared by /auth/login, /api/signin and
  // /api/signup: whichever route makes the 21st attempt is refused.
  const ada = { email: 'ada@example.com', password: 'correct horse' };
  const own = (req) => req.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
  const post = (url, body) => own(request(app).post(url)).send(body);
  const limitedApp = () => createApp({ db: openDatabase(':memory:'), attemptLimit: { now: () => 0 } });

  it('counts against the per-address sign-up and sign-in attempt limit', async () => {
    app = limitedApp();
    for (let i = 0; i < 19; i += 1) {
      expect((await request(app).get('/auth/login')).status).toBe(503);
    }
    // The 20th attempt is a sign-in; the 21st, a login, is over the limit.
    expect((await post('/api/signin', ada)).status).toBe(401);
    const over = await request(app).get('/auth/login');
    expect(over.status).toBe(429);
    expect(over.headers['cache-control']).toBe('no-store');
    expect(over.headers['retry-after']).toBe('900');
    expect(over.text).toContain('Too many attempts');
    expect(over.headers['set-cookie']).toBeUndefined();
    expect((await post('/api/signup', ada)).status).toBe(429);
    expect((await post('/api/signin', ada)).status).toBe(429);
  });

  it('shares one count with sign-in and sign-up: sign-ups and sign-ins fill it, then login is refused', async () => {
    app = limitedApp();
    expect((await post('/api/signup', ada)).status).toBe(201);
    for (let i = 0; i < 9; i += 1) {
      expect((await post('/api/signup', ada)).status).toBe(409);
    }
    for (let i = 0; i < 10; i += 1) {
      expect((await post('/api/signin', { ...ada, password: 'wrong password' })).status).toBe(401);
    }
    const over = await request(app).get('/auth/login');
    expect(over.status).toBe(429);
    expect(over.headers['retry-after']).toBe('900');
  });

  it('counts each login once: 19 logins leave room for exactly one sign-up', async () => {
    app = limitedApp();
    for (let i = 0; i < 19; i += 1) {
      expect((await request(app).get('/auth/login')).status).toBe(503);
    }
    expect((await post('/api/signup', ada)).status).toBe(201);
    expect((await post('/api/signin', ada)).status).toBe(429);
    expect((await request(app).get('/auth/login')).status).toBe(429);
  });
});

describe('GET /auth/callback', () => {
  it('no longer exists: no session, no Auth0 handling', async () => {
    const res = await request(app).get('/auth/callback?code=x&state=y');
    expect(res.status).toBe(404);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

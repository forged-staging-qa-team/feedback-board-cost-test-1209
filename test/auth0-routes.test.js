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
  });
});

describe('GET /auth/callback', () => {
  it('no longer exists: no session, no Auth0 handling', async () => {
    const res = await request(app).get('/auth/callback?code=x&state=y');
    expect(res.status).toBe(404);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

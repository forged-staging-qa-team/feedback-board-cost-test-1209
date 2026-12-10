import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { createAuth0 } from '../src/auth0.js';
import { hashToken } from '../src/auth.js';
import { setAdmin } from '../scripts/set-admin.js';

// A fake Auth0: a locally generated signing key and a fake token endpoint
// (fetchImpl), so nothing here touches the network.
const DOMAIN = 'tenant.us.auth0.com';
const ISSUER = `https://${DOMAIN}/`;
const CLIENT_ID = 'client-abc';
const ENV = {
  AUTH0_DOMAIN: DOMAIN,
  AUTH0_CLIENT_ID: CLIENT_ID,
  AUTH0_CLIENT_SECRET: 'super-secret-value-xyz',
  AUTH0_CALLBACK_URL: 'http://127.0.0.1/auth/callback',
};

const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });

async function idToken({ sub, nonce }) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(ISSUER).setAudience(CLIENT_ID)
    .setSubject(sub).setIssuedAt(now - 10).setExpirationTime(now + 600).sign(privateKey);
}

const ada = { email: 'ada@example.com', password: 'correct horse' };
const bob = { email: 'bob@example.com', password: 'battery staple' };
const ADA_SUB = 'auth0|' + ada.email;

let db, app, tokenCalls, codes, clock;

// codes: code -> { sub, nonce, challenge } registered by the test after /auth/login.
function fakeFetch() {
  return async (url, init) => {
    tokenCalls.push({ url, body: init.body });
    const form = new URLSearchParams(init.body);
    const entry = codes.get(form.get('code'));
    const json = (status, body) => ({ status, ok: status === 200, redirected: false, json: async () => body });
    if (!entry) return json(403, { error: 'invalid_grant' });
    // The fake checks PKCE like Auth0 would.
    if (createHash('sha256').update(form.get('code_verifier')).digest('base64url') !== entry.challenge) {
      return json(403, { error: 'invalid_grant' });
    }
    return json(200, { id_token: await idToken(entry) });
  };
}

function makeApp(env = ENV, extra = {}) {
  return createApp({ db, auth0: createAuth0({ env, jwks, fetchImpl: fakeFetch() }), clock: () => clock(), ...extra });
}

beforeEach(() => {
  db = openDatabase(':memory:');
  tokenCalls = [];
  codes = new Map();
  clock = () => new Date();
  app = makeApp();
});

const own = (req) => req.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
const post = (url, body, cookie) => {
  const r = own(request(app).post(url)).send(body);
  return cookie ? r.set('Cookie', cookie) : r;
};
const cookieNamed = (res, name) => (res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`));
const pair = (c) => c.split(';')[0];
const sessionCount = () => db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c;
const userCount = () => db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
const transactions = () => db.prepare('SELECT * FROM auth0_login_transactions').all();

async function signUp(person) {
  const res = await post('/api/signup', person);
  expect(res.status).toBe(201);
  return pair(cookieNamed(res, 'session'));
}

// Starts a login and registers `code` at the fake token endpoint for `sub`.
async function login({ sub = ADA_SUB, code = 'code-1' } = {}) {
  const res = await request(app).get('/auth/login');
  expect([302, 303]).toContain(res.status);
  const url = new URL(res.headers.location);
  const loginCookie = pair(cookieNamed(res, 'auth0_login'));
  codes.set(code, { sub, nonce: url.searchParams.get('nonce'), challenge: url.searchParams.get('code_challenge') });
  return { res, url, state: url.searchParams.get('state'), loginCookie, code };
}

const callback = (query, cookies = []) => {
  const r = request(app).get(`/auth/callback?${new URLSearchParams(query)}`);
  return cookies.length ? r.set('Cookie', cookies.join('; ')) : r;
};

function expectFailedPage(res, status = 400) {
  expect(res.status).toBe(status);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['content-type']).toMatch(/html/);
  expect(res.text).toContain('Sign-in failed or expired. Start again.');
  expect(res.text).toContain('<a href="/">Back to Ideas</a>');
  expect(cookieNamed(res, 'session')).toBeUndefined();
}

function expectLoginCookieCleared(res) {
  const c = cookieNamed(res, 'auth0_login');
  expect(c).toBeDefined();
  expect(c).toMatch(/^auth0_login=;/);
  expect(c).toContain('Max-Age=0');
  expect(c).toContain('Path=/auth');
}

describe('GET /auth/login', () => {
  it('sets an HttpOnly, SameSite=Lax login cookie and redirects to Auth0 with a matching state', async () => {
    const { res, url, state, loginCookie } = await login();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(`${url.origin}${url.pathname}`).toBe(`https://${DOMAIN}/authorize`);
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(ENV.AUTH0_CALLBACK_URL);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');

    const raw = cookieNamed(res, 'auth0_login');
    const attrs = raw.split(';').map((p) => p.trim());
    expect(attrs).toContain('HttpOnly');
    expect(attrs).toContain('SameSite=Lax');
    expect(attrs).toContain('Path=/auth');
    expect(attrs).toContain('Max-Age=600');
    expect(attrs).not.toContain('Secure'); // NODE_ENV is not production in tests

    // The row is keyed by the hash of the cookie value; the cookie holds
    // neither the verifier nor the nonce.
    const value = loginCookie.split('=')[1];
    const rows = transactions();
    expect(rows).toHaveLength(1);
    expect(rows[0].key_hash).toBe(hashToken(value));
    expect(value).not.toBe(rows[0].code_verifier);
    expect(value).not.toBe(rows[0].nonce);
    expect(raw).not.toContain(rows[0].code_verifier);
    expect(raw).not.toContain(rows[0].nonce);
    expect(url.searchParams.get('nonce')).toBe(rows[0].nonce);
    expect(Date.parse(rows[0].expires_at) - Date.parse(rows[0].created_at)).toBe(10 * 60 * 1000);
    expect(state).toBeTruthy();
    expect(state).not.toBe(value);
    expect(sessionCount()).toBe(0);
  });

  it('adds Secure to the login cookie when the cookie rule says so', async () => {
    const before = process.env.COOKIE_SECURE;
    process.env.COOKIE_SECURE = 'true';
    try {
      const res = await request(app).get('/auth/login');
      expect(cookieNamed(res, 'auth0_login').split(';').map((p) => p.trim())).toContain('Secure');
    } finally {
      if (before === undefined) delete process.env.COOKIE_SECURE;
      else process.env.COOKIE_SECURE = before;
    }
  });

  it('prunes expired login attempts before storing a new one', async () => {
    let t = Date.UTC(2026, 0, 1);
    clock = () => new Date(t);
    await request(app).get('/auth/login');
    await request(app).get('/auth/login');
    expect(transactions()).toHaveLength(2);
    t += 10 * 60 * 1000 + 1;
    await request(app).get('/auth/login');
    expect(transactions()).toHaveLength(1);
  });

  it('counts against the per-address sign-up and sign-in attempt limit', async () => {
    let t = 0;
    app = makeApp(ENV, { attemptLimit: { now: () => t } });
    for (let i = 0; i < 19; i += 1) {
      expect((await request(app).get('/auth/login')).status).toBe(303);
    }
    // The 20th attempt is a sign-in; the 21st, a login, is over the limit.
    expect((await post('/api/signin', ada)).status).toBe(401);
    const over = await request(app).get('/auth/login');
    expect(over.status).toBe(429);
    expect(over.headers['cache-control']).toBe('no-store');
    expect(over.headers['retry-after']).toBe('900');
    expect(over.text).toContain('Too many attempts');
    expect(cookieNamed(over, 'auth0_login')).toBeUndefined();
    expect(transactions()).toHaveLength(19);
    expect((await post('/api/signup', ada)).status).toBe(429);
  });
});

describe('GET /auth/callback', () => {
  it('signs the linked admin in: redirects to /admin with a session that is admin and can save a status', async () => {
    const pwCookie = await signUp(ada);
    setAdmin(db, ada.email, ADA_SUB);
    const idea = await post('/api/ideas', { title: 'Dark mode', description: 'Please' });

    const { state, loginCookie, code } = await login();
    const res = await callback({ code, state }, [loginCookie, pwCookie]);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin');
    expect(res.headers['cache-control']).toBe('no-store');
    expectLoginCookieCleared(res);
    const session = cookieNamed(res, 'session');
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/SameSite=Lax/);
    expect(session).toMatch(/Path=\//);
    const adminCookie = pair(session);

    // The token endpoint got the stored verifier (the fake checks PKCE).
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].url).toBe(`https://${DOMAIN}/oauth/token`);

    // The old password session was ended; only the new Auth0 one is left.
    expect(db.prepare('SELECT method, auth0_sub FROM sessions').all()).toEqual([{ method: 'auth0', auth0_sub: ADA_SUB }]);
    expect((await request(app).get('/api/me').set('Cookie', pwCookie)).body).toEqual({ email: null, admin: false });
    expect(transactions()).toHaveLength(0);

    expect((await request(app).get('/api/me').set('Cookie', adminCookie)).body).toEqual({ email: ada.email, admin: true });
    const page = await request(app).get('/admin').set('Cookie', adminCookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain('<h1>Admin</h1>');
    const save = await post(`/api/admin/ideas/${idea.body.id}/status`, { status: 'planned', note: 'Soon' }, adminCookie);
    expect(save.status).toBe(200);
    expect(save.body).toMatchObject({ status: 'planned', note: 'Soon', changed: true });
  });

  it('refuses an Auth0 user that is not linked to the admin with 403, no session and no account', async () => {
    await signUp(ada);
    setAdmin(db, ada.email, ADA_SUB);
    await signUp(bob); // same email at Auth0 must not matter: accounts are matched only by auth0_sub
    db.prepare('DELETE FROM sessions').run();
    const users = userCount();

    const { state, loginCookie, code } = await login({ sub: 'auth0|someone-else' });
    const res = await callback({ code, state }, [loginCookie]);
    expect(res.status).toBe(403);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('This Auth0 account is not the admin for this board.');
    expect(res.text).toContain('<a href="/">Back to Ideas</a>');
    expectLoginCookieCleared(res);
    expect(cookieNamed(res, 'session')).toBeUndefined();
    expect(sessionCount()).toBe(0);
    expect(userCount()).toBe(users);
  });

  it('refuses a linked Auth0 user whose account is no longer admin', async () => {
    await signUp(ada);
    setAdmin(db, ada.email, ADA_SUB);
    db.prepare('UPDATE users SET is_admin = 0').run();
    db.prepare('DELETE FROM sessions').run();
    const { state, loginCookie, code } = await login();
    const res = await callback({ code, state }, [loginCookie]);
    expect(res.status).toBe(403);
    expect(sessionCount()).toBe(0);
  });

  describe('a login attempt works once', () => {
    beforeEach(async () => {
      await signUp(ada);
      setAdmin(db, ada.email, ADA_SUB);
      db.prepare('DELETE FROM sessions').run();
    });

    it('refuses a second callback with the same login cookie and state', async () => {
      const { state, loginCookie, code } = await login();
      expect((await callback({ code, state }, [loginCookie])).status).toBe(303);
      db.prepare('DELETE FROM sessions').run();
      tokenCalls = [];
      const again = await callback({ code, state }, [loginCookie]);
      expectFailedPage(again);
      expectLoginCookieCleared(again);
      expect(tokenCalls).toHaveLength(0);
      expect(sessionCount()).toBe(0);
    });

    it('deletes the attempt even when the code exchange fails, so a retry fails too', async () => {
      const { state, loginCookie } = await login();
      const bad = await callback({ code: 'unknown-code', state }, [loginCookie]);
      expectFailedPage(bad, 502);
      expect(transactions()).toHaveLength(0);
      tokenCalls = [];
      const retry = await callback({ code: 'code-1', state }, [loginCookie]);
      expectFailedPage(retry);
      expect(tokenCalls).toHaveLength(0);
    });

    it('refuses a callback more than 10 minutes after /auth/login', async () => {
      let t = Date.UTC(2026, 0, 1);
      clock = () => new Date(t);
      const { state, loginCookie, code } = await login();
      t += 10 * 60 * 1000 + 1;
      const res = await callback({ code, state }, [loginCookie]);
      expectFailedPage(res);
      expectLoginCookieCleared(res);
      expect(tokenCalls).toHaveLength(0);
      expect(sessionCount()).toBe(0);
      expect(transactions()).toHaveLength(0);
    });

    it('accepts a callback just inside the 10 minutes', async () => {
      let t = Date.UTC(2026, 0, 1);
      clock = () => new Date(t);
      const { state, loginCookie, code } = await login();
      t += 10 * 60 * 1000 - 1000;
      expect((await callback({ code, state }, [loginCookie])).status).toBe(303);
    });

    it('refuses a state that does not match, and the attempt is used up', async () => {
      const { state, loginCookie, code } = await login();
      const other = await login({ code: 'code-2' });
      for (const wrong of [other.state, state.slice(0, -1), `${state}x`, '']) {
        const res = await callback({ code, state: wrong }, [loginCookie]);
        expectFailedPage(res);
        expectLoginCookieCleared(res);
      }
      // A missing state is refused too.
      const fresh = await login({ code: 'code-3' });
      expectFailedPage(await callback({ code: fresh.code }, [fresh.loginCookie]));
      expect(tokenCalls).toHaveLength(0);
      expect(sessionCount()).toBe(0);
      // The first attempt was used up by the mismatch.
      expectFailedPage(await callback({ code, state }, [loginCookie]));
      expect(tokenCalls).toHaveLength(0);
    });

    it('refuses a callback with no login cookie or an unknown one', async () => {
      const { state, code } = await login();
      const none = await callback({ code, state });
      expectFailedPage(none);
      expectLoginCookieCleared(none);
      const unknown = await callback({ code, state }, [`auth0_login=${'A'.repeat(43)}`]);
      expectFailedPage(unknown);
      expect(tokenCalls).toHaveLength(0);
      expect(sessionCount()).toBe(0);
    });

    it('refuses an Auth0 error or a missing code without calling the token endpoint', async () => {
      const a = await login();
      expectFailedPage(await callback({ error: 'access_denied', error_description: 'no', state: a.state }, [a.loginCookie]));
      const b = await login({ code: 'code-2' });
      expectFailedPage(await callback({ state: b.state }, [b.loginCookie]));
      expect(tokenCalls).toHaveLength(0);
      expect(sessionCount()).toBe(0);
    });

    it('refuses an ID token whose nonce does not match the stored one', async () => {
      const { state, loginCookie, code } = await login();
      codes.get(code).nonce = 'some-other-nonce';
      expectFailedPage(await callback({ code, state }, [loginCookie]));
      expect(sessionCount()).toBe(0);
    });
  });
});

describe('with an Auth0 setting missing', () => {
  for (const name of Object.keys(ENV)) {
    it(`shows the not-set-up page on both routes without ${name}, while the public board works`, async () => {
      const env = { ...ENV };
      delete env[name];
      app = makeApp(env);
      const pwCookie = await signUp(ada);
      setAdmin(db, ada.email, ADA_SUB);
      db.prepare('DELETE FROM sessions').run();

      for (const path of ['/auth/login', '/auth/callback?code=c&state=s']) {
        const res = await request(app).get(path).set('Cookie', `auth0_login=${'A'.repeat(43)}`);
        expect(res.status).toBe(503);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.text).toContain('Admin sign-in isn&#39;t set up yet. The site owner needs to add the Auth0 settings.');
        expect(res.text).toContain('<a href="/">Back to Ideas</a>');
        expect(res.headers.location).toBeUndefined();
        expect(cookieNamed(res, 'session')).toBeUndefined();
      }
      expect(transactions()).toHaveLength(0);
      expect(sessionCount()).toBe(0);
      expect(tokenCalls).toHaveLength(0);

      // The public board as before.
      const posted = await post('/api/ideas', { title: 'Dark mode', description: 'Please' });
      expect(posted.status).toBe(201);
      expect((await request(app).get('/api/ideas')).body.map((i) => i.title)).toEqual(['Dark mode']);
      const signin = await post('/api/signin', ada);
      expect(signin.status).toBe(200);
      const voter = pair(cookieNamed(signin, 'session'));
      const vote = await post(`/api/ideas/${posted.body.id}/vote`, {}, voter);
      expect(vote.body).toEqual({ votes: 1, voted: true });
      expect((await post('/api/signup', bob)).status).toBe(201);
      expect((await request(app).get('/privacy')).status).toBe(200);
      expect((await request(app).get('/changelog')).status).toBe(200);

      // Admin stays closed, even for the linked admin's password session.
      expect((await request(app).get('/admin').set('Cookie', voter)).status).toBe(403);
      expect((await request(app).get('/admin')).status).toBe(401);
      expect(pwCookie).not.toBe(voter);
    });
  }
});

describe('an Auth0 session after the settings are removed', () => {
  // Signs the linked admin in through the configured app, then returns the
  // session cookie and an idea id for the admin actions.
  async function adminSession() {
    await signUp(ada);
    setAdmin(db, ada.email, ADA_SUB);
    db.prepare('DELETE FROM sessions').run();
    const idea = await post('/api/ideas', { title: 'Dark mode', description: 'Please' });
    const { state, loginCookie, code } = await login();
    const res = await callback({ code, state }, [loginCookie]);
    expect(res.status).toBe(303);
    return { cookie: pair(cookieNamed(res, 'session')), ideaId: idea.body.id };
  }

  async function expectNoAdmin(cookie, ideaId) {
    expect((await request(app).get('/api/me').set('Cookie', cookie)).body).toEqual({ email: ada.email, admin: false });
    const page = await request(app).get('/admin').set('Cookie', cookie);
    expect(page.status).toBe(403);
    expect(page.text).not.toContain('<h1>Admin</h1>');
    expect((await request(app).get('/api/admin/history').set('Cookie', cookie)).status).toBe(403);
    expect((await post(`/api/admin/ideas/${ideaId}/status`, { status: 'planned', note: '' }, cookie)).status).toBe(403);
    const other = await post('/api/ideas', { title: 'Other', description: 'x' });
    expect((await post(`/api/admin/ideas/${other.body.id}/merge`, { into: ideaId }, cookie)).status).toBe(403);
    expect(db.prepare("SELECT status FROM ideas WHERE id = ?").get(ideaId).status).toBe('under_review');
    expect(db.prepare('SELECT merged_into FROM ideas WHERE id = ?').get(other.body.id).merged_into).toBeNull();
    // Still signed in as a voter.
    expect((await post(`/api/ideas/${ideaId}/vote`, {}, cookie)).body).toEqual({ votes: 1, voted: true });
  }

  for (const name of Object.keys(ENV)) {
    it(`loses admin rights without ${name}`, async () => {
      const { cookie, ideaId } = await adminSession();
      const env = { ...ENV };
      delete env[name];
      app = makeApp(env);
      await expectNoAdmin(cookie, ideaId);
    });
  }

  it('loses admin rights with no Auth0 settings at all, or an unusable one', async () => {
    const { cookie, ideaId } = await adminSession();
    app = makeApp({});
    await expectNoAdmin(cookie, ideaId);
    app = makeApp({ ...ENV, AUTH0_DOMAIN: '   ' });
    await expectNoAdmin(cookie, ideaId);
    app = makeApp({ ...ENV, AUTH0_CALLBACK_URL: 'not a url' });
    expect((await request(app).get('/api/me').set('Cookie', cookie)).body.admin).toBe(false);
  });

  it('gets admin rights back once the settings return', async () => {
    const { cookie, ideaId } = await adminSession();
    app = makeApp({});
    expect((await request(app).get('/api/me').set('Cookie', cookie)).body.admin).toBe(false);
    app = makeApp(ENV);
    expect((await request(app).get('/api/me').set('Cookie', cookie)).body).toEqual({ email: ada.email, admin: true });
    expect((await request(app).get('/admin').set('Cookie', cookie)).status).toBe(200);
    expect((await post(`/api/admin/ideas/${ideaId}/status`, { status: 'planned', note: '' }, cookie)).status).toBe(200);
  });
});

describe('password sessions', () => {
  it('a password session from before stays voter-only after an Auth0 sign-in elsewhere', async () => {
    const pwCookie = await signUp(ada);
    setAdmin(db, ada.email, ADA_SUB);
    const { state, loginCookie, code } = await login();
    // Another browser: no session cookie sent, so the password session survives.
    expect((await callback({ code, state }, [loginCookie])).status).toBe(303);
    expect((await request(app).get('/api/me').set('Cookie', pwCookie)).body).toEqual({ email: ada.email, admin: false });
    expect((await request(app).get('/admin').set('Cookie', pwCookie)).status).toBe(403);
  });
});

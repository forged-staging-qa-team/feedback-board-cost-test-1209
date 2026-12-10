import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
    expect(res.body).toEqual({ email: 'ada@example.com', admin: false });
    expect(cookieOf(res)).toMatch(/^session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+/);
    const me = await request(app).get('/api/me').set('Cookie', pair(res));
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ email: 'ada@example.com', admin: false });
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

describe('POST /api/signup email characters', () => {
  const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;

  it.each([
    ['a lone surrogate', 'a\ud800@example.com'],
    ['a lone low surrogate at the end', 'a@example.com\udc00'],
    ['a NUL control character', 'a\u0000x@example.com'],
    ['a tab inside', 'a\tx@example.com'],
    ['a leading tab', '\ta@example.com'],
    ['a trailing newline', 'a@example.com\n'],
  ])('refuses an email with %s: 400, errors.email, no user, no cookie', async (_name, email) => {
    const res = await post('/api/signup', { email, password: creds.password });
    expect(res.status).toBe(400);
    expect(res.body.errors.email).toBe('Enter an email like name@example.com.');
    expect(cookieOf(res)).toBeUndefined();
    expect(userCount()).toBe(0);
  });

  it.each(['person@example.com', 'zoë@example.com', 'a😀@example.com'])('signs up %s with 201 and stores, reports and signs in with the same email', async (email) => {
    const res = await post('/api/signup', { email, password: creds.password });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ email, admin: false });
    expect(userCount()).toBe(1);
    expect(db.prepare('SELECT email FROM users').get().email).toBe(email);
    const me = await request(app).get('/api/me').set('Cookie', pair(res));
    expect(me.body).toEqual({ email, admin: false });
    const signin = await post('/api/signin', { email, password: creds.password });
    expect(signin.status).toBe(200);
    expect(signin.body).toEqual({ email, admin: false });
  });
});

describe('POST /api/signin', () => {
  beforeEach(() => post('/api/signup', creds));

  it('signs in with the right password, in any email letter case', async () => {
    const res = await post('/api/signin', { email: 'ADA@example.com', password: creds.password });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ email: 'ada@example.com', admin: false });
    const me = await request(app).get('/api/me').set('Cookie', pair(res));
    expect(me.body).toEqual({ email: 'ada@example.com', admin: false });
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
    expect(me.body).toEqual({ email: null, admin: false });
  });

  it('returns 204 when already signed out', async () => {
    const out = await post('/api/signout', {});
    expect(out.status).toBe(204);
  });

  it('GET /api/me is { email: null } with no cookie, and not cached', async () => {
    const me = await request(app).get('/api/me');
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ email: null, admin: false });
    expect(me.headers['cache-control']).toBe('no-store');
  });

  it('ignores a made-up cookie', async () => {
    const me = await request(app).get('/api/me').set('Cookie', `session=${'a'.repeat(43)}`);
    expect(me.body).toEqual({ email: null, admin: false });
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

  it('returns 403 when the Origin or Referer has another scheme on the same host', async () => {
    const users = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    for (const url of routes) {
      for (const origin of ['https://board.example', 'https://board.example:80', 'ws://board.example', 'ftp://board.example']) {
        const res = await request(app).post(url).set('Host', 'board.example').set('Origin', origin).send(creds);
        expect(res.status, `${url} ${origin}`).toBe(403);
        expect(res.headers['content-type']).toMatch(/json/);
        expect(res.headers['set-cookie']).toBeUndefined();
      }
      const referer = await request(app).post(url).set('Host', 'board.example').set('Referer', 'https://board.example/').send(creds);
      expect(referer.status).toBe(403);
    }
    expect(users()).toBe(0);
    // The matching scheme, host and port still work.
    const ok = await request(app).post('/api/signup').set('Host', 'board.example').set('Origin', 'http://board.example').send(creds);
    expect(ok.status).toBe(201);
    const port = await request(app).post('/api/signin').set('Host', 'board.example:3000').set('Referer', 'http://board.example:3000/').send(creds);
    expect(port.status).toBe(200);
  });

  describe('behind a proxy that handles https', () => {
    afterEach(() => vi.unstubAllEnvs());
    const viaProxy = (origin, proto) =>
      request(app).post('/api/signup').set('Host', 'board.example').set('Origin', origin).set('X-Forwarded-Proto', proto).send(creds);

    it('ignores X-Forwarded-Proto unless TRUST_PROXY=true', async () => {
      vi.stubEnv('TRUST_PROXY', '');
      expect((await viaProxy('https://board.example', 'https')).status).toBe(403);
      expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(0);
    });

    it('with TRUST_PROXY=true, compares the Origin with the forwarded scheme', async () => {
      vi.stubEnv('TRUST_PROXY', 'true');
      expect((await viaProxy('http://board.example', 'https')).status).toBe(403);
      expect((await viaProxy('https://board.example', 'http')).status).toBe(403);
      expect((await viaProxy('https://board.example', 'https, http')).status).toBe(201);
    });
  });

  it('returns 403 from another origin before reading the body: malformed JSON, bad charset or bad encoding', async () => {
    const cross = (url, type) => request(app).post(url).set('Host', '127.0.0.1').set('Origin', 'http://evil.example').set('Content-Type', type);
    for (const url of routes) {
      const cases = [
        ['malformed JSON', cross(url, 'application/json').send('{invalid')],
        ['latin1 charset', cross(url, 'application/json; charset=latin1').send('{}')],
        ['unknown encoding', cross(url, 'application/json').set('Content-Encoding', 'br').send('{}')],
        ['broken gzip', cross(url, 'application/json').set('Content-Encoding', 'gzip').send('not gzip')],
        ['not JSON', cross(url, 'text/plain').send('hello')],
        ['valid JSON', cross(url, 'application/json').send(JSON.stringify(creds))],
      ];
      for (const [name, req] of cases) {
        const res = await req;
        expect(res.status, `${url} ${name}`).toBe(403);
        expect(res.body).toEqual({ error: 'This request must come from this site.' });
      }
      // Measuring still comes first: an oversized cross-origin body is 413.
      const big = await cross(url, 'application/json; charset=latin1').send('x'.repeat(11 * 1024));
      expect(big.status).toBe(413);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(0);
  });

  it('returns 415 for a same-origin non-JSON body before trying to decode it', async () => {
    for (const url of routes) {
      const res = await own(request(app).post(url)).set('Content-Type', 'text/plain; charset=latin1').set('Content-Encoding', 'br').send('{nope');
      expect(res.status).toBe(415);
      expect(res.headers['content-type']).toMatch(/json/);
    }
  });

  it('still decodes same-origin JSON: bad charset is 415, gzip and a BOM work', async () => {
    const charset = await own(request(app).post('/api/signup')).set('Content-Type', 'application/json; charset=latin1').send(JSON.stringify(creds));
    expect(charset.status).toBe(415);
    const gz = await own(request(app).post('/api/signup')).set('Content-Type', 'application/json').set('Content-Encoding', 'gzip').serialize((b) => b).send(gzipSync(JSON.stringify(creds)));
    expect(gz.status).toBe(201);
    const bom = await own(request(app).post('/api/signin')).set('Content-Type', 'application/json; charset=utf-8').send('\ufeff' + JSON.stringify(creds));
    expect(bom.status).toBe(200);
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

describe('sign-up and sign-in attempt limit', () => {
  const WAIT = { error: 'Too many attempts. Please wait a few minutes and try again.' };
  // Supertest always connects from 127.0.0.1, so the client address is set
  // per request through a test-only header, without enabling trust proxy.
  const from = (target) => (req, res) => {
    Object.defineProperty(req, 'ip', { value: req.headers['x-test-ip'] ?? '127.0.0.1', configurable: true });
    target(req, res);
  };
  const postFrom = (target, ip, url, body = creds) =>
    own(request(from(target)).post(url)).set('X-Test-IP', ip).send(body);

  it('handles the first 20 signup or signin attempts from one address, then returns 429 with Retry-After', async () => {
    // A fixed clock moved by the test: the requests here may take any real
    // time (slow under CPU load), as if each took one second.
    let t = 0;
    const app = createApp({ db, attemptLimit: { now: () => t } });
    const statuses = [];
    for (let i = 0; i < 20; i++) {
      const res = await postFrom(app, '203.0.113.7', i % 2 ? '/api/signin' : '/api/signup', { email: `u${i}@example.com`, password: 'correct horse' });
      statuses.push(res.status);
      t += 1000;
    }
    // Sign-ups succeed; sign-ins of the other half's emails get 401, all handled normally.
    expect(statuses).toEqual(Array.from({ length: 20 }, (_, i) => (i % 2 ? 401 : 201)));
    // The oldest attempt was at t = 0, so Retry-After is the whole seconds
    // until t = 15 min, rounded up, at each moment the 429 is given.
    for (const [at, url, wait] of [
      [20_000, '/api/signin', 880],
      [20_500, '/api/signup', 880],
      [21_000, '/api/signin', 879],
      [15 * 60 * 1000 - 1, '/api/signup', 1],
    ]) {
      t = at;
      const res = await postFrom(app, '203.0.113.7', url, { email: 'new@example.com', password: 'correct horse' });
      expect(res.status).toBe(429);
      expect(res.body).toEqual(WAIT);
      expect(res.headers['retry-after']).toBe(String(wait));
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'new@example.com'").get().n).toBe(0);
    // Another address is not affected.
    expect((await postFrom(app, '198.51.100.1', '/api/signup', creds)).status).toBe(201);
    // Once the oldest attempt is 15 minutes old, one more is handled normally.
    t = 15 * 60 * 1000;
    const wrong = { email: creds.email, password: 'wrong password' };
    expect((await postFrom(app, '203.0.113.7', '/api/signin', wrong)).status).toBe(401);
    expect((await postFrom(app, '203.0.113.7', '/api/signin', wrong)).status).toBe(429);
  });

  it('gives Retry-After as the whole seconds until the oldest attempt is 15 minutes old, with a fake clock', async () => {
    let t = 0;
    const limited = createApp({ db, attemptLimit: { now: () => t } });
    await postFrom(limited, '203.0.113.7', '/api/signin');
    t = 90_500;
    for (let i = 0; i < 19; i++) await postFrom(limited, '203.0.113.7', '/api/signin');
    t = 100_000;
    const res = await postFrom(limited, '203.0.113.7', '/api/signin');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe(String(15 * 60 - 100));
    t = 15 * 60 * 1000;
    expect((await postFrom(limited, '203.0.113.7', '/api/signin')).status).toBe(401);
    expect((await postFrom(limited, '203.0.113.7', '/api/signin')).status).toBe(429);
  });

  it('counts IPv6 addresses by /64 and IPv4-mapped addresses as IPv4', async () => {
    for (let i = 0; i < 20; i++) await postFrom(app, `2001:db8:1:2::${(i + 1).toString(16)}`, '/api/signin');
    expect((await postFrom(app, '2001:db8:1:2:ffff::99', '/api/signin')).status).toBe(429);
    expect((await postFrom(app, '2001:db8:1:3::1', '/api/signin')).status).toBe(401);

    for (let i = 0; i < 10; i++) await postFrom(app, '192.0.2.5', '/api/signin');
    for (let i = 0; i < 10; i++) await postFrom(app, '::ffff:192.0.2.5', '/api/signin');
    expect((await postFrom(app, '192.0.2.5', '/api/signin')).status).toBe(429);
  });

  it('does not enable trust proxy: X-Forwarded-For does not change the address', async () => {
    expect(app.get('trust proxy')).toBe(false);
    for (let i = 0; i < 20; i++) {
      await own(request(app).post('/api/signin')).set('X-Forwarded-For', `10.0.0.${i}`).send(creds);
    }
    const res = await own(request(app).post('/api/signin')).set('X-Forwarded-For', '10.0.1.1').send(creds);
    expect(res.status).toBe(429);
  });

  it('with a full table of active addresses, a new address is handled normally and tracked counts are unchanged', async () => {
    const warn = vi.fn();
    const capped = createApp({ db, attemptLimit: { maxAddresses: 2, warn } });
    for (let i = 0; i < 15; i++) await postFrom(capped, '192.0.2.1', '/api/signin');
    for (let i = 0; i < 5; i++) await postFrom(capped, '192.0.2.2', '/api/signin');
    for (let i = 0; i < 25; i++) {
      expect((await postFrom(capped, '192.0.2.3', '/api/signin')).status).toBe(401);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    // 192.0.2.1 still has 15 counted: 5 more go through, the 21st is refused.
    for (let i = 0; i < 5; i++) expect((await postFrom(capped, '192.0.2.1', '/api/signin')).status).toBe(401);
    expect((await postFrom(capped, '192.0.2.1', '/api/signin')).status).toBe(429);
    // 192.0.2.2 still has 5 counted: 15 more go through.
    for (let i = 0; i < 15; i++) expect((await postFrom(capped, '192.0.2.2', '/api/signin')).status).toBe(401);
    expect((await postFrom(capped, '192.0.2.2', '/api/signin')).status).toBe(429);
  });

  it('counts malformed, non-JSON and oversized requests, and refuses them with 429 once over the limit', async () => {
    const ip = '203.0.113.9';
    const raw = (url) => own(request(from(app)).post(url)).set('X-Test-IP', ip);
    const big = JSON.stringify({ email: creds.email, password: 'x'.repeat(11 * 1024) });
    const kinds = [
      ['malformed', (url) => raw(url).set('Content-Type', 'application/json').send('{nope'), 400],
      ['not JSON', (url) => raw(url).type('form').send('email=a@b.co'), 415],
      ['bad charset', (url) => raw(url).set('Content-Type', 'application/json; charset=latin1').send('{}'), 415],
      ['oversized', (url) => raw(url).set('Content-Type', 'application/json').send(big), 413],
      ['oversized gzip', (url) => raw(url).set('Content-Type', 'application/json').set('Content-Encoding', 'gzip').serialize((b) => b).send(gzipSync(big)), 413],
    ];
    // Under the limit these behave as before, and each one counts: 4 rounds of 5 = 20.
    for (let round = 0; round < 4; round++) {
      for (const [name, send, status] of kinds) {
        const res = await send(round % 2 ? '/api/signin' : '/api/signup');
        expect(res.status, `${name} round ${round}`).toBe(status);
      }
    }
    for (const url of ['/api/signup', '/api/signin']) {
      for (const [name, send] of kinds) {
        const res = await send(url);
        expect(res.status, `${url} ${name}`).toBe(429);
        expect(res.body).toEqual(WAIT);
        expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      }
      expect((await postFrom(app, ip, url)).status).toBe(429);
    }
  });

  it('does not count cross-origin requests, which get 403 as before', async () => {
    const ip = '203.0.113.10';
    for (let i = 0; i < 30; i++) {
      const res = await request(from(app)).post('/api/signin').set('X-Test-IP', ip).set('Host', '127.0.0.1').set('Origin', 'http://evil.example').send(creds);
      expect(res.status).toBe(403);
    }
    expect((await postFrom(app, ip, '/api/signup')).status).toBe(201);
  });

  it('never limits sign-out, me or posting ideas', async () => {
    const ip = '203.0.113.11';
    for (let i = 0; i < 21; i++) await postFrom(app, ip, '/api/signin');
    expect((await postFrom(app, ip, '/api/signin')).status).toBe(429);
    for (let i = 0; i < 25; i++) {
      expect((await postFrom(app, ip, '/api/signout', {})).status).toBe(204);
      expect((await request(from(app)).get('/api/me').set('X-Test-IP', ip)).status).toBe(200);
      const idea = await request(from(app)).post('/api/ideas').set('X-Test-IP', ip).send({ title: 'Dark mode', description: 'Please.' });
      expect(idea.status).toBe(201);
    }
  });

  it('keeps separate counts for two apps', async () => {
    const other = createApp({ db });
    for (let i = 0; i < 20; i++) await postFrom(app, '203.0.113.12', '/api/signin');
    expect((await postFrom(app, '203.0.113.12', '/api/signin')).status).toBe(429);
    expect((await postFrom(other, '203.0.113.12', '/api/signin')).status).toBe(401);
  });

  it('registers no process exit or signal handler and keeps its state in memory only', async () => {
    const events = ['exit', 'beforeExit', 'SIGTERM', 'SIGINT', 'SIGHUP'];
    const listeners = () => events.map((e) => process.listenerCount(e));
    const before = listeners();
    const fresh = createApp({ db: openDatabase(':memory:') });
    for (let i = 0; i < 22; i++) await postFrom(fresh, '203.0.113.13', '/api/signin');
    expect(listeners()).toEqual(before);
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/attempt-limit.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/node:fs|node:sqlite|node:os|process\.on|process\.once/);
  });
});

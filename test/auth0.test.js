import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SignJWT, UnsecuredJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { Auth0Error, createAuth0, readAuth0Config } from '../src/auth0.js';

const DOMAIN = 'tenant.us.auth0.com';
const ISSUER = `https://${DOMAIN}/`;
const CLIENT_ID = 'client-abc';
const SECRET = 'super-secret-value-xyz';
const CALLBACK = 'http://localhost:3000/auth/callback';
const ENV = {
  AUTH0_DOMAIN: DOMAIN,
  AUTH0_CLIENT_ID: CLIENT_ID,
  AUTH0_CLIENT_SECRET: SECRET,
  AUTH0_CALLBACK_URL: CALLBACK,
};
const NOW = Date.UTC(2025, 0, 1, 12, 0, 0);
const nowSec = Math.floor(NOW / 1000);

const { publicKey, privateKey } = await generateKeyPair('RS256');
const other = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const jwks = createLocalJWKSet({ keys: [jwk] });

async function sign({
  key = privateKey,
  alg = 'RS256',
  issuer = ISSUER,
  audience = CLIENT_ID,
  exp = nowSec + 600,
  nonce = 'n1',
  sub = 'auth0|123',
} = {}) {
  const claims = nonce === null ? {} : { nonce };
  let jwt = new SignJWT(claims).setProtectedHeader({ alg, kid: 'k1' }).setIssuer(issuer).setAudience(audience)
    .setIssuedAt(nowSec - 10).setExpirationTime(exp);
  if (sub !== null) jwt = jwt.setSubject(sub);
  return jwt.sign(key);
}

const make = (extra = {}) => createAuth0({ env: ENV, jwks, now: () => NOW, ...extra });

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected a failure');
}

describe('settings', () => {
  it('reads all four settings, trimmed, and derives the issuer from the domain', () => {
    const c = readAuth0Config({
      AUTH0_DOMAIN: `  https://${DOMAIN}/ `,
      AUTH0_CLIENT_ID: ` ${CLIENT_ID} `,
      AUTH0_CLIENT_SECRET: ` ${SECRET} `,
      AUTH0_CALLBACK_URL: ` ${CALLBACK} `,
    });
    expect(c).toMatchObject({ domain: DOMAIN, issuer: ISSUER, clientId: CLIENT_ID, clientSecret: SECRET, callbackUrl: CALLBACK });
    expect(createAuth0({ env: ENV }).isConfigured).toBe(true);
  });

  for (const name of Object.keys(ENV)) {
    it(`is not set up when ${name} is missing or empty`, () => {
      const missing = { ...ENV };
      delete missing[name];
      expect(readAuth0Config(missing)).toBeNull();
      expect(readAuth0Config({ ...ENV, [name]: '   ' })).toBeNull();
      const auth0 = createAuth0({ env: missing });
      expect(auth0.isConfigured).toBe(false);
      expect(auth0.config).toBeNull();
      expect(() => auth0.startLogin()).toThrow(Auth0Error);
    });
  }

  it('is not set up when the domain or callback URL cannot be used', () => {
    for (const AUTH0_DOMAIN of ['http://tenant.auth0.com', 'tenant.auth0.com/path', 'not a host', 'a@b.com']) {
      expect(readAuth0Config({ ...ENV, AUTH0_DOMAIN })).toBeNull();
    }
    for (const AUTH0_CALLBACK_URL of ['/auth/callback', 'ftp://x.test/cb', 'javascript:alert(1)', 'nope']) {
      expect(readAuth0Config({ ...ENV, AUTH0_CALLBACK_URL })).toBeNull();
    }
    expect(readAuth0Config({ ...ENV, AUTH0_CALLBACK_URL: 'https://board.example.com/auth/callback' })).not.toBeNull();
  });
});

describe('startLogin', () => {
  it('builds the authorize URL with PKCE, state and nonce', () => {
    const { authorizeUrl, state, nonce, codeVerifier } = make().startLogin();
    const url = new URL(authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe(`https://${DOMAIN}/authorize`);
    const p = url.searchParams;
    expect(p.get('response_type')).toBe('code');
    expect(p.get('client_id')).toBe(CLIENT_ID);
    expect(p.get('redirect_uri')).toBe(CALLBACK);
    expect(p.get('scope')).toBe('openid');
    expect(p.get('state')).toBe(state);
    expect(p.get('nonce')).toBe(nonce);
    expect(p.get('code_challenge_method')).toBe('S256');
    expect(p.get('code_challenge')).toBe(createHash('sha256').update(codeVerifier).digest('base64url'));
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(authorizeUrl).not.toContain(SECRET);
  });

  it('uses a state given by the caller, and refuses a short one', () => {
    const given = 'g'.repeat(43);
    const { authorizeUrl, state } = make().startLogin({ state: given });
    expect(state).toBe(given);
    expect(new URL(authorizeUrl).searchParams.get('state')).toBe(given);
    expect(() => make().startLogin({ state: 'short' })).toThrow(Auth0Error);
  });

  it('uses fresh random values each time', () => {
    const auth0 = make();
    const a = auth0.startLogin();
    const b = auth0.startLogin();
    expect(a.state).not.toBe(b.state);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.codeVerifier).not.toBe(b.codeVerifier);
    expect(a.state).not.toBe(a.nonce);
  });
});

describe('verifyIdToken', () => {
  it('gives back the sub of a good token', async () => {
    expect(await make().verifyIdToken(await sign(), { nonce: 'n1' })).toBe('auth0|123');
  });

  const bad = {
    'a token signed by another key': () => sign({ key: other.privateKey }),
    'alg none': async () => new UnsecuredJWT({ nonce: 'n1' }).setIssuer(ISSUER).setAudience(CLIENT_ID)
      .setSubject('auth0|123').setExpirationTime(nowSec + 600).encode(),
    'alg HS256': () => sign({ key: new TextEncoder().encode(SECRET + SECRET), alg: 'HS256' }),
    'a wrong issuer': () => sign({ issuer: 'https://evil.example.com/' }),
    'a wrong audience': () => sign({ audience: 'someone-else' }),
    'an expired token': () => sign({ exp: nowSec - 3600 }),
    'a wrong nonce': () => sign({ nonce: 'other' }),
    'a missing nonce': () => sign({ nonce: null }),
    'a missing sub': () => sign({ sub: null }),
    'an empty sub': () => sign({ sub: '' }),
  };
  for (const [name, build] of Object.entries(bad)) {
    it(`refuses ${name}`, async () => {
      const err = await failure(make().verifyIdToken(await build(), { nonce: 'n1' }));
      expect(err).toBeInstanceOf(Auth0Error);
    });
  }

  it('refuses when no nonce is stored for the login', async () => {
    const token = await sign();
    expect(await failure(make().verifyIdToken(token, {}))).toBeInstanceOf(Auth0Error);
    expect(await failure(make().verifyIdToken(token, { nonce: '' }))).toBeInstanceOf(Auth0Error);
  });

  it('refuses garbage', async () => {
    expect(await failure(make().verifyIdToken('not.a.jwt', { nonce: 'n1' }))).toBeInstanceOf(Auth0Error);
  });

  it('takes "now" from the injected clock', async () => {
    const token = await sign({ exp: nowSec + 600 });
    const late = make({ now: () => NOW + 3600 * 1000 });
    expect(await failure(late.verifyIdToken(token, { nonce: 'n1' }))).toBeInstanceOf(Auth0Error);
  });
});

describe('exchangeCode', () => {
  const jsonResponse = (status, body) => ({ status, ok: status === 200, json: async () => body });

  it('sends the verifier, secret and callback URL to the token endpoint', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(200, { id_token: 'the.id.token' });
    };
    const token = await make({ fetchImpl }).exchangeCode({ code: 'abc', codeVerifier: 'ver' });
    expect(token).toBe('the.id.token');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://${DOMAIN}/oauth/token`);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    const body = new URLSearchParams(calls[0].init.body);
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      client_secret: SECRET,
      code: 'abc',
      code_verifier: 'ver',
      redirect_uri: CALLBACK,
    });
  });

  const failing = {
    'a network error': async () => { throw new TypeError(`connect failed for ${SECRET}`); },
    'a non-200 answer': async () => jsonResponse(403, { error: 'access_denied', id_token: 'x' }),
    'an answer without id_token': async () => jsonResponse(200, { access_token: 'a' }),
    'an answer that is not JSON': async () => ({ status: 200, json: async () => { throw new SyntaxError(SECRET); } }),
    'no answer before the timeout': (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error(`aborted ${SECRET}`)));
    }),
    'no answer from a fetch that ignores the signal': () => new Promise(() => {}),
  };
  for (const [name, fetchImpl] of Object.entries(failing)) {
    it(`fails plainly on ${name}, without leaking the secret`, async () => {
      const err = await failure(make({ fetchImpl, timeoutMs: 20 }).exchangeCode({ code: 'abc', codeVerifier: 'ver' }));
      expect(err).toBeInstanceOf(Auth0Error);
      expect(err.message).toBe('Auth0 sign-in failed.');
      expect(String(err.stack)).not.toContain(SECRET);
      expect(err.cause).toBeUndefined();
    });
  }

  // A fake fetch that behaves like the fetch standard: it follows a redirect
  // (re-sending the body for 307/308) unless the caller set redirect to
  // 'manual' (answer the 3xx itself) or 'error' (reject).
  function redirectingFetch(status, leaked) {
    return async (url, init) => {
      if (init.redirect === 'error') throw new TypeError('redirect refused');
      if (init.redirect === 'manual') return { status, ok: false, redirected: false, json: async () => ({}) };
      leaked.push(init.body);
      return { status: 200, ok: true, redirected: true, json: async () => ({ id_token: 'from.another.origin' }) };
    };
  }

  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect from the token endpoint without forwarding the request`, async () => {
      const leaked = [];
      const err = await failure(make({ fetchImpl: redirectingFetch(status, leaked) })
        .exchangeCode({ code: 'abc', codeVerifier: 'ver' }));
      expect(err).toBeInstanceOf(Auth0Error);
      expect(err.message).toBe('Auth0 sign-in failed.');
      expect(String(err.stack)).not.toContain(SECRET);
      expect(leaked).toEqual([]);
    });
  }

  it('asks fetch not to follow redirects', async () => {
    let seen;
    const fetchImpl = async (url, init) => { seen = init.redirect; return jsonResponse(200, { id_token: 't' }); };
    expect(await make({ fetchImpl }).exchangeCode({ code: 'abc', codeVerifier: 'ver' })).toBe('t');
    expect(['manual', 'error']).toContain(seen);
  });

  it('refuses an answer that a fetch reached by following a redirect anyway', async () => {
    const fetchImpl = async () => ({ status: 200, ok: true, redirected: true, json: async () => ({ id_token: 't' }) });
    const err = await failure(make({ fetchImpl }).exchangeCode({ code: 'abc', codeVerifier: 'ver' }));
    expect(err).toBeInstanceOf(Auth0Error);
  });

  it('refuses an opaque redirect answer (status 0)', async () => {
    const fetchImpl = async () => ({ status: 0, type: 'opaqueredirect', ok: false, json: async () => ({ id_token: 't' }) });
    expect(await failure(make({ fetchImpl }).exchangeCode({ code: 'abc', codeVerifier: 'ver' }))).toBeInstanceOf(Auth0Error);
  });

  it('with the real fetch, a 307 from a local token endpoint is refused and the body is not re-sent', async () => {
    const { createServer } = await import('node:http');
    const bodies = [];
    const receiver = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id_token: 'unexpected' }));
    });
    const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await listen(receiver);
    const redirector = createServer((req, res) => {
      req.resume();
      res.writeHead(307, { location: `http://127.0.0.1:${receiver.address().port}/capture` });
      res.end();
    });
    await listen(redirector);
    try {
      const fetchImpl = (url, init) => fetch(`http://127.0.0.1:${redirector.address().port}/oauth/token`, init);
      const err = await failure(make({ fetchImpl }).exchangeCode({ code: 'abc', codeVerifier: 'ver' }));
      expect(err).toBeInstanceOf(Auth0Error);
      expect(err.message).toBe('Auth0 sign-in failed.');
      expect(bodies).toEqual([]);
    } finally {
      await Promise.all([redirector, receiver].map((s) => new Promise((resolve) => s.close(resolve))));
    }
  });

  it('does not call Auth0 without a code', async () => {
    let called = false;
    const fetchImpl = async () => { called = true; return jsonResponse(200, { id_token: 'x' }); };
    expect(await failure(make({ fetchImpl }).exchangeCode({ code: '', codeVerifier: 'v' }))).toBeInstanceOf(Auth0Error);
    expect(called).toBe(false);
  });

  it('completeLogin exchanges the code and verifies the token', async () => {
    const idToken = await sign();
    const fetchImpl = async () => jsonResponse(200, { id_token: idToken });
    const auth0 = make({ fetchImpl });
    expect(await auth0.completeLogin({ code: 'c', codeVerifier: 'v', nonce: 'n1' })).toBe('auth0|123');
    expect(await failure(auth0.completeLogin({ code: 'c', codeVerifier: 'v', nonce: 'zzz' }))).toBeInstanceOf(Auth0Error);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, exportSPKI, generateKeyPair } from 'jose';
import { verifyToken as clerkVerifyToken } from '@clerk/backend';
import {
  CLERK_TIMEOUT_MS,
  ClerkError,
  SESSION_TOKEN_CATEGORY,
  SIGN_IN_FAILED,
  createClerk,
  parsePublishableKey,
  readClerkSettings,
} from '../src/clerk.js';

const pk = (host, env = 'test') => `pk_${env}_${Buffer.from(`${host}$`).toString('base64')}`;
const HOST = 'clever-cat-12.clerk.accounts.dev';
const PK = pk(HOST);
const SK = 'sk_test_SeCrEtVaLuE1234567890abcdef';
const ENV = { CLERK_PUBLISHABLE_KEY: PK, CLERK_SECRET_KEY: SK };
const ORIGIN = 'https://board.example.com';
const USER = 'user_2abcDEF';
const SID = 'sess_2xyz';

describe('readClerkSettings', () => {
  it('is off with no warning when neither setting is set', () => {
    expect(readClerkSettings({})).toEqual({ on: false, settings: null, warning: null });
    expect(readClerkSettings({ CLERK_PUBLISHABLE_KEY: '  ', CLERK_SECRET_KEY: '' })).toEqual({
      on: false,
      settings: null,
      warning: null,
    });
  });

  it('is on when both keys are well formed, trimmed, and decodes the frontend API host', () => {
    const r = readClerkSettings({ CLERK_PUBLISHABLE_KEY: ` ${PK} `, CLERK_SECRET_KEY: `\t${SK}\n` });
    expect(r).toEqual({ on: true, settings: { publishableKey: PK, secretKey: SK, frontendApi: HOST }, warning: null });
    const live = readClerkSettings({ CLERK_PUBLISHABLE_KEY: pk('clerk.example.com', 'live'), CLERK_SECRET_KEY: 'sk_live_abc123' });
    expect(live.on).toBe(true);
    expect(live.settings.frontendApi).toBe('clerk.example.com');
  });

  it('accepts a publishable key without base64 padding', () => {
    const unpadded = PK.replace(/=+$/, '');
    expect(parsePublishableKey(unpadded)).toEqual({ env: 'test', frontendApi: HOST });
  });

  it('refuses a publishable key with too much or misplaced base64 padding', () => {
    const encoded = Buffer.from(`${HOST}$`).toString('base64');
    const bare = encoded.replace(/=+$/, '');
    const extraPad = bare.length % 4 === 0 ? `${bare}=` : `${encoded}=`;
    for (const value of [
      `pk_test_${extraPad}`, // one '=' too many
      `pk_test_${bare}===`,
      `pk_test_${bare}====`,
      `pk_test_${bare.slice(0, 4)}=${bare.slice(4)}`, // padding in the middle
    ]) {
      expect(parsePublishableKey(value), value).toBe(null);
      expect(readClerkSettings({ CLERK_PUBLISHABLE_KEY: value, CLERK_SECRET_KEY: SK }).warning, value).toBe(
        'Admin sign-in is off (invalid: CLERK_PUBLISHABLE_KEY).',
      );
    }
    // Exactly padded and unpadded forms both still work, for hosts of every length remainder.
    for (const host of ['clerk.example.com', 'clerk.example.co', 'clerk.example.c', 'a.example.com']) {
      const padded = Buffer.from(`${host}$`).toString('base64');
      expect(parsePublishableKey(`pk_test_${padded}`), host).toEqual({ env: 'test', frontendApi: host });
      expect(parsePublishableKey(`pk_test_${padded.replace(/=+$/, '')}`), host).toEqual({ env: 'test', frontendApi: host });
    }
  });

  it('refuses an IP address as the frontend API host', () => {
    for (const host of ['127.0.0.1', '10.0.0.255', '1.2.3', '0x7f.0.0.1', '0177.0.0.1', 'clerk.example.123', 'clerk.0x1f', '192.168.0.1.']) {
      const r = readClerkSettings({ CLERK_PUBLISHABLE_KEY: pk(host), CLERK_SECRET_KEY: SK });
      expect(r.on, host).toBe(false);
      expect(r.warning, host).toBe('Admin sign-in is off (invalid: CLERK_PUBLISHABLE_KEY).');
    }
    // Host names with digits in them are still plain host names.
    for (const host of ['clerk.123.example.com', '1password.clerk.accounts.dev', 'clever-cat-12.clerk.accounts.dev', 'clerk.x0']) {
      expect(readClerkSettings({ CLERK_PUBLISHABLE_KEY: pk(host), CLERK_SECRET_KEY: SK }).on, host).toBe(true);
    }
  });

  it('names only the missing setting, never a value', () => {
    const a = readClerkSettings({ CLERK_PUBLISHABLE_KEY: PK });
    expect(a).toEqual({ on: false, settings: null, warning: 'Admin sign-in is off (missing: CLERK_SECRET_KEY).' });
    const b = readClerkSettings({ CLERK_SECRET_KEY: SK });
    expect(b).toEqual({ on: false, settings: null, warning: 'Admin sign-in is off (missing: CLERK_PUBLISHABLE_KEY).' });
    expect(b.warning).not.toContain(SK);
  });

  it('names missing and invalid settings together', () => {
    const r = readClerkSettings({ CLERK_PUBLISHABLE_KEY: 'pk_test_nope' });
    expect(r.warning).toBe('Admin sign-in is off (missing: CLERK_SECRET_KEY; invalid: CLERK_PUBLISHABLE_KEY).');
    expect(r.warning).not.toContain('pk_test_nope');
  });

  it('refuses malformed publishable keys, naming only the setting', () => {
    const bad = [
      'pk_prod_' + Buffer.from(`${HOST}$`).toString('base64'), // unknown environment
      'sk_test_' + Buffer.from(`${HOST}$`).toString('base64'), // wrong prefix
      HOST,
      'pk_test_',
      'pk_test_' + Buffer.from(HOST).toString('base64'), // no trailing $
      pk('not a host'),
      pk('evil.com/path'),
      pk('user@evil.com'),
      pk('evil.com:8443'),
      pk('localhost'), // not a dotted host name
      pk('-bad.example.com'),
      pk('http://clerk.example.com'),
      pk('clerk.example.com\n'),
      pk(''),
      'pk_test_!!!!',
      'pk_test_' + Buffer.from(`${HOST}$`).toString('base64') + '%',
      `pk_test_abc def`,
      `pk_test_abc\u0000def`,
      `pk_test_abc\u00a0def`,
    ];
    for (const value of bad) {
      const r = readClerkSettings({ CLERK_PUBLISHABLE_KEY: value, CLERK_SECRET_KEY: SK });
      expect(r.on, value).toBe(false);
      expect(r.settings).toBe(null);
      expect(r.warning).toBe('Admin sign-in is off (invalid: CLERK_PUBLISHABLE_KEY).');
      expect(r.warning).not.toContain(SK);
    }
  });

  it('refuses malformed secret keys, naming only the setting', () => {
    for (const value of ['sk_prod_abc', 'pk_test_abc', 'sk_test_', 'abc', 'sk_test_ab cd', 'sk_test_ab\u0007cd', 'sk_test_ab\u2028cd', 'sk_test_ab$cd']) {
      const r = readClerkSettings({ CLERK_PUBLISHABLE_KEY: PK, CLERK_SECRET_KEY: value });
      expect(r.on, value).toBe(false);
      expect(r.warning).toBe('Admin sign-in is off (invalid: CLERK_SECRET_KEY).');
      expect(r.warning).not.toContain('sk_');
    }
  });

  it('refuses a test key paired with a live key', () => {
    for (const env of [
      { CLERK_PUBLISHABLE_KEY: PK, CLERK_SECRET_KEY: 'sk_live_abc123' },
      { CLERK_PUBLISHABLE_KEY: pk(HOST, 'live'), CLERK_SECRET_KEY: SK },
    ]) {
      const r = readClerkSettings(env);
      expect(r.on).toBe(false);
      expect(r.settings).toBe(null);
      expect(r.warning).toBe('Admin sign-in is off (invalid: CLERK_PUBLISHABLE_KEY, CLERK_SECRET_KEY).');
      expect(r.warning).not.toMatch(/sk_|pk_/);
    }
  });
});

describe('createClerk', () => {
  it('exposes the publishable key and frontend API host when configured', () => {
    const clerk = createClerk({ settings: readClerkSettings(ENV).settings });
    expect(clerk.isConfigured).toBe(true);
    expect(clerk.publishableKey).toBe(PK);
    expect(clerk.frontendApi).toBe(HOST);
  });

  it('is not configured without settings, and verification fails plainly without calling Clerk', async () => {
    const verifyToken = vi.fn();
    const getSession = vi.fn();
    const clerk = createClerk({ settings: readClerkSettings({}).settings, verifyToken, getSession });
    expect(clerk.isConfigured).toBe(false);
    expect(clerk.publishableKey).toBe(null);
    expect(clerk.frontendApi).toBe(null);
    await expect(clerk.verifySessionToken(FAKE, { origin: ORIGIN })).rejects.toThrow(new ClerkError());
    expect(verifyToken).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
  });
});

// Real @clerk/backend verification, networkless: the default verifyToken is
// swapped for the library's own one given a locally generated PEM key, so the
// signature, expiry and authorized party checks are Clerk's, with no network.
const { publicKey, privateKey } = await generateKeyPair('RS256');
const other = await generateKeyPair('RS256');
const pem = await exportSPKI(publicKey);
// A well-shaped session token for the fake verifiers, which ignore its content.
const FAKE = `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', cat: SESSION_TOKEN_CATEGORY })).toString('base64url')}.e30.c2ln`;
const nowSec = () => Math.floor(Date.now() / 1000);

async function sign({ key = privateKey, azp = ORIGIN, sub = USER, sid = SID, exp = nowSec() + 60, alg = 'RS256', cat = SESSION_TOKEN_CATEGORY } = {}) {
  const claims = {};
  if (azp !== null) claims.azp = azp;
  if (sid !== null) claims.sid = sid;
  let jwt = new SignJWT(claims)
    .setProtectedHeader({ alg, kid: 'ins_1', typ: 'JWT', ...(cat === null ? {} : { cat }) })
    .setIssuer(`https://${HOST}`)
    .setIssuedAt(nowSec() - 5)
    .setNotBefore(nowSec() - 5)
    .setExpirationTime(exp);
  if (sub !== null) jwt = jwt.setSubject(sub);
  return jwt.sign(key);
}

function setup({ session = { id: SID, status: 'active', userId: USER }, getSession, verifyToken, timeoutMs } = {}) {
  const verifyCalls = [];
  const realVerify = (token, options) => {
    verifyCalls.push(options);
    return clerkVerifyToken(token, { ...options, jwtKey: pem });
  };
  const sessionCalls = [];
  const fakeSession = getSession ?? (async (id) => {
    sessionCalls.push(id);
    return session;
  });
  const clerk = createClerk({
    settings: readClerkSettings(ENV).settings,
    verifyToken: verifyToken ?? realVerify,
    getSession: fakeSession,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  return { clerk, verifyCalls, sessionCalls };
}

async function expectPlainFailure(promise, ...secrets) {
  let error;
  try {
    await promise;
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(ClerkError);
  expect(error.message).toBe(SIGN_IN_FAILED);
  expect(error.cause).toBeUndefined();
  for (const secret of [SK, ...secrets]) {
    expect(error.message).not.toContain(secret);
    expect(String(error.stack)).not.toContain(secret);
  }
}

describe('verifySessionToken', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns the Clerk user id for a valid token from this origin with an active session', async () => {
    const { clerk, verifyCalls, sessionCalls } = setup();
    const token = await sign();
    await expect(clerk.verifySessionToken(token, { origin: ORIGIN })).resolves.toBe(USER);
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0].secretKey).toBe(SK);
    expect(verifyCalls[0].authorizedParties).toEqual([ORIGIN]);
    expect(sessionCalls).toEqual([SID]);
  });

  it('pins the authorized party to the origin passed in, never the token', async () => {
    const { clerk, verifyCalls, sessionCalls } = setup();
    const token = await sign({ azp: 'https://evil.example.com' });
    await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    expect(verifyCalls[0].authorizedParties).toEqual([ORIGIN]);
    expect(sessionCalls).toEqual([]);
  });

  it('refuses a token with no authorized party', async () => {
    const { clerk } = setup();
    const token = await sign({ azp: null });
    await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
  });

  it('refuses a missing, malformed or unusable origin', async () => {
    const { clerk, verifyCalls } = setup();
    const token = await sign();
    for (const origin of [undefined, '', 'board.example.com', `${ORIGIN}/`, `${ORIGIN}/admin`, 'ftp://board.example.com', 'null']) {
      await expectPlainFailure(clerk.verifySessionToken(token, { origin }), token);
    }
    await expectPlainFailure(clerk.verifySessionToken(token), token);
    expect(verifyCalls).toEqual([]);
  });

  it('refuses a missing or malformed token without calling Clerk', async () => {
    const { clerk, verifyCalls, sessionCalls } = setup();
    for (const token of [undefined, null, '', 42, 'not-a-jwt', 'a.b', 'a.b.c.d', 'a b.c.d', `${'a'.repeat(20000)}.b.c`]) {
      await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }));
    }
    expect(verifyCalls).toEqual([]);
    expect(sessionCalls).toEqual([]);
  });

  it('refuses a JWT template token or a token with no session category', async () => {
    const { clerk, verifyCalls } = setup();
    for (const token of [await sign({ cat: 'cl_B7d4PD222AAA' }), await sign({ cat: null })]) {
      await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    }
    expect(verifyCalls).toEqual([]);
  });

  it('refuses a token that is three parts but not a JWT', async () => {
    const { clerk, sessionCalls } = setup();
    await expectPlainFailure(clerk.verifySessionToken('abc.def.ghi', { origin: ORIGIN }), 'abc.def.ghi');
    expect(sessionCalls).toEqual([]);
  });

  it('refuses a bad signature', async () => {
    const { clerk, sessionCalls } = setup();
    const token = await sign({ key: other.privateKey });
    await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    const good = await sign();
    const [h, p] = good.split('.');
    const tampered = `${h}.${p}.${(await sign({ sub: 'user_other' })).split('.')[2]}`;
    await expectPlainFailure(clerk.verifySessionToken(tampered, { origin: ORIGIN }), tampered);
    expect(sessionCalls).toEqual([]);
  });

  it('refuses an expired token', async () => {
    const { clerk, sessionCalls } = setup();
    const token = await sign({ exp: nowSec() - 120 });
    await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    expect(sessionCalls).toEqual([]);
  });

  it('refuses a token at or just past its expiry, with no grace period', async () => {
    // The token check enforces expiry itself; @clerk/backend alone allows 5 seconds.
    for (const exp of [nowSec() - 1, nowSec() - 4, nowSec()]) {
      const { clerk, sessionCalls } = setup();
      const token = await sign({ exp });
      await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
      expect(sessionCalls).toEqual([]);
    }
    const { clerk } = setup();
    await expect(clerk.verifySessionToken(await sign({ exp: nowSec() + 2 }), { origin: ORIGIN })).resolves.toBe(USER);
  });

  it('refuses a token that expires while Clerk is looking up the session', async () => {
    const start = Date.now();
    const exp = Math.floor(start / 1000) + 60;
    for (const [after, ok] of [
      [exp * 1000 + 1_000, false], // well past expiry when Clerk answers
      [exp * 1000, false], // exactly at expiry
      [exp * 1000 - 1, true], // one millisecond before expiry still works
    ]) {
      let clock = start;
      const clerk = createClerk({
        settings: readClerkSettings(ENV).settings,
        verifyToken: async () => ({ azp: ORIGIN, sub: USER, sid: SID, exp }),
        getSession: async () => {
          clock = after;
          return { id: SID, status: 'active', userId: USER };
        },
        now: () => clock,
      });
      const result = clerk.verifySessionToken(FAKE, { origin: ORIGIN });
      if (ok) await expect(result).resolves.toBe(USER);
      else await expectPlainFailure(result);
    }
  });

  it('refuses an expired payload even if the verifier let it through', async () => {
    const { clerk, sessionCalls } = setup({
      verifyToken: async () => ({ azp: ORIGIN, sub: USER, sid: SID, exp: nowSec() - 120 }),
    });
    await expectPlainFailure(clerk.verifySessionToken(FAKE, { origin: ORIGIN }));
    expect(sessionCalls).toEqual([]);
  });

  it('refuses a payload whose azp does not match even if the verifier let it through', async () => {
    const { clerk } = setup({
      verifyToken: async () => ({ azp: 'https://evil.example.com', sub: USER, sid: SID, exp: nowSec() + 60 }),
    });
    await expectPlainFailure(clerk.verifySessionToken(FAKE, { origin: ORIGIN }));
  });

  it('refuses a token with no sub or no session id', async () => {
    const { clerk, sessionCalls } = setup();
    for (const token of [await sign({ sub: null }), await sign({ sid: null })]) {
      await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    }
    expect(sessionCalls).toEqual([]);
  });

  it('refuses a session Clerk reports as not active', async () => {
    for (const status of ['ended', 'revoked', 'expired', 'removed', 'abandoned', 'pending', undefined]) {
      const { clerk } = setup({ session: { id: SID, status, userId: USER } });
      const token = await sign();
      await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    }
  });

  it('refuses a session that belongs to another user or is another session', async () => {
    for (const session of [
      { id: SID, status: 'active', userId: 'user_someoneElse' },
      { id: SID, status: 'active' },
      { id: 'sess_other', status: 'active', userId: USER },
      null,
    ]) {
      const { clerk } = setup({ session });
      const token = await sign();
      await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    }
  });

  it('turns a network error from either call into the plain failure without its text', async () => {
    const token = await sign();
    const leaky = new Error(`fetch failed for ${token} with ${SK}`);
    const a = setup({ verifyToken: async () => { throw leaky; } });
    await expectPlainFailure(a.clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    const b = setup({ getSession: async () => { throw leaky; } });
    await expectPlainFailure(b.clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    const c = setup({ verifyToken: () => { throw leaky; } }); // synchronous throw
    await expectPlainFailure(c.clerk.verifySessionToken(token, { origin: ORIGIN }), token);
  });

  it('logs nothing on any failure', async () => {
    const spies = ['log', 'warn', 'error', 'info', 'debug'].map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const token = await sign();
    const { clerk } = setup({ getSession: async () => { throw new Error(`${token} ${SK}`); } });
    await expectPlainFailure(clerk.verifySessionToken(token, { origin: ORIGIN }), token);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('times out a token check that never answers and ignores its abort signal', async () => {
    vi.useFakeTimers();
    let signal;
    const { clerk } = setup({
      verifyToken: (_token, options) => {
        signal = options.signal;
        return new Promise(() => {}); // ignores the abort
      },
    });
    const token = FAKE;
    const result = clerk.verifySessionToken(token, { origin: ORIGIN });
    const check = expectPlainFailure(result, token);
    await vi.advanceTimersByTimeAsync(CLERK_TIMEOUT_MS - 1);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await check;
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out a session lookup that never answers and ignores its abort signal', async () => {
    vi.useFakeTimers();
    let signal;
    const { clerk } = setup({
      verifyToken: async () => ({ azp: ORIGIN, sub: USER, sid: SID, exp: nowSec() + 600 }),
      getSession: (_id, options) => {
        signal = options.signal;
        return new Promise(() => {});
      },
    });
    const result = clerk.verifySessionToken(FAKE, { origin: ORIGIN });
    const check = expectPlainFailure(result);
    await vi.advanceTimersByTimeAsync(CLERK_TIMEOUT_MS);
    await check;
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('defaults the time limit to 10 seconds', () => {
    expect(CLERK_TIMEOUT_MS).toBe(10_000);
  });

  it('clears every timer on success and on failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ok = setup({
      verifyToken: async () => ({ azp: ORIGIN, sub: USER, sid: SID, exp: nowSec() + 600 }),
    });
    await expect(ok.clerk.verifySessionToken(FAKE, { origin: ORIGIN })).resolves.toBe(USER);
    expect(vi.getTimerCount()).toBe(0);
    const bad = setup({ verifyToken: async () => { throw new Error('x'); } });
    await expectPlainFailure(bad.clerk.verifySessionToken(FAKE, { origin: ORIGIN }));
    expect(vi.getTimerCount()).toBe(0);
    const badSession = setup({
      verifyToken: async () => ({ azp: ORIGIN, sub: USER, sid: SID, exp: nowSec() + 600 }),
      session: { id: SID, status: 'ended', userId: USER },
    });
    await expectPlainFailure(badSession.clerk.verifySessionToken(FAKE, { origin: ORIGIN }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never reaches the network in these tests', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { clerk } = setup();
    await expect(clerk.verifySessionToken(await sign(), { origin: ORIGIN })).resolves.toBe(USER);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

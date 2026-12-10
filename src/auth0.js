import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { loadLocalEnv } from './env.js';

// Auth0 pieces for the admin sign-in (Authorization Code flow with PKCE).
// This module only reads settings, builds the login redirect, exchanges the
// code and verifies the ID token. It has no routes and writes nothing.
// Every failure is an Auth0Error with a fixed plain message: raw errors (which
// could carry request details) are never passed on, and the client secret is
// never put in any message or log line.

export const TOKEN_TIMEOUT_MS = 10_000;
export const CLOCK_TOLERANCE_SECONDS = 5;

export class Auth0Error extends Error {
  constructor(message) {
    super(message);
    this.name = 'Auth0Error';
  }
}

const clean = (value) => (typeof value === 'string' ? value.trim() : '');

// A bare host such as tenant.us.auth0.com (an https:// prefix is tolerated).
function parseDomain(value) {
  const text = value.replace(/^https:\/\//i, '').replace(/\/+$/, '');
  if (!text || /[\s/?#@\\]/.test(text)) return null;
  try {
    const url = new URL(`https://${text}`);
    if (url.host.toLowerCase() !== text.toLowerCase() || !url.hostname) return null;
    return url.host;
  } catch {
    return null;
  }
}

function parseCallbackUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

// Returns { domain, issuer, clientId, clientSecret, callbackUrl } or null when
// any setting is missing, empty or unusable ("not set up": admin stays closed).
export function readAuth0Config(env = process.env) {
  const domainText = clean(env.AUTH0_DOMAIN);
  const clientId = clean(env.AUTH0_CLIENT_ID);
  const clientSecret = clean(env.AUTH0_CLIENT_SECRET);
  const callbackText = clean(env.AUTH0_CALLBACK_URL);
  if (!domainText || !clientId || !clientSecret || !callbackText) return null;
  const domain = parseDomain(domainText);
  const callbackUrl = parseCallbackUrl(callbackText);
  if (!domain || !callbackUrl) return null;
  return { domain, issuer: `https://${domain}/`, clientId, clientSecret, callbackUrl };
}

const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

// Without `env`, the settings come from the process environment plus a local
// `.env` file in the working folder (the environment wins).
export function createAuth0({
  env = loadLocalEnv(),
  fetchImpl = globalThis.fetch,
  jwks,
  now = () => Date.now(),
  timeoutMs = TOKEN_TIMEOUT_MS,
} = {}) {
  const config = readAuth0Config(env);
  let keySet = jwks;

  function requireConfig() {
    if (!config) throw new Auth0Error('Auth0 is not set up.');
    return config;
  }

  function getKeySet() {
    if (!keySet) {
      keySet = createRemoteJWKSet(new URL(`${config.issuer}.well-known/jwks.json`), {
        timeoutDuration: timeoutMs,
      });
    }
    return keySet;
  }

  // Starts a login: the caller keeps { state, nonce, codeVerifier } for the
  // callback and sends the browser to authorizeUrl. A caller that derives the
  // state itself (so it need not store it) passes it in; otherwise it is random.
  function startLogin({ state: givenState } = {}) {
    const c = requireConfig();
    if (givenState !== undefined && (typeof givenState !== 'string' || givenState.length < 32)) {
      throw new Auth0Error('Auth0 sign-in failed.');
    }
    const state = givenState ?? randomToken();
    const nonce = randomToken();
    const codeVerifier = randomToken(48);
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const url = new URL(`https://${c.domain}/authorize`);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: c.clientId,
      redirect_uri: c.callbackUrl,
      scope: 'openid',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    }).toString();
    return { authorizeUrl: url.toString(), state, nonce, codeVerifier };
  }

  // Trades the code for an ID token string. Network error, timeout, non-200
  // answer or a body without id_token all become one plain failure.
  async function exchangeCode({ code, codeVerifier }) {
    const c = requireConfig();
    if (typeof code !== 'string' || !code || typeof codeVerifier !== 'string' || !codeVerifier) {
      throw new Auth0Error('Auth0 sign-in failed.');
    }
    const controller = new AbortController();
    let timer;
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    const call = (async () => {
      const response = await fetchImpl(`https://${c.domain}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: c.clientId,
          client_secret: c.clientSecret,
          code,
          code_verifier: codeVerifier,
          redirect_uri: c.callbackUrl,
        }).toString(),
        signal: controller.signal,
        // Never follow a redirect: a 307/308 would re-send the client secret
        // and code to wherever the Location header points.
        redirect: 'error',
      });
      if (!response || response.status !== 200 || response.redirected === true) throw new Error('status');
      const body = await response.json();
      if (!body || typeof body.id_token !== 'string' || !body.id_token) throw new Error('no id_token');
      return body.id_token;
    })();
    call.catch(() => {}); // a late failure after the timeout is already handled
    try {
      return await Promise.race([call, timedOut]);
    } catch {
      throw new Auth0Error('Auth0 sign-in failed.');
    } finally {
      clearTimeout(timer);
    }
  }

  // Verifies the ID token and returns its sub. The issuer comes from the
  // configured domain, never from the token.
  async function verifyIdToken(idToken, { nonce } = {}) {
    const c = requireConfig();
    try {
      if (typeof idToken !== 'string' || !idToken) throw new Error('token');
      if (typeof nonce !== 'string' || !nonce) throw new Error('nonce');
      const { payload } = await jwtVerify(idToken, getKeySet(), {
        algorithms: ['RS256'],
        issuer: c.issuer,
        audience: c.clientId,
        currentDate: new Date(now()),
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ['exp', 'sub'],
      });
      if (payload.nonce !== nonce) throw new Error('nonce');
      if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('sub');
      return payload.sub;
    } catch {
      throw new Auth0Error('Auth0 sign-in failed.');
    }
  }

  // Convenience for the callback route: code -> verified sub.
  async function completeLogin({ code, codeVerifier, nonce }) {
    const idToken = await exchangeCode({ code, codeVerifier });
    return verifyIdToken(idToken, { nonce });
  }

  return {
    config,
    isConfigured: Boolean(config),
    startLogin,
    exchangeCode,
    verifyIdToken,
    completeLogin,
  };
}

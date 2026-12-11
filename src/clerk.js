import { createClerkClient, verifyToken as clerkVerifyToken } from '@clerk/backend';

// Clerk pieces for the admin sign-in. This module only reads the settings and
// verifies a Clerk session token; it has no routes and writes nothing.
// Every failure is a ClerkError with one fixed plain message: raw errors (which
// can carry the token, request details or Clerk's own text) are never passed
// on, and neither the token nor the secret key is put in any message or log line.

export const CLERK_TIMEOUT_MS = 10_000;
export const SIGN_IN_FAILED = 'Admin sign-in failed.';

export class ClerkError extends Error {
  constructor() {
    super(SIGN_IN_FAILED);
    this.name = 'ClerkError';
  }
}

// One DNS label: letters, digits and inner hyphens, 1 to 63 characters.
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
// A plain host name with at least one dot: no port, path, user, scheme or IP literal tricks.
const HOST = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`, 'i');
// A last label that URL parsers read as a number (decimal, octal or 0x hex) makes the
// whole host an IPv4 address (127.0.0.1, 0x7f.0.0.1, 1.2.3), not a plain host name.
const NUMERIC_LABEL = /^(?:\d+|0x[0-9a-f]*)$/i;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const PUBLISHABLE = /^pk_(test|live)_(.+)$/;
const SECRET = /^sk_(test|live)_[A-Za-z0-9_-]+$/;
// Whitespace or control characters anywhere (C0, DEL, C1 and Unicode spaces).
const BAD_CHARS = /[\s\x00-\x1f\x7f-\x9f]/u;

// Clerk's publishable key is pk_<env>_ followed by base64 of "<frontend API host>$".
// Returns { env, frontendApi } or null.
export function parsePublishableKey(value) {
  if (typeof value !== 'string' || BAD_CHARS.test(value)) return null;
  const match = PUBLISHABLE.exec(value);
  if (!match) return null;
  const encoded = match[2];
  if (!BASE64.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  // Refuse anything that does not round-trip, so stray characters and extra or
  // short padding are not ignored: only the exact padded or the unpadded form passes.
  const canonical = bytes.toString('base64');
  if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) return null;
  const text = bytes.toString('latin1');
  if (!text.endsWith('$')) return null;
  const host = text.slice(0, -1);
  if (host.length > 253 || !HOST.test(host)) return null;
  if (NUMERIC_LABEL.test(host.slice(host.lastIndexOf('.') + 1))) return null;
  return { env: match[1], frontendApi: host.toLowerCase() };
}

// Returns { env } or null.
export function parseSecretKey(value) {
  if (typeof value !== 'string' || BAD_CHARS.test(value)) return null;
  const match = SECRET.exec(value);
  return match ? { env: match[1] } : null;
}

// Pure reader, like the email and weather settings. Returns
//   { on: true, settings: { publishableKey, secretKey, frontendApi }, warning: null }
// or { on: false, settings: null, warning } (warning is null when nothing is set).
// The warning names settings only, never a value. Clerk is never called here.
export function readClerkSettings(env = process.env) {
  const publishableKey = env.CLERK_PUBLISHABLE_KEY?.trim() || '';
  const secretKey = env.CLERK_SECRET_KEY?.trim() || '';
  if (!publishableKey && !secretKey) return { on: false, settings: null, warning: null };

  const missing = [];
  const invalid = [];
  const pk = publishableKey ? parsePublishableKey(publishableKey) : null;
  const sk = secretKey ? parseSecretKey(secretKey) : null;
  if (!publishableKey) missing.push('CLERK_PUBLISHABLE_KEY');
  else if (!pk) invalid.push('CLERK_PUBLISHABLE_KEY');
  if (!secretKey) missing.push('CLERK_SECRET_KEY');
  else if (!sk) invalid.push('CLERK_SECRET_KEY');
  // A test key with a live key: one of the two is wrong, and either could be.
  if (pk && sk && pk.env !== sk.env) invalid.push('CLERK_PUBLISHABLE_KEY', 'CLERK_SECRET_KEY');
  if (missing.length || invalid.length) {
    const parts = [];
    if (missing.length) parts.push(`missing: ${missing.join(', ')}`);
    if (invalid.length) parts.push(`invalid: ${invalid.join(', ')}`);
    return { on: false, settings: null, warning: `Admin sign-in is off (${parts.join('; ')}).` };
  }
  return { on: true, settings: { publishableKey, secretKey, frontendApi: pk.frontendApi }, warning: null };
}

// A request origin such as https://board.example.com or http://localhost:3000.
function parseOrigin(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin === value ? value : null;
  } catch {
    return null;
  }
}

// A Clerk session token is a compact JWS: three base64url parts.
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
// The header category Clerk puts on session tokens. @clerk/backend's verifyToken
// also accepts JWT template tokens; only a session token signs an admin in.
export const SESSION_TOKEN_CATEGORY = 'cl_B7d4PD111AAA';

function isSessionTokenHeader(token) {
  try {
    const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
    return Boolean(header) && header.cat === SESSION_TOKEN_CATEGORY;
  } catch {
    return false;
  }
}

// `settings` is what readClerkSettings returned (null when off). The two
// network-facing calls default to @clerk/backend and are replaceable in tests:
//   verifyToken(token, { secretKey, authorizedParties }) -> payload (throws on failure)
//   getSession(sessionId) -> { status, userId }
// Both also receive an AbortSignal that fires when the time limit is hit.
export function createClerk({ settings = null, verifyToken, getSession, timeoutMs = CLERK_TIMEOUT_MS, now = () => Date.now() } = {}) {
  const config = settings && settings.publishableKey && settings.secretKey && settings.frontendApi ? settings : null;
  const doVerify = verifyToken ?? ((token, options) => clerkVerifyToken(token, options));
  let client;
  const doGetSession =
    getSession ??
    ((sessionId) => {
      // Telemetry off: the only calls made to Clerk are the ones this module makes.
      client ??= createClerkClient({
        secretKey: config.secretKey,
        publishableKey: config.publishableKey,
        telemetry: { disabled: true },
      });
      return client.sessions.getSession(sessionId);
    });

  // Runs one Clerk call with a racing timer, so a call that ignores the abort
  // signal still fails after timeoutMs. The timer is cleared on every path.
  async function withTimeout(call) {
    const controller = new AbortController();
    let timer;
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    let pending;
    try {
      pending = Promise.resolve().then(() => call(controller.signal));
      pending.catch(() => {}); // a late failure after the timeout is already handled
      return await Promise.race([pending, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Returns the Clerk user id (the token's sub) or throws ClerkError.
  // The only authorized party is the origin passed in by the caller (the
  // request's own origin), never anything read from the token.
  async function verifySessionToken(token, { origin } = {}) {
    try {
      if (!config) throw new Error('not configured');
      if (typeof token !== 'string' || token.length > 16_384 || !JWT_SHAPE.test(token)) throw new Error('token');
      if (!isSessionTokenHeader(token)) throw new Error('not a session token');
      const authorizedParty = parseOrigin(origin);
      if (!authorizedParty) throw new Error('origin');

      const payload = await withTimeout((signal) =>
        doVerify(token, { secretKey: config.secretKey, authorizedParties: [authorizedParty], signal }),
      );
      if (!payload || typeof payload !== 'object') throw new Error('payload');
      if (payload.azp !== authorizedParty) throw new Error('azp');
      const { sub, sid, exp } = payload;
      if (typeof sub !== 'string' || !sub || typeof sid !== 'string' || !sid) throw new Error('claims');
      // No grace period here (@clerk/backend alone allows 5 seconds), and the
      // expiry is checked again once Clerk has answered, so a token that runs
      // out while the session is being looked up is refused too.
      if (typeof exp !== 'number' || !Number.isFinite(exp)) throw new Error('exp');
      const expiresAt = exp * 1000;
      if (expiresAt <= now()) throw new Error('expired');

      const session = await withTimeout((signal) => doGetSession(sid, { signal }));
      if (!session || session.status !== 'active' || session.userId !== sub) throw new Error('session');
      if (typeof session.id === 'string' && session.id !== sid) throw new Error('session id');
      if (expiresAt <= now()) throw new Error('expired');
      return sub;
    } catch {
      throw new ClerkError();
    }
  }

  return {
    isConfigured: Boolean(config),
    publishableKey: config ? config.publishableKey : null,
    frontendApi: config ? config.frontendApi : null,
    verifySessionToken,
  };
}

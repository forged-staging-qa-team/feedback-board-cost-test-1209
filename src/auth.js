import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// Passwords: scrypt with a random per-user salt, stored as one
// self-describing string: scrypt$N$r$p$<salt base64>$<hash base64>.
const SCRYPT = { N: 16384, r: 8, p: 1 };
const SALT_BYTES = 16;
const KEY_BYTES = 64;
// Refuse absurd parameters in a stored string rather than burn memory on them.
const MAX_N = 2 ** 20;
const MAX_RP = 16;

function scryptAsync(password, salt, keylen, { N, r, p }) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

// The exact bytes a password is hashed from. No normalization: two strings
// that differ in any code unit give different bytes. Well-formed text is its
// UTF-8. A lone surrogate (which UTF-8 would turn into U+FFFD, merging distinct
// passwords) is written as its own 3-byte sequence ED A0..BF xx (as WTF-8
// does); those bytes are never valid UTF-8, so they cannot collide with any
// well-formed password.
export function passwordBytes(password) {
  if (password.isWellFormed()) return Buffer.from(password, 'utf8');
  const chunks = [];
  let run = '';
  for (const ch of password) {
    const unit = ch.charCodeAt(0);
    if (ch.length === 1 && unit >= 0xd800 && unit <= 0xdfff) {
      if (run) chunks.push(Buffer.from(run, 'utf8'));
      run = '';
      chunks.push(Buffer.from([0xe0 | (unit >> 12), 0x80 | ((unit >> 6) & 0x3f), 0x80 | (unit & 0x3f)]));
    } else {
      run += ch;
    }
  }
  if (run) chunks.push(Buffer.from(run, 'utf8'));
  return Buffer.concat(chunks);
}

export async function hashPassword(password) {
  if (typeof password !== 'string') throw new TypeError('password must be a string');
  const salt = randomBytes(SALT_BYTES);
  const hash = await scryptAsync(passwordBytes(password), salt, KEY_BYTES, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

// True only when `password` matches `stored`. A malformed stored string or a
// non-string password is simply a mismatch, never an error.
export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every(Number.isSafeInteger)) return false;
  if (N < 2 || N > MAX_N || (N & (N - 1)) !== 0 || r < 1 || r > MAX_RP || p < 1 || p > MAX_RP) return false;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  if (salt.length === 0 || expected.length === 0) return false;
  let actual;
  try {
    actual = await scryptAsync(passwordBytes(password), salt, expected.length, { N, r, p });
  } catch {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

// Sessions: the browser holds a random token; the database holds only its
// SHA-256 hash, so a leaked sessions table cannot be replayed as cookies.
export const SESSION_DAYS = 30;
export const SESSION_MAX_AGE_SECONDS = SESSION_DAYS * 24 * 60 * 60;
const TOKEN_BYTES = 32;
// base64url of 32 bytes is 43 characters.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const hashToken = (token) => createHash('sha256').update(token).digest('hex');

const isToken = (token) => typeof token === 'string' && TOKEN_PATTERN.test(token);

export const SESSION_METHODS = ['password', 'auth0'];

// `method` is how the session started: 'password' (default) or 'auth0'. An
// 'auth0' session is bound to one Auth0 user id, stored in sessions.auth0_sub:
// `auth0Sub` (the id that signed in) when given, else the account's link at
// this moment. Admin rights need it to equal the account's current link.
export function createSession(db, userId, method = 'password', now = new Date(), auth0Sub = null) {
  if (!SESSION_METHODS.includes(method)) throw new TypeError('invalid session method');
  if (auth0Sub !== null && (method !== 'auth0' || typeof auth0Sub !== 'string' || auth0Sub === '')) {
    throw new TypeError('only an auth0 session has an Auth0 user id');
  }
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_MAX_AGE_SECONDS * 1000).toISOString();
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(createdAt);
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, method, auth0_sub)
     VALUES (?, ?, ?, ?, ?, CASE WHEN ? = 'auth0' THEN COALESCE(?, (SELECT auth0_sub FROM users WHERE id = ?)) END)`,
  ).run(hashToken(token), userId, createdAt, expiresAt, method, method, auth0Sub, userId);
  return { token, expiresAt };
}

// The signed-in user ({ id, email, isAdmin }) for a token, or null. An expired session
// is removed and resolves to null.
export function getSessionUser(db, token, now = new Date()) {
  if (!isToken(token)) return null;
  const tokenHash = hashToken(token);
  const row = db
    .prepare('SELECT users.id AS id, users.email AS email, users.is_admin AS is_admin, users.auth0_sub AS auth0_sub, sessions.method AS method, sessions.auth0_sub AS session_auth0_sub, sessions.expires_at AS expires_at FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ?')
    .get(tokenHash);
  if (!row) return null;
  if (row.expires_at <= now.toISOString()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  // Admin is read from the database on every request, never from the cookie: the
  // account must be the admin, be linked to an Auth0 user, and this session must
  // have started with Auth0 as that same linked user. A password session, or an
  // Auth0 session started under an earlier link, is only ever a voter.
  const isAdmin =
    Number(row.is_admin) === 1 &&
    typeof row.auth0_sub === 'string' &&
    row.auth0_sub !== '' &&
    row.method === 'auth0' &&
    row.session_auth0_sub === row.auth0_sub;
  return { id: Number(row.id), email: row.email, isAdmin };
}

export function deleteSession(db, token) {
  if (!isToken(token)) return;
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

// Cookies: read and written by hand, no cookie-parser.
export const SESSION_COOKIE = 'session';

// The session token from a Cookie header, or null when it is missing or
// malformed (which simply means signed out).
export function readSessionCookie(cookieHeader) {
  if (typeof cookieHeader !== 'string') return null;
  for (const pair of cookieHeader.split(';')) {
    const eq = pair.indexOf('=');
    if (eq === -1 || pair.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    let value = pair.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    if (isToken(value)) return value;
  }
  return null;
}

// Secure is on in production; COOKIE_SECURE=true/false overrides either way.
export function cookieSecure(env = process.env) {
  const setting = env.COOKIE_SECURE?.trim().toLowerCase();
  if (setting === 'true') return true;
  if (setting === 'false') return false;
  return env.NODE_ENV === 'production';
}

function cookie(value, maxAge, env) {
  const parts = [`${SESSION_COOKIE}=${value}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${maxAge}`];
  if (cookieSecure(env)) parts.push('Secure');
  return parts.join('; ');
}

export function sessionCookie(token, env = process.env) {
  if (!isToken(token)) throw new TypeError('invalid session token');
  return cookie(token, SESSION_MAX_AGE_SECONDS, env);
}

export function clearSessionCookie(env = process.env) {
  return cookie('', 0, env);
}

// The Auth0 login cookie: a random value whose SHA-256 hash keys one row of
// auth0_login_transactions. It never holds the PKCE verifier or the nonce.
// Path=/auth so only /auth/login and /auth/callback ever see it.
export const LOGIN_COOKIE = 'auth0_login';
export const LOGIN_MAX_AGE_SECONDS = 10 * 60;

export function newLoginToken() {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

// The login cookie's value from a Cookie header, or null when missing or malformed.
export function readLoginCookie(cookieHeader) {
  if (typeof cookieHeader !== 'string') return null;
  for (const pair of cookieHeader.split(';')) {
    const eq = pair.indexOf('=');
    if (eq === -1 || pair.slice(0, eq).trim() !== LOGIN_COOKIE) continue;
    const value = pair.slice(eq + 1).trim();
    if (isToken(value)) return value;
  }
  return null;
}

function loginCookieHeader(value, maxAge, env) {
  const parts = [`${LOGIN_COOKIE}=${value}`, 'HttpOnly', 'SameSite=Lax', 'Path=/auth', `Max-Age=${maxAge}`];
  if (cookieSecure(env)) parts.push('Secure');
  return parts.join('; ');
}

export function loginCookie(value, env = process.env) {
  if (!isToken(value)) throw new TypeError('invalid login token');
  return loginCookieHeader(value, LOGIN_MAX_AGE_SECONDS, env);
}

export function clearLoginCookie(env = process.env) {
  return loginCookieHeader('', 0, env);
}

// Sets req.user to the signed-in { id, email, isAdmin }, or null when signed out.
// `adminEnabled` is asked on every request: when it answers false (the app's
// Auth0 settings are missing), every session is a voter, so an Auth0 session
// made while the settings were there gives no admin rights without them.
export function attachUser(db, { adminEnabled = () => true } = {}) {
  return (req, res, next) => {
    try {
      const user = getSessionUser(db, readSessionCookie(req.headers.cookie));
      req.user = user && user.isAdmin && !adminEnabled() ? { ...user, isAdmin: false } : user;
      next();
    } catch (err) {
      next(err);
    }
  };
}

// Guard for admin-only routes: 401 JSON with no session, 403 JSON for a
// signed-in account that is not admin. Needs attachUser to have run; the answer
// comes only from the users row, never from anything the client sends.
export function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).set('Cache-Control', 'no-store').json({ error: 'Sign in to continue.' });
  if (!req.user.isAdmin) return res.status(403).set('Cache-Control', 'no-store').json({ error: 'Only the admin can do this.' });
  next();
}

function requestOrigin(req) {
  const origin = req.headers.origin;
  if (origin !== undefined) return origin;
  return req.headers.referer;
}

// The scheme this request arrived over, as "http:" or "https:". Only the
// connection itself counts, unless TRUST_PROXY=true says a proxy in front of
// the app terminates https: then its X-Forwarded-Proto (leftmost value, as
// Express reads it) is used. Express's own "trust proxy" stays off.
export function requestScheme(req, env = process.env) {
  if (env.TRUST_PROXY?.trim().toLowerCase() === 'true') {
    const forwarded = req.headers['x-forwarded-proto'];
    const proto = typeof forwarded === 'string' ? forwarded.split(',')[0].trim().toLowerCase() : '';
    if (proto === 'http' || proto === 'https') return `${proto}:`;
  }
  return req.socket?.encrypted ? 'https:' : 'http:';
}

// True only when the Origin header (or Referer when Origin is absent) is this
// request's complete origin: same scheme, host and port.
export function isSameOrigin(req, env = process.env) {
  const source = requestOrigin(req);
  const hostHeader = req.headers.host;
  if (typeof source !== 'string' || typeof hostHeader !== 'string' || hostHeader === '') return false;
  try {
    const from = new URL(source);
    const scheme = requestScheme(req, env);
    if (from.protocol !== scheme) return false;
    // Parse the Host header with the request's scheme so default ports compare equal.
    const own = new URL(`${scheme}//${hostHeader}`);
    return own.origin === from.origin;
  } catch {
    return false;
  }
}

function isJson(contentType) {
  if (typeof contentType !== 'string') return false;
  return contentType.split(';')[0].trim().toLowerCase() === 'application/json';
}

// For state-changing routes: refuse with JSON 403 unless the request comes
// from this site's own origin (scheme, host and port).
export function requireSameOrigin(req, res, next) {
  if (!isSameOrigin(req)) return res.status(403).json({ error: 'This request must come from this site.' });
  next();
}

// Refuse with JSON 415 unless the body is declared as application/json.
export function requireJson(req, res, next) {
  if (!isJson(req.headers['content-type'])) return res.status(415).json({ error: 'Send the request as JSON.' });
  next();
}

// Both checks, origin first. Neither reads the body.
export function sameOriginGuard(req, res, next) {
  requireSameOrigin(req, res, () => requireJson(req, res, next));
}

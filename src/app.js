import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateSync } from 'node:zlib';
import { validateIdea } from '../public/validate.js';
import { validateAccount } from '../public/account-validate.js';
import {
  attachUser,
  clearSessionCookie,
  createSession,
  deleteSession,
  hashPassword,
  isSameOrigin,
  readSessionCookie,
  requireJson,
  requireSameOrigin,
  sessionCookie,
  verifyPassword,
} from './auth.js';
import { addressKey, createAttemptLimiter } from './attempt-limit.js';
import { renderPrivacyPage } from './privacy.js';

const BODY_LIMIT = 10 * 1024;

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

// Reads the raw request body into req.rawBody, refusing it with 413 as soon
// as more than `limit` bytes arrive (or Content-Length says they will). It
// does not look at the content type, charset or encoding: decodeJsonBody does
// that afterwards, so checks that must win over decoding errors can run between.
function readCappedBody(req, limit, next) {
  let settled = false;
  const finish = (err, body) => {
    if (settled) return;
    settled = true;
    req.removeListener('data', onData);
    req.removeListener('end', onEnd);
    if (err) {
      req.on('error', () => {});
      req.resume(); // drain whatever is left so the response can be sent
      return next(err);
    }
    req.rawBody = body;
    next();
  };

  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) return finish(httpError(413, 'too large'));

  const chunks = [];
  let received = 0;
  function onData(chunk) {
    received += chunk.length;
    if (received > limit) return finish(httpError(413, 'too large'));
    chunks.push(chunk);
  }
  function onEnd() {
    finish(null, Buffer.concat(chunks));
  }
  req.on('data', onData);
  req.on('end', onEnd);
  req.on('error', (err) => finish(httpError(400, err.message)));
}

// Decodes req.rawBody into req.body. Only JSON bodies are kept; anything else
// is discarded as an empty object.
function decodeJsonBody(req, limit, next) {
  try {
    req.body = decodeBody(req, req.rawBody ?? Buffer.alloc(0), limit);
    next();
  } catch (err) {
    next(err);
  }
}

function decodeBody(req, raw, limit) {
  if (!req.is('application/json')) return {};

  const charset = (/;\s*charset\s*=\s*"?([^";\s]+)/i.exec(req.headers['content-type'] ?? '')?.[1] ?? 'utf-8').toLowerCase();
  if (charset !== 'utf-8' && charset !== 'utf8') throw httpError(415, 'unsupported charset');

  const encoding = (req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  let bytes = raw;
  try {
    if (encoding === 'gzip') bytes = gunzipSync(raw, { maxOutputLength: limit });
    else if (encoding === 'deflate') bytes = inflateSync(raw, { maxOutputLength: limit });
    else if (encoding !== 'identity') throw httpError(415, 'unsupported encoding');
  } catch (err) {
    if (err.status) throw err;
    if (err.code === 'ERR_BUFFER_TOO_LARGE') throw httpError(413, 'too large');
    throw httpError(400, 'bad encoding');
  }

  // A leading UTF-8 byte order mark is allowed, as body-parser allowed it.
  let text = bytes.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(httpError(400, 'invalid json'), { type: 'entity.parse.failed' });
  }
}

const isUniqueViolation = (err) => /UNIQUE constraint failed/i.test(err?.message ?? '');

// Checked against when the email is unknown, so an unknown email costs the
// same hashing time as a wrong password.
let dummyHash;
const getDummyHash = () => (dummyHash ??= hashPassword('no such account'));

const scheduleUnref = (fn, ms) => setTimeout(fn, ms).unref();

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

// `attemptLimit` passes options to createAttemptLimiter (clock, cap, warn,
// schedule), for tests. Each app keeps its own counts in memory.
// `siteSettings` replaces src/site-settings.js on the privacy page, for tests.
export function createApp({ db, attemptLimit, siteSettings } = {}) {
  const app = express();
  app.locals.db = db;
  // Idle addresses are forgotten 15 minutes after their last attempt by an
  // unref'd timer, so it never keeps the process alive.
  const limiter = createAttemptLimiter({ schedule: scheduleUnref, ...attemptLimit });

  const insertIdea = db?.prepare('INSERT INTO ideas (title, description, created_at) VALUES (?, ?, ?)');

  const listIdeas = db?.prepare('SELECT id, title, description, created_at FROM ideas ORDER BY created_at DESC, id DESC');

  const findUser = db?.prepare('SELECT id, email, password_hash FROM users WHERE email_fold(email) = email_fold(?)');
  const insertUser = db?.prepare('INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)');

  // Later features read the signed-in user ({ id, email } or null) from req.user.
  if (db) app.use('/api', attachUser(db));

  // The 10 kb cap applies to the bytes as they arrive, whatever the
  // Content-Type, charset or Content-Encoding: the body is measured before
  // anything is checked or decompressed, and decompressed output is capped too.
  const measureBody = (req, res, next) => readCappedBody(req, BODY_LIMIT, next);
  const decodeJson = (req, res, next) => decodeJsonBody(req, BODY_LIMIT, next);
  const readBody = [measureBody, decodeJson];
  app.post('/api/ideas', readBody, (req, res) => {
    const { title, description, errors } = validateIdea(req.body);
    if (Object.keys(errors).length > 0) return res.status(400).json({ errors });
    const created_at = new Date().toISOString();
    const { lastInsertRowid } = insertIdea.run(title, description, created_at);
    res.status(201).json({ id: Number(lastInsertRowid), title, description, created_at });
  });

  // Sign-up and sign-in share one attempt count per client address (req.ip;
  // Express's trust proxy stays off). Every request that passes the origin
  // check counts, whatever its body, and the limit is checked before the body
  // is read, so a client over the limit gets 429 even for an oversized body.
  const limitAttempts = (req, res, next) => {
    const result = limiter.hit(addressKey(req.ip));
    if (result.allowed) return next();
    req.resume(); // discard the unread body so the response can be sent
    res
      .status(429)
      .set('Retry-After', String(result.retryAfter))
      .json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
  };
  // A cross-origin request is never counted: it is measured (413) and then
  // refused with 403, as before. A same-origin one is counted and limited
  // (429) before its body is measured.
  const originThenLimit = (req, res, next) => {
    if (!isSameOrigin(req)) return measureBody(req, res, (err) => (err ? next(err) : requireSameOrigin(req, res, next)));
    limitAttempts(req, res, () => measureBody(req, res, next));
  };

  // Account routes. The body is measured before the origin check, so an
  // oversized body gets 413 whatever its origin or content type (sign-up and
  // sign-in first apply the attempt limit to same-origin requests). Then the
  // origin check (403) and the JSON check (415) run before the body is
  // decoded, so a cross-origin request is refused with 403 whatever its
  // charset, encoding or JSON syntax.
  const accountPost = [measureBody, requireSameOrigin, requireJson, decodeJson];
  const limitedAccountPost = [originThenLimit, requireJson, decodeJson];
  const startSession = (res, status, userId, email) => {
    const { token } = createSession(db, userId);
    res.status(status).set('Cache-Control', 'no-store').set('Set-Cookie', sessionCookie(token)).json({ email });
  };

  app.post('/api/signup', limitedAccountPost, async (req, res, next) => {
    try {
      const { email, password, errors } = validateAccount(req.body);
      if (Object.keys(errors).length > 0) return res.status(400).json({ errors });
      const passwordHash = await hashPassword(password);
      let userId;
      try {
        userId = Number(insertUser.run(email, passwordHash, new Date().toISOString()).lastInsertRowid);
      } catch (err) {
        if (isUniqueViolation(err)) {
          return res.status(409).json({ errors: { email: 'An account with this email already exists. Sign in instead.' } });
        }
        throw err;
      }
      startSession(res, 201, userId, email);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/signin', limitedAccountPost, async (req, res, next) => {
    try {
      const { email, password, errors } = validateAccount(req.body);
      if (Object.keys(errors).length > 0) return res.status(400).json({ errors });
      const user = findUser.get(email);
      const ok = await verifyPassword(password, user ? user.password_hash : await getDummyHash());
      if (!user || !ok) return res.status(401).json({ error: 'Wrong email or password.' });
      startSession(res, 200, user.id, user.email);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/signout', accountPost, (req, res, next) => {
    try {
      deleteSession(db, readSessionCookie(req.headers.cookie));
      res.status(204).set('Set-Cookie', clearSessionCookie()).end();
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/me', (req, res) => {
    res.set('Cache-Control', 'no-store').json({ email: req.user?.email ?? null });
  });

  app.get('/api/ideas', (req, res, next) => {
    try {
      res.json(listIdeas.all());
    } catch (err) {
      next(err);
    }
  });

  // Posted ideas are never edited or deleted.
  app.all(['/api/ideas', '/api/ideas/:id'], (req, res, next) => {
    if (['PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      return res.status(405).set('Allow', 'GET, POST').json({ error: 'Ideas cannot be edited or deleted.' });
    }
    next();
  });

  // Registered before the static files.
  app.get('/privacy', (req, res) => {
    res.type('html').send(renderPrivacyPage(siteSettings));
  });

  app.use(express.static(publicDir));

  // JSON errors only, never an HTML stack trace.
  app.use((err, req, res, next) => {
    if (err.status === 413 || err.type === 'entity.too.large') return res.status(413).json({ error: 'That request is too large.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request body is not valid JSON.' });
    if (err.status === 415) return res.status(415).json({ error: 'Send the request as UTF-8 JSON.' });
    if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'The request could not be read.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  });
  return app;
}

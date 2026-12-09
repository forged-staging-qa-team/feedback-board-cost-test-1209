import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync, inflateSync } from 'node:zlib';
import { validateIdea } from '../public/validate.js';
import { validateAccount } from '../public/account-validate.js';
import {
  attachUser,
  clearSessionCookie,
  createSession,
  deleteSession,
  hashPassword,
  jsonGuard,
  originGuard,
  readSessionCookie,
  sessionCookie,
  verifyPassword,
} from './auth.js';

const BODY_LIMIT = 10 * 1024;

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

// Reads the raw request body into req.rawBody, refusing it with 413 as soon
// as more than `limit` bytes arrive (or Content-Length says they will).
function readRawBody(req, limit, next) {
  let settled = false;
  const finish = (err, raw) => {
    if (settled) return;
    settled = true;
    req.removeListener('data', onData);
    req.removeListener('end', onEnd);
    if (err) {
      req.on('error', () => {});
      req.resume(); // drain whatever is left so the response can be sent
      return next(err);
    }
    req.rawBody = raw;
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

// Reads the raw body (capped as above), then decodes it. Only JSON bodies
// are kept; anything else is discarded as an empty object.
function readCappedBody(req, limit, next) {
  readRawBody(req, limit, (err) => {
    if (err) return next(err);
    try {
      req.body = decodeBody(req, req.rawBody, limit);
    } catch (decodeErr) {
      return next(decodeErr);
    }
    next();
  });
}

// Refuses (415) a JSON body in a charset or Content-Encoding the decoder
// cannot read. Looks at headers only, never at the body.
function checkBodyFormat(req) {
  const charset = (/;\s*charset\s*=\s*"?([^";\s]+)/i.exec(req.headers['content-type'] ?? '')?.[1] ?? 'utf-8').toLowerCase();
  if (charset !== 'utf-8' && charset !== 'utf8') throw httpError(415, 'unsupported charset');
  const encoding = (req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  if (!['gzip', 'deflate', 'identity'].includes(encoding)) throw httpError(415, 'unsupported encoding');
  return encoding;
}

function decodeBody(req, raw, limit) {
  if (!req.is('application/json')) return {};

  const encoding = checkBodyFormat(req);
  let bytes = raw;
  try {
    if (encoding === 'gzip') bytes = gunzipSync(raw, { maxOutputLength: limit });
    else if (encoding === 'deflate') bytes = inflateSync(raw, { maxOutputLength: limit });
  } catch (err) {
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

// Sign-up and sign-in attempts per client address: at most ATTEMPT_LIMIT in
// any ATTEMPT_WINDOW_MS (a sliding window, so no burst at a window boundary).
export const ATTEMPT_LIMIT = 20;
export const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
// Hard cap on tracked addresses, so a flood of distinct IPs cannot grow
// memory without bound even inside one window.
const ATTEMPT_MAX_ENTRIES = 10_000;
// How often addresses with no attempt left in the window are swept.
const ATTEMPT_SWEEP_MS = 60 * 1000;
const TOO_MANY = 'Too many attempts. Please wait a few minutes and try again.';

// Addresses that arrive while the map is full are counted in a sketch of
// OVERFLOW_ROWS x OVERFLOW_WIDTH cells instead. Its memory is fixed, it never
// under-counts, and two addresses only share a limit if they collide in
// every row of a secret, per-instance hash.
const OVERFLOW_ROWS = 2;
const OVERFLOW_WIDTH = 4096;

// One limiter per app instance. Each address keeps the times of its allowed
// attempts in the past window (at most `limit` of them); refused attempts are
// not recorded, so waiting out Retry-After always works. An address is only
// forgotten once none of its attempts is inside the window, and is never
// evicted while it still has one. When the map is full, new addresses are
// counted in the overflow sketch; when room frees up, an address joining the
// map starts from the sketch's count for it, so it never gets a fresh count.
function createAttemptLimiter({ limit = ATTEMPT_LIMIT, windowMs = ATTEMPT_WINDOW_MS, now = Date.now, maxEntries = ATTEMPT_MAX_ENTRIES } = {}) {
  const entries = new Map();
  const salt = randomBytes(16);
  const cells = Array.from({ length: OVERFLOW_ROWS }, () => new Array(OVERFLOW_WIDTH).fill(null));
  let nextSweep = -Infinity;
  // Drops attempt times that are a full window old or older.
  const prune = (times, t) => {
    let i = 0;
    while (i < times.length && times[i] <= t - windowMs) i++;
    if (i > 0) times.splice(0, i);
    return times;
  };
  const sweep = (t) => {
    for (const [ip, times] of entries) if (times[times.length - 1] <= t - windowMs) entries.delete(ip);
    nextSweep = t + Math.min(windowMs, ATTEMPT_SWEEP_MS);
  };
  // The address's cell in each row, pruned to the window.
  const overflowCells = (ip, t) => {
    const digest = createHash('sha256').update(salt).update(ip).digest();
    return cells.map((row, r) => {
      const col = digest.readUInt32BE(r * 4) % OVERFLOW_WIDTH;
      return prune((row[col] ??= []), t);
    });
  };
  // The fewest attempts any of the address's cells holds: never fewer than
  // the address itself made.
  const leastCell = (list) => list.reduce((a, b) => (b.length < a.length ? b : a));
  const refuse = (res, oldest, t) => {
    res.set('Retry-After', String(Math.max(1, Math.ceil((oldest + windowMs - t) / 1000))));
    return res.status(429).json({ error: TOO_MANY });
  };

  const limiter = (req, res, next) => {
    const t = now();
    if (t >= nextSweep) sweep(t);
    const ip = String(req.ip ?? req.socket?.remoteAddress ?? 'unknown');
    let times = entries.get(ip);
    if (!times) {
      const overflow = overflowCells(ip, t);
      if (entries.size >= maxEntries) {
        const least = leastCell(overflow);
        if (least.length >= limit) return refuse(res, Math.min(...overflow.map((c) => c[0])), t);
        for (const cell of overflow) {
          cell.push(t);
          // A full cell keeps its newest attempts: it can only over-count.
          if (cell.length > limit) cell.shift();
        }
        return next();
      }
      times = leastCell(overflow).slice();
      entries.set(ip, times);
    }
    prune(times, t);
    if (times.length >= limit) return refuse(res, times[0], t);
    times.push(t);
    next();
  };
  limiter.size = () => entries.size;
  return limiter;
}

// Compared against when the email is unknown, so a missing account takes as
// long to refuse as a wrong password.
let dummyHash;
const getDummyHash = () => (dummyHash ??= hashPassword('not-a-real-password'));

const WRONG_SIGN_IN = 'Wrong email or password.';
const EMAIL_TAKEN = 'An account with this email already exists. Sign in instead.';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

// `now` is the attempt limiter's clock, injectable for tests.
export function createApp({ db, now = Date.now } = {}) {
  const app = express();
  app.locals.db = db;

  const insertIdea = db?.prepare('INSERT INTO ideas (title, description, created_at) VALUES (?, ?, ?)');

  const listIdeas = db?.prepare('SELECT id, title, description, created_at FROM ideas ORDER BY created_at DESC, id DESC');

  // The 10 kb cap applies to the bytes as they arrive, whatever the
  // Content-Type, charset or Content-Encoding: the body is measured before
  // anything is checked or decompressed, and decompressed output is capped too.
  const readBody = (req, res, next) => readCappedBody(req, BODY_LIMIT, next);
  app.post('/api/ideas', readBody, (req, res) => {
    const { title, description, errors } = validateIdea(req.body);
    if (Object.keys(errors).length > 0) return res.status(400).json({ errors });
    const created_at = new Date().toISOString();
    const { lastInsertRowid } = insertIdea.run(title, description, created_at);
    res.status(201).json({ id: Number(lastInsertRowid), title, description, created_at });
  });

  // Accounts are only for voting: posting ideas above needs no cookie.
  const findUserByEmail = db?.prepare('SELECT id, email, password_hash FROM users WHERE email_fold(email) = email_fold(?)');
  const insertUser = db?.prepare('INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)');
  const attempts = createAttemptLimiter({ now });
  app.locals.attemptLimiter = attempts;

  // Later routes (voting) read the signed-in user from req.user.
  app.use('/api', attachUser(db));

  // Account POSTs: same origin (403), then the body cap (413, whatever the
  // type), then JSON only (415, also for an unreadable charset or encoding).
  // Only requests that pass these count as attempts.
  const accountPost = [originGuard, readBody, jsonGuard];
  // Sign-up and sign-in: the same checks, but the attempt is counted before
  // the body is decoded, so malformed JSON, encoding or charset still counts.
  const readRaw = (req, res, next) => readRawBody(req, BODY_LIMIT, next);
  const formatGuard = (req, res, next) => {
    try {
      checkBodyFormat(req);
    } catch (err) {
      return next(err);
    }
    next();
  };
  const decode = (req, res, next) => {
    try {
      req.body = decodeBody(req, req.rawBody, BODY_LIMIT);
    } catch (err) {
      return next(err);
    }
    next();
  };
  const attemptPost = [originGuard, readRaw, jsonGuard, formatGuard, attempts, decode];

  const startSession = (res, userId) => {
    const { token } = createSession(db, userId);
    res.set('Set-Cookie', sessionCookie(token));
  };

  app.post('/api/signup', ...attemptPost, async (req, res, next) => {
    try {
      const { email, password, errors } = validateAccount(req.body);
      if (Object.keys(errors).length > 0) return res.status(400).json({ errors });
      if (findUserByEmail.get(email)) return res.status(409).json({ errors: { email: EMAIL_TAKEN } });
      const passwordHash = await hashPassword(password);
      let userId;
      try {
        userId = Number(insertUser.run(email, passwordHash, new Date().toISOString()).lastInsertRowid);
      } catch (err) {
        // Another sign-up with the same email won the race.
        if (/UNIQUE/i.test(err.message)) return res.status(409).json({ errors: { email: EMAIL_TAKEN } });
        throw err;
      }
      startSession(res, userId);
      res.status(201).json({ email });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/signin', ...attemptPost, async (req, res, next) => {
    try {
      const { email, password, errors } = validateAccount(req.body);
      if (Object.keys(errors).length > 0) return res.status(400).json({ errors });
      const user = findUserByEmail.get(email);
      const ok = await verifyPassword(password, user ? user.password_hash : await getDummyHash());
      if (!user || !ok) return res.status(401).json({ error: WRONG_SIGN_IN });
      deleteSession(db, readSessionCookie(req.headers.cookie));
      startSession(res, Number(user.id));
      res.status(200).json({ email: user.email });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/signout', ...accountPost, (req, res, next) => {
    try {
      deleteSession(db, readSessionCookie(req.headers.cookie));
      res.set('Set-Cookie', clearSessionCookie()).status(204).end();
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/me', (req, res) => {
    res.set('Cache-Control', 'no-store').json({ email: req.user ? req.user.email : null });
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

  app.use(express.static(publicDir));

  // JSON errors only, never an HTML stack trace.
  app.use((err, req, res, next) => {
    const isIdea = req.path.startsWith('/api/ideas');
    if (err.status === 413 || err.type === 'entity.too.large') return res.status(413).json({ error: isIdea ? 'That post is too large.' : 'That request is too large.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request body is not valid JSON.' });
    if (err.status === 415) return res.status(415).json({ error: isIdea ? 'Send the idea as UTF-8 JSON.' : 'Send the request as UTF-8 JSON.' });
    if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'The request could not be read.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  });
  return app;
}

import express from 'express';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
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
  jsonGuard,
  originGuard,
  readSessionCookie,
  sessionCookie,
  verifyPassword,
} from './auth.js';

// getBuiltinModule avoids Vite stripping the node: prefix of node:sqlite in tests
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
import { DEFAULT_DATABASE_PATH } from './db.js';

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

// Decompresses a JSON body, capping the output at `limit` bytes (413). Bad
// compressed data is a 400.
function inflateBody(req, raw, limit) {
  const encoding = checkBodyFormat(req);
  try {
    if (encoding === 'gzip') return gunzipSync(raw, { maxOutputLength: limit });
    if (encoding === 'deflate') return inflateSync(raw, { maxOutputLength: limit });
  } catch (err) {
    if (err.code === 'ERR_BUFFER_TOO_LARGE') throw httpError(413, 'too large');
    throw httpError(400, 'bad encoding');
  }
  return raw;
}

function parseBody(bytes) {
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

function decodeBody(req, raw, limit) {
  if (!req.is('application/json')) return {};
  return parseBody(inflateBody(req, raw, limit));
}

// Sign-up and sign-in attempts per client address: at most ATTEMPT_LIMIT in
// any ATTEMPT_WINDOW_MS (a sliding window, so no burst at a window boundary).
export const ATTEMPT_LIMIT = 20;
export const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const TOO_MANY = 'Too many attempts. Please wait a few minutes and try again.';

// One limiter per app instance. Each address keeps the times of its allowed
// attempts in the past window, so it holds at most `limit` of them; refused
// attempts are not recorded, so waiting out Retry-After always works.
//
// Every address keeps its own count: there is no cap on how many addresses
// are tracked, because any cap must either merge the counts of different
// addresses or give some address a fresh count early. The counts live in a
// private SQLite database (one per limiter, never the app's own database), so
// the heap stays small however many addresses try at once: SQLite keeps only
// a small page cache in memory and the rest in the file.
//
// That file sits next to the app's database (the persistent disk), not in
// SQLite's temporary folder, which is often memory-backed (/tmp on tmpfs), so
// a flood of addresses fills disk, not memory. It is removed when the process
// exits, and files left by a process that died are removed at the next start
// (SQLite refuses to write a file unlinked while open). auto_vacuum = FULL gives freed pages
// back to the file system on every delete, so the file shrinks again once a
// flood's attempts expire. Attempts older than the window are deleted on
// every call (an index on the time makes that cheap), so the table only ever
// holds attempts from the past 15 minutes, at most `limit` per address.
const LIMITER_CACHE_KIB = 2048;

// Folder for the limiter's file: the app database's own folder, or, for an
// in-memory app database (tests), the folder the app database would use.
export function limiterDirFor(db) {
  const main = db?.prepare('PRAGMA database_list').all().find((d) => d.name === 'main')?.file;
  return path.dirname(path.resolve(main || process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH));
}

const LIMITER_FILE = /^\.attempts-[0-9a-f]{16}\.db$/;
const limiterFiles = new Set();
let exitHookAdded = false;

const removeFile = (file) => {
  try {
    rmSync(file, { force: true });
  } catch {
    // best effort: a file that cannot be removed now goes at the next start
  }
};

// Limiter files left by a process that died. A live limiter holds an
// exclusive lock on its file, so a file that can be read without waiting is
// stale. Checking the lock, not a process id, stays right when a restarted
// server gets the same process id again.
function removeStaleLimiterFiles(dir) {
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (!LIMITER_FILE.test(name) || limiterFiles.has(file)) continue;
    let stale = false;
    try {
      const probe = new DatabaseSync(file, { readOnly: true, timeout: 0 });
      try {
        probe.prepare('SELECT count(*) FROM sqlite_schema').get();
        stale = true;
      } finally {
        probe.close();
      }
    } catch {
      // locked (in use) or unreadable: leave it alone
    }
    if (stale) removeFile(file);
  }
}

function openLimiterStore(dir) {
  mkdirSync(dir, { recursive: true });
  removeStaleLimiterFiles(dir);
  const file = path.join(dir, `.attempts-${randomBytes(8).toString('hex')}.db`);
  if (!exitHookAdded) {
    exitHookAdded = true;
    process.on('exit', () => limiterFiles.forEach(removeFile));
  }
  limiterFiles.add(file);
  const store = new DatabaseSync(file);
  // auto_vacuum only takes effect if set before the first table is made. The
  // rollback journal stays in memory (it only ever holds the pages one small
  // statement changes); journal_mode = OFF is refused by node:sqlite.
  // EXCLUSIVE keeps the file locked while this limiter lives.
  store.exec(`
    PRAGMA auto_vacuum = FULL;
    PRAGMA journal_mode = MEMORY;
    PRAGMA synchronous = OFF;
    PRAGMA locking_mode = EXCLUSIVE;
    PRAGMA cache_size = -${LIMITER_CACHE_KIB};
    CREATE TABLE attempts (ip TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
    CREATE INDEX attempts_by_ip ON attempts (ip, at);
    CREATE INDEX attempts_by_time ON attempts (at);
  `);
  return { store, file };
}

function createAttemptLimiter({ limit = ATTEMPT_LIMIT, windowMs = ATTEMPT_WINDOW_MS, now = Date.now, dir } = {}) {
  const { store, file } = openLimiterStore(dir);
  // An attempt ages out exactly windowMs after it was made. Expired rows are
  // deleted a batch at a time, so no single request pays for a whole flood
  // expiring at once; each call removes more than it adds, so they never pile
  // up, and expired rows are ignored by the count meanwhile.
  const prune = store.prepare('DELETE FROM attempts WHERE rowid IN (SELECT rowid FROM attempts WHERE at <= ? ORDER BY at LIMIT 256)');
  const recent = store.prepare('SELECT count(*) AS n, min(at) AS oldest FROM attempts WHERE ip = ? AND at > ?');
  const record = store.prepare('INSERT INTO attempts (ip, at) VALUES (?, ?)');
  // Grouped by the (ip, at) index, so it needs no temporary sort table.
  const tracked = store.prepare('SELECT count(*) AS n FROM (SELECT ip FROM attempts GROUP BY ip HAVING max(at) > ?)');

  const refuse = (res, oldest, t) => {
    res.set('Retry-After', String(Math.max(1, Math.ceil((oldest + windowMs - t) / 1000))));
    return res.status(429).json({ error: TOO_MANY });
  };

  const limiter = (req, res, next) => {
    const t = now();
    prune.run(t - windowMs);
    const ip = String(req.ip ?? req.socket?.remoteAddress ?? 'unknown');
    const { n, oldest } = recent.get(ip, t - windowMs);
    if (n >= limit) return refuse(res, oldest, t);
    record.run(ip, t);
    next();
  };
  // How many addresses have an attempt still inside the window.
  limiter.size = () => tracked.get(now() - windowMs).n;
  // Bytes the limiter's file holds on disk, and where it was opened.
  limiter.storeBytes = () => store.prepare('PRAGMA page_count').get().page_count * store.prepare('PRAGMA page_size').get().page_size;
  limiter.storeFile = file;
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
// `limiterDir` is where the attempt limiter keeps its file (default: the app
// database's folder).
export function createApp({ db, now = Date.now, limiterDir = limiterDirFor(db) } = {}) {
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
  const attempts = createAttemptLimiter({ now, dir: limiterDir });
  app.locals.attemptLimiter = attempts;

  // Later routes (voting) read the signed-in user from req.user.
  app.use('/api', attachUser(db));

  // Account POSTs: same origin (403), then the body cap (413, whatever the
  // type), then JSON only (415, also for an unreadable charset or encoding).
  // Only requests that pass these count as attempts.
  const accountPost = [originGuard, readBody, jsonGuard];
  // Sign-up and sign-in: the same checks, including the cap on decompressed
  // size (413), answer before the attempt is counted. Bad compressed data or
  // malformed JSON still counts: its 400 is only sent after the limiter.
  const readRaw = (req, res, next) => readRawBody(req, BODY_LIMIT, next);
  const inflate = (req, res, next) => {
    try {
      req.inflatedBody = inflateBody(req, req.rawBody, BODY_LIMIT);
    } catch (err) {
      if (err.status !== 400) return next(err);
      req.bodyError = err;
    }
    next();
  };
  const parse = (req, res, next) => {
    if (req.bodyError) return next(req.bodyError);
    try {
      req.body = parseBody(req.inflatedBody);
    } catch (err) {
      return next(err);
    }
    next();
  };
  const attemptPost = [originGuard, readRaw, jsonGuard, inflate, attempts, parse];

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

import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateSync } from 'node:zlib';
import { validateIdea } from '../public/validate.js';
import { validateStatus } from '../public/status.js';
import { validateAccount } from '../public/account-validate.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  attachUser,
  clearLoginCookie,
  clearSessionCookie,
  LOGIN_MAX_AGE_SECONDS,
  loginCookie,
  newLoginToken,
  readLoginCookie,
  createSession,
  deleteSession,
  hashPassword,
  isSameOrigin,
  readSessionCookie,
  requireAdmin,
  requireJson,
  requireSameOrigin,
  sessionCookie,
  verifyPassword,
  hashToken,
} from './auth.js';
import { Auth0Error, createAuth0 } from './auth0.js';
import { addressKey, createAttemptLimiter } from './attempt-limit.js';
import { renderPrivacyPage } from './privacy.js';
import { renderChangelogPage } from './changelog.js';
import { FAILURE_KINDS } from './postmark.js';
import { renderAdminPage, renderAdminDenied, renderAuthPage } from './admin.js';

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
// `newIdeaEmail` is { mailer, baseUrl, log }: after each saved idea, mailer.send
// ({ to, subject, textBody }) emails the current admin a link to it. Without it
// (the default) nothing is sent. `log` defaults to console.error.
// `weather` is the cache of src/weather-cache.js (get() resolves to a reading
// or null). Without it (the default) GET /api/weather answers 204.
// `auth0` is the Auth0 client of src/auth0.js (built from process.env when not
// given; tests pass one with a local key and a fake token endpoint), and
// `clock` gives the current Date for Auth0 login attempts (their 10 minutes).
export function createApp({ db, attemptLimit, siteSettings, newIdeaEmail, weather, auth0 = createAuth0(), clock = () => new Date() } = {}) {
  const app = express();
  app.locals.db = db;
  // Idle addresses are forgotten 15 minutes after their last attempt by an
  // unref'd timer, so it never keeps the process alive.
  const limiter = createAttemptLimiter({ schedule: scheduleUnref, ...attemptLimit });

  const insertIdea = db?.prepare('INSERT INTO ideas (title, description, created_at) VALUES (?, ?, ?)');
  const findAdminEmail = db?.prepare('SELECT email FROM users WHERE is_admin = 1');

  // Emails the current admin about a saved idea. Runs after the reply is sent
  // and never throws or rejects: every failure is logged with only the idea id
  // and the mailer's safe failure facts (never an address, token or idea text).
  const notifyNewIdea = ({ id, title }) => {
    const { mailer, baseUrl, log = console.error } = newIdeaEmail ?? {};
    if (!mailer) return;
    const report = (fields) => {
      try {
        log(`New-idea email failed: idea ${id}, ${fields}`);
      } catch {
        // Logging trouble must not matter either.
      }
    };
    try {
      const admin = findAdminEmail.get();
      if (!admin) return;
      const sent = mailer.send({
        to: admin.email,
        subject: 'New idea posted',
        textBody: `A new idea was posted: ${title}\n\nOpen it on the Admin page: ${baseUrl}/admin#idea-${id}\n`,
      });
      Promise.resolve(sent).then(
        (result) => {
          if (result?.ok !== false) return;
          const kind = Object.values(FAILURE_KINDS).includes(result.kind) ? result.kind : 'unknown';
          const parts = [`kind ${kind}`];
          if (Number.isInteger(result.status)) parts.push(`status ${result.status}`);
          if (Number.isInteger(result.errorCode)) parts.push(`error code ${result.errorCode}`);
          report(parts.join(', '));
        },
        () => report('kind rejected'),
      );
    } catch {
      report('kind threw');
    }
  };

  // Vote totals and the requester's own flag come from the one query. With a
  // null user id (signed out) the EXISTS never matches, so voted is 0.
  const listSelect = `SELECT id, title, description, created_at, status, note,
            (SELECT COUNT(*) FROM votes WHERE votes.idea_id = ideas.id) AS votes,
            EXISTS (SELECT 1 FROM votes WHERE votes.idea_id = ideas.id AND votes.user_id = ?) AS voted
       FROM ideas WHERE merged_into IS NULL ORDER BY `;
  // Two fixed statements; the sort parameter only picks between them.
  const listIdeasBy = {
    votes: db?.prepare(`${listSelect}votes DESC, created_at DESC, id DESC`),
    new: db?.prepare(`${listSelect}created_at DESC, id DESC`),
  };
  const findIdea = db?.prepare('SELECT id FROM ideas WHERE id = ? AND merged_into IS NULL');
  const findIdeaStatus = db?.prepare('SELECT id, status, note, done_at FROM ideas WHERE id = ? AND merged_into IS NULL');
  const updateIdeaStatus = db?.prepare('UPDATE ideas SET status = ?, note = ?, done_at = ? WHERE id = ?');
  const insertStatusHistory = db?.prepare(
    `INSERT INTO idea_history (idea_id, kind, from_status, to_status, from_note, to_note, created_at, changed_by_user_id)
     VALUES (?, 'status', ?, ?, ?, ?, ?, ?)`,
  );
  const listHistory = db?.prepare(
    `SELECT h.id, h.idea_id, i.title AS idea_title, h.kind, h.from_status, h.to_status, h.from_note, h.to_note, h.created_at,
            h.into_idea_id, k.title AS into_idea_title, u.email AS changed_by_email
       FROM idea_history h JOIN ideas i ON i.id = h.idea_id LEFT JOIN ideas k ON k.id = h.into_idea_id
       LEFT JOIN users u ON u.id = h.changed_by_user_id
      ORDER BY h.created_at DESC, h.id DESC`,
  );
  const findMergeIdea = db?.prepare('SELECT id, merged_into FROM ideas WHERE id = ?');
  const copyVotes = db?.prepare('INSERT OR IGNORE INTO votes (user_id, idea_id, created_at) SELECT user_id, ?, created_at FROM votes WHERE idea_id = ?');
  const deleteIdeaVotes = db?.prepare('DELETE FROM votes WHERE idea_id = ?');
  const repointMerged = db?.prepare('UPDATE ideas SET merged_into = ? WHERE merged_into = ?');
  const markMerged = db?.prepare('UPDATE ideas SET merged_into = ? WHERE id = ?');
  const insertMergeHistory = db?.prepare("INSERT INTO idea_history (idea_id, kind, created_at, into_idea_id) VALUES (?, 'merge', ?, ?)");
  const countVotes = db?.prepare('SELECT COUNT(*) AS votes FROM votes WHERE idea_id = ?');
  const listAdminIdeas = db?.prepare('SELECT id, title, status, note FROM ideas WHERE merged_into IS NULL ORDER BY created_at DESC, id DESC');
  const listDone = db?.prepare(
    "SELECT id, title, note, done_at FROM ideas WHERE status = 'done' AND done_at IS NOT NULL ORDER BY done_at DESC, id DESC",
  );
  const insertVote = db?.prepare('INSERT OR IGNORE INTO votes (user_id, idea_id, created_at) VALUES (?, ?, ?)');
  const deleteVote = db?.prepare('DELETE FROM votes WHERE user_id = ? AND idea_id = ?');
  const voteState = db?.prepare(
    `SELECT (SELECT COUNT(*) FROM votes WHERE idea_id = ?) AS votes,
            EXISTS (SELECT 1 FROM votes WHERE idea_id = ? AND user_id = ?) AS voted`,
  );

  const findUser = db?.prepare('SELECT id, email, password_hash, is_admin FROM users WHERE email_fold(email) = email_fold(?)');
  const insertUser = db?.prepare('INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)');

  // Admin rights need Auth0 to be set up: without it nobody is admin, even with
  // an Auth0 session started while the settings were there.
  const authConfigured = () => Boolean(db && auth0?.isConfigured);
  const loadUser = db ? attachUser(db, { adminEnabled: authConfigured }) : null;

  // Later features read the signed-in user ({ id, email } or null) from req.user.
  if (db) app.use('/api', loadUser);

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
    const id = Number(lastInsertRowid);
    res.status(201).json({ id, title, description, created_at, status: 'under_review', note: '', votes: 0, voted: false });
    notifyNewIdea({ id, title });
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
  const startSession = (res, status, userId, email, admin) => {
    const { token } = createSession(db, userId, 'password');
    res.status(status).set('Cache-Control', 'no-store').set('Set-Cookie', sessionCookie(token)).json({ email, admin });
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
      startSession(res, 201, userId, email, false);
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
      startSession(res, 200, user.id, user.email, false); // a password sign-in never gives admin rights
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
    res.set('Cache-Control', 'no-store').json({ email: req.user?.email ?? null, admin: req.user?.isAdmin === true });
  });

  app.get('/api/ideas', (req, res, next) => {
    try {
      const sort = Object.hasOwn(req.query, 'sort') ? req.query.sort : 'votes';
      if (sort !== 'votes' && sort !== 'new') {
        return res.status(400).json({ error: 'sort must be "votes" or "new".' });
      }
      const rows = listIdeasBy[sort].all(req.user?.id ?? null).map((row) => ({ ...row, votes: Number(row.votes), voted: row.voted === 1 }));
      // The body depends on who is asking.
      res.set('Cache-Control', 'no-store').json(rows);
    } catch (err) {
      next(err);
    }
  });

  // Voting. The user always comes from the session (req.user), never from the
  // request. Both routes are idempotent and answer { votes, voted }. They run
  // the same guard chain as sign-out and are not counted by the attempt limit.
  const vote = (add) => (req, res, next) => {
    try {
      if (!req.user) return res.status(401).set('Cache-Control', 'no-store').json({ error: 'Sign in to vote.' });
      const ideaId = /^[1-9]\d{0,15}$/.test(req.params.id) ? Number(req.params.id) : null;
      if (ideaId === null || !Number.isSafeInteger(ideaId) || !findIdea.get(ideaId)) {
        return res.status(404).json({ error: 'That idea does not exist.' });
      }
      // A merge on another connection may commit after the check above, so the
      // check is made again under the write lock, together with the write: a
      // vote is either saved before a merge (and moved by it) or refused.
      let state = null;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (findIdea.get(ideaId)) {
          if (add) insertVote.run(req.user.id, ideaId, new Date().toISOString());
          else deleteVote.run(req.user.id, ideaId);
          state = voteState.get(ideaId, ideaId, req.user.id);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      if (!state) return res.status(404).json({ error: 'That idea does not exist.' });
      res.set('Cache-Control', 'no-store').json({ votes: Number(state.votes), voted: state.voted === 1 });
    } catch (err) {
      next(err);
    }
  };
  app.post('/api/ideas/:id/vote', accountPost, vote(true));
  app.delete('/api/ideas/:id/vote', accountPost, vote(false));

  // Admin routes live under /api/admin because /api/ideas/:id refuses PUT/PATCH/DELETE.
  // Same guard chain as voting, then requireAdmin, then validation, then 404.
  // Read, compare, update and history insert run in one transaction. Never
  // counted by the attempt limit.
  app.post('/api/admin/ideas/:id/status', accountPost, requireAdmin, (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      const { status, note, errors } = validateStatus(req.body);
      if (Object.keys(errors).length > 0) return res.status(400).json({ errors });
      const ideaId = /^[1-9]\d{0,15}$/.test(req.params.id) ? Number(req.params.id) : null;
      if (ideaId === null || !Number.isSafeInteger(ideaId)) return res.status(404).json({ error: 'That idea does not exist.' });

      let result;
      db.exec('BEGIN IMMEDIATE');
      try {
        const before = findIdeaStatus.get(ideaId);
        if (!before) result = null;
        else if (before.status === status && before.note === note) result = { id: before.id, status, note, changed: false };
        else {
          const now = new Date().toISOString();
          let doneAt = null;
          if (status === 'done') doneAt = before.status === 'done' ? (before.done_at ?? now) : now;
          updateIdeaStatus.run(status, note, doneAt, ideaId);
          insertStatusHistory.run(ideaId, before.status, status, before.note, note, now, req.user.id);
          result = { id: before.id, status, note, changed: true };
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      if (!result) return res.status(404).json({ error: 'That idea does not exist.' });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Merge a duplicate (:id) into a kept idea ({ into }). Same guard chain as
  // the status route, never counted by the attempt limit. The existence,
  // self-merge and merged checks (in that order), the vote move and the history insert share one
  // transaction, so racing merges cannot both succeed or form a chain. The
  // answer carries no voter ids or emails.
  const positiveId = (value) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null);
  app.post('/api/admin/ideas/:id/merge', accountPost, requireAdmin, (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      const dupId = /^[1-9]\d{0,15}$/.test(req.params.id) ? Number(req.params.id) : null;
      const keptId = positiveId(req.body?.into);
      if (dupId === null || !Number.isSafeInteger(dupId) || keptId === null) return res.status(404).json({ error: 'That idea does not exist.' });

      let refusal = null;
      let votes = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const dup = findMergeIdea.get(dupId);
        const kept = findMergeIdea.get(keptId);
        if (!dup || !kept) refusal = [404, 'That idea does not exist.'];
        else if (dupId === keptId) refusal = [400, 'An idea cannot be merged into itself.'];
        else if (dup.merged_into !== null) refusal = [409, 'That idea was already merged.'];
        else if (kept.merged_into !== null) refusal = [409, 'Pick an idea that has not been merged.'];
        else {
          copyVotes.run(keptId, dupId);
          deleteIdeaVotes.run(dupId);
          repointMerged.run(keptId, dupId);
          markMerged.run(keptId, dupId);
          insertMergeHistory.run(dupId, new Date().toISOString(), keptId);
          votes = Number(countVotes.get(keptId).votes);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      if (refusal) return res.status(refusal[0]).json({ error: refusal[1] });
      res.json({ id: dupId, into: keptId, votes });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/admin/history', requireAdmin, (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store').json(listHistory.all().map((row) => ({ ...row, id: Number(row.id), idea_id: Number(row.idea_id), into_idea_id: row.into_idea_id === null ? null : Number(row.into_idea_id) })));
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

  // Public changelog: Done ideas by UTC month. Reads only id, title, note and
  // done_at; no sign-in needed, so attachUser does not run.
  app.get('/changelog', (req, res, next) => {
    try {
      res.type('html').send(renderChangelogPage(listDone.all()));
    } catch (err) {
      next(err);
    }
  });

  // Admin sign-in with Auth0 (Authorization Code flow with PKCE). Both routes
  // are before the static files and every answer is no-store. A login attempt
  // is one auth0_login_transactions row keyed by the SHA-256 of a random value
  // that only the browser's login cookie holds (never the verifier or nonce).
  // The state sent to Auth0 is derived from that same value, so it is checked
  // against the cookie and need not be stored. Each attempt works once and for
  // 10 minutes. Accounts are matched only by auth0_sub, never by email, and the
  // callback never creates an account.
  const LOGIN_TTL_MS = LOGIN_MAX_AGE_SECONDS * 1000;
  const loginState = (token) => createHash('sha256').update(`auth0-state:${token}`).digest('base64url');
  const sameText = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  };
  const pruneLogins = db?.prepare('DELETE FROM auth0_login_transactions WHERE expires_at <= ?');
  const insertLogin = db?.prepare(
    'INSERT INTO auth0_login_transactions (key_hash, code_verifier, nonce, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  );
  const takeLogin = db?.prepare(
    'DELETE FROM auth0_login_transactions WHERE key_hash = ? RETURNING code_verifier, nonce, created_at, expires_at',
  );
  const findLinkedAdmin = db?.prepare('SELECT id FROM users WHERE auth0_sub = ? AND is_admin = 1');

  const authPage = (res, status, title, message) => res.status(status).type('html').send(renderAuthPage(title, message));
  const notSetUp = (res) =>
    authPage(res, 503, 'Admin sign-in', "Admin sign-in isn't set up yet. The site owner needs to add the Auth0 settings.");
  const signInFailed = (res, status = 400) => authPage(res, status, 'Sign-in failed', 'Sign-in failed or expired. Start again.');
  app.get('/auth/login', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      // Each request may store a row, so it counts against the sign-up and
      // sign-in attempt limit of this address.
      const result = limiter.hit(addressKey(req.ip));
      if (!result.allowed) {
        return authPage(res.set('Retry-After', String(result.retryAfter)), 429, 'Too many attempts', 'Too many attempts. Please wait a few minutes and try again.');
      }
      if (!authConfigured()) return notSetUp(res);
      const token = newLoginToken();
      const { authorizeUrl, nonce, codeVerifier } = auth0.startLogin({ state: loginState(token) });
      const now = clock();
      pruneLogins.run(now.toISOString());
      insertLogin.run(hashToken(token), codeVerifier, nonce, now.toISOString(), new Date(now.getTime() + LOGIN_TTL_MS).toISOString());
      res.set('Set-Cookie', loginCookie(token)).redirect(303, authorizeUrl);
    } catch (err) {
      console.error(err instanceof Auth0Error ? err.message : err);
      authPage(res, 500, 'Sign-in failed', 'Something went wrong. Start again.');
    }
  });

  app.get('/auth/callback', async (req, res) => {
    res.set('Cache-Control', 'no-store').set('Set-Cookie', clearLoginCookie());
    try {
      if (!authConfigured()) return notSetUp(res);
      const token = readLoginCookie(req.headers.cookie);
      if (!token) return signInFailed(res);
      // Single use: the row is gone before anything else is checked, so a
      // second callback with the same cookie fails even if this one does.
      const row = takeLogin.get(hashToken(token));
      if (!row) return signInFailed(res);
      const now = clock();
      if (row.expires_at <= now.toISOString()) return signInFailed(res);
      const { state, code, error } = req.query;
      if (error !== undefined) return signInFailed(res);
      if (!sameText(state, loginState(token))) return signInFailed(res);
      if (typeof code !== 'string' || code === '') return signInFailed(res);

      let idToken;
      try {
        idToken = await auth0.exchangeCode({ code, codeVerifier: row.code_verifier });
      } catch {
        return signInFailed(res, 502);
      }
      let sub;
      try {
        sub = await auth0.verifyIdToken(idToken, { nonce: row.nonce });
      } catch {
        return signInFailed(res);
      }

      const admin = findLinkedAdmin.get(sub);
      if (!admin) return authPage(res, 403, 'Not the admin', 'This Auth0 account is not the admin for this board.');
      // A password session (or any earlier one) never lingers alongside.
      deleteSession(db, readSessionCookie(req.headers.cookie));
      const { token: sessionToken } = createSession(db, Number(admin.id), 'auth0', new Date(), sub);
      res.append('Set-Cookie', sessionCookie(sessionToken)).redirect(303, '/admin');
    } catch (err) {
      console.error(err instanceof Auth0Error ? err.message : err);
      authPage(res, 500, 'Sign-in failed', 'Something went wrong. Start again.');
    }
  });

  // Admin page, also before the static files. attachUser only runs on /api, so
  // it runs here too. The page lists every idea and the whole history, so only
  // the admin's branch reads them.
  app.get('/admin', loadUser ?? [], (req, res, next) => {
    res.set('Cache-Control', 'no-store').type('html');
    if (!req.user) return res.status(401).send(renderAdminDenied(401));
    if (!req.user.isAdmin) return res.status(403).send(renderAdminDenied(403));
    try {
      res.send(renderAdminPage({ ideas: listAdminIdeas.all(), history: listHistory.all() }));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/weather', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const r = weather ? await weather.get() : null;
      if (!r) return res.status(204).end();
      const { city, temperature, description, icon } = r;
      res.json({ city, temperature, description, icon });
    } catch {
      res.status(204).end();
    }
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

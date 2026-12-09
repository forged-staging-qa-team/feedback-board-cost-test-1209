import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateSync } from 'node:zlib';
import { validateIdea } from '../public/validate.js';

const BODY_LIMIT = 10 * 1024;

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

// Reads the raw request body, refusing it with 413 as soon as more than
// `limit` bytes arrive (or Content-Length says they will), then decodes it.
// Only JSON bodies are kept; anything else is discarded as an empty object.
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
    req.body = body;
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
    try {
      finish(null, decodeBody(req, Buffer.concat(chunks), limit));
    } catch (err) {
      finish(err);
    }
  }
  req.on('data', onData);
  req.on('end', onEnd);
  req.on('error', (err) => finish(httpError(400, err.message)));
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

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp({ db } = {}) {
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
    if (err.status === 413 || err.type === 'entity.too.large') return res.status(413).json({ error: 'That post is too large.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request body is not valid JSON.' });
    if (err.status === 415) return res.status(415).json({ error: 'Send the idea as UTF-8 JSON.' });
    if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'The request could not be read.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  });
  return app;
}

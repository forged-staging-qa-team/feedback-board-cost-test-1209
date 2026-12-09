import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateIdea } from '../public/validate.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp({ db } = {}) {
  const app = express();
  app.locals.db = db;

  const insertIdea = db?.prepare('INSERT INTO ideas (title, description, created_at) VALUES (?, ?, ?)');

  // The 10 kb cap applies to every body, whatever its Content-Type: JSON is
  // parsed, anything else is read (to enforce the cap) and then discarded.
  const isJson = (req) => Boolean(req.is('application/json'));
  const bodyLimit = '10kb';
  const readBody = [
    express.json({ limit: bodyLimit, type: isJson }),
    express.raw({ limit: bodyLimit, type: (req) => !isJson(req) }),
    (req, res, next) => {
      if (Buffer.isBuffer(req.body)) req.body = {};
      next();
    },
  ];

  app.post('/api/ideas', readBody, (req, res) => {
    const { title, description, errors } = validateIdea(req.body);
    if (Object.keys(errors).length > 0) return res.status(400).json({ errors });
    const created_at = new Date().toISOString();
    const { lastInsertRowid } = insertIdea.run(title, description, created_at);
    res.status(201).json({ id: Number(lastInsertRowid), title, description, created_at });
  });

  // Posted ideas are never edited or deleted.
  app.all(['/api/ideas', '/api/ideas/:id'], (req, res, next) => {
    if (['PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      return res.status(405).set('Allow', 'POST').json({ error: 'Ideas cannot be edited or deleted.' });
    }
    next();
  });

  app.use(express.static(publicDir));

  // JSON errors only, never an HTML stack trace.
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'That post is too large.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request body is not valid JSON.' });
    if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'The request could not be read.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  });
  return app;
}

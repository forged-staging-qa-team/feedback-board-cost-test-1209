import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp({ db } = {}) {
  const app = express();
  app.locals.db = db;
  app.use(express.static(publicDir));
  return app;
}

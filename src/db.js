// getBuiltinModule avoids Vite stripping the node: prefix of node:sqlite in tests
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_DATABASE_PATH = 'data/ideas.db';

export function openDatabase(file = process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH) {
  if (file !== ':memory:') mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ideas (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ideas_newest_first ON ideas (created_at DESC, id DESC);
  `);
  return db;
}

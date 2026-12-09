// getBuiltinModule avoids Vite stripping the node: prefix of node:sqlite in tests
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_DATABASE_PATH = 'data/ideas.db';

// Full Unicode case fold for emails. SQLite's NOCASE and lower() only fold
// ASCII, so uniqueness is enforced by an index on this function instead.
export function foldEmail(email) {
  if (typeof email !== 'string') return email;
  return email.normalize('NFC').toUpperCase().toLowerCase().replace(/\u03c2/g, '\u03c3').normalize('NFC');
}

export function openDatabase(file = process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH) {
  if (file !== ':memory:') mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  // Must be registered on every connection before users is written to.
  db.function('email_fold', { deterministic: true }, foldEmail);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ideas (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ideas_newest_first ON ideas (created_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_folded ON users (email_fold(email));
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions (expires_at);
  `);
  return db;
}

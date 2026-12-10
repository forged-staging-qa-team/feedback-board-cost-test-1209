// getBuiltinModule avoids Vite stripping the node: prefix of node:sqlite in tests
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_DATABASE_PATH = 'data/ideas.db';

// Unicode full case folding (CaseFolding.txt, status C+F) of one code point.
// Lower, upper, lower again yields the fold for every code point except the
// dotless i (which folds to itself, not to i) and Cherokee (which folds to
// its capitals). Mapping one code point at a time keeps it context-free, so
// a final sigma folds like any other sigma.
function foldCodePoint(c) {
  if (c === '\u0131') return c;
  if (/\p{Script=Cherokee}/u.test(c)) return c.toUpperCase();
  return c.toLowerCase().toUpperCase().toLowerCase();
}

// Canonical caseless form of an email: NFD, full case fold, then NFC, so
// emails that differ only by letter case in any alphabet fold the same while
// distinct letters (such as dotless i and i) stay apart. SQLite's NOCASE and
// lower() only fold ASCII, so uniqueness is enforced by an index on this.
export function foldEmail(email) {
  if (typeof email !== 'string') return email;
  return Array.from(email.normalize('NFD'), foldCodePoint).join('').normalize('NFC');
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
    CREATE TABLE IF NOT EXISTS votes (
      user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      idea_id INTEGER NOT NULL REFERENCES ideas (id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, idea_id)
    );
    CREATE INDEX IF NOT EXISTS votes_idea_id ON votes (idea_id);
  `);
  // Idempotent upgrade: databases created before admin existed lack the column.
  // ALTER TABLE ADD COLUMN keeps every row as is (no table rebuild or copy).
  if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'is_admin')) {
    db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
  }
  // Idempotent upgrade: Auth0 user id linked to an account by a server command (never by sign-up).
  if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'auth0_sub')) {
    db.exec('ALTER TABLE users ADD COLUMN auth0_sub TEXT');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_auth0_sub ON users (auth0_sub) WHERE auth0_sub IS NOT NULL');
  // Idempotent upgrade: how a session started. Rows that exist at upgrade become
  // 'password' (the default), so an old admin session loses admin rights.
  if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'method')) {
    db.exec("ALTER TABLE sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'password' CHECK (method IN ('password', 'auth0'))");
  }
  // Idempotent upgrade: the Auth0 user id an 'auth0' session signed in as.
  // Admin rights need it to equal the account's current users.auth0_sub. NULL
  // for password sessions, old rows and unbound (revoked) Auth0 sessions.
  if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'auth0_sub')) {
    db.exec('ALTER TABLE sessions ADD COLUMN auth0_sub TEXT');
  }
  // Any change to an account's Auth0 link (relink, clear, transfer away, by
  // set-admin or by hand) unbinds that account's Auth0 sessions of any other
  // identity for good: they stay signed in as voters but never give admin
  // rights again, even if that old link is restored later.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS users_auth0_sub_unbinds_sessions
    AFTER UPDATE OF auth0_sub ON users
    WHEN OLD.auth0_sub IS NOT NEW.auth0_sub
    BEGIN
      UPDATE sessions SET auth0_sub = NULL
      WHERE user_id = NEW.id AND auth0_sub IS NOT NULL AND auth0_sub IS NOT NEW.auth0_sub;
    END;
  `);
  // Short-lived Auth0 login transactions. The key is the SHA-256 hash of a random
  // value (never the raw value, like sessions.token_hash).
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth0_login_transactions (
      key_hash TEXT PRIMARY KEY,
      code_verifier TEXT NOT NULL,
      nonce TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS auth0_login_transactions_expires_at ON auth0_login_transactions (expires_at);
  `);
  // Idempotent upgrade: status, public note and done date on ideas.
  const ideaCols = db.prepare('PRAGMA table_info(ideas)').all().map((c) => c.name);
  if (!ideaCols.includes('status')) {
    db.exec(`ALTER TABLE ideas ADD COLUMN status TEXT NOT NULL DEFAULT 'under_review'
      CHECK (status IN ('under_review', 'planned', 'in_progress', 'done'))`);
  }
  if (!ideaCols.includes('note')) db.exec("ALTER TABLE ideas ADD COLUMN note TEXT NOT NULL DEFAULT ''");
  if (!ideaCols.includes('done_at')) db.exec('ALTER TABLE ideas ADD COLUMN done_at TEXT');
  if (!ideaCols.includes('merged_into')) db.exec('ALTER TABLE ideas ADD COLUMN merged_into INTEGER REFERENCES ideas (id)');
  // Admin-only history; status rows note the admin account (changed_by_user_id, added below).
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idea_id INTEGER NOT NULL REFERENCES ideas (id),
      kind TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      from_note TEXT,
      to_note TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idea_history_newest_first ON idea_history (created_at DESC, id DESC);
  `);
  // Kept idea of a merge row (kind 'merge'); NULL on status rows.
  if (!db.prepare('PRAGMA table_info(idea_history)').all().some((c) => c.name === 'into_idea_id')) {
    db.exec('ALTER TABLE idea_history ADD COLUMN into_idea_id INTEGER REFERENCES ideas (id)');
  }
  // Admin account that saved a status change; NULL on older rows and on merge rows.
  if (!db.prepare('PRAGMA table_info(idea_history)').all().some((c) => c.name === 'changed_by_user_id')) {
    db.exec('ALTER TABLE idea_history ADD COLUMN changed_by_user_id INTEGER REFERENCES users (id)');
  }
  // At most one admin, enforced by the database itself.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_one_admin ON users (is_admin) WHERE is_admin = 1');
  return db;
}

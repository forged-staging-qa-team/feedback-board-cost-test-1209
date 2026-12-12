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

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

// Sessions table, in its final form. method is how the session started; a
// 'clerk' session is bound to the Clerk user id it signed in as (NULL for
// password sessions and for Clerk sessions unbound by a link change).
const SESSIONS_TABLE = `
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT 'password' CHECK (method IN ('password', 'clerk')),
      clerk_user_id TEXT
    `;
const SESSION_COLUMNS = ['token_hash', 'user_id', 'created_at', 'expires_at', 'method', 'clerk_user_id'];

function migrate(db) {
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
    CREATE TABLE IF NOT EXISTS sessions (${SESSIONS_TABLE});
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
  if (!columns(db, 'users').includes('is_admin')) {
    db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
  }
  // Idempotent upgrade: Clerk user id linked to an account by a server command
  // (never by sign-up). Unique when set; NULL for every other account.
  if (!columns(db, 'users').includes('clerk_user_id')) {
    db.exec('ALTER TABLE users ADD COLUMN clerk_user_id TEXT');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_clerk_user_id ON users (clerk_user_id) WHERE clerk_user_id IS NOT NULL');
  // Idempotent upgrade away from Auth0. The trigger and the index read
  // users.auth0_sub, so DROP COLUMN fails until both are gone.
  db.exec('DROP TRIGGER IF EXISTS users_auth0_sub_unbinds_sessions');
  db.exec('DROP INDEX IF EXISTS users_auth0_sub');
  if (columns(db, 'users').includes('auth0_sub')) db.exec('ALTER TABLE users DROP COLUMN auth0_sub');
  db.exec('DROP INDEX IF EXISTS auth0_login_transactions_expires_at');
  db.exec('DROP TABLE IF EXISTS auth0_login_transactions');
  // Idempotent upgrade: sessions.method is CHECK-limited to 'password' and
  // 'clerk', and a 'clerk' session is bound to one Clerk user id. SQLite cannot
  // change a CHECK in place, so an older sessions table (no method, or the
  // Auth0 method and binding) is rebuilt. Every row keeps its token hash,
  // account, created_at and expires_at; each becomes a 'password' session with
  // no binding, so former Auth0 sessions stay signed in as voters only.
  if (columns(db, 'sessions').join() !== SESSION_COLUMNS.join()) {
    db.exec(`CREATE TABLE sessions_new (${SESSIONS_TABLE})`);
    // Every row is copied, none filtered out (foreign keys are off while this
    // runs, see openDatabase). A row whose account no longer exists is checked
    // for below and refuses the whole upgrade instead.
    db.exec(`
      INSERT INTO sessions_new (token_hash, user_id, created_at, expires_at)
      SELECT token_hash, user_id, created_at, expires_at FROM sessions
    `);
    const copied = db.prepare('SELECT COUNT(*) AS c FROM sessions_new').get().c;
    const existing = db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c;
    if (copied !== existing) throw new Error(`sessions rebuild copied ${copied} of ${existing} rows`);
    // Nothing references sessions, so dropping it deletes no other rows, and the
    // rename keeps sessions_new's own foreign key to users (ON DELETE CASCADE).
    db.exec('DROP TABLE sessions');
    db.exec('ALTER TABLE sessions_new RENAME TO sessions');
    db.exec('CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions (expires_at)');
    // A session left behind by a deleted account (only possible from a
    // connection that had foreign keys off) must never be committed: SQLite can
    // give its account id to the next sign-up, and the old token would then sign
    // in as that new person. Refusing rolls the whole upgrade back, so the file
    // keeps its old schema and rows until a person removes those sessions.
    const orphans = db.prepare('PRAGMA foreign_key_check(sessions)').all().length;
    if (orphans > 0) {
      throw new Error(
        `Database upgrade refused: ${orphans} sign-in session(s) belong to accounts that no longer exist. ` +
          'Remove them with: DELETE FROM sessions WHERE user_id NOT IN (SELECT id FROM users); then start again.',
      );
    }
  }
  // Any change to an account's Clerk link (relink, clear, transfer away, by
  // set-admin or by hand) unbinds that account's Clerk sessions of any other
  // identity for good: they stay signed in as voters but never give admin
  // rights again, even if that old link is restored later.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS users_clerk_user_id_unbinds_sessions
    AFTER UPDATE OF clerk_user_id ON users
    WHEN OLD.clerk_user_id IS NOT NEW.clerk_user_id
    BEGIN
      UPDATE sessions SET clerk_user_id = NULL
      WHERE user_id = NEW.id AND clerk_user_id IS NOT NULL AND clerk_user_id IS NOT NEW.clerk_user_id;
    END;
  `);
  // Idempotent upgrade: status, public note and done date on ideas.
  const ideaCols = columns(db, 'ideas');
  if (!ideaCols.includes('status')) {
    db.exec(`ALTER TABLE ideas ADD COLUMN status TEXT NOT NULL DEFAULT 'under_review'
      CHECK (status IN ('under_review', 'planned', 'in_progress', 'done'))`);
  }
  if (!ideaCols.includes('note')) db.exec("ALTER TABLE ideas ADD COLUMN note TEXT NOT NULL DEFAULT ''");
  if (!ideaCols.includes('done_at')) db.exec('ALTER TABLE ideas ADD COLUMN done_at TEXT');
  if (!ideaCols.includes('merged_into')) db.exec('ALTER TABLE ideas ADD COLUMN merged_into INTEGER REFERENCES ideas (id)');
  if (!ideaCols.includes('summary')) db.exec('ALTER TABLE ideas ADD COLUMN summary TEXT');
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
  if (!columns(db, 'idea_history').includes('into_idea_id')) {
    db.exec('ALTER TABLE idea_history ADD COLUMN into_idea_id INTEGER REFERENCES ideas (id)');
  }
  // Admin account that saved a status change; NULL on older rows and on merge rows.
  if (!columns(db, 'idea_history').includes('changed_by_user_id')) {
    db.exec('ALTER TABLE idea_history ADD COLUMN changed_by_user_id INTEGER REFERENCES users (id)');
  }
  // At most one admin, enforced by the database itself.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_one_admin ON users (is_admin) WHERE is_admin = 1');
}

export function openDatabase(file = process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH) {
  if (file !== ':memory:') mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  // Must be registered on every connection before users is written to.
  db.function('email_fold', { deterministic: true }, foldEmail);
  // The whole schema setup and upgrade runs in one transaction that takes the
  // write lock before reading the schema (set-admin can open the same file
  // while the server runs). A failure rolls back to the old schema and rows.
  // A writer on another connection is waited for (up to 5 s) instead of failing
  // at once; the wait is turned back off afterwards, as before.
  // Foreign keys are off during the upgrade (SQLite's own procedure for
  // rebuilding a table; the pragma cannot change inside a transaction), so the
  // sessions rebuild copies every row and DROP/RENAME delete nothing. They are
  // turned back on once it commits.
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    migrate(db);
    db.exec('COMMIT');
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('PRAGMA foreign_keys = ON');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
    throw err;
  }
  return db;
}

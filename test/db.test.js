import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase, foldEmail } from '../src/db.js';
import { createApp } from '../src/app.js';
import { hashToken, createSession } from '../src/auth.js';
import { JSDOM } from 'jsdom';
import { setAdmin } from '../scripts/set-admin.js';
import { clerkCookie, testAuth0 } from './helpers/clerk-session.js';

const cols = (db) => db.prepare('PRAGMA table_info(ideas)').all().map((c) => c.name);

describe('db', () => {
  it('creates ideas table with anonymous columns', () => {
    expect(cols(openDatabase(':memory:'))).toEqual(['id', 'title', 'description', 'created_at', 'status', 'note', 'done_at', 'merged_into']);
  });
  it('uses DATABASE_PATH, creating parent folder', () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'fb-')), 'sub', 'x.db');
    process.env.DATABASE_PATH = f;
    const db = openDatabase();
    delete process.env.DATABASE_PATH;
    expect(existsSync(f)).toBe(true);
    expect(cols(db)).toContain('title');
  });
  it('defaults to data/ideas.db', () => {
    delete process.env.DATABASE_PATH;
    const db = openDatabase(undefined);
    expect(existsSync('data/ideas.db')).toBe(true);
    expect(cols(db)).toContain('title');
  });
  it('has newest-first index', () => {
    const db = openDatabase(':memory:');
    expect(db.prepare('PRAGMA index_info(ideas_newest_first)').all().map((c) => c.name)).toEqual(['created_at', 'id']);
  });
});

describe('users and sessions', () => {
  it('adds tables to an existing db, keeping ideas, and reopens', () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'fb-')), 'old.db');
    const old = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(f);
    old.exec("CREATE TABLE ideas (id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, created_at TEXT NOT NULL); INSERT INTO ideas VALUES (1,'t','d','2024-01-01')");
    old.close();
    openDatabase(f).close();
    const db = openDatabase(f);
    expect(db.prepare('SELECT * FROM ideas').all().map((r) => ({ ...r }))).toEqual([{ id: 1, title: 't', description: 'd', created_at: '2024-01-01', status: 'under_review', note: '', done_at: null, merged_into: null }]);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(['users', 'sessions']));
    expect(db.prepare('PRAGMA index_info(sessions_expires_at)').all().map((c) => c.name)).toEqual(['expires_at']);
  });
  it('refuses emails differing only by case', () => {
    const db = openDatabase(':memory:');
    const ins = db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES (?, 'h', 'now')");
    ins.run('a@b.co');
    expect(() => ins.run('A@B.co')).toThrow();
  });
  it.each([
    ['é@example.com', 'É@example.com'],
    ['ÉMILE@EXAMPLE.COM', 'émile@example.com'],
    ['jürgen@example.de', 'JÜRGEN@example.de'],
    ['σοφία@example.gr', 'ΣΟΦΊΑ@example.gr'],
    ['иван@example.ru', 'ИВАН@example.ru'],
    ['straße@example.de', 'STRASSE@example.de'],
    ['e\u0301@example.com', 'É@example.com'],
  ])('refuses non-ASCII emails differing only by case: %s vs %s', (a, b) => {
    const db = openDatabase(':memory:');
    const ins = db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES (?, 'h', 'now')");
    ins.run(a);
    expect(() => ins.run(b)).toThrow(/UNIQUE/);
    expect(db.prepare('SELECT COUNT(*) c FROM users').get().c).toBe(1);
  });
  it.each([
    ['ẞ@example.com', 'ß@example.com'],
    ['ß@example.com', 'ẞ@example.com'],
    ['ẞ@example.com', 'SS@example.com'],
    ['ss@example.com', 'ß@example.com'],
    ['ſ@example.com', 's@example.com'],
    ['ﬁ@example.com', 'FI@example.com'],
    ['µ@example.com', 'Μ@example.com'],
    ['ς@example.com', 'Σ@example.com'],
    ['ᏸ@example.com', 'Ᏸ@example.com'],
    ['ꭰ@example.com', 'Ꭰ@example.com'],
    ['İ@example.com', 'i\u0307@example.com'],
  ])('refuses emails equal under Unicode case folding: %s vs %s', (a, b) => {
    const db = openDatabase(':memory:');
    const ins = db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES (?, 'h', 'now')");
    ins.run(a);
    expect(() => ins.run(b)).toThrow(/UNIQUE/);
    expect(db.prepare('SELECT COUNT(*) c FROM users').get().c).toBe(1);
  });
  it.each([
    ['ı@example.com', 'i@example.com'],
    ['i@example.com', 'ı@example.com'],
    ['ı@example.com', 'I@example.com'],
    ['İ@example.com', 'i@example.com'],
    ['İ@example.com', 'ı@example.com'],
    ['ǰ@example.com', 'j@example.com'],
  ])('accepts emails that Unicode case folding keeps apart: %s and %s', (a, b) => {
    const db = openDatabase(':memory:');
    const ins = db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES (?, 'h', 'now')");
    ins.run(a);
    ins.run(b);
    expect(db.prepare('SELECT email FROM users ORDER BY id').all().map((r) => r.email)).toEqual([a, b]);
  });
  it('folds case the way Unicode full case folding does', () => {
    expect(foldEmail('ẞ')).toBe('ss');
    expect(foldEmail('ß')).toBe('ss');
    expect(foldEmail('ı')).toBe('ı');
    expect(foldEmail('I')).toBe('i');
    expect(foldEmail('İ')).toBe('i\u0307');
    expect(foldEmail('ΣΟΦΊΑ')).toBe(foldEmail('σοφίας'.slice(0, 5)));
    expect(foldEmail('Ꭰ')).toBe('Ꭰ');
    expect(foldEmail('ꭰ')).toBe('Ꭰ');
  });
  it('accepts distinct non-ASCII emails and keeps the email as typed', () => {
    const db = openDatabase(':memory:');
    const ins = db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES (?, 'h', 'now')");
    for (const e of ['é@example.com', 'e@example.com', 'è@example.com', 'Ünal@example.com', 'unal@example.com']) ins.run(e);
    expect(db.prepare('SELECT email FROM users ORDER BY id').all().map((r) => r.email))
      .toEqual(['é@example.com', 'e@example.com', 'è@example.com', 'Ünal@example.com', 'unal@example.com']);
  });
  it('keeps refusing case-only duplicates after reopening a file', () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'fb-')), 'u.db');
    const first = openDatabase(f);
    first.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('é@example.com', 'h', 'now')").run();
    first.close();
    const db = openDatabase(f);
    expect(() => db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('É@EXAMPLE.COM', 'h', 'now')").run()).toThrow(/UNIQUE/);
  });
  it('enforces foreign keys and cascades', () => {
    const db = openDatabase(':memory:');
    expect(db.prepare('PRAGMA foreign_keys').get().foreign_keys).toBe(1);
    const s = db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('x', ?, 'n', 'e')");
    expect(() => s.run(999)).toThrow();
    db.prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (1,'a@b.co','h','n')").run();
    s.run(1);
    db.prepare('DELETE FROM users WHERE id = 1').run();
    expect(db.prepare('SELECT COUNT(*) c FROM sessions').get().c).toBe(0);
  });
});

describe('votes', () => {
  const seed = (db) => {
    for (const id of [1, 2]) db.prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?,?,'h','n')").run(id, `u${id}@b.co`);
    for (const id of [1, 2]) db.prepare("INSERT INTO ideas (id, title, description, created_at) VALUES (?,'t','d','n')").run(id);
  };
  const vote = (db, u, i) => db.prepare("INSERT INTO votes (user_id, idea_id, created_at) VALUES (?,?,'n')").run(u, i);
  it('allows one vote per user per idea', () => {
    const db = openDatabase(':memory:');
    seed(db);
    vote(db, 1, 1);
    expect(() => vote(db, 1, 1)).toThrow(/UNIQUE|PRIMARY/);
    vote(db, 1, 2);
    vote(db, 2, 1);
    expect(db.prepare('SELECT COUNT(*) c FROM votes').get().c).toBe(3);
  });
  it('refuses unknown users or ideas and cascades', () => {
    const db = openDatabase(':memory:');
    seed(db);
    expect(() => vote(db, 99, 1)).toThrow();
    expect(() => vote(db, 1, 99)).toThrow();
    vote(db, 1, 1);
    vote(db, 2, 1);
    db.prepare('DELETE FROM users WHERE id = 1').run();
    expect(db.prepare('SELECT user_id FROM votes').all().map((r) => r.user_id)).toEqual([2]);
    db.prepare('DELETE FROM ideas WHERE id = 1').run();
    expect(db.prepare('SELECT COUNT(*) c FROM votes').get().c).toBe(0);
  });
  it('has an idea_id index', () => {
    const db = openDatabase(':memory:');
    expect(db.prepare('PRAGMA index_list(votes)').all().some((i) => i.name === 'votes_idea_id')).toBe(true);
  });
  it('adds votes to an existing file, keeps rows, reopens', () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'fb-')), 'v.db');
    const first = openDatabase(f);
    seed(first);
    first.exec("DROP TABLE votes; INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('x',1,'n','e')");
    first.close();
    for (let k = 0; k < 2; k++) {
      const db = openDatabase(f);
      expect(db.prepare('SELECT COUNT(*) c FROM votes').get().c).toBe(0);
      expect(db.prepare('SELECT COUNT(*) c FROM users').get().c).toBe(2);
      expect(db.prepare('SELECT COUNT(*) c FROM ideas').get().c).toBe(2);
      expect(db.prepare('SELECT COUNT(*) c FROM sessions').get().c).toBe(1);
      db.close();
    }
  });
});

describe('app', () => {
  it('serves public/', async () => {
    const res = await request(createApp({ db: openDatabase(':memory:') })).get('/');
    expect(res.status).toBe(200);
  });
});

describe('admin flag', () => {
  const DatabaseSync = process.getBuiltinModule('node:sqlite').DatabaseSync;
  const oldDb = () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'fb-')), 'old.db');
    const old = new DatabaseSync(f);
    old.exec(`
      CREATE TABLE ideas (id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE votes (user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE, idea_id INTEGER NOT NULL REFERENCES ideas (id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY (user_id, idea_id));
      INSERT INTO ideas VALUES (1,'t','d','2024-01-01');
      INSERT INTO users VALUES (1,'a@b.co','h1','2024-01-02'), (2,'c@d.co','h2','2024-01-03');
      INSERT INTO sessions VALUES ('tok',1,'2024-01-04','2024-02-04');
      INSERT INTO votes VALUES (1,1,'2024-01-05'), (2,1,'2024-01-06');
    `);
    old.close();
    return f;
  };
  const rows = (db, t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all().map((r) => ({ ...r }));
  // A database exactly as openDatabase left it while admin sign-in used Auth0,
  // with password and Auth0 sessions, a linked admin, a pending login and history.
  const auth0Db = () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'fb-')), 'auth0.db');
    const old = new DatabaseSync(f);
    old.function('email_fold', { deterministic: true }, foldEmail);
    old.exec(`
      CREATE TABLE ideas (id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, created_at TEXT NOT NULL
        , status TEXT NOT NULL DEFAULT 'under_review' CHECK (status IN ('under_review', 'planned', 'in_progress', 'done')),
        note TEXT NOT NULL DEFAULT '', done_at TEXT, merged_into INTEGER REFERENCES ideas (id));
      CREATE INDEX ideas_newest_first ON ideas (created_at DESC, id DESC);
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL
        , is_admin INTEGER NOT NULL DEFAULT 0, auth0_sub TEXT);
      CREATE UNIQUE INDEX users_email_folded ON users (email_fold(email));
      CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
        , method TEXT NOT NULL DEFAULT 'password' CHECK (method IN ('password', 'auth0')), auth0_sub TEXT);
      CREATE INDEX sessions_expires_at ON sessions (expires_at);
      CREATE TABLE votes (user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE, idea_id INTEGER NOT NULL REFERENCES ideas (id) ON DELETE CASCADE,
        created_at TEXT NOT NULL, PRIMARY KEY (user_id, idea_id));
      CREATE INDEX votes_idea_id ON votes (idea_id);
      CREATE UNIQUE INDEX users_auth0_sub ON users (auth0_sub) WHERE auth0_sub IS NOT NULL;
      CREATE TRIGGER users_auth0_sub_unbinds_sessions AFTER UPDATE OF auth0_sub ON users WHEN OLD.auth0_sub IS NOT NEW.auth0_sub
      BEGIN
        UPDATE sessions SET auth0_sub = NULL WHERE user_id = NEW.id AND auth0_sub IS NOT NULL AND auth0_sub IS NOT NEW.auth0_sub;
      END;
      CREATE TABLE auth0_login_transactions (key_hash TEXT PRIMARY KEY, code_verifier TEXT NOT NULL, nonce TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE INDEX auth0_login_transactions_expires_at ON auth0_login_transactions (expires_at);
      CREATE TABLE idea_history (id INTEGER PRIMARY KEY AUTOINCREMENT, idea_id INTEGER NOT NULL REFERENCES ideas (id), kind TEXT NOT NULL,
        from_status TEXT, to_status TEXT, from_note TEXT, to_note TEXT, created_at TEXT NOT NULL
        , into_idea_id INTEGER REFERENCES ideas (id), changed_by_user_id INTEGER REFERENCES users (id));
      CREATE INDEX idea_history_newest_first ON idea_history (created_at DESC, id DESC);
      CREATE UNIQUE INDEX users_one_admin ON users (is_admin) WHERE is_admin = 1;
      INSERT INTO ideas (id, title, description, created_at, status) VALUES (1,'Dark mode','Please','2024-01-01','planned');
      INSERT INTO users VALUES (1,'admin@b.co','h1','2024-01-02',1,'auth0|admin'), (2,'c@d.co','h2','2024-01-03',0,NULL);
      INSERT INTO sessions VALUES
        ('pw-admin',1,'2024-01-04','2999-02-04','password',NULL),
        ('pw-voter',2,'2024-01-05','2999-02-05','password',NULL),
        ('a0-admin',1,'2024-01-06','2999-02-06','auth0','auth0|admin'),
        ('a0-unbound',1,'2024-01-07','2999-02-07','auth0',NULL);
      INSERT INTO votes VALUES (2,1,'2024-01-08');
      INSERT INTO auth0_login_transactions VALUES ('k','v','n','2024-01-09','2999-01-01');
      INSERT INTO idea_history (idea_id, kind, from_status, to_status, from_note, to_note, created_at, changed_by_user_id) VALUES
        (1,'status','under_review','planned','','Soon','2024-02-01T00:00:00.000Z',1),
        (1,'status','planned','planned','Soon','','2024-02-02T00:00:00.000Z',NULL);
    `);
    old.close();
    return f;
  };

  it('adds is_admin to a pre-existing database, all accounts not admin, other rows unchanged, and reopens', () => {
    const f = oldDb();
    const first = openDatabase(f);
    const info = first.prepare('PRAGMA table_info(users)').all().find((c) => c.name === 'is_admin');
    expect(info).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '0' });
    expect(rows(first, 'users')).toEqual([
      { id: 1, email: 'a@b.co', password_hash: 'h1', created_at: '2024-01-02', is_admin: 0, clerk_user_id: null },
      { id: 2, email: 'c@d.co', password_hash: 'h2', created_at: '2024-01-03', is_admin: 0, clerk_user_id: null },
    ]);
    first.close();
    const db = openDatabase(f);
    expect(rows(db, 'ideas')).toEqual([{ id: 1, title: 't', description: 'd', created_at: '2024-01-01', status: 'under_review', note: '', done_at: null, merged_into: null }]);
    expect(rows(db, 'sessions')).toEqual([{ token_hash: 'tok', user_id: 1, created_at: '2024-01-04', expires_at: '2024-02-04', method: 'password', clerk_user_id: null }]);
    expect(rows(db, 'votes')).toEqual([
      { user_id: 1, idea_id: 1, created_at: '2024-01-05' },
      { user_id: 2, idea_id: 1, created_at: '2024-01-06' },
    ]);
    expect(db.prepare('SELECT COUNT(*) c FROM users WHERE is_admin = 0').get().c).toBe(2);
  });

  it('has the column on a fresh database, with new users not admin by default', () => {
    const db = openDatabase(':memory:');
    db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('a@b.co', 'h', 'now')").run();
    expect(db.prepare('SELECT is_admin FROM users').get().is_admin).toBe(0);
  });

  it('refuses a second admin but allows many non-admins', () => {
    const db = openDatabase(':memory:');
    const ins = db.prepare("INSERT INTO users (email, password_hash, created_at, is_admin) VALUES (?, 'h', 'now', ?)");
    ins.run('a@b.co', 1);
    ins.run('b@b.co', 0);
    ins.run('c@b.co', 0);
    expect(() => ins.run('d@b.co', 1)).toThrow(/UNIQUE/);
    expect(() => db.prepare("UPDATE users SET is_admin = 1 WHERE email = 'b@b.co'").run()).toThrow(/UNIQUE/);
    expect(db.prepare('SELECT COUNT(*) c FROM users WHERE is_admin = 1').get().c).toBe(1);
  });

  it('adds sessions.method: every old session row is kept as a password session, and reopening does not fail', () => {
    const f = oldDb();
    const first = openDatabase(f);
    first.exec("UPDATE users SET is_admin = 1, clerk_user_id = 'user_a' WHERE id = 1");
    const col = first.prepare('PRAGMA table_info(sessions)').all().find((c) => c.name === 'method');
    expect(col).toMatchObject({ type: 'TEXT', notnull: 1, dflt_value: "'password'" });
    first.close();
    for (let k = 0; k < 2; k++) {
      const db = openDatabase(f);
      expect(rows(db, 'sessions')).toEqual([{ token_hash: 'tok', user_id: 1, created_at: '2024-01-04', expires_at: '2024-02-04', method: 'password', clerk_user_id: null }]);
      db.close();
    }
  });

  it('an admin session that existed before the upgrade gets 403 on its next admin request', async () => {
    const f = oldDb();
    const token = 'A'.repeat(43);
    const old = new DatabaseSync(f);
    old.prepare('INSERT INTO sessions VALUES (?, 1, ?, ?)').run(hashToken(token), '2024-01-04', '2999-01-01T00:00:00.000Z');
    old.close();
    const db = openDatabase(f);
    // Admin and linked to Clerk, as it would be after the server command.
    db.exec("UPDATE users SET is_admin = 1, clerk_user_id = 'user_a' WHERE id = 1");
    const res = await request(createApp({ db })).get('/admin').set('Cookie', `session=${token}`);
    expect(res.status).toBe(403);
    expect((await request(createApp({ db })).get('/api/me').set('Cookie', `session=${token}`)).body).toEqual({ email: 'a@b.co', admin: false });
  });

  it('limits sessions.method to password and clerk, defaulting to password', () => {
    for (const db of [openDatabase(':memory:'), openDatabase(oldDb()), openDatabase(auth0Db())]) {
      db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('new@b.co', 'h', 'now')").run();
      const id = db.prepare("SELECT id FROM users WHERE email = 'new@b.co'").get().id;
      const ins = db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at, method) VALUES (?, ?, 'n', 'e', ?)");
      ins.run('t1', id, 'password');
      ins.run('t2', id, 'clerk');
      expect(() => ins.run('t3', id, 'auth0')).toThrow(/CHECK/);
      expect(() => ins.run('t3', id, 'other')).toThrow(/CHECK/);
      db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('t4', ?, 'n', 'e')").run(id);
      expect(db.prepare("SELECT method, clerk_user_id FROM sessions WHERE token_hash = 't4'").get()).toEqual({ method: 'password', clerk_user_id: null });
      const col = db.prepare('PRAGMA table_info(sessions)').all().find((c) => c.name === 'method');
      expect(col).toMatchObject({ type: 'TEXT', notnull: 1, dflt_value: "'password'" });
    }
  });

  it('has a nullable clerk_user_id, unique when set, and no Auth0 link, on fresh and upgraded databases', () => {
    for (const db of [openDatabase(':memory:'), openDatabase(oldDb()), openDatabase(auth0Db())]) {
      const userCols = db.prepare('PRAGMA table_info(users)').all();
      expect(userCols.find((c) => c.name === 'clerk_user_id')).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null });
      expect(userCols.some((c) => c.name === 'auth0_sub')).toBe(false);
      expect(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name))
        .toEqual(['token_hash', 'user_id', 'created_at', 'expires_at', 'method', 'clerk_user_id']);
      const names = db.prepare('SELECT name FROM sqlite_master').all().map((r) => r.name);
      for (const gone of ['users_auth0_sub', 'users_auth0_sub_unbinds_sessions', 'auth0_login_transactions', 'auth0_login_transactions_expires_at', 'sessions_new']) {
        expect(names).not.toContain(gone);
      }
      expect(names).toEqual(expect.arrayContaining(['users_clerk_user_id', 'users_clerk_user_id_unbinds_sessions', 'sessions_expires_at']));
      const ins = db.prepare("INSERT INTO users (email, password_hash, created_at, clerk_user_id) VALUES (?, 'h', 'now', ?)");
      ins.run('x1@b.co', null);
      ins.run('x2@b.co', null);
      ins.run('x3@b.co', 'user_1');
      expect(() => ins.run('x4@b.co', 'user_1')).toThrow(/UNIQUE/);
      ins.run('x5@b.co', 'user_2');
      expect(() => db.prepare("UPDATE users SET clerk_user_id = 'user_1' WHERE email = 'x5@b.co'").run()).toThrow(/UNIQUE/);
    }
  });

  it('rebuilt sessions keep the foreign key to users with ON DELETE CASCADE and the expiry index', () => {
    for (const db of [openDatabase(':memory:'), openDatabase(oldDb()), openDatabase(auth0Db())]) {
      expect(db.prepare('PRAGMA foreign_key_list(sessions)').all().map((k) => ({ table: k.table, from: k.from, to: k.to, on_delete: k.on_delete })))
        .toEqual([{ table: 'users', from: 'user_id', to: 'id', on_delete: 'CASCADE' }]);
      expect(db.prepare('PRAGMA index_info(sessions_expires_at)').all().map((c) => c.name)).toEqual(['expires_at']);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(() => db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('orphan', 999, 'n', 'e')").run()).toThrow(/FOREIGN KEY/);
      db.prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (50, 'gone@b.co', 'h', 'now')").run();
      db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('g', 50, 'n', 'e')").run();
      db.prepare('DELETE FROM users WHERE id = 50').run();
      expect(db.prepare("SELECT COUNT(*) c FROM sessions WHERE token_hash = 'g'").get().c).toBe(0);
    }
  });

  it('upgrades an Auth0 database: every session kept with its hash, account and expiry, all as password sessions, and reopening changes nothing', () => {
    const f = auth0Db();
    const before = new DatabaseSync(f);
    const oneAdminSql = before.prepare("SELECT sql FROM sqlite_master WHERE name = 'users_one_admin'").get().sql;
    const historyInfo = before.prepare('PRAGMA table_info(idea_history)').all().map((c) => ({ ...c }));
    const historyFks = before.prepare('PRAGMA foreign_key_list(idea_history)').all().map((k) => ({ ...k }));
    const history = rows(before, 'idea_history');
    before.close();
    const db = openDatabase(f);
    expect(rows(db, 'sessions')).toEqual([
      { token_hash: 'pw-admin', user_id: 1, created_at: '2024-01-04', expires_at: '2999-02-04', method: 'password', clerk_user_id: null },
      { token_hash: 'pw-voter', user_id: 2, created_at: '2024-01-05', expires_at: '2999-02-05', method: 'password', clerk_user_id: null },
      { token_hash: 'a0-admin', user_id: 1, created_at: '2024-01-06', expires_at: '2999-02-06', method: 'password', clerk_user_id: null },
      { token_hash: 'a0-unbound', user_id: 1, created_at: '2024-01-07', expires_at: '2999-02-07', method: 'password', clerk_user_id: null },
    ].sort((x, y) => (x.token_hash < y.token_hash ? -1 : 1)));
    expect(rows(db, 'users')).toEqual([
      { id: 1, email: 'admin@b.co', password_hash: 'h1', created_at: '2024-01-02', is_admin: 1, clerk_user_id: null },
      { id: 2, email: 'c@d.co', password_hash: 'h2', created_at: '2024-01-03', is_admin: 0, clerk_user_id: null },
    ]);
    // The one-admin index and the history's changer column are untouched.
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users_one_admin'").get().sql).toBe(oneAdminSql);
    expect(db.prepare('PRAGMA table_info(idea_history)').all().map((c) => ({ ...c }))).toEqual(historyInfo);
    expect(db.prepare('PRAGMA foreign_key_list(idea_history)').all().map((k) => ({ ...k }))).toEqual(historyFks);
    expect(rows(db, 'idea_history')).toEqual(history);
    expect(history.find((h) => h.id === 1).changed_by_user_id).toBe(1);
    expect(rows(db, 'votes')).toEqual([{ user_id: 2, idea_id: 1, created_at: '2024-01-08' }]);
    const snapshot = (d) => ({
      schema: d.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all().map((r) => ({ ...r })),
      data: ['ideas', 'users', 'sessions', 'votes', 'idea_history'].map((t) => rows(d, t)),
    });
    const upgraded = snapshot(db);
    db.close();
    for (let k = 0; k < 2; k++) {
      const again = openDatabase(f);
      expect(snapshot(again)).toEqual(upgraded);
      again.close();
    }
  });

  it('former Auth0 sessions stay signed in as voters after the upgrade, even for the linked admin', async () => {
    const f = auth0Db();
    const db = openDatabase(f);
    const tokens = { pwAdmin: 'P'.repeat(43), a0Admin: 'Q'.repeat(43), pwVoter: 'R'.repeat(43) };
    db.prepare("UPDATE sessions SET token_hash = ? WHERE token_hash = 'pw-admin'").run(hashToken(tokens.pwAdmin));
    db.prepare("UPDATE sessions SET token_hash = ? WHERE token_hash = 'a0-admin'").run(hashToken(tokens.a0Admin));
    db.prepare("UPDATE sessions SET token_hash = ? WHERE token_hash = 'pw-voter'").run(hashToken(tokens.pwVoter));
    // The admin is linked to Clerk, as the server command will do; admin is enabled in the app.
    db.prepare("UPDATE users SET clerk_user_id = 'user_admin' WHERE id = 1").run();
    const app = createApp({ db, auth0: testAuth0() });
    const me = async (token) => (await request(app).get('/api/me').set('Cookie', `session=${token}`)).body;
    expect(await me(tokens.a0Admin)).toEqual({ email: 'admin@b.co', admin: false });
    expect(await me(tokens.pwAdmin)).toEqual({ email: 'admin@b.co', admin: false });
    expect(await me(tokens.pwVoter)).toEqual({ email: 'c@d.co', admin: false });
    expect((await request(app).get('/admin').set('Cookie', `session=${tokens.a0Admin}`)).status).toBe(403);
    // Control: a Clerk session of the same linked admin does get admin rights in this app.
    const { token } = createSession(db, 1, 'clerk', new Date(), 'user_admin');
    expect(await me(token)).toEqual({ email: 'admin@b.co', admin: true });
  });

  it('after an Auth0 upgrade the Admin page and history API still show the admin email on old entries, and none on entries without one', async () => {
    const db = openDatabase(auth0Db());
    setAdmin(db, 'admin@b.co', 'user_admin@b.co');
    const app = createApp({ db, auth0: testAuth0() });
    const cookie = clerkCookie(db, 'admin@b.co');
    const page = await request(app).get('/admin').set('Cookie', cookie);
    expect(page.status).toBe(200);
    const by = [...new JSDOM(page.text).window.document.querySelectorAll('#history-list .history-by')].map((e) => e.textContent);
    expect(by).toEqual(['Changed by admin@b.co']);
    const hist = await request(app).get('/api/admin/history').set('Cookie', cookie);
    expect(hist.status).toBe(200);
    expect(hist.body.map((h) => h.changed_by_email)).toEqual([null, 'admin@b.co']);
    // Moving admin to another account keeps the old entry's email.
    setAdmin(db, 'c@d.co', 'user_c@d.co');
    const next = clerkCookie(db, 'c@d.co');
    const after = await request(app).get('/api/admin/history').set('Cookie', next);
    expect(after.body.map((h) => h.changed_by_email)).toEqual([null, 'admin@b.co']);
    expect((await request(app).get('/admin').set('Cookie', cookie)).status).toBe(403);
  });

  it('refuses the upgrade and keeps the old schema when a session belongs to an account that no longer exists, from both older schemas', () => {
    // Orphaned rows can only be left by a connection that had foreign keys off.
    // Committing one would let its token sign in as whoever next gets that id.
    const cases = [
      { file: auth0Db(), extra: "('orphan-a0',9,'2024-03-01','2999-03-01','auth0','auth0|x'), ('orphan-pw',3,'2024-03-02','2999-03-02','password',NULL)" },
      { file: oldDb(), extra: "('orphan-a0',9,'2024-03-01','2999-03-01'), ('orphan-pw',3,'2024-03-02','2999-03-02')" },
    ];
    const snapshot = (d) => ({
      schema: d.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all().map((r) => ({ ...r })),
      data: ['ideas', 'users', 'sessions', 'votes'].map((t) => rows(d, t)),
    });
    for (const { file, extra } of cases) {
      const old = new DatabaseSync(file, { enableForeignKeyConstraints: false });
      old.exec(`INSERT INTO sessions VALUES ${extra}`);
      const before = snapshot(old);
      old.close();
      for (let k = 0; k < 2; k++) {
        expect(() => openDatabase(file)).toThrow(/2 sign-in session\(s\) belong to accounts that no longer exist/);
        const after = new DatabaseSync(file);
        expect(snapshot(after)).toEqual(before);
        after.close();
      }
    }
  });

  it('an orphaned session token never signs in as the account that later gets its id', async () => {
    const f = auth0Db();
    const token = 'O'.repeat(43);
    const old = new DatabaseSync(f, { enableForeignKeyConstraints: false });
    old.prepare("INSERT INTO sessions VALUES (?, 3, '2024-03-01', '2999-01-01T00:00:00.000Z', 'password', NULL)").run(hashToken(token));
    old.close();
    expect(() => openDatabase(f)).toThrow(/no longer exist/);
    // The operator removes the orphaned sessions as the error says; the upgrade then succeeds.
    const fix = new DatabaseSync(f);
    fix.exec('DELETE FROM sessions WHERE user_id NOT IN (SELECT id FROM users)');
    fix.close();
    const db = openDatabase(f);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const app = createApp({ db });
    const signup = await request(app).post('/api/signup').set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1')
      .send({ email: 'new@b.co', password: 'password123' });
    expect(signup.status).toBe(201);
    expect(db.prepare("SELECT id FROM users WHERE email = 'new@b.co'").get().id).toBe(3);
    const me = await request(app).get('/api/me').set('Cookie', `session=${token}`);
    expect(me.body).toEqual({ email: null, admin: false });
    expect(db.prepare('SELECT COUNT(*) c FROM sessions WHERE token_hash = ?').get(hashToken(token)).c).toBe(0);
  });

  it('a failed upgrade leaves the old schema and every row exactly as they were', () => {
    const f = auth0Db();
    const old = new DatabaseSync(f);
    // A leftover table in the way makes the sessions rebuild fail after the Auth0 column was already dropped.
    old.exec("CREATE TABLE sessions_new (x TEXT, y TEXT); INSERT INTO sessions_new VALUES ('keep', 'me')");
    const snapshot = (d) => ({
      schema: d.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all().map((r) => ({ ...r })),
      data: ['ideas', 'users', 'sessions', 'votes', 'idea_history', 'auth0_login_transactions', 'sessions_new'].map((t) => rows(d, t)),
    });
    const before = snapshot(old);
    old.close();
    expect(() => openDatabase(f)).toThrow(/sessions_new/);
    const after = new DatabaseSync(f);
    expect(snapshot(after)).toEqual(before);
    expect(after.prepare('PRAGMA table_info(users)').all().map((c) => c.name)).toContain('auth0_sub');
    after.close();
  });

  it('unbinds a Clerk session for good whenever its account\'s Clerk link changes, keeping it signed in', () => {
    const db = openDatabase(auth0Db());
    const bound = () => Object.fromEntries(db.prepare("SELECT token_hash, clerk_user_id FROM sessions WHERE method = 'clerk' ORDER BY 1").all().map((r) => [r.token_hash, r.clerk_user_id]));
    db.prepare("UPDATE users SET clerk_user_id = 'user_old' WHERE id = 1").run();
    const ins = db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at, method, clerk_user_id) VALUES (?, ?, 'n', '2999', 'clerk', ?)");
    ins.run('c-old', 1, 'user_old');
    ins.run('c-new', 1, 'user_new');
    ins.run('c-bob', 2, 'user_bob');
    // Setting the same link again changes nothing.
    db.prepare("UPDATE users SET clerk_user_id = 'user_old' WHERE id = 1").run();
    expect(bound()).toEqual({ 'c-bob': 'user_bob', 'c-new': 'user_new', 'c-old': 'user_old' });
    // Relink: sessions of any other id lose their binding; one bound to the new id keeps it; other accounts untouched.
    db.prepare("UPDATE users SET clerk_user_id = 'user_new' WHERE id = 1").run();
    expect(bound()).toEqual({ 'c-bob': 'user_bob', 'c-new': 'user_new', 'c-old': null });
    // Clear, then restore the old link: nothing is bound again.
    db.prepare('UPDATE users SET clerk_user_id = NULL WHERE id = 1').run();
    db.prepare("UPDATE users SET clerk_user_id = 'user_old' WHERE id = 1").run();
    expect(bound()).toEqual({ 'c-bob': 'user_bob', 'c-new': null, 'c-old': null });
    expect(db.prepare("SELECT COUNT(*) c FROM sessions WHERE token_hash LIKE 'c-%'").get().c).toBe(3);
  });

  it('a new account created through sign-up is never admin', async () => {
    const db = openDatabase(':memory:');
    const app = createApp({ db });
    const res = await request(app).post('/api/signup').set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1')
      .send({ email: 'new@example.com', password: 'correct horse' });
    expect(res.status).toBe(201);
    expect(db.prepare('SELECT is_admin, clerk_user_id FROM users').get()).toMatchObject({ is_admin: 0, clerk_user_id: null });
  });
  it('upgrades an old file idempotently and defaults new ideas', () => {
    const DatabaseSync = process.getBuiltinModule('node:sqlite').DatabaseSync;
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'fb-')), 'old.db');
    const old = new DatabaseSync(f);
    old.exec("CREATE TABLE ideas (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT NOT NULL, created_at TEXT NOT NULL); INSERT INTO ideas (title, description, created_at) VALUES ('a','b','2024-01-01T00:00:00.000Z')");
    old.close();
    openDatabase(f).close();
    const db = openDatabase(f);
    expect(db.prepare('SELECT * FROM ideas').all().map((r) => ({ ...r }))).toEqual([
      { id: 1, title: 'a', description: 'b', created_at: '2024-01-01T00:00:00.000Z', status: 'under_review', note: '', done_at: null, merged_into: null },
    ]);
    db.prepare("INSERT INTO ideas (title, description, created_at) VALUES ('c','d','x')").run();
    expect(db.prepare('SELECT status, note, done_at, merged_into FROM ideas WHERE id = 2').get()).toEqual({ status: 'under_review', note: '', done_at: null, merged_into: null });
    expect(() => db.prepare("UPDATE ideas SET status = 'bogus'").run()).toThrow();
  });
  it('upgrades a file from before merges: merged_into and into_idea_id NULL, every row unchanged, reopens', () => {
    // Schema exactly as openDatabase created it before the merge columns existed.
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'fb-')), 'pre-merge.db');
    const old = new DatabaseSync(f);
    old.exec(`
      CREATE TABLE ideas (id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX ideas_newest_first ON ideas (created_at DESC, id DESC);
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE INDEX sessions_expires_at ON sessions (expires_at);
      CREATE TABLE votes (user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE, idea_id INTEGER NOT NULL REFERENCES ideas (id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY (user_id, idea_id));
      CREATE INDEX votes_idea_id ON votes (idea_id);
      ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE ideas ADD COLUMN status TEXT NOT NULL DEFAULT 'under_review'
        CHECK (status IN ('under_review', 'planned', 'in_progress', 'done'));
      ALTER TABLE ideas ADD COLUMN note TEXT NOT NULL DEFAULT '';
      ALTER TABLE ideas ADD COLUMN done_at TEXT;
      CREATE TABLE idea_history (id INTEGER PRIMARY KEY AUTOINCREMENT, idea_id INTEGER NOT NULL REFERENCES ideas (id), kind TEXT NOT NULL,
        from_status TEXT, to_status TEXT, from_note TEXT, to_note TEXT, created_at TEXT NOT NULL);
      CREATE INDEX idea_history_newest_first ON idea_history (created_at DESC, id DESC);
      CREATE UNIQUE INDEX users_one_admin ON users (is_admin) WHERE is_admin = 1;
      INSERT INTO ideas VALUES
        (1,'Dark mode','Please','2024-01-01','done','Shipped in 2.0','2024-03-05T10:00:00.000Z'),
        (2,'Export','CSV too','2024-01-02','planned','',NULL),
        (3,'Same as dark mode','dup','2024-01-03','under_review','',NULL);
      INSERT INTO users VALUES (1,'admin@b.co','h1','2024-01-02',1), (2,'c@d.co','h2','2024-01-03',0);
      INSERT INTO sessions VALUES ('tok',1,'2024-01-04','2024-02-04'), ('tok2',2,'2024-01-05','2024-02-05');
      INSERT INTO votes VALUES (1,1,'2024-01-05'), (2,1,'2024-01-06'), (2,3,'2024-01-07');
      INSERT INTO idea_history (idea_id, kind, from_status, to_status, from_note, to_note, created_at) VALUES
        (1,'status','under_review','planned','','Soon','2024-02-01T00:00:00.000Z'),
        (1,'status','planned','done','Soon','Shipped in 2.0','2024-03-05T10:00:00.000Z'),
        (2,'status','under_review','planned','','','2024-02-02T00:00:00.000Z');
    `);
    old.close();
    const ideas = [
      { id: 1, title: 'Dark mode', description: 'Please', created_at: '2024-01-01', status: 'done', note: 'Shipped in 2.0', done_at: '2024-03-05T10:00:00.000Z', merged_into: null },
      { id: 2, title: 'Export', description: 'CSV too', created_at: '2024-01-02', status: 'planned', note: '', done_at: null, merged_into: null },
      { id: 3, title: 'Same as dark mode', description: 'dup', created_at: '2024-01-03', status: 'under_review', note: '', done_at: null, merged_into: null },
    ];
    const history = [
      { id: 1, idea_id: 1, kind: 'status', from_status: 'under_review', to_status: 'planned', from_note: '', to_note: 'Soon', created_at: '2024-02-01T00:00:00.000Z', into_idea_id: null, changed_by_user_id: null },
      { id: 2, idea_id: 1, kind: 'status', from_status: 'planned', to_status: 'done', from_note: 'Soon', to_note: 'Shipped in 2.0', created_at: '2024-03-05T10:00:00.000Z', into_idea_id: null, changed_by_user_id: null },
      { id: 3, idea_id: 2, kind: 'status', from_status: 'under_review', to_status: 'planned', from_note: '', to_note: '', created_at: '2024-02-02T00:00:00.000Z', into_idea_id: null, changed_by_user_id: null },
    ];
    const users = [
      { id: 1, email: 'admin@b.co', password_hash: 'h1', created_at: '2024-01-02', is_admin: 1, clerk_user_id: null },
      { id: 2, email: 'c@d.co', password_hash: 'h2', created_at: '2024-01-03', is_admin: 0, clerk_user_id: null },
    ];
    const sessions = [
      { token_hash: 'tok', user_id: 1, created_at: '2024-01-04', expires_at: '2024-02-04', method: 'password', clerk_user_id: null },
      { token_hash: 'tok2', user_id: 2, created_at: '2024-01-05', expires_at: '2024-02-05', method: 'password', clerk_user_id: null },
    ];
    const votes = [
      { user_id: 1, idea_id: 1, created_at: '2024-01-05' },
      { user_id: 2, idea_id: 1, created_at: '2024-01-06' },
      { user_id: 2, idea_id: 3, created_at: '2024-01-07' },
    ];
    for (let k = 0; k < 2; k++) {
      const db = openDatabase(f);
      expect(db.prepare('PRAGMA table_info(ideas)').all().find((c) => c.name === 'merged_into'))
        .toMatchObject({ type: 'INTEGER', notnull: 0, dflt_value: null });
      expect(db.prepare('PRAGMA table_info(idea_history)').all().map((c) => c.name))
        .toEqual(['id', 'idea_id', 'kind', 'from_status', 'to_status', 'from_note', 'to_note', 'created_at', 'into_idea_id', 'changed_by_user_id']);
      expect(rows(db, 'ideas')).toEqual(ideas);
      expect(rows(db, 'idea_history')).toEqual(history);
      expect(rows(db, 'users')).toEqual(users);
      expect(rows(db, 'sessions')).toEqual(sessions);
      expect(rows(db, 'votes')).toEqual(votes);
      db.close();
    }
    // An idea inserted without naming the column, as POST /api/ideas does, is not merged.
    const db = openDatabase(f);
    db.prepare("INSERT INTO ideas (title, description, created_at) VALUES ('New','n','2024-04-01')").run();
    expect(db.prepare('SELECT merged_into FROM ideas WHERE id = 4').get().merged_into).toBe(null);
    // A merge row names the kept idea; status rows above keep NULL.
    db.prepare("UPDATE ideas SET merged_into = 1 WHERE id = 3").run();
    db.prepare("INSERT INTO idea_history (idea_id, kind, into_idea_id, created_at) VALUES (3, 'merge', 1, '2024-04-02')").run();
    expect(db.prepare("SELECT idea_id, into_idea_id FROM idea_history WHERE kind = 'merge'").get()).toEqual({ idea_id: 3, into_idea_id: 1 });
    expect(db.prepare('SELECT COUNT(*) c FROM idea_history WHERE into_idea_id IS NULL').get().c).toBe(3);
    expect(() => db.prepare('UPDATE ideas SET merged_into = 99 WHERE id = 2').run()).toThrow(/FOREIGN KEY/);
    // The changer column accepts an existing account and refuses an unknown one.
    db.prepare('UPDATE idea_history SET changed_by_user_id = 1 WHERE id = 1').run();
    expect(db.prepare('SELECT changed_by_user_id FROM idea_history WHERE id = 1').get().changed_by_user_id).toBe(1);
    expect(() => db.prepare('UPDATE idea_history SET changed_by_user_id = 99 WHERE id = 2').run()).toThrow(/FOREIGN KEY/);
  });
  it('has a history table that can name the admin account who changed a status', () => {
    const h = openDatabase(':memory:').prepare('PRAGMA table_info(idea_history)').all().map((c) => c.name);
    expect(h).toEqual(['id', 'idea_id', 'kind', 'from_status', 'to_status', 'from_note', 'to_note', 'created_at', 'into_idea_id', 'changed_by_user_id']);
  });
});

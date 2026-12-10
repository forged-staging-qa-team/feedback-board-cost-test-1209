import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase } from '../src/db.js';
import { setAdmin, runCli } from '../scripts/set-admin.js';

let db;
beforeEach(() => {
  db = openDatabase(':memory:');
  const ins = db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES (?, 'h', 'now')");
  ins.run('Ada@Example.com');
  ins.run('bob@example.com');
});
const admins = () => db.prepare('SELECT email FROM users WHERE is_admin = 1').all().map((r) => r.email);
const count = () => db.prepare('SELECT COUNT(*) c FROM users').get().c;

describe('setAdmin', () => {
  it('makes the account admin when the email is given in another letter case', () => {
    expect(setAdmin(db, 'ADA@example.COM')).toEqual({ ok: true, email: 'Ada@Example.com' });
    expect(admins()).toEqual(['Ada@Example.com']);
  });
  it('matches non-ASCII emails in any letter case', () => {
    db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('Émile@example.com', 'h', 'now')").run();
    expect(setAdmin(db, 'éMILE@example.com').ok).toBe(true);
    expect(admins()).toEqual(['Émile@example.com']);
  });
  it('moves admin to a second email, leaving only that account admin', () => {
    setAdmin(db, 'ada@example.com');
    expect(setAdmin(db, 'bob@example.com').ok).toBe(true);
    expect(admins()).toEqual(['bob@example.com']);
  });
  it('is safe to repeat for the same account', () => {
    setAdmin(db, 'ada@example.com');
    expect(setAdmin(db, 'ada@example.com').ok).toBe(true);
    expect(admins()).toEqual(['Ada@Example.com']);
  });
  it.each([[undefined], [''], ['   ']])('refuses a missing email (%j) and changes nothing', (email) => {
    setAdmin(db, 'bob@example.com');
    const res = setAdmin(db, email);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Usage/);
    expect(admins()).toEqual(['bob@example.com']);
    expect(count()).toBe(2);
  });
  it('refuses an email with no account, creates none and keeps the current admin', () => {
    setAdmin(db, 'bob@example.com');
    const res = setAdmin(db, 'nobody@example.com');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('nobody@example.com');
    expect(admins()).toEqual(['bob@example.com']);
    expect(count()).toBe(2);
  });
  it('rolls back the clearing if setting fails, so the admin stays', () => {
    setAdmin(db, 'bob@example.com');
    db.exec('CREATE TRIGGER fail_set BEFORE UPDATE OF is_admin ON users WHEN NEW.is_admin = 1 BEGIN SELECT RAISE(ABORT, \'boom\'); END');
    expect(() => setAdmin(db, 'ada@example.com')).toThrow(/boom/);
    expect(admins()).toEqual(['bob@example.com']);
    expect(db.isTransaction).toBe(false);
  });
});

describe('runCli', () => {
  const capture = () => {
    const out = { log: [], error: [] };
    return { out, io: { log: (m) => out.log.push(m), error: (m) => out.error.push(m) } };
  };
  it('prints which account is now admin and returns 0', () => {
    const { out, io } = capture();
    expect(runCli(db, ['bob@example.com'], io)).toBe(0);
    expect(out.log).toEqual(['bob@example.com is now the admin.']);
    expect(out.error).toEqual([]);
  });
  it('prints an error and returns non-zero with no email', () => {
    const { out, io } = capture();
    expect(runCli(db, [], io)).toBe(1);
    expect(out.error.join()).toMatch(/Usage/);
    expect(admins()).toEqual([]);
  });
  it('prints an error and returns non-zero for an unknown email', () => {
    setAdmin(db, 'ada@example.com');
    const { out, io } = capture();
    expect(runCli(db, ['nobody@example.com'], io)).toBe(1);
    expect(out.error.join()).toMatch(/No account/);
    expect(admins()).toEqual(['Ada@Example.com']);
    expect(count()).toBe(2);
  });
});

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
const subs = () => Object.fromEntries(db.prepare('SELECT email, clerk_user_id FROM users ORDER BY id').all().map((r) => [r.email, r.clerk_user_id]));
const count = () => db.prepare('SELECT COUNT(*) c FROM users').get().c;

const ADA = 'user_ada1';
const BOB = 'user_bob1';

describe('setAdmin', () => {
  it('makes the account admin when the email is given in another letter case, storing the trimmed id', () => {
    expect(setAdmin(db, 'ADA@example.COM', `  ${ADA}  `)).toEqual({ ok: true, email: 'Ada@Example.com', clerkUserId: ADA });
    expect(admins()).toEqual(['Ada@Example.com']);
    expect(subs()).toEqual({ 'Ada@Example.com': ADA, 'bob@example.com': null });
  });
  it('matches non-ASCII emails in any letter case', () => {
    db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('Émile@example.com', 'h', 'now')").run();
    expect(setAdmin(db, 'éMILE@example.com', 'user_e').ok).toBe(true);
    expect(admins()).toEqual(['Émile@example.com']);
  });
  it('moves admin and the link to a second account, clearing the old one', () => {
    setAdmin(db, 'ada@example.com', ADA);
    expect(setAdmin(db, 'bob@example.com', BOB).ok).toBe(true);
    expect(admins()).toEqual(['bob@example.com']);
    expect(subs()).toEqual({ 'Ada@Example.com': null, 'bob@example.com': BOB });
  });
  it('moves admin away and back again, leaving exactly one holder each time', () => {
    setAdmin(db, 'ada@example.com', ADA);
    setAdmin(db, 'bob@example.com', BOB);
    expect(setAdmin(db, 'ada@example.com', ADA)).toEqual({ ok: true, email: 'Ada@Example.com', clerkUserId: ADA });
    expect(admins()).toEqual(['Ada@Example.com']);
    expect(subs()).toEqual({ 'Ada@Example.com': ADA, 'bob@example.com': null });
  });
  it('is safe to repeat with identical arguments and changes nothing', () => {
    setAdmin(db, 'ada@example.com', ADA);
    const rows = () => db.prepare('SELECT * FROM users ORDER BY id').all();
    const before = rows();
    expect(setAdmin(db, 'ada@example.com', ADA).ok).toBe(true);
    expect(rows()).toEqual(before);
    expect(admins()).toEqual(['Ada@Example.com']);
    expect(subs()['Ada@Example.com']).toBe(ADA);
  });
  it('changes the id when run again for the same account with a new one', () => {
    setAdmin(db, 'ada@example.com', ADA);
    expect(setAdmin(db, 'ada@example.com', 'user_new').ok).toBe(true);
    expect(subs()['Ada@Example.com']).toBe('user_new');
  });
  it.each([[undefined], [''], ['   ']])('refuses a missing email (%j) and changes nothing', (email) => {
    setAdmin(db, 'bob@example.com', BOB);
    const res = setAdmin(db, email, ADA);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Usage/);
    expect(admins()).toEqual(['bob@example.com']);
    expect(subs()['bob@example.com']).toBe(BOB);
    expect(count()).toBe(2);
  });
  it.each([[undefined], [''], ['   '], [42]])('refuses a missing id (%j) and changes nothing', (id) => {
    setAdmin(db, 'bob@example.com', BOB);
    const res = setAdmin(db, 'ada@example.com', id);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Usage/);
    expect(admins()).toEqual(['bob@example.com']);
    expect(subs()).toEqual({ 'Ada@Example.com': null, 'bob@example.com': BOB });
  });
  it('accepts an id of 255 characters and refuses 256', () => {
    expect(setAdmin(db, 'ada@example.com', 'a'.repeat(255)).ok).toBe(true);
    setAdmin(db, 'bob@example.com', BOB);
    const res = setAdmin(db, 'ada@example.com', 'a'.repeat(256));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/1 to 255/);
    expect(admins()).toEqual(['bob@example.com']);
    expect(subs()).toEqual({ 'Ada@Example.com': null, 'bob@example.com': BOB });
  });
  it.each([['user_a\nb'], ['user_a\u0000b'], ['a\u007fb']])('refuses an id with control characters (%j)', (id) => {
    setAdmin(db, 'bob@example.com', BOB);
    const res = setAdmin(db, 'ada@example.com', id);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/control/);
    expect(admins()).toEqual(['bob@example.com']);
    expect(subs()['Ada@Example.com']).toBeNull();
  });
  it.each([['\nuser_a'], ['user_a\n'], ['\tuser_a'], ['user_a\t'], ['\ruser_a'], ['user_a\r'], [' \u0000user_a '], ['user_a\u0085']])('refuses an id with a leading, trailing or embedded control character (%j)', (id) => {
    setAdmin(db, 'bob@example.com', BOB);
    const res = setAdmin(db, 'ada@example.com', id);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/control/);
    expect(admins()).toEqual(['bob@example.com']);
    expect(subs()).toEqual({ 'Ada@Example.com': null, 'bob@example.com': BOB });
  });
  it('refuses an email with no account, creates none and keeps the current admin and link', () => {
    setAdmin(db, 'bob@example.com', BOB);
    const res = setAdmin(db, 'nobody@example.com', 'user_x');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('nobody@example.com');
    expect(admins()).toEqual(['bob@example.com']);
    expect(subs()['bob@example.com']).toBe(BOB);
    expect(count()).toBe(2);
    expect(db.isTransaction).toBe(false);
  });
  it('refuses an id already stored on a different account and keeps the current admin and link', () => {
    setAdmin(db, 'bob@example.com', BOB);
    db.prepare("UPDATE users SET clerk_user_id = 'user_other' WHERE email = 'Ada@Example.com'").run();
    const res = setAdmin(db, 'ada@example.com', BOB);
    expect(res.ok).toBe(false);
    expect(res.error).toContain(BOB);
    expect(res.error).toContain('bob@example.com');
    expect(admins()).toEqual(['bob@example.com']);
    expect(subs()).toEqual({ 'Ada@Example.com': 'user_other', 'bob@example.com': BOB });
    expect(db.isTransaction).toBe(false);
  });
  it('rolls back the clearing if setting fails, so the admin and link stay', () => {
    setAdmin(db, 'bob@example.com', BOB);
    db.exec('CREATE TRIGGER fail_set BEFORE UPDATE OF is_admin ON users WHEN NEW.is_admin = 1 BEGIN SELECT RAISE(ABORT, \'boom\'); END');
    expect(() => setAdmin(db, 'ada@example.com', ADA)).toThrow(/boom/);
    expect(admins()).toEqual(['bob@example.com']);
    expect(subs()).toEqual({ 'Ada@Example.com': null, 'bob@example.com': BOB });
    expect(db.isTransaction).toBe(false);
  });
});

describe('runCli', () => {
  const capture = () => {
    const out = { log: [], error: [] };
    return { out, io: { log: (m) => out.log.push(m), error: (m) => out.error.push(m) } };
  };
  it('prints the account email and Clerk user id and returns 0', () => {
    const { out, io } = capture();
    expect(runCli(db, ['bob@example.com', ` ${BOB} `], io)).toBe(0);
    expect(out.log).toEqual([`bob@example.com is now the admin, linked to the Clerk user id ${BOB}.`]);
    expect(out.error).toEqual([]);
  });
  it.each([['\nuser_new'], ['user_new\n'], ['\tuser_new'], ['user_new\r'], ['user_\tnew']])('returns non-zero and keeps the admin and links for an id with a control character (%j)', (id) => {
    setAdmin(db, 'ada@example.com', ADA);
    const { out, io } = capture();
    expect(runCli(db, ['bob@example.com', id], io)).toBe(1);
    expect(out.error.join()).toMatch(/control/);
    expect(out.log).toEqual([]);
    expect(admins()).toEqual(['Ada@Example.com']);
    expect(subs()).toEqual({ 'Ada@Example.com': ADA, 'bob@example.com': null });
  });
  it('prints an error and returns non-zero with no email', () => {
    const { out, io } = capture();
    expect(runCli(db, [], io)).toBe(1);
    expect(out.error.join()).toMatch(/Usage/);
    expect(admins()).toEqual([]);
  });
  it('prints an error and returns non-zero with no id', () => {
    const { out, io } = capture();
    expect(runCli(db, ['bob@example.com'], io)).toBe(1);
    expect(out.error.join()).toMatch(/Usage: npm run set-admin -- <email> <clerk-user-id>/);
    expect(admins()).toEqual([]);
    expect(out.log).toEqual([]);
  });
  it('prints an error and returns non-zero for an unknown email', () => {
    setAdmin(db, 'ada@example.com', ADA);
    const { out, io } = capture();
    expect(runCli(db, ['nobody@example.com', BOB], io)).toBe(1);
    expect(out.error.join()).toMatch(/No account/);
    expect(admins()).toEqual(['Ada@Example.com']);
    expect(subs()['Ada@Example.com']).toBe(ADA);
    expect(count()).toBe(2);
  });
  it('prints an error and returns non-zero for an id held by another account', () => {
    setAdmin(db, 'ada@example.com', ADA);
    const { out, io } = capture();
    expect(runCli(db, ['bob@example.com', ADA], io)).toBe(1);
    expect(out.error.join()).toMatch(/already linked/);
    expect(admins()).toEqual(['Ada@Example.com']);
  });
});

// Usage: npm run set-admin -- <email>
// Makes the existing account with this email (any letter case) the one admin.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { openDatabase } from '../src/db.js';

// Clears admin on every account and sets it on the one matching `email`, in one
// transaction. Never creates an account. Returns { ok: true, email } or
// { ok: false, error } and changes nothing on failure.
export function setAdmin(db, email) {
  if (typeof email !== 'string' || email.trim() === '') {
    return { ok: false, error: 'Usage: npm run set-admin -- <email>' };
  }
  const wanted = email.trim();
  db.exec('BEGIN IMMEDIATE');
  try {
    const user = db.prepare('SELECT id, email FROM users WHERE email_fold(email) = email_fold(?)').get(wanted);
    if (!user) {
      db.exec('ROLLBACK');
      return { ok: false, error: `No account with the email ${wanted}. Sign up first, then run this again.` };
    }
    db.prepare('UPDATE users SET is_admin = 0 WHERE is_admin <> 0').run();
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(user.id);
    db.exec('COMMIT');
    return { ok: true, email: user.email };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* no transaction left */ }
    throw err;
  }
}

// Runs the command against an open database and returns the exit code.
export function runCli(db, argv, { log = console.log, error = console.error } = {}) {
  const result = setAdmin(db, argv[0]);
  if (!result.ok) {
    error(result.error);
    return 1;
  }
  log(`${result.email} is now the admin.`);
  return 0;
}

function main() {
  const db = openDatabase();
  try {
    process.exitCode = runCli(db, process.argv.slice(2));
  } finally {
    db.close();
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) main();

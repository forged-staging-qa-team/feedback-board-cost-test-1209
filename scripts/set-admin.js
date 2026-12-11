// Usage: npm run set-admin -- <email> <clerk-user-id>
// Makes the existing account with this email (any letter case) the one admin and
// links it to the given Clerk user id.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { openDatabase } from '../src/db.js';
import { loadLocalEnv } from '../src/env.js';

const USAGE = 'Usage: npm run set-admin -- <email> <clerk-user-id>';

// Clears admin and the Clerk link on every other account and sets both on the
// one matching `email`, in one transaction. Never creates an account and never
// matches by a Clerk email. Returns { ok: true, email, clerkUserId } or
// { ok: false, error } and changes nothing on failure. Any change of a link
// unbinds that account's Clerk sessions (trigger in src/db.js).
export function setAdmin(db, email, clerkUserId) {
  if (typeof email !== 'string' || email.trim() === '') return { ok: false, error: USAGE };
  if (typeof clerkUserId !== 'string') return { ok: false, error: USAGE };
  // Check the argument as given: trim() also strips tabs and line breaks, which
  // would hide a leading or trailing control character.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(clerkUserId)) return { ok: false, error: 'The Clerk user id must not contain control characters.' };
  const sub = clerkUserId.trim();
  if (sub === '') return { ok: false, error: USAGE };
  if ([...sub].length > 255) return { ok: false, error: 'The Clerk user id must be 1 to 255 characters.' };
  const wanted = email.trim();
  db.exec('BEGIN IMMEDIATE');
  try {
    const user = db.prepare('SELECT id, email FROM users WHERE email_fold(email) = email_fold(?)').get(wanted);
    if (!user) {
      db.exec('ROLLBACK');
      return { ok: false, error: `No account with the email ${wanted}. Sign up first, then run this again.` };
    }
    const taken = db.prepare('SELECT email FROM users WHERE clerk_user_id = ? AND id <> ?').get(sub, user.id);
    if (taken) {
      db.exec('ROLLBACK');
      return { ok: false, error: `The Clerk user id ${sub} is already linked to the account ${taken.email}.` };
    }
    // Clear every other account first so the unique clerk_user_id and one-admin
    // indexes never see two holders at once.
    db.prepare('UPDATE users SET is_admin = 0, clerk_user_id = NULL WHERE id <> ? AND (is_admin <> 0 OR clerk_user_id IS NOT NULL)').run(user.id);
    db.prepare('UPDATE users SET is_admin = 1, clerk_user_id = ? WHERE id = ?').run(sub, user.id);
    db.exec('COMMIT');
    return { ok: true, email: user.email, clerkUserId: sub };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* no transaction left */ }
    throw err;
  }
}

// Runs the command against an open database and returns the exit code.
export function runCli(db, argv, { log = console.log, error = console.error } = {}) {
  const result = setAdmin(db, argv[0], argv[1]);
  if (!result.ok) {
    error(result.error);
    return 1;
  }
  log(`${result.email} is now the admin, linked to the Clerk user id ${result.clerkUserId}.`);
  return 0;
}

function main() {
  // Same settings as the app, so DATABASE_PATH in a local .env is used too.
  loadLocalEnv();
  const db = openDatabase();
  try {
    process.exitCode = runCli(db, process.argv.slice(2));
  } finally {
    db.close();
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) main();

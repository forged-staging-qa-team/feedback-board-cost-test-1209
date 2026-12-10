// Usage: npm run set-admin -- <email> <auth0-user-id>
// Makes the existing account with this email (any letter case) the one admin and
// links it to the given Auth0 user id.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { openDatabase } from '../src/db.js';
import { loadLocalEnv } from '../src/env.js';

const USAGE = 'Usage: npm run set-admin -- <email> <auth0-user-id>';

// Clears admin and the Auth0 link on every other account and sets both on the
// one matching `email`, in one transaction. Never creates an account and never
// matches by an Auth0 email. Returns { ok: true, email, auth0Sub } or
// { ok: false, error } and changes nothing on failure.
export function setAdmin(db, email, auth0Sub) {
  if (typeof email !== 'string' || email.trim() === '') return { ok: false, error: USAGE };
  if (typeof auth0Sub !== 'string' || auth0Sub.trim() === '') return { ok: false, error: USAGE };
  const sub = auth0Sub.trim();
  if ([...sub].length > 255) return { ok: false, error: 'The Auth0 user id must be 1 to 255 characters.' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(sub)) return { ok: false, error: 'The Auth0 user id must not contain control characters.' };
  const wanted = email.trim();
  db.exec('BEGIN IMMEDIATE');
  try {
    const user = db.prepare('SELECT id, email FROM users WHERE email_fold(email) = email_fold(?)').get(wanted);
    if (!user) {
      db.exec('ROLLBACK');
      return { ok: false, error: `No account with the email ${wanted}. Sign up first, then run this again.` };
    }
    const taken = db.prepare('SELECT email FROM users WHERE auth0_sub = ? AND id <> ?').get(sub, user.id);
    if (taken) {
      db.exec('ROLLBACK');
      return { ok: false, error: `The Auth0 user id ${sub} is already linked to the account ${taken.email}.` };
    }
    // Clear every other account first so the unique auth0_sub and one-admin
    // indexes never see two holders at once.
    db.prepare('UPDATE users SET is_admin = 0, auth0_sub = NULL WHERE id <> ? AND (is_admin <> 0 OR auth0_sub IS NOT NULL)').run(user.id);
    db.prepare('UPDATE users SET is_admin = 1, auth0_sub = ? WHERE id = ?').run(sub, user.id);
    db.exec('COMMIT');
    return { ok: true, email: user.email, auth0Sub: sub };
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
  log(`${result.email} is now the admin, linked to the Auth0 user id ${result.auth0Sub}.`);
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

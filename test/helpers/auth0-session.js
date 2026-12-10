import { createSession, SESSION_COOKIE } from '../../src/auth.js';

// An Auth0 session for an existing account, made straight in the database.
// Returns the Cookie header value ("session=<token>"). Whether it gives admin
// rights still depends on the account (is_admin and auth0_sub), read on every request.
export function auth0Cookie(db, email) {
  const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (!user) throw new Error(`no account for ${email}`);
  const { token } = createSession(db, Number(user.id), 'auth0');
  return `${SESSION_COOKIE}=${token}`;
}

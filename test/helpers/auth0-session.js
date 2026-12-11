import { createSession, SESSION_COOKIE } from '../../src/auth.js';
import { createAuth0 } from '../../src/auth0.js';

// A Clerk session for an existing account, made straight in the database, as
// if the Clerk user `clerkUserId` had signed in (tests link admins with
// setAdmin(db, email, 'user_' + email), the default here). Returns the Cookie
// header value ("session=<token>"). Whether it gives admin rights still depends
// on the account (is_admin, and clerk_user_id equal to the session's bound id),
// read on every request.
export function clerkCookie(db, email, clerkUserId = 'user_' + email) {
  const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (!user) throw new Error(`no account for ${email}`);
  const { token } = createSession(db, Number(user.id), 'clerk', new Date(), clerkUserId);
  return `${SESSION_COOKIE}=${token}`;
}

// Auth0 settings for tests of admin features: until the Clerk sign-in feature
// rewires it, src/app.js only grants admin rights while Auth0 is set up, so apps
// under test get a configured Auth0 client. Its token endpoint
// throws, so nothing here touches the network.
export const AUTH0_TEST_ENV = {
  AUTH0_DOMAIN: 'tenant.us.auth0.com',
  AUTH0_CLIENT_ID: 'client-test',
  AUTH0_CLIENT_SECRET: 'secret-test',
  AUTH0_CALLBACK_URL: 'http://127.0.0.1/auth/callback',
};

export function testAuth0() {
  return createAuth0({
    env: AUTH0_TEST_ENV,
    fetchImpl: async () => {
      throw new Error('no network in tests');
    },
  });
}

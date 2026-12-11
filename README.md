# feedback-board-cost-test-1209

A public page where people post ideas anonymously and see them by most votes or newest.

## Setup
Requires Node 22.13+ (uses built-in `node:sqlite`, no native builds).

- `npm install`
- `npm start`
- `npm test`

## Settings
Settings are environment variables. On a host, set them in its settings. Locally you can instead copy `.env.example` to `.env` in the project folder and fill it in: `npm start` and `npm run set-admin` read that file at startup (a variable already set in the environment wins over the file). `.env` is git-ignored, so the secrets in it are never committed; restart the app after changing it.

- `DATABASE_PATH`: SQLite file path (default `data/ideas.db`; parent folder is created).
- `PORT`: listen port (default `3000`).
- `COOKIE_SECURE`: `true` or `false` to force the sign-in cookie's `Secure` flag on or off (default: on when `NODE_ENV=production`, so a production deploy sends the cookie only over https; set `COOKIE_SECURE=false` to allow it over plain http, for example when testing locally).
- `NODE_ENV`: set to `production` on a live host. It turns the cookie's `Secure` flag on unless `COOKIE_SECURE` says otherwise (default: unset, flag off).
- `TRUST_PROXY`: set to `true` when a proxy in front of the app handles https, so sign-up and sign-in compare the page's address with the proxy's `X-Forwarded-Proto`. Without it, a host that handles https in front of the app refuses sign-up and sign-in (default: off).
- `AUTH0_DOMAIN`: the Auth0 tenant host, such as `tenant.us.auth0.com`.
- `AUTH0_CLIENT_ID`: the Auth0 application's Client ID.
- `AUTH0_CLIENT_SECRET`: the Auth0 application's Client Secret. This is a secret: set it in the host's secret settings and never commit it.
- `AUTH0_CALLBACK_URL`: the full https address of `/auth/callback` on the live site.
- If any of the four Auth0 settings is missing, admin sign-in stays closed and `/auth/login` shows a not set up page, while the public board keeps working.
- Site settings file `src/site-settings.js`: `companyName` (owner or company name, shown in the privacy page's "Contact us" section), `contactEmail` (shown there as a mailto link and used for the "email us" wording; while it is empty, the Contact us section and that wording are left out) and `lastUpdated` (a `YYYY-MM-DD` date, shown month first, such as "Last updated Dec 9, 2026"). Both names start empty. Update `lastUpdated` whenever the page or what the app collects changes.
- `OPENWEATHERMAP_API_KEY`: OpenWeatherMap API key (secret). Needed for weather.
- `WEATHER_LAT` and `WEATHER_LON`: latitude (-90 to 90) and longitude (-180 to 180) of the one place, as plain decimals.
- `POSTMARK_SERVER_TOKEN`: Postmark Server API token (secret). Needed for new-idea emails.
- `POSTMARK_FROM_EMAIL`: the verified sender address new-idea emails come from.
- `PUBLIC_BASE_URL`: the site's public address, an absolute http or https URL such as `https://ideas.example.com`, with no `?` query or `#` fragment (a trailing slash is fine). Used only to build the Admin link in emails, never taken from request headers.

New-idea emails are on only when all three are set and valid; with none set they are off, and with some set or one invalid they are off and a warning names the missing or invalid settings (never their values).

## New-idea emails

For each new idea, one email goes through Postmark to the admin account's email, with the subject "New idea posted", the idea's title and a link to the Admin page (`<PUBLIC_BASE_URL>/admin#idea-N`). Failures are only logged and never retried.

Manual steps:

1. Create a server in Postmark and copy its Server API token.
2. Verify the sender address (or its domain) in Postmark.
3. Set `POSTMARK_SERVER_TOKEN`, `POSTMARK_FROM_EMAIL` and `PUBLIC_BASE_URL`.
4. Restart the app.
5. Post a test idea and check the email arrives and its link opens the Admin page.
6. Review the privacy page.

## Privacy page
`GET /privacy` serves a page (`src/privacy.js`) that says what the app collects, why, who else receives it, how long it is kept and how to ask for changes, filled in from the site settings file. It describes what the app does and is not legal advice: have a person check it before launch.

## Idea list order
`GET /api/ideas` takes `sort`: `votes` (the default, most votes first) or `new` (newest first). The page opens on most votes, with a switch to newest. Ties go to the newest idea, then the higher id. Every idea comes back on one page, with no paging. Any other `sort` value gets a 400.

## Accounts
The page has an account bar under the "Ideas" heading. Visitors can create an account or sign in with an email and password to be recognized for later features; posting ideas stays anonymous and needs no account.
- Sessions last 30 days, then the person signs in again. Signing out ends the session at once.
- There is no password reset. Someone who forgets their password creates a new account; the sign-in form says so.
- Repeated attempts are limited (see below).

## Voting
Signed-in people can vote on an idea once and take the vote back (`POST` / `DELETE /api/ideas/:id/vote`, both safe to repeat). Everyone sees each idea's vote total; nobody can see who voted. Vote requests are not counted by the sign-up and sign-in attempt limit.

## Sign-up and sign-in attempt limit
Each client address gets at most 20 sign-up or sign-in attempts in any 15 minutes (shared between the two); more get a 429 with a `Retry-After` header. IPv6 addresses count by their /64 block. Counts live in the app's memory only, so they reset when the app restarts, each recorded attempt is forgotten 15 minutes after it was made (and an address with its last recorded attempt; attempts the limit refuses with a 429, and attempts from new addresses while the limit is full, are not recorded; an attempt, once recorded, stays recorded even if it then fails, such as a wrong password or an invalid body), and at most 10,000 addresses are tracked at once (when all are active, new addresses are not limited and a warning is logged). The address is the connection's own address: behind a proxy every visitor shares the proxy's address, and so its limit.

## Changelog
`GET /changelog` is a public page (`src/changelog.js`, no sign-in) that lists Done ideas grouped by month in UTC, newest month first and newest done first within a month, each with its title, optional note and done date ("Done Dec 10"). An idea is dated by its last move to Done; when it leaves Done it drops off the page. Nothing is stored for the changelog itself.

## Hosting
Needs a persistent, writable disk for the SQLite file (set up manually by a person).

## Statuses
Every idea has a status: Under review (the default for new posts), Planned, In progress or Done, and an optional public note of up to 200 characters (counted in code points after trimming). `GET /api/ideas` and the 201 answer of `POST /api/ideas` carry `status` (`under_review`, `planned`, `in_progress` or `done`) and `note`; Done ideas stay in the list. Only the admin can change them, with `POST /api/admin/ideas/:id/status` and `{ "status": "...", "note": "..." }` (401 signed out, 403 for other accounts or another origin, 415 for a non-JSON body, 400 with `errors.status` / `errors.note`, 404 for an unknown idea). Each save that changes the status or note adds one row to a history only the admin can read, `GET /api/admin/history` (newest first); saving the same status and note again changes nothing. An idea's done date is set when it moves into Done, kept while it stays Done and cleared when it leaves Done. The rules are shared in `public/status.js`.

## Merging
The admin can merge a duplicate idea into another with `POST /api/admin/ideas/:id/merge` and `{ "into": <kept idea id> }`, where `:id` is the duplicate (same guards as the status route: 401 signed out, 403 for other accounts or another origin, 415 for a non-JSON body; 404 for an unknown idea, 400 for merging an idea into itself, 409 if the duplicate was already merged or the kept idea is itself merged). Every vote on the duplicate moves to the kept idea, a person who voted on both counting once, and the duplicate disappears from the list but stays in the database with its title, description and status. The answer is `{ id, into, votes }` with the kept idea's new total. Each merge adds one `merge` row to the admin-only history (`GET /api/admin/history` also returns `into_idea_id` and `into_idea_title`, null on status rows), and the Admin page's History shows it as `Merged into “<kept title>”`. A vote saved at the same moment as a merge is either moved by it or refused with 404, never left on the duplicate. There is no undo.

## Admin
There is no admin until a person runs a command on the server, against an account that already signed up, giving that account's email and its Clerk user id:

```
npm run set-admin -- person@example.com user_2abcDEFghiJKLmnoPQRstu
```

The Clerk user id is not something the app can look up: a person takes it from the Clerk dashboard (Users, open the user, and copy the User ID, which looks like `user_...`). The id is trimmed and must be 1 to 255 characters with no control characters.

The command uses the same database as the app (`DATABASE_PATH`), matches the email in any letter case (it never matches an account by its Clerk email), and in one transaction makes that account the only admin and stores the Clerk user id on it. It prints a confirmation naming the account's email and the Clerk user id. Moving admin to another account (running it for another email) clears the admin flag and the Clerk link from the old account, so exactly one account holds both. Any change of an account's Clerk link (a new id, a cleared one, or admin moving away) permanently ends the admin rights of that account's earlier Clerk sessions; they stay signed in as voters. Running it again with the same arguments succeeds and changes nothing. With a missing email or id, an id that is empty or longer than 255 characters, an email that has no account, or an id already stored on a different account, it prints an error, exits with a non-zero code and changes nothing (the current admin and its link stay). History entries keep pointing at the local account, so the Admin page's History keeps showing the admin's email. Admin can never be claimed through sign-up; accounts created there are never admin, and the command never creates an account or asks for a password. This only links the account. When the database is upgraded to Clerk links, any earlier Auth0 link is removed and earlier Auth0 sessions become voter sessions, so run this command again with the admin's Clerk user id. If that upgrade finds sign-in sessions whose account no longer exists (left only by editing the database by hand), the app refuses to start and leaves the database unchanged; remove them with `DELETE FROM sessions WHERE user_id NOT IN (SELECT id FROM users);` and start again.

### Admin sign-in with Auth0
The admin signs in at Auth0 by opening `/auth/login`. It sends the browser to Auth0, which returns to `/auth/callback`; for the Auth0 user linked by `set-admin` that starts an Auth0 session (30 days) and opens `/admin`. A password sign-in, even of the admin's account, never gives admin rights. Sessions created before Auth0 sign-in was added lost their admin rights when the database was upgraded: they stay signed in as voter sessions, so an existing admin must sign in through `/auth/login` again to get admin rights back. Settings (all four are needed; set them on the host, or locally copy `.env.example` to `.env` as described under Settings):
- `AUTH0_DOMAIN`: the tenant's domain, such as `example.us.auth0.com` (Auth0 dashboard, Applications, your Regular Web Application, Settings).
- `AUTH0_CLIENT_ID` and `AUTH0_CLIENT_SECRET`: from the same Settings tab.
- `AUTH0_CALLBACK_URL`: this app's address followed by `/auth/callback`, such as `http://localhost:3000/auth/callback`. Add the same address under Allowed Callback URLs on that Settings tab.

With any of them missing, both routes show "Admin sign-in isn't set up yet" and admin stays closed, even for an Auth0 session started while the settings were there (it is a voter until they are back); the rest of the board works as usual. Each login attempt is kept for 10 minutes in a short-lived cookie (`auth0_login`, path `/auth`) and a database row, and works once. Other Auth0 accounts get "This Auth0 account is not the admin for this board." and no session or account is created. Each visit to `/auth/login` counts against the sign-up and sign-in attempt limit. Signing out of Auth0 itself is not included.

### Setting up Auth0 (manual, done by a person)
1. In the Auth0 dashboard, create a Regular Web Application.
2. Add the callback URL (`https://<your site>/auth/callback`) to Allowed Callback URLs.
3. Copy the domain, client id and client secret into `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID` and `AUTH0_CLIENT_SECRET`, and set `AUTH0_CALLBACK_URL`.
4. Sign in once at Auth0 to get the user id (`auth0|...`).
5. Run `npm run set-admin -- <email> <auth0-user-id>`.
6. Open `/auth/login` to check that it lands on `/admin`.

The build tests Auth0 only with fake responses; this live check is for a person and is not part of the build.

The admin opens `/admin` (the Admin link on the Ideas page). It lists every idea with a status choice, a public note field (200 characters) and a Save button, and a History section with every recorded status or note change, newest first. The page is rendered on the server only for the admin (others get 401 or 403 and no admin content); `public/admin.js` sends each save to `POST /api/admin/ideas/:id/status` and reloads the history from `GET /api/admin/history`.

## Weather
Weather is on only when `OPENWEATHERMAP_API_KEY`, `WEATHER_LAT` and `WEATHER_LON` are all set and valid. With none set it is off silently; with some set or one invalid it is off and a warning names the missing or invalid settings (never their values).

The server calls OpenWeatherMap's current weather endpoint in Celsius for that one place. One reading is shared by everyone and cached for 10 minutes (failures for 1 minute).

Steps for a person:
1. Create an account at openweathermap.org and copy a key from https://home.openweathermap.org/api_keys (a new key may take a while to activate).
2. Choose the place's latitude and longitude.
3. Allow outbound HTTPS to `api.openweathermap.org`.
4. Set the three settings and restart the app.
5. Check the live result once the later weather features are in.

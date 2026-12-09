# feedback-board-cost-test-1209

A public page where people post ideas anonymously and see them newest first.

## Setup
Requires Node 22.13+ (uses built-in `node:sqlite`, no native builds).

- `npm install`
- `npm start`
- `npm test`

## Settings
- `DATABASE_PATH`: SQLite file path (default `data/ideas.db`; parent folder is created).
- `PORT`: listen port (default `3000`).
- `COOKIE_SECURE`: `true` or `false` to force the sign-in cookie's `Secure` flag on or off (default: on when `NODE_ENV=production`).
- `TRUST_PROXY`: unset by default. Behind a reverse proxy, set it to the number of proxy hops (usually `1`) so the sign-up and sign-in attempt limit (20 per 15 minutes) counts each visitor's own address instead of the proxy's, and the same-site check on sign-up, sign-in and sign-out reads the visitor's scheme and host from `X-Forwarded-Proto` and `X-Forwarded-Host`. When it is unset those headers are ignored.

## Hosting
Needs a persistent, writable disk for the SQLite file (set up manually by a person). The sign-up and sign-in attempt limit keeps its counts in a hidden `.attempts-*.db` file in the same folder; it shrinks again once attempts are 15 minutes old and is removed when the server stops (or at the next start after a crash).

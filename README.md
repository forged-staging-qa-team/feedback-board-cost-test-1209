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
- `TRUST_PROXY`: set to `true` when a proxy in front of the app handles https, so sign-up and sign-in compare the page's address with the proxy's `X-Forwarded-Proto`. Without it, a host that handles https in front of the app refuses sign-up and sign-in (default: off).

## Sign-up and sign-in attempt limit
Each client address gets at most 20 sign-up or sign-in attempts in any 15 minutes (shared between the two); more get a 429 with a `Retry-After` header. IPv6 addresses count by their /64 block. Counts live in the app's memory only, so they reset when the app restarts, and at most 10,000 addresses are tracked at once (when all are active, new addresses are not limited and a warning is logged). The address is the connection's own address: behind a proxy every visitor shares the proxy's address, and so its limit.

## Hosting
Needs a persistent, writable disk for the SQLite file (set up manually by a person).

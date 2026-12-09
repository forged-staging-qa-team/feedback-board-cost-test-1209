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

## Hosting
Needs a persistent, writable disk for the SQLite file (set up manually by a person).

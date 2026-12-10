import { loadLocalEnv } from './env.js';
import { createApp } from './app.js';
import { openDatabase } from './db.js';

// A local .env file (see .env.example) fills in settings the environment lacks.
loadLocalEnv();

const port = process.env.PORT || 3000;
createApp({ db: openDatabase() }).listen(port, () => console.log(`Listening on ${port}`));

import { loadLocalEnv } from './env.js';
import { createApp } from './app.js';
import { openDatabase } from './db.js';
import { readEmailSettings } from './email-settings.js';
import { createPostmarkMailer } from './postmark.js';

// A local .env file (see .env.example) fills in settings the environment lacks.
loadLocalEnv();

const port = process.env.PORT || 3000;
const email = readEmailSettings();
if (email.warning) console.warn(email.warning);
const newIdeaEmail = email.on
  ? {
      mailer: createPostmarkMailer({ token: email.settings.token, from: email.settings.from }),
      baseUrl: email.settings.baseUrl,
    }
  : undefined;
createApp({ db: openDatabase(), newIdeaEmail }).listen(port, () => console.log(`Listening on ${port}`));

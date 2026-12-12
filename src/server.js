import { loadLocalEnv } from './env.js';
import { createApp } from './app.js';
import { openDatabase } from './db.js';
import { readEmailSettings } from './email-settings.js';
import { createPostmarkMailer } from './postmark.js';
import { readWeatherSettings } from './weather-settings.js';
import { createWeatherClient } from './openweathermap.js';
import { createWeatherCache } from './weather-cache.js';
import { readAnthropicSettings } from './anthropic-settings.js';
import { createClaudeClient } from './anthropic.js';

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
const wx = readWeatherSettings();
if (wx.warning) console.warn(wx.warning);
const weather = wx.on ? createWeatherCache({ client: createWeatherClient(wx.settings) }) : undefined;
const ai = readAnthropicSettings();
if (ai.warning) console.warn(ai.warning);
const ideaSummary = ai.on ? { client: createClaudeClient({ apiKey: ai.settings.apiKey }) } : undefined;
createApp({ db: openDatabase(), newIdeaEmail, weather, ideaSummary }).listen(port, () => console.log(`Listening on ${port}`));

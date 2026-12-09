import { createApp } from './app.js';
import { openDatabase } from './db.js';

const port = process.env.PORT || 3000;
const app = createApp({ db: openDatabase() });
// Off by default, so X-Forwarded-For cannot be forged to dodge the sign-in
// attempt limit. Behind a proxy, set TRUST_PROXY to its hop count (e.g. 1).
const trustProxy = process.env.TRUST_PROXY?.trim();
if (trustProxy) app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
app.listen(port, () => console.log(`Listening on ${port}`));

import { createApp } from './app.js';
import { openDatabase } from './db.js';

const port = process.env.PORT || 3000;
createApp({ db: openDatabase() }).listen(port, () => console.log(`Listening on ${port}`));

// Runs one admin merge on its own database connection, for the vote/merge race
// tests in test/merge.test.js. The main thread waits on `state` with Atomics,
// so the order of the two connections is fixed, with no sleeps.
// state[0] = 1 once this worker is ready; the main thread sets state[1] = 1 to
// start the merge; this worker writes the answer's status to state[2] and sets
// state[3] = 1 when done.
import { workerData } from 'node:worker_threads';
import request from 'supertest';
import { openDatabase } from '../../src/db.js';
import { createApp } from '../../src/app.js';
import { testAuth0 } from '../helpers/clerk-session.js';

const { file, shared, dup, kept, cookie } = workerData;
const state = new Int32Array(shared);
const db = openDatabase(file);
const app = createApp({ db, auth0: testAuth0() });
Atomics.store(state, 0, 1);
Atomics.notify(state, 0);
Atomics.wait(state, 1, 0);
try {
  const res = await request(app).post(`/api/admin/ideas/${dup}/merge`)
    .set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1').set('Cookie', cookie).send({ into: kept });
  Atomics.store(state, 2, res.status);
} finally {
  db.close();
  Atomics.store(state, 3, 1);
  Atomics.notify(state, 3);
}

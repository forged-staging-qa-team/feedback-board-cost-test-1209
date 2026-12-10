import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { setAdmin } from '../scripts/set-admin.js';
import { auth0Cookie, testAuth0 } from './helpers/auth0-session.js';

let db, app, admin, other;
beforeEach(async () => {
  db = openDatabase(':memory:');
  app = createApp({ db, auth0: testAuth0() });
  await signUp('admin@example.com');
  other = await signUp('other@example.com');
  setAdmin(db, 'admin@example.com', 'auth0|' + 'admin@example.com');
  admin = auth0Cookie(db, 'admin@example.com');
});

const own = (req) => req.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
const cookieOf = (res) => res.headers['set-cookie'].find((c) => c.startsWith('session=')).split(';')[0];
const signUp = async (email) => cookieOf(await own(request(app).post('/api/signup')).send({ email, password: 'correct horse' }));
const postIdea = async (title) => (await request(app).post('/api/ideas').send({ title, description: `About ${title}` })).body.id;
const vote = (id, cookie) => own(request(app).post(`/api/ideas/${id}/vote`)).set('Cookie', cookie).send({});
const merge = (id, body, cookie = admin) => {
  const req = own(request(app).post(`/api/admin/ideas/${id}/merge`));
  return (cookie ? req.set('Cookie', cookie) : req).send(body);
};
const history = () => db.prepare('SELECT * FROM idea_history ORDER BY id').all();
const votes = () => db.prepare('SELECT user_id, idea_id, created_at FROM votes ORDER BY idea_id, user_id').all();
const ideas = () => db.prepare('SELECT * FROM ideas ORDER BY id').all();
const total = async (id) => (await request(app).get('/api/ideas')).body.find((i) => i.id === id)?.votes;
const voterIds = (ideaId) => db.prepare('SELECT user_id FROM votes WHERE idea_id = ? ORDER BY user_id').all(ideaId).map((r) => r.user_id);
const userId = (email) => db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;

describe('POST /api/admin/ideas/:id/merge', () => {
  it('moves votes that were only on the duplicate', async () => {
    const dup = await postIdea('Dup');
    const kept = await postIdea('Kept');
    await vote(dup, other);
    const res = await merge(dup, { into: kept });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ id: dup, into: kept, votes: 1 });
    expect(voterIds(kept)).toEqual([userId('other@example.com')]);
    expect(voterIds(dup)).toEqual([]);
    expect(await total(kept)).toBe(1);
  });

  it('keeps votes that were only on the kept idea', async () => {
    const dup = await postIdea('Dup');
    const kept = await postIdea('Kept');
    await vote(kept, other);
    const res = await merge(dup, { into: kept });
    expect(res.body).toEqual({ id: dup, into: kept, votes: 1 });
    expect(await total(kept)).toBe(1);
    expect(voterIds(dup)).toEqual([]);
  });

  it('counts a person who voted on both once and keeps their vote time', async () => {
    const dup = await postIdea('Dup');
    const kept = await postIdea('Kept');
    await vote(kept, other);
    await vote(dup, other);
    await vote(dup, admin);
    const keptTime = db.prepare('SELECT created_at FROM votes WHERE idea_id = ?').get(kept).created_at;
    const res = await merge(dup, { into: kept });
    expect(res.body.votes).toBe(2);
    expect(await total(kept)).toBe(2);
    expect(voterIds(kept)).toEqual([userId('admin@example.com'), userId('other@example.com')].sort((a, b) => a - b));
    expect(db.prepare('SELECT created_at FROM votes WHERE idea_id = ? AND user_id = ?').get(kept, userId('other@example.com')).created_at).toBe(keptTime);
    expect(voterIds(dup)).toEqual([]);
    expect(JSON.stringify(res.body)).not.toMatch(/example\.com|user/);
  });

  it('hides the duplicate, keeps its row unchanged and adds one merge history row', async () => {
    const dup = await postIdea('Dup');
    const kept = await postIdea('Kept');
    await own(request(app).post(`/api/admin/ideas/${dup}/status`)).set('Cookie', admin).send({ status: 'done', note: 'Shipped' });
    const before = db.prepare('SELECT title, description, status, note, done_at FROM ideas WHERE id = ?').get(dup);
    const historyBefore = history().length;
    await merge(dup, { into: kept });
    expect(db.prepare('SELECT title, description, status, note, done_at FROM ideas WHERE id = ?').get(dup)).toEqual(before);
    expect(db.prepare('SELECT merged_into FROM ideas WHERE id = ?').get(dup).merged_into).toBe(kept);
    expect(db.prepare('SELECT merged_into FROM ideas WHERE id = ?').get(kept).merged_into).toBeNull();
    const list = (await request(app).get('/api/ideas')).body;
    expect(list.map((i) => i.id)).toEqual([kept]);
    expect(history()).toHaveLength(historyBefore + 1);
    expect(history().at(-1)).toMatchObject({ idea_id: dup, kind: 'merge', into_idea_id: kept, from_status: null, to_status: null });
    expect(history().at(-1).created_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('re-points ideas merged earlier so no merged idea points at a merged idea', async () => {
    const a = await postIdea('A');
    const b = await postIdea('B');
    const c = await postIdea('C');
    await merge(a, { into: b });
    expect((await merge(b, { into: c })).status).toBe(200);
    const rows = db.prepare('SELECT id, merged_into FROM ideas ORDER BY id').all();
    expect(rows).toEqual([{ id: a, merged_into: c }, { id: b, merged_into: c }, { id: c, merged_into: null }]);
    expect(rows.filter((r) => r.merged_into !== null).every((r) => rows.find((x) => x.id === r.merged_into).merged_into === null)).toBe(true);
  });

  it('refuses every bad request with nothing changed', async () => {
    const dup = await postIdea('Dup');
    const kept = await postIdea('Kept');
    const merged = await postIdea('Merged');
    await vote(dup, other);
    await vote(kept, admin);
    await merge(merged, { into: kept });
    const snapshot = () => JSON.stringify([votes(), ideas(), history()]);
    const before = snapshot();

    const body = { into: kept };
    expect((await merge(dup, body, null)).status).toBe(401);
    expect((await merge(dup, body, other)).status).toBe(403);
    const cross = await request(app).post(`/api/admin/ideas/${dup}/merge`).set('Origin', 'http://evil.example').set('Host', '127.0.0.1').set('Cookie', admin).send(body);
    expect(cross.status).toBe(403);
    const text = await own(request(app).post(`/api/admin/ideas/${dup}/merge`)).set('Cookie', admin).set('Content-Type', 'text/plain').send(JSON.stringify(body));
    expect(text.status).toBe(415);
    for (const bad of ['999', '0', 'abc', '-1', '1.5']) expect((await merge(bad, body)).status).toBe(404);
    for (const into of [999, 0, -1, 1.5, 'x', null, undefined, String(kept), [kept]]) expect((await merge(dup, { into })).status).toBe(404);
    expect((await merge(dup, {})).status).toBe(404);
    const self = await merge(dup, { into: dup });
    expect(self.status).toBe(400);
    expect(self.body).toEqual({ error: 'An idea cannot be merged into itself.' });
    const again = await merge(merged, { into: dup });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: 'That idea was already merged.' });
    const toMerged = await merge(dup, { into: merged });
    expect(toMerged.status).toBe(409);
    expect(toMerged.body).toEqual({ error: 'Pick an idea that has not been merged.' });
    expect(snapshot()).toBe(before);
  });

  it('checks that both ideas exist before refusing a merge into itself', async () => {
    const dup = await postIdea('Dup');
    const kept = await postIdea('Kept');
    const merged = await postIdea('Merged');
    await vote(dup, other);
    await merge(merged, { into: kept });
    const snapshot = () => JSON.stringify([votes(), ideas(), history()]);
    const before = snapshot();
    for (const unknown of [999, kept + 100, 9007199254740991]) {
      const res = await merge(String(unknown), { into: unknown });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'That idea does not exist.' });
    }
    for (const id of [dup, kept, merged]) {
      const res = await merge(id, { into: id });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'An idea cannot be merged into itself.' });
    }
    expect(snapshot()).toBe(before);
    expect((await merge(dup, { into: kept })).status).toBe(200);
  });

  it('is not counted by the sign-in attempt limit', async () => {
    const dup = await postIdea('Dup');
    const kept = await postIdea('Kept');
    for (let i = 0; i < 25; i += 1) await merge(dup, { into: dup });
    expect((await merge(dup, { into: kept })).status).toBe(200);
  });

  it('rolls everything back when a step fails, and the next merge works', async () => {
    const dup = await postIdea('Dup');
    const kept = await postIdea('Kept');
    await vote(dup, other);
    await vote(dup, admin);
    await vote(kept, admin);
    const snapshot = () => JSON.stringify([votes(), ideas(), history()]);
    const before = snapshot();
    const triggers = [
      "CREATE TRIGGER fail_merge BEFORE INSERT ON idea_history BEGIN SELECT RAISE(ABORT, 'forced failure'); END",
      "CREATE TRIGGER fail_merge BEFORE UPDATE ON ideas BEGIN SELECT RAISE(ABORT, 'forced failure'); END",
    ];
    for (const trigger of triggers) {
      db.exec(trigger);
      const res = await merge(dup, { into: kept });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Something went wrong.' });
      expect(snapshot()).toBe(before);
      db.exec('DROP TRIGGER fail_merge');
    }
    const ok = await merge(dup, { into: kept });
    expect(ok.status).toBe(200);
    expect(ok.body.votes).toBe(2);
    expect(history()).toHaveLength(1);
  });
});

describe('GET /api/admin/history after a merge', () => {
  it('returns the merge target id and the kept idea title to the admin only', async () => {
    const dup = await postIdea('Dup');
    const kept = await postIdea('Kept');
    await merge(dup, { into: kept });
    expect((await request(app).get('/api/admin/history')).status).toBe(401);
    expect((await request(app).get('/api/admin/history').set('Cookie', other)).status).toBe(403);
    const res = await request(app).get('/api/admin/history').set('Cookie', admin);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ idea_id: dup, idea_title: 'Dup', kind: 'merge', into_idea_id: kept, into_idea_title: 'Kept' });
    expect(res.body[0].created_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});

// A vote and a merge on two connections to one database file. The merge runs
// in a worker (test/fixtures/merge-worker.js); Atomics fix the order, so the
// race is the same on every run. The vote's idea check is paused right after
// it reads, the merge then runs to its commit, and only then does the vote go on.
describe('a vote racing a merge on another connection', () => {
  const FIND_OPEN_IDEA = 'SELECT id FROM ideas WHERE id = ? AND merged_into IS NULL';
  let dir, fileDb, fileApp, state, worker, pauseNextCheck;

  async function setupRace() {
    dir = mkdtempSync(path.join(tmpdir(), 'fb-race-'));
    const file = path.join(dir, 'ideas.db');
    fileDb = openDatabase(file);
    state = new Int32Array(new SharedArrayBuffer(16));
    pauseNextCheck = false;
    const prepare = fileDb.prepare.bind(fileDb);
    fileDb.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql !== FIND_OPEN_IDEA) return statement;
      return {
        get: (...args) => {
          const row = statement.get(...args);
          if (pauseNextCheck) {
            pauseNextCheck = false;
            runMergeNow();
          }
          return row;
        },
      };
    };
    fileApp = createApp({ db: fileDb, auth0: testAuth0() });
    const up = async (email) => cookieOf(await own(request(fileApp).post('/api/signup')).send({ email, password: 'correct horse' }));
    await up('admin@example.com');
    const voter = await up('voter@example.com');
    setAdmin(fileDb, 'admin@example.com', 'auth0|' + 'admin@example.com');
    const adminCookie = auth0Cookie(fileDb, 'admin@example.com');
    const idea = async (title) => (await request(fileApp).post('/api/ideas').send({ title, description: 'd' })).body.id;
    const dup = await idea('Dup');
    const kept = await idea('Kept');
    worker = new Worker(new URL('./fixtures/merge-worker.js', import.meta.url), {
      workerData: { file, shared: state.buffer, dup, kept, cookie: adminCookie },
    });
    await Atomics.waitAsync(state, 0, 0).value;
    return { dup, kept, voter };
  }

  // Blocks this thread until the worker's merge has answered.
  function runMergeNow() {
    Atomics.store(state, 1, 1);
    Atomics.notify(state, 1);
    if (Atomics.wait(state, 3, 0, 10000) === 'timed-out') throw new Error('merge timed out');
  }

  const voteOn = (id, cookie, method = 'post') => own(request(fileApp)[method](`/api/ideas/${id}/vote`)).set('Cookie', cookie).send({});
  const rowsOn = (id) => fileDb.prepare('SELECT user_id FROM votes WHERE idea_id = ?').all(id).length;

  async function cleanup() {
    await worker.terminate();
    fileDb.close();
    rmSync(dir, { recursive: true, force: true });
  }

  it('refuses a vote whose check ran before the merge committed, leaving nothing on the duplicate', async () => {
    const { dup, kept, voter } = await setupRace();
    try {
      pauseNextCheck = true;
      const res = await voteOn(dup, voter);
      expect(Atomics.load(state, 2)).toBe(200);
      expect(res.status).toBe(404);
      expect(rowsOn(dup)).toBe(0);
      expect(rowsOn(kept)).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it('refuses an unvote whose check ran before the merge committed, keeping the moved vote', async () => {
    const { dup, kept, voter } = await setupRace();
    try {
      expect((await voteOn(dup, voter)).status).toBe(200);
      pauseNextCheck = true;
      const res = await voteOn(dup, voter, 'delete');
      expect(Atomics.load(state, 2)).toBe(200);
      expect(res.status).toBe(404);
      expect(rowsOn(dup)).toBe(0);
      expect(rowsOn(kept)).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('moves a vote that was saved before the merge started', async () => {
    const { dup, kept, voter } = await setupRace();
    try {
      expect((await voteOn(dup, voter)).body).toEqual({ votes: 1, voted: true });
      runMergeNow();
      expect(Atomics.load(state, 2)).toBe(200);
      expect(rowsOn(dup)).toBe(0);
      expect(rowsOn(kept)).toBe(1);
      expect((await voteOn(kept, voter)).body).toEqual({ votes: 1, voted: true });
    } finally {
      await cleanup();
    }
  });
});

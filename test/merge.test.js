import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { setAdmin } from '../scripts/set-admin.js';

let db, app, admin, other;
beforeEach(async () => {
  db = openDatabase(':memory:');
  app = createApp({ db });
  admin = await signUp('admin@example.com');
  other = await signUp('other@example.com');
  setAdmin(db, 'admin@example.com');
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

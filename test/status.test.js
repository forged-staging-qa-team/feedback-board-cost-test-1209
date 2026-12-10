import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { setAdmin } from '../scripts/set-admin.js';
import { auth0Cookie, testAuth0 } from './helpers/auth0-session.js';
import { NOTE_MAX, STATUSES, validateStatus } from '../public/status.js';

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
const postIdea = async (title = 'Idea') => (await request(app).post('/api/ideas').send({ title, description: 'desc' })).body.id;
const setStatus = (id, body, cookie = admin) => {
  const req = own(request(app).post(`/api/admin/ideas/${id}/status`));
  return (cookie ? req.set('Cookie', cookie) : req).send(body);
};
const history = () => db.prepare('SELECT * FROM idea_history ORDER BY id').all();
const idea = (id) => db.prepare('SELECT status, note, done_at FROM ideas WHERE id = ?').get(id);

describe('shared rules', () => {
  it('lists the four statuses and validates a note', () => {
    expect(STATUSES.map((s) => [s.value, s.label])).toEqual([
      ['under_review', 'Under review'],
      ['planned', 'Planned'],
      ['in_progress', 'In progress'],
      ['done', 'Done'],
    ]);
    expect(NOTE_MAX).toBe(200);
    expect(validateStatus({ status: 'planned' })).toEqual({ status: 'planned', note: '', errors: {} });
    expect(validateStatus({ status: 'planned', note: null }).note).toBe('');
    expect(validateStatus({ status: 'planned', note: '  hi\ud800 ' }).note).toBe('hi\ufffd');
    expect(validateStatus({ status: 'planned', note: 5 }).errors).toHaveProperty('note');
    expect(validateStatus(undefined).errors).toHaveProperty('status');
  });
});

describe('POST /api/admin/ideas/:id/status', () => {
  it('saves a valid status and note for the admin', async () => {
    const id = await postIdea();
    const res = await setStatus(id, { status: 'planned', note: ' Next month ' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ id, status: 'planned', note: 'Next month' });
    expect(idea(id)).toEqual({ status: 'planned', note: 'Next month', done_at: null });
    expect(history()).toHaveLength(1);
  });

  it('refuses signed out (401), another account (403), cross-origin (403), non-JSON (415) and unknown ideas (404) and saves nothing', async () => {
    const id = await postIdea();
    const body = { status: 'done', note: 'x' };
    const out = await setStatus(id, body, null);
    expect(out.status).toBe(401);
    expect((await setStatus(id, body, other)).status).toBe(403);
    const cross = await request(app).post(`/api/admin/ideas/${id}/status`).set('Origin', 'http://evil.example').set('Host', '127.0.0.1').set('Cookie', admin).send(body);
    expect(cross.status).toBe(403);
    const text = await own(request(app).post(`/api/admin/ideas/${id}/status`)).set('Cookie', admin).set('Content-Type', 'text/plain').send(JSON.stringify(body));
    expect(text.status).toBe(415);
    for (const bad of ['999', '0', 'abc', '-1', '1.5']) {
      expect((await setStatus(bad, body)).status).toBe(404);
    }
    expect(idea(id)).toEqual({ status: 'under_review', note: '', done_at: null });
    expect(history()).toEqual([]);
  });

  it('checks the note length in code points after trimming', async () => {
    const id = await postIdea();
    expect((await setStatus(id, { status: 'planned', note: `  ${'😀'.repeat(NOTE_MAX)}  ` })).status).toBe(200);
    const over = await setStatus(id, { status: 'planned', note: '😀'.repeat(NOTE_MAX + 1) });
    expect(over.status).toBe(400);
    expect(Object.keys(over.body.errors)).toEqual(['note']);
    expect(idea(id).note).toBe('😀'.repeat(NOTE_MAX));
    expect((await setStatus(id, { status: 'in_progress' })).body.note).toBe('');
    expect((await setStatus(id, { status: 'planned', note: null })).status).toBe(200);
  });

  it('refuses an unknown status with a status error', async () => {
    const id = await postIdea();
    for (const status of ['finished', '', undefined, 3, 'DONE']) {
      const res = await setStatus(id, { status });
      expect(res.status).toBe(400);
      expect(Object.keys(res.body.errors)).toEqual(['status']);
    }
    expect(history()).toEqual([]);
  });

  it('adds one history row per change and none for the same status and note', async () => {
    const id = await postIdea();
    await setStatus(id, { status: 'planned', note: 'a' });
    const same = await setStatus(id, { status: 'planned', note: 'a' });
    expect(same.status).toBe(200);
    expect(same.body.changed).toBe(false);
    expect(history()).toHaveLength(1);
    await setStatus(id, { status: 'planned', note: 'b' });
    expect(history()).toMatchObject([
      { idea_id: id, kind: 'status', from_status: 'under_review', to_status: 'planned', from_note: '', to_note: 'a' },
      { idea_id: id, kind: 'status', from_status: 'planned', to_status: 'planned', from_note: 'a', to_note: 'b' },
    ]);
    const adminId = db.prepare('SELECT id FROM users WHERE email = ?').get('admin@example.com').id;
    expect(history().map((r) => r.changed_by_user_id)).toEqual([adminId, adminId]);
    expect(history()[0].created_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('sets done_at on entering Done, keeps it on a note change and clears it on leaving', async () => {
    const id = await postIdea();
    await setStatus(id, { status: 'done' });
    const first = idea(id).done_at;
    expect(first).toMatch(/^\d{4}-\d\d-\d\dT/);
    await new Promise((r) => setTimeout(r, 5));
    await setStatus(id, { status: 'done', note: 'Shipped' });
    expect(idea(id)).toEqual({ status: 'done', note: 'Shipped', done_at: first });
    await setStatus(id, { status: 'planned', note: 'Shipped' });
    expect(idea(id).done_at).toBeNull();
    await setStatus(id, { status: 'done', note: 'Shipped' });
    expect(idea(id).done_at).not.toBeNull();
  });

  it('rolls the idea back when the history insert fails, and the next save works', async () => {
    const id = await postIdea();
    const failHistory = () => db.exec("CREATE TRIGGER fail_history BEFORE INSERT ON idea_history BEGIN SELECT RAISE(ABORT, 'forced failure'); END");
    const expectRefused = async (body) => {
      const before = idea(id);
      const count = history().length;
      expect((await setStatus(id, body)).status).toBe(500);
      expect(idea(id)).toEqual(before);
      expect(history()).toHaveLength(count);
    };

    // Moving into Done (status, note and done_at would all change).
    failHistory();
    await expectRefused({ status: 'done', note: 'later' });
    db.exec('DROP TRIGGER fail_history');
    const saved = await setStatus(id, { status: 'done', note: 'later' });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ id, status: 'done', note: 'later', changed: true });
    const doneAt = idea(id).done_at;
    expect(doneAt).not.toBeNull();
    expect(history()).toHaveLength(1);

    // A note-only change on a Done idea, and leaving Done.
    failHistory();
    await expectRefused({ status: 'done', note: 'shipped' });
    await expectRefused({ status: 'planned', note: 'later' });
    expect(idea(id)).toEqual({ status: 'done', note: 'later', done_at: doneAt });

    // The update itself failing also leaves nothing behind.
    db.exec('DROP TRIGGER fail_history');
    db.exec("CREATE TRIGGER fail_update BEFORE UPDATE ON ideas BEGIN SELECT RAISE(ABORT, 'forced failure'); END");
    await expectRefused({ status: 'in_progress', note: 'x' });
    db.exec('DROP TRIGGER fail_update');

    // Valid saves and public posting keep working afterwards.
    expect((await setStatus(id, { status: 'planned', note: 'later' })).status).toBe(200);
    expect(idea(id)).toEqual({ status: 'planned', note: 'later', done_at: null });
    expect(history()).toHaveLength(2);
    expect(await postIdea('After')).toBeGreaterThan(id);
  });

  it('is not counted by the sign-up and sign-in attempt limit', async () => {
    const id = await postIdea();
    for (let i = 0; i < 25; i++) expect((await setStatus(id, { status: 'planned' })).status).toBe(200);
  });
});

describe('GET /api/admin/history', () => {
  it('answers the admin only, newest first, and nothing public carries history', async () => {
    const a = await postIdea('Alpha');
    const b = await postIdea('Beta');
    await setStatus(a, { status: 'planned' });
    await setStatus(b, { status: 'done', note: 'Shipped' });
    await setStatus(a, { status: 'planned', note: 'Soon' });

    const none = await request(app).get('/api/admin/history');
    expect(none.status).toBe(401);
    expect((await request(app).get('/api/admin/history').set('Cookie', other)).status).toBe(403);

    const res = await request(app).get('/api/admin/history').set('Cookie', admin);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.map((r) => [r.idea_id, r.idea_title, r.kind, r.from_status, r.to_status, r.from_note, r.to_note])).toEqual([
      [a, 'Alpha', 'status', 'planned', 'planned', '', 'Soon'],
      [b, 'Beta', 'status', 'under_review', 'done', '', 'Shipped'],
      [a, 'Alpha', 'status', 'under_review', 'planned', '', ''],
    ]);
    expect(Object.keys(res.body[0]).sort()).toEqual(['changed_by_email', 'created_at', 'from_note', 'from_status', 'id', 'idea_id', 'idea_title', 'into_idea_id', 'into_idea_title', 'kind', 'to_note', 'to_status']);

    expect(res.body[0]).toMatchObject({ into_idea_id: null, into_idea_title: null });
    expect(res.body.map((r) => r.changed_by_email)).toEqual(['admin@example.com', 'admin@example.com', 'admin@example.com']);
    // Rows saved before the changer was recorded, and merge rows, have no email.
    db.prepare("INSERT INTO idea_history (idea_id, kind, from_status, to_status, from_note, to_note, created_at) VALUES (?, 'status', 'under_review', 'planned', '', '', '2000-01-01T00:00:00.000Z')").run(a);
    const old = (await request(app).get('/api/admin/history').set('Cookie', admin)).body.at(-1);
    expect(old.changed_by_email).toBeNull();
    expect(Object.keys(old).sort()).toEqual(Object.keys(res.body[0]).sort());
    // Nothing the signed-out or other-account answers carry names the admin.
    expect(JSON.stringify(none.body)).not.toContain('admin@example.com');
    for (const url of ['/api/ideas', '/api/ideas?sort=new', '/api/me']) {
      expect(JSON.stringify((await request(app).get(url).set('Cookie', admin)).body)).not.toMatch(/from_status|idea_history/);
    }
  });
});

describe('status and note in idea answers', () => {
  it('shows status and note in both sort orders, keeps Done ideas, and starts new posts at Under review', async () => {
    const created = await request(app).post('/api/ideas').send({ title: 'Fresh', description: 'd' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'under_review', note: '' });
    const id = created.body.id;
    await setStatus(id, { status: 'done', note: 'Shipped' });
    for (const url of ['/api/ideas', '/api/ideas?sort=new']) {
      const res = await request(app).get(url);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toMatchObject({ id, status: 'done', note: 'Shipped' });
    }
  });
});

describe('merged ideas', () => {
  it('answer 404 and save nothing', async () => {
    const a = await postIdea('A');
    const b = await postIdea('B');
    db.prepare('UPDATE ideas SET merged_into = ? WHERE id = ?').run(b, a);
    const res = await setStatus(a, { status: 'planned', note: 'x' });
    expect(res.status).toBe(404);
    expect(idea(a)).toEqual({ status: 'under_review', note: '', done_at: null });
    expect(history()).toEqual([]);
  });
});

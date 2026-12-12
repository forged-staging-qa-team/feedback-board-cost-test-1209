import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { attachUser, requireAdmin } from '../src/auth.js';
import { setAdmin } from '../scripts/set-admin.js';
import { JSDOM } from 'jsdom';
import { clerkCookie, testAuth0 } from './helpers/clerk-session.js';

let db, app;
beforeEach(() => {
  db = openDatabase(':memory:');
  app = createApp({ db, auth0: testAuth0() });
});

const own = (req) => req.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
const post = (url, body) => own(request(app).post(url)).send(body);
const pair = (res) => (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('session=')).split(';')[0];
const ada = { email: 'ada@example.com', password: 'correct horse' };
const bob = { email: 'bob@example.com', password: 'battery staple' };

// Two accounts signed up; returns their session cookies.
async function twoAccounts() {
  await post('/api/signup', ada);
  await post('/api/signup', bob);
  // Clerk sessions: whether one is admin depends only on the account (setAdmin).
  return { a: clerkCookie(db, ada.email), b: clerkCookie(db, bob.email) };
}
const asCookie = (path, cookie) => {
  const r = request(app).get(path);
  return cookie ? r.set('Cookie', cookie) : r;
};

// A test-only route behind requireAdmin, with the real attachUser in front.
function guardedApp() {
  const t = express();
  t.use('/api', attachUser(db));
  t.get('/api/secret', requireAdmin, (req, res) => res.json({ ok: true, user: req.user.email }));
  return t;
}

describe('requireAdmin', () => {
  it('answers 401 JSON with no session, 403 JSON for a non-admin and passes the admin', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const t = guardedApp();

    const none = await request(t).get('/api/secret');
    expect(none.status).toBe(401);
    expect(none.headers['content-type']).toMatch(/json/);
    expect(none.body).toEqual({ error: 'Sign in to continue.' });

    const other = await request(t).get('/api/secret').set('Cookie', b);
    expect(other.status).toBe(403);
    expect(other.headers['content-type']).toMatch(/json/);
    expect(other.body).toEqual({ error: 'Only the admin can do this.' });

    const admin = await request(t).get('/api/secret').set('Cookie', a);
    expect(admin.status).toBe(200);
    expect(admin.body).toEqual({ ok: true, user: 'ada@example.com' });
  });

  it('ignores admin hints sent by the client', async () => {
    const { b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const t = guardedApp();
    const res = await request(t)
      .get('/api/secret?admin=true&isAdmin=1')
      .set('Cookie', `${b}; admin=true; isAdmin=1`)
      .set('X-Admin', 'true');
    expect(res.status).toBe(403);
  });
});

describe('GET /api/me admin flag', () => {
  it('is false for signed-out visitors, with email null and no-store', async () => {
    const res = await request(app).get('/api/me');
    expect(res.body).toEqual({ email: null, admin: false });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('is true only for the admin, and keeps email and no-store', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const admin = await asCookie('/api/me', a);
    expect(admin.body).toEqual({ email: 'ada@example.com', admin: true });
    expect(admin.headers['cache-control']).toBe('no-store');
    const other = await asCookie('/api/me', b);
    expect(other.body).toEqual({ email: 'bob@example.com', admin: false });
    expect(other.headers['cache-control']).toBe('no-store');
  });

  it('ignores admin hints from the client', async () => {
    const { b } = await twoAccounts();
    const res = await request(app).get('/api/me?admin=true').set('Cookie', `${b}; admin=true`).set('X-Admin', 'true');
    expect(res.body.admin).toBe(false);
  });
});

describe('sign-in and sign-up bodies', () => {
  it('sign-up answers admin: false', async () => {
    const res = await post('/api/signup', ada);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ email: 'ada@example.com', admin: false });
  });

  it('password sign-in answers admin: false, for the admin account too', async () => {
    await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const a = await post('/api/signin', ada);
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ email: 'ada@example.com', admin: false });
    const b = await post('/api/signin', bob);
    expect(b.status).toBe(200);
    expect(b.body).toEqual({ email: 'bob@example.com', admin: false });
  });
});

describe('GET /admin', () => {
  it('serves the Admin page to the admin, uncached, with a link back to Ideas', async () => {
    const { a } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const res = await asCookie('/admin', a);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('<title>Admin</title>');
    expect(res.text).toContain('<h1>Admin</h1>');
    expect(res.text).toContain('<link rel="stylesheet" href="/styles.css">');
    expect(res.text).toContain('href="/">Back to Ideas</a>');
    expect(res.text).toContain('site-footer');
    expect(res.text).toContain('Feedback Board, built with Forged</span></footer>');
  });

  it('gives a signed-out visitor 401 with no admin content', async () => {
    const res = await request(app).get('/admin');
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).not.toContain('<h1>Admin</h1>');
    expect(res.text).not.toContain('Admin tools');
  });

  it('gives a non-admin account 403 with no admin content', async () => {
    const { b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const res = await asCookie('/admin', b);
    expect(res.status).toBe(403);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).not.toContain('<h1>Admin</h1>');
    expect(res.text).not.toContain('Admin tools');
  });

  it('is not served as a static file', async () => {
    const res = await request(app).get('/admin');
    expect(res.text).toContain('Feedback Board, built with Forged</span></footer>');
    expect(res.status).toBe(401);
  });
});

describe('GET /admin content', () => {
  const addIdea = (title, created_at = '2025-12-10T12:00:00.000Z') =>
    Number(db.prepare('INSERT INTO ideas (title, description, created_at) VALUES (?, ?, ?)').run(title, 'd', created_at).lastInsertRowid);
  const adminPage = async () => {
    const { a } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const res = await asCookie('/admin', a);
    expect(res.status).toBe(200);
    return { res, d: new JSDOM(res.text).window.document };
  };

  it('lists every idea, Done ones included, with a labeled status choice, note field, counter and Save', async () => {
    const first = addIdea('First idea', '2025-12-09T12:00:00.000Z');
    const second = addIdea('Second idea', '2025-12-10T12:00:00.000Z');
    db.prepare("UPDATE ideas SET status = 'done', note = ? WHERE id = ?").run('Shipped 😀', second);
    const { d } = await adminPage();
    const items = [...d.querySelectorAll('#admin-ideas > li')];
    expect(items.map((li) => li.querySelector('h3').textContent)).toEqual(['Second idea', 'First idea']);
    const [done, review] = items;
    expect(done.querySelector('.status-badge').textContent).toBe('Done');
    expect(review.querySelector('.status-badge').textContent).toBe('Under review');
    expect(d.querySelector(`label[for=status-${second}]`).textContent).toBe('Status');
    const select = d.getElementById(`status-${second}`);
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['under_review', 'Under review'],
      ['planned', 'Planned'],
      ['in_progress', 'In progress'],
      ['done', 'Done'],
    ]);
    expect(select.value).toBe('done');
    expect(d.getElementById(`status-${first}`).value).toBe('under_review');
    expect(d.querySelector(`label[for=note-${second}]`).textContent).toBe('Public note');
    expect(d.getElementById(`note-${second}`).value).toBe('Shipped 😀');
    expect(d.getElementById(`note-count-${second}`).textContent).toBe('9 / 200');
    expect(d.getElementById(`note-count-${first}`).textContent).toBe('0 / 200');
    expect(d.getElementById(`note-${first}`).getAttribute('aria-describedby')).toBe(`note-count-${first}`);
    expect(done.querySelector('button[type=submit]').textContent).toBe('Save');
    expect(d.getElementById(`saved-${first}`).getAttribute('role')).toBe('status');
    expect(d.getElementById(`save-error-${first}`).getAttribute('role')).toBe('alert');
    expect(d.querySelector('script[type=module]').getAttribute('src')).toBe('/admin.js');
    expect(d.querySelector('h1').textContent).toBe('Admin');
    expect(d.querySelector('a[href="/"]').textContent).toBe('Back to Ideas');
  });

  it('gives each idea a labeled merge choice of the other ideas, escaped, and a Merge… button', async () => {
    const a = addIdea('First <b>idea</b>');
    const b = addIdea('Second', '2025-12-10T12:01:00.000Z');
    const c = addIdea('Third', '2025-12-10T12:02:00.000Z');
    const { a: cookie } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const d = new JSDOM((await asCookie('/admin', cookie)).text).window.document;
    for (const id of [a, b, c]) {
      const select = d.getElementById(`merge-into-${id}`);
      expect(d.querySelector(`label[for="merge-into-${id}"]`).textContent).toBe('Merge this idea into');
      expect(select.options[0].value).toBe('');
      expect(select.options[0].textContent).toBe('Choose the idea to keep');
      expect(select.options[0].selected).toBe(true);
      const expected = { [a]: 'First <b>idea</b>', [b]: 'Second', [c]: 'Third' };
      const others = [c, b, a].filter((o) => o !== id); // page order: newest first
      expect([...select.options].slice(1).map((o) => [o.value, o.textContent])).toEqual(others.map((o) => [String(o), expected[o]]));
      expect(select.getAttribute('aria-describedby')).toBe(`merge-error-${id}`);
      expect(d.getElementById(`merge-open-${id}`).textContent).toBe('Merge\u2026');
      expect(d.getElementById(`merge-open-${id}`).type).toBe('button');
      expect(d.getElementById(`merge-confirm-${id}`).hidden).toBe(true);
    }
    expect(d.querySelector('b')).toBeNull();
  });

  it('disables the merge choice when there is no other idea', async () => {
    const only = addIdea('Only one');
    const { a: cookie } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const d = new JSDOM((await asCookie('/admin', cookie)).text).window.document;
    expect(d.getElementById(`merge-into-${only}`).disabled).toBe(true);
    expect(d.getElementById(`merge-open-${only}`).disabled).toBe(true);
  });

  it('escapes titles, notes and history values so HTML shows as text', async () => {
    const id = addIdea('<img src=x onerror=alert(1)>');
    const bad = '<script>alert(2)</script>"&';
    db.prepare('UPDATE ideas SET note = ? WHERE id = ?').run(bad, id);
    db.prepare(
      "INSERT INTO idea_history (idea_id, kind, from_status, to_status, from_note, to_note, created_at) VALUES (?, 'status', 'under_review', 'under_review', '', ?, ?)",
    ).run(id, bad, '2025-12-10T14:15:00.000Z');
    const { res, d } = await adminPage();
    expect(res.text).not.toContain('<img src=x');
    expect(res.text).not.toContain('<script>alert');
    expect(d.querySelector('#admin-ideas h3').textContent).toBe('<img src=x onerror=alert(1)>');
    expect(d.getElementById(`note-${id}`).value).toBe(bad);
    expect(d.querySelector('#history-list .history-title').textContent).toBe('<img src=x onerror=alert(1)>');
    expect(d.querySelector('#history-list').textContent).toContain(bad);
    expect(d.querySelectorAll('img, script:not([src])')).toHaveLength(0);
  });

  it('says "No changes yet." with no history, and lists changes newest first in plain words with month-first dates', async () => {
    const id = addIdea('Dark mode');
    const empty = await adminPage();
    expect(empty.d.getElementById('history-empty').hidden).toBe(false);
    expect(empty.d.getElementById('history-empty').textContent).toBe('No changes yet.');
    expect(empty.d.querySelector('#admin-history-heading').textContent).toBe('History');
    expect(empty.d.querySelectorAll('#history-list li')).toHaveLength(0);

    const signin = clerkCookie(db, ada.email);
    const save = (body) => own(request(app).post(`/api/admin/ideas/${id}/status`)).set('Cookie', signin).send(body);
    await save({ status: 'planned', note: '' });
    await new Promise((r) => setTimeout(r, 5));
    await save({ status: 'planned', note: 'Soon' });
    db.prepare('UPDATE idea_history SET created_at = ? WHERE id = 1').run('2024-12-10T14:15:00.000Z');
    const res = await asCookie('/admin', signin);
    const d = new JSDOM(res.text).window.document;
    expect(d.getElementById('history-empty').hidden).toBe(true);
    const items = [...d.querySelectorAll('#history-list li')];
    expect(items.map((li) => li.querySelector('.history-title').textContent)).toEqual(['Dark mode', 'Dark mode']);
    expect(items[0].querySelector('.history-change').textContent).toBe('Note changed from no note to \u201CSoon\u201D');
    expect(items[1].querySelector('.history-change').textContent).toBe('Under review to Planned');
    expect(items[1].querySelector('time').textContent).toBe('Dec 10, 2024, 2:15 PM');
    expect(items[0].querySelector('time').textContent).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d\d [AP]M$/);
    // Both saves name the admin who made them.
    expect(items.map((li) => li.querySelector('.history-by').textContent)).toEqual([`Changed by ${ada.email}`, `Changed by ${ada.email}`]);
  });

  it('shows no name and no error on history saved before the changer was recorded, and none on merges', async () => {
    const old = addIdea('Old change');
    const dup = addIdea('Duplicate');
    db.prepare("INSERT INTO idea_history (idea_id, kind, from_status, to_status, from_note, to_note, created_at) VALUES (?, 'status', 'under_review', 'planned', '', '', ?)").run(old, '2025-12-10T14:15:00.000Z');
    const { a } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    expect((await own(request(app).post(`/api/admin/ideas/${dup}/merge`)).set('Cookie', a).send({ into: old })).status).toBe(200);
    const res = await asCookie('/admin', a);
    expect(res.status).toBe(200);
    const d = new JSDOM(res.text).window.document;
    const items = [...d.querySelectorAll('#history-list li')];
    expect(items).toHaveLength(2);
    expect(items[1].querySelector('.history-change').textContent).toBe('Under review to Planned');
    expect(d.querySelectorAll('.history-by')).toHaveLength(0);
    expect(res.text).not.toContain(ada.email);
    expect(res.text).not.toContain('Changed by');
    expect(d.getElementById('history-error').hidden).toBe(true);
  });

  it('describes a merge with the kept idea\'s title, escaped, next to a status change', async () => {
    const dup = addIdea('Duplicate title');
    const kept = addIdea('Kept <b>title</b>', '2025-12-10T12:01:00.000Z');
    const { a } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const send = (url, body) => own(request(app).post(url)).set('Cookie', a).send(body);
    expect((await send(`/api/admin/ideas/${kept}/status`, { status: 'planned', note: '' })).status).toBe(200);
    expect((await send(`/api/admin/ideas/${dup}/merge`, { into: kept })).status).toBe(200);
    const res = await asCookie('/admin', a);
    const d = new JSDOM(res.text).window.document;
    const items = [...d.querySelectorAll('#history-list li')];
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('.history-title').textContent).toBe('Duplicate title');
    expect(items[0].querySelector('.history-change').textContent).toBe('Merged into \u201CKept <b>title</b>\u201D');
    expect(items[0].querySelector('b')).toBeNull();
    expect(items[1].querySelector('.history-change').textContent).toBe('Under review to Planned');
  });

  it('gives signed-out visitors and other accounts no ideas, history or controls', async () => {
    const id = addIdea('Secret title');
    db.prepare("INSERT INTO idea_history (idea_id, kind, from_status, to_status, from_note, to_note, created_at) VALUES (?, 'status', 'under_review', 'planned', '', '', ?)").run(id, '2025-12-10T14:15:00.000Z');
    const { b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    for (const res of [await request(app).get('/admin'), await asCookie('/admin', b)]) {
      expect([401, 403]).toContain(res.status);
      for (const text of ['Secret title', 'History', 'admin-ideas', 'Save', 'admin.js', 'Changed by', ada.email]) expect(res.text).not.toContain(text);
    }
  });
});

describe('password sessions never give admin rights', () => {
  const signedIn = async () => {
    await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    return pair(await post('/api/signin', ada));
  };

  it('gives the admin account\'s password sign-in 403 on the guard, admin routes and /admin, and admin: false', async () => {
    const cookie = await signedIn();
    const guarded = await request(guardedApp()).get('/api/secret').set('Cookie', cookie);
    expect(guarded.status).toBe(403);
    expect(guarded.body).toEqual({ error: 'Only the admin can do this.' });
    const page = await asCookie('/admin', cookie);
    expect(page.status).toBe(403);
    expect(page.text).not.toContain('<h1>Admin</h1>');
    const me = await asCookie('/api/me', cookie);
    expect(me.body).toEqual({ email: 'ada@example.com', admin: false });
    const idea = Number(db.prepare("INSERT INTO ideas (title, description, created_at) VALUES ('t', 'd', '2025-12-10T12:00:00.000Z')").run().lastInsertRowid);
    const status = await own(request(app).post(`/api/admin/ideas/${idea}/status`)).set('Cookie', cookie).send({ status: 'planned', note: '' });
    expect(status.status).toBe(403);
    const merge = await own(request(app).post(`/api/admin/ideas/${idea}/merge`)).set('Cookie', cookie).send({ into: idea });
    expect(merge.status).toBe(403);
    expect((await asCookie('/api/admin/history', cookie)).status).toBe(403);
    expect(db.prepare('SELECT status FROM ideas WHERE id = ?').get(idea).status).toBe('under_review');
  });

  it('answers admin: false when signing the admin account in with a password', async () => {
    const cookie = await signedIn();
    expect(cookie).toMatch(/^session=/);
    expect(db.prepare('SELECT method FROM sessions').get().method).toBe('password');
  });

  it('still lets that password session vote', async () => {
    const cookie = await signedIn();
    const idea = Number(db.prepare("INSERT INTO ideas (title, description, created_at) VALUES ('t', 'd', '2025-12-10T12:00:00.000Z')").run().lastInsertRowid);
    const res = await own(request(app).post(`/api/ideas/${idea}/vote`)).set('Cookie', cookie).send({});
    expect(res.status).toBeLessThan(300);
    expect(db.prepare('SELECT COUNT(*) c FROM votes WHERE idea_id = ?').get(idea).c).toBe(1);
  });

  it('a session made before the upgrade (password) loses admin rights on its next request', async () => {
    const { a } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    expect((await asCookie('/admin', a)).status).toBe(200);
    db.prepare("UPDATE sessions SET method = 'password'").run();
    expect((await asCookie('/admin', a)).status).toBe(403);
    expect((await asCookie('/api/me', a)).body.admin).toBe(false);
  });
});

describe('Clerk sessions and the admin link', () => {
  it('passes for the linked admin, and gives 403 to a Clerk session of a non-admin', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const t = guardedApp();
    expect((await request(t).get('/api/secret').set('Cookie', a)).status).toBe(200);
    expect((await request(t).get('/api/secret').set('Cookie', b)).status).toBe(403);
  });

  it('gives 403 on the next request once the Clerk link is cleared', async () => {
    const { a } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const t = guardedApp();
    expect((await request(t).get('/api/secret').set('Cookie', a)).status).toBe(200);
    db.prepare('UPDATE users SET clerk_user_id = NULL WHERE email = ?').run(ada.email);
    expect((await request(t).get('/api/secret').set('Cookie', a)).status).toBe(403);
    expect((await asCookie('/admin', a)).status).toBe(403);
  });

  it('gives 403 to a Clerk session of an account with a Clerk id that is not admin', async () => {
    const { b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    db.prepare("UPDATE users SET clerk_user_id = 'user_bob' WHERE email = ?").run(bob.email);
    expect((await asCookie('/admin', b)).status).toBe(403);
  });

  it('gives 403 to a session of the old Clerk identity after relinking, and after a transfer away and back', async () => {
    await post('/api/signup', ada);
    await post('/api/signup', bob);
    setAdmin(db, ada.email, 'user_old');
    const old = clerkCookie(db, ada.email, 'user_old');
    const stranger = clerkCookie(db, ada.email, 'user_someone-else');
    expect((await asCookie('/admin', old)).status).toBe(200);
    expect((await asCookie('/admin', stranger)).status).toBe(403);

    setAdmin(db, ada.email, 'user_new');
    expect((await asCookie('/admin', old)).status).toBe(403);
    expect((await asCookie('/api/me', old)).body).toEqual({ email: ada.email, admin: false });
    const fresh = clerkCookie(db, ada.email, 'user_new');
    expect((await asCookie('/admin', fresh)).status).toBe(200);

    setAdmin(db, bob.email, 'user_bob');
    setAdmin(db, ada.email, 'user_new');
    expect((await asCookie('/admin', fresh)).status).toBe(403);
    expect((await asCookie('/admin', old)).status).toBe(403);
    setAdmin(db, ada.email, 'user_old');
    expect((await asCookie('/admin', old)).status).toBe(403);
    // A new sign-in as the linked identity works.
    expect((await asCookie('/admin', clerkCookie(db, ada.email, 'user_old'))).status).toBe(200);
  });
});

describe('moving admin to another account', () => {
  it('changes every result on the next request without signing in again', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    expect((await asCookie('/admin', a)).status).toBe(200);
    expect((await asCookie('/admin', b)).status).toBe(403);

    setAdmin(db, bob.email, 'user_' + bob.email);

    expect((await asCookie('/admin', a)).status).toBe(403);
    expect((await asCookie('/api/me', a)).body.admin).toBe(false);
    expect((await asCookie('/admin', b)).status).toBe(200);
    expect((await asCookie('/api/me', b)).body.admin).toBe(true);
  });

  it('keeps the old account signed in, and moving admin back does not restore its old session', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    expect((await asCookie('/admin', a)).status).toBe(200);

    setAdmin(db, bob.email, 'user_' + bob.email);
    expect((await asCookie('/admin', a)).status).toBe(403);
    expect((await asCookie('/api/me', a)).body).toEqual({ email: ada.email, admin: false });
    const page = await asCookie('/admin', b);
    expect(page.status).toBe(200);
    expect(page.text).toContain('<h1>Admin</h1>');

    setAdmin(db, ada.email, 'user_' + ada.email);
    expect((await asCookie('/admin', a)).status).toBe(403);
    expect((await asCookie('/api/me', a)).body).toEqual({ email: ada.email, admin: false });
    expect((await asCookie('/admin', b)).status).toBe(403);
    expect((await asCookie('/api/me', b)).body).toEqual({ email: bob.email, admin: false });
    // Only a Clerk session made after the move back is admin.
    const fresh = clerkCookie(db, ada.email);
    expect((await asCookie('/admin', fresh)).status).toBe(200);
    expect((await asCookie('/api/me', fresh)).body).toEqual({ email: ada.email, admin: true });
  });

  it('never makes a password session of the linked admin admin, before or after a transfer', async () => {
    const { a } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const signin = await own(request(app).post('/api/signin')).send(ada);
    expect(signin.status).toBeLessThan(300);
    const pw = signin.headers['set-cookie'][0].split(';')[0];
    expect((await asCookie('/admin', a)).status).toBe(200);
    expect((await asCookie('/admin', pw)).status).toBe(403);
    expect((await asCookie('/api/me', pw)).body).toEqual({ email: ada.email, admin: false });
    setAdmin(db, bob.email, 'user_' + bob.email);
    setAdmin(db, ada.email, 'user_' + ada.email);
    expect((await asCookie('/admin', pw)).status).toBe(403);
    expect((await asCookie('/api/me', pw)).body.admin).toBe(false);
  });

  it('applies to the guard on the next request too', async () => {
    const { a, b } = await twoAccounts();
    setAdmin(db, ada.email, 'user_' + ada.email);
    const t = guardedApp();
    expect((await request(t).get('/api/secret').set('Cookie', a)).status).toBe(200);
    setAdmin(db, bob.email, 'user_' + bob.email);
    expect((await request(t).get('/api/secret').set('Cookie', a)).status).toBe(403);
    expect((await request(t).get('/api/secret').set('Cookie', b)).status).toBe(200);
  });
});

describe('merged ideas on the admin page', () => {
  it('leave the Ideas list but stay in History with their title', async () => {
    await post('/api/signup', ada);
    setAdmin(db, ada.email, 'user_' + ada.email);
    const cookie = clerkCookie(db, ada.email);
    const a = (await post('/api/ideas', { title: 'Gone dup', description: 'd' })).body.id;
    const b = (await post('/api/ideas', { title: 'Kept one', description: 'd' })).body.id;
    const s = await own(request(app).post(`/api/admin/ideas/${a}/status`)).set('Cookie', cookie).send({ status: 'planned', note: '' });
    expect(s.status).toBe(200);
    db.prepare('UPDATE ideas SET merged_into = ? WHERE id = ?').run(b, a);
    const html = (await request(app).get('/admin').set('Cookie', cookie)).text;
    const doc = new JSDOM(html).window.document;
    const text = doc.body.textContent;
    expect(text).toContain('Kept one');
    expect(text).toContain('Gone dup');
    expect(html.split('Gone dup').length - 1).toBe(1);
    expect(html.split('Kept one').length - 1).toBeGreaterThanOrEqual(1);
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { setAdmin } from '../scripts/set-admin.js';
import { initAdminPage } from '../public/admin.js';
import { historyDateLabel, describeChange } from '../public/admin-history.js';

let doc, fetchMock, id;
const $ = (name) => doc.getElementById(`${name}-${id}`);
const tick = () => new Promise((r) => setTimeout(r, 0));
const reply = (status, body) => Promise.resolve({ status, json: () => (body === undefined ? Promise.reject(new Error('no json')) : Promise.resolve(body)) });
const entry = { id: 1, idea_id: 1, idea_title: 'Dark <b>mode</b>', kind: 'status', from_status: 'under_review', to_status: 'planned', from_note: '', to_note: 'Soon', created_at: '2025-12-10T14:15:00.000Z' };

// Renders the real admin page for one idea, then wires the script to it.
async function setup(routes) {
  const db = openDatabase(':memory:');
  const app = createApp({ db });
  id = Number(db.prepare("INSERT INTO ideas (title, description, created_at) VALUES ('Dark mode', 'd', '2025-12-10T12:00:00.000Z')").run().lastInsertRowid);
  const own = (r) => r.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
  const up = await own(request(app).post('/api/signup')).send({ email: 'ada@example.com', password: 'correct horse' });
  setAdmin(db, 'ada@example.com');
  const cookie = up.headers['set-cookie'][0].split(';')[0];
  const res = await request(app).get('/admin').set('Cookie', cookie);
  doc = new JSDOM(res.text).window.document;
  fetchMock = vi.fn((url, init) => routes(url, init));
  initAdminPage(doc, fetchMock);
}
const saveCalls = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
const type = (el, value) => {
  el.value = value;
  el.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
};
const submit = async () => {
  doc.querySelector('form').dispatchEvent(new doc.defaultView.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
};

describe('admin page script', () => {
  it('shows Saving… with the button disabled while out, then a confirmation, the new status and the new history entry', async () => {
    let finish;
    await setup((url, init) => {
      if (init?.method === 'POST') return new Promise((r) => { finish = r; });
      return reply(200, [entry]);
    });
    $('status').value = 'planned';
    type($('note'), '  Soon  ');
    await submit();
    const button = doc.querySelector('button[type=submit]');
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('Saving\u2026');
    expect(saveCalls()).toHaveLength(1);
    expect(saveCalls()[0][0]).toBe(`/api/admin/ideas/${id}/status`);
    expect(saveCalls()[0][1].headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(saveCalls()[0][1].body)).toEqual({ status: 'planned', note: '  Soon  ' });
    await submit(); // a second submit while out sends nothing
    expect(saveCalls()).toHaveLength(1);

    finish({ status: 200, json: () => Promise.resolve({ id, status: 'planned', note: 'Soon', changed: true }) });
    await tick();
    await tick();
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('Save');
    expect($('saved').textContent).toBe('Saved.');
    expect($('saved').getAttribute('role')).toBe('status');
    expect(doc.querySelector('.status-badge').textContent).toBe('Planned');
    expect($('note').value).toBe('Soon');
    expect(fetchMock.mock.calls.at(-1)[0]).toBe('/api/admin/history');
    const items = doc.querySelectorAll('#history-list li');
    expect(items).toHaveLength(1);
    expect(items[0].querySelector('.history-title').textContent).toBe('Dark <b>mode</b>');
    expect(items[0].querySelector('b')).toBeNull();
    expect(items[0].querySelector('.history-change').textContent).toBe('Under review to PlannedNote changed from no note to \u201CSoon\u201D');
    expect(doc.getElementById('history-empty').hidden).toBe(true);
  });

  it('shows the live counter in code points and refuses a note over 200 without sending anything', async () => {
    await setup(() => reply(200, []));
    type($('note'), '😀'.repeat(200));
    expect($('note-count').textContent).toBe('200 / 200');
    expect($('note-count').classList.contains('over')).toBe(false);
    type($('note'), '😀'.repeat(201));
    expect($('note-count').textContent).toBe('201 / 200');
    expect($('note-count').classList.contains('over')).toBe(true);
    await submit();
    expect(saveCalls()).toHaveLength(0);
    expect($('note-error').hidden).toBe(false);
    expect($('note-error').textContent).toBe('Keep the note to 200 characters or fewer.');
    expect($('note').getAttribute('aria-invalid')).toBe('true');
    expect($('note').getAttribute('aria-describedby')).toContain($('note-error').id);
    expect($('note').value).toBe('😀'.repeat(201));
    type($('note'), 'ok');
    expect($('note-error').hidden).toBe(true);
  });

  it('shows the server message under the field on 400 and keeps the typed values', async () => {
    await setup(() => reply(400, { errors: { note: 'Keep the note to 200 characters or fewer.' } }));
    $('status').value = 'in_progress';
    type($('note'), 'my note');
    await submit();
    expect($('note-error').textContent).toBe('Keep the note to 200 characters or fewer.');
    expect($('note-error').hidden).toBe(false);
    expect($('note').value).toBe('my note');
    expect($('status').value).toBe('in_progress');
    expect(doc.querySelector('button[type=submit]').disabled).toBe(false);
    expect($('saved').textContent).toBe('');
  });

  it('says the admin session ended on 401 and 403', async () => {
    for (const status of [401, 403]) {
      await setup(() => reply(status, { error: 'x' }));
      type($('note'), 'keep me');
      await submit();
      expect($('save-error').hidden).toBe(false);
      expect($('save-error').textContent).toMatch(/admin session ended.*sign in again/i);
      expect($('save-error').getAttribute('role')).toBe('alert');
      expect($('note').value).toBe('keep me');
    }
  });

  it('keeps the typed values and shows a try again alert on any other failure', async () => {
    const failures = [() => reply(500, { error: 'boom' }), () => reply(502, undefined), () => Promise.reject(new Error('offline'))];
    for (const fail of failures) {
      await setup(fail);
      $('status').value = 'done';
      type($('note'), 'typed');
      await submit();
      expect($('save-error').textContent).toBe("Couldn't save. Please try again.");
      expect($('save-error').hidden).toBe(false);
      expect($('note').value).toBe('typed');
      expect($('status').value).toBe('done');
      expect(doc.querySelector('button[type=submit]').disabled).toBe(false);
      expect(doc.querySelector('button[type=submit]').textContent).toBe('Save');
      expect($('saved').textContent).toBe('');
    }
  });

  it('shows the 400 message for the status field under the status choice', async () => {
    await setup(() => reply(400, { errors: { status: 'Pick Under review, Planned, In progress or Done.' } }));
    await submit();
    expect($('status-error').textContent).toBe('Pick Under review, Planned, In progress or Done.');
    expect($('status').getAttribute('aria-describedby')).toContain($('status-error').id);
  });
});

describe('history wording', () => {
  it('writes dates month first with am/pm and the year only when it is not the current one', () => {
    const now = new Date('2025-12-20T00:00:00Z');
    expect(historyDateLabel('2025-12-10T14:15:00.000Z', { utc: true, now })).toBe('Dec 10, 2:15 PM');
    expect(historyDateLabel('2025-01-05T00:05:00.000Z', { utc: true, now })).toBe('Jan 5, 12:05 AM');
    expect(historyDateLabel('2024-12-10T12:00:00.000Z', { utc: true, now })).toBe('Dec 10, 2024, 12:00 PM');
    expect(historyDateLabel('nope')).toBe('');
  });

  it('describes status changes, note changes and both', () => {
    expect(describeChange({ ...entry, to_note: '' })).toEqual(['Under review to Planned']);
    expect(describeChange({ ...entry, from_status: 'planned', from_note: 'a', to_note: '' })).toEqual(['Note changed from \u201Ca\u201D to no note']);
    expect(describeChange(entry)).toEqual(['Under review to Planned', 'Note changed from no note to \u201CSoon\u201D']);
  });
});

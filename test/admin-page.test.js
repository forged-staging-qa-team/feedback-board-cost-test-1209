import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { renderAdminPage } from '../src/admin.js';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { setAdmin } from '../scripts/set-admin.js';
import { clerkCookie, testAuth0 } from './helpers/clerk-session.js';
import { initAdminPage } from '../public/admin.js';
import { historyDateLabel, describeChange } from '../public/admin-history.js';

let doc, fetchMock, id;
const $ = (name) => doc.getElementById(`${name}-${id}`);
const tick = () => new Promise((r) => setTimeout(r, 0));
const reply = (status, body) => Promise.resolve({ status, json: () => (body === undefined ? Promise.reject(new Error('no json')) : Promise.resolve(body)) });
const entry = { id: 1, idea_id: 1, idea_title: 'Dark <b>mode</b>', kind: 'status', from_status: 'under_review', to_status: 'planned', from_note: '', to_note: 'Soon', created_at: '2025-12-10T14:15:00.000Z', changed_by_email: 'ada@example.com' };

// Renders the real admin page for one idea, then wires the script to it.
async function setup(routes) {
  const db = openDatabase(':memory:');
  const app = createApp({ db, auth0: testAuth0() });
  id = Number(db.prepare("INSERT INTO ideas (title, description, created_at) VALUES ('Dark mode', 'd', '2025-12-10T12:00:00.000Z')").run().lastInsertRowid);
  const own = (r) => r.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
  const up = await own(request(app).post('/api/signup')).send({ email: 'ada@example.com', password: 'correct horse' });
  setAdmin(db, 'ada@example.com', 'user_' + 'ada@example.com');
  expect(up.status).toBe(201);
  const cookie = clerkCookie(db, 'ada@example.com');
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
      return reply(200, [entry, { ...entry, id: 0, changed_by_email: null }]);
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
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('.history-by').textContent).toBe('Changed by ada@example.com');
    expect(items[1].querySelector('.history-by')).toBeNull(); // saved before the changer was recorded
    expect(doc.getElementById('history-error').hidden).toBe(true);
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

  it('describes a merge with the kept idea\'s title, whatever the status columns hold', () => {
    const merge = { ...entry, kind: 'merge', from_status: null, to_status: null, from_note: null, to_note: null, into_idea_id: 2, into_idea_title: 'Kept' };
    expect(describeChange(merge)).toEqual(['Merged into \u201CKept\u201D']);
    expect(describeChange({ ...merge, into_idea_title: '' })).toEqual(['Merged into \u201C\u201D']);
    expect(describeChange({ ...merge, into_idea_title: null })).toEqual(['Merged into another idea']);
  });

  it('shows a merge in the history refreshed after a save', async () => {
    const merge = { ...entry, id: 2, idea_title: 'Duplicate', kind: 'merge', from_status: null, to_status: null, from_note: null, to_note: null, into_idea_id: 3, into_idea_title: 'Kept <i>one</i>' };
    await setup((url, init) => (init?.method === 'POST' ? reply(200, { id, status: 'planned', note: 'Soon', changed: true }) : reply(200, [merge, entry])));
    $('status').value = 'planned';
    type($('note'), 'Soon');
    await submit();
    await tick();
    await tick();
    expect(fetchMock.mock.calls.at(-1)[0]).toBe('/api/admin/history');
    const items = doc.querySelectorAll('#history-list li');
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('.history-title').textContent).toBe('Duplicate');
    expect(items[0].querySelector('.history-change').textContent).toBe('Merged into \u201CKept <i>one</i>\u201D');
    expect(items[0].querySelector('i')).toBeNull();
    expect(items[1].querySelector('.history-change').textContent).toBe('Under review to PlannedNote changed from no note to \u201CSoon\u201D');
  });
});

// Answers the test resolves itself, in any order, so overlapping saves are
// reproduced without timers.
function manualPage(ideas) {
  doc = new JSDOM(renderAdminPage({ ideas })).window.document;
  const pending = [];
  fetchMock = vi.fn((url, init) => new Promise((resolve) => pending.push({ url, init, resolve })));
  initAdminPage(doc, fetchMock);
  return pending;
}
const ok = (body) => ({ status: 200, json: () => Promise.resolve(body) });
const failed = () => ({ status: 500, json: () => Promise.resolve({ error: 'boom' }) });
const submitIdea = (ideaId) => doc.querySelector(`form[data-id="${ideaId}"]`)
  .dispatchEvent(new doc.defaultView.Event('submit', { bubbles: true, cancelable: true }));
const historyEntry = (ideaId) => ({ ...entry, id: ideaId, idea_id: ideaId, idea_title: `Idea ${ideaId}` });
const historyTitles = () => [...doc.querySelectorAll('#history-list .history-title')].map((e) => e.textContent);

describe('edits made while a save is out', () => {
  const one = [{ id: 1, title: 'Idea', status: 'under_review', note: '' }];
  const field = (name) => doc.getElementById(`${name}-1`);
  const change = (el, value) => {
    el.value = value;
    el.dispatchEvent(new doc.defaultView.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    el.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
  };
  // Submits status/note, runs `during` while the save is out, then answers it.
  async function saveWith(status, note, during) {
    const pending = manualPage(one);
    change(field('status'), status);
    change(field('note'), note);
    submitIdea(1);
    await tick();
    during();
    pending[0].resolve(ok({ id: 1, status, note: note.trim() }));
    await tick();
    pending[1]?.resolve(ok([]));
    await tick();
  }

  it('does not say Saved. when the note was edited after sending, and keeps the new text', async () => {
    await saveWith('planned', 'first', () => change(field('note'), 'unsaved revision'));
    expect(field('saved').textContent).not.toBe('Saved.');
    expect(field('saved').textContent).toBe('Saved what you sent. Your newer changes are not saved yet.');
    expect(field('note').value).toBe('unsaved revision');
    expect(doc.querySelector('.status-badge').textContent).toBe('Planned');
  });

  it('does not say Saved. when the status was changed after sending', async () => {
    await saveWith('planned', 'first', () => change(field('status'), 'done'));
    expect(field('saved').textContent).toBe('Saved what you sent. Your newer changes are not saved yet.');
    expect(field('status').value).toBe('done');
    expect(doc.querySelector('.status-badge').textContent).toBe('Planned');
  });

  it('does not say Saved. when only spacing in the note was edited after sending', async () => {
    await saveWith('planned', 'first', () => change(field('note'), 'first '));
    expect(field('saved').textContent).toBe('Saved what you sent. Your newer changes are not saved yet.');
    expect(field('note').value).toBe('first ');
  });

  it('says Saved. when the fields were changed and put back to what was sent', async () => {
    await saveWith('planned', 'first', () => {
      change(field('status'), 'done');
      change(field('note'), 'other');
      change(field('status'), 'planned');
      change(field('note'), 'first');
    });
    expect(field('saved').textContent).toBe('Saved.');
  });

  it('says Saved. and shows the trimmed note when nothing was edited', async () => {
    await saveWith('in_progress', '  Soon  ', () => {});
    expect(field('saved').textContent).toBe('Saved.');
    expect(field('note').value).toBe('Soon');
  });
});

describe('overlapping history refreshes', () => {
  const two = [1, 2].map((ideaId) => ({ id: ideaId, title: `Idea ${ideaId}`, status: 'under_review', note: '' }));
  // Saves idea 1 then idea 2; pending[1] is idea 1's history, pending[3] idea 2's.
  async function twoSaves() {
    const pending = manualPage(two);
    submitIdea(1);
    await tick();
    pending[0].resolve(ok({ id: 1, status: 'under_review', note: '' }));
    await tick();
    submitIdea(2);
    await tick();
    pending[2].resolve(ok({ id: 2, status: 'under_review', note: '' }));
    await tick();
    expect(pending.map((p) => p.url)).toEqual(['/api/admin/ideas/1/status', '/api/admin/history', '/api/admin/ideas/2/status', '/api/admin/history']);
    return pending;
  }
  const older = ok([historyEntry(1)]);
  const newer = ok([historyEntry(2), historyEntry(1)]);

  it('keeps the newer snapshot when the older answer arrives last', async () => {
    const pending = await twoSaves();
    pending[3].resolve(newer);
    await tick();
    pending[1].resolve(older);
    await tick();
    expect(historyTitles()).toEqual(['Idea 2', 'Idea 1']);
    expect(doc.getElementById('history-error').hidden).toBe(true);
  });

  it('shows the newer snapshot when the answers arrive in order', async () => {
    const pending = await twoSaves();
    pending[1].resolve(older);
    await tick();
    expect(historyTitles()).toEqual(['Idea 1']);
    pending[3].resolve(newer);
    await tick();
    expect(historyTitles()).toEqual(['Idea 2', 'Idea 1']);
  });

  it('shows no error when an older refresh fails after a newer one was shown', async () => {
    const pending = await twoSaves();
    pending[3].resolve(newer);
    await tick();
    pending[1].resolve(failed());
    await tick();
    expect(historyTitles()).toEqual(['Idea 2', 'Idea 1']);
    expect(doc.getElementById('history-error').hidden).toBe(true);
  });

  it('keeps the error when the newest refresh failed, even if an older one arrives after', async () => {
    const pending = await twoSaves();
    pending[3].resolve(failed());
    await tick();
    pending[1].resolve(older);
    await tick();
    expect(historyTitles()).toEqual(['Idea 1']);
    expect(doc.getElementById('history-error').hidden).toBe(false);
  });
});

describe('history note whitespace', () => {
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const rules = (selector) => [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[1].split(',').map((s) => s.trim()).includes(selector)).map((m) => m[2]).join(';');

  it('keeps line breaks and repeated spaces in history lines, and still wraps', () => {
    expect(rules('.history-line')).toMatch(/white-space:\s*pre-wrap/);
  });

  it('keeps note line breaks and spaces in the text the page shows', () => {
    for (const [from_note, to_note] of [['One\nTwo', 'One Two'], ['a  b', 'a b'], ['tab\there', 'tab here']]) {
      const html = renderAdminPage({ history: [{ ...entry, from_status: 'planned', to_status: 'planned', from_note, to_note }] });
      const line = new JSDOM(html).window.document.querySelector('.history-line');
      expect(line.textContent).toBe(`Note changed from \u201C${from_note}\u201D to \u201C${to_note}\u201D`);
    }
  });
});

describe('button while the history reloads', () => {
  it('is back to Save with the confirmation as soon as the save answers', async () => {
    const pending = manualPage([{ id: 1, title: 'Idea', status: 'under_review', note: '' }]);
    submitIdea(1);
    await tick();
    pending[0].resolve(ok({ id: 1, status: 'under_review', note: '' }));
    await tick();
    expect(pending[1].url).toBe('/api/admin/history');
    const button = doc.querySelector('button[type=submit]');
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('Save');
    expect(doc.getElementById('saved-1').textContent).toBe('Saved.');
  });
});

describe('merge control', () => {
  const ideas = [
    { id: 1, title: 'Duplicate <b>x</b>', status: 'under_review', note: '' },
    { id: 2, title: 'Kept', status: 'under_review', note: '' },
    { id: 3, title: 'Third', status: 'under_review', note: '' },
  ];
  const mergeRow = { id: 5, idea_id: 1, idea_title: 'Duplicate <b>x</b>', kind: 'merge', into_idea_id: 2, into_idea_title: 'Kept', created_at: '2025-12-10T14:15:00.000Z' };
  const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
  const el = (name, n) => doc.getElementById(`${name}-${n}`);
  const click = (node) => node.dispatchEvent(new doc.defaultView.Event('click', { bubbles: true, cancelable: true }));
  const page = (routes) => {
    doc = new JSDOM(renderAdminPage({ ideas }), { runScripts: 'outside-only' }).window.document;
    fetchMock = vi.fn((url, init) => routes(url, init));
    initAdminPage(doc, fetchMock);
  };
  const choose = (n, value) => {
    el('merge-into', n).value = String(value);
    el('merge-into', n).dispatchEvent(new doc.defaultView.Event('change', { bubbles: true }));
  };

  it('with no idea chosen shows a field message and sends nothing', async () => {
    page(() => reply(200, []));
    click(el('merge-open', 1));
    await tick();
    expect(el('merge-error', 1).hidden).toBe(false);
    expect(el('merge-error', 1).textContent).toBe('Choose the idea to keep.');
    expect(el('merge-into', 1).getAttribute('aria-describedby')).toContain('merge-error-1');
    expect(el('merge-confirm', 1).hidden).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Merge… shows the confirmation naming both ideas and sends nothing; Cancel hides it and returns focus', async () => {
    page(() => reply(200, []));
    choose(1, 2);
    click(el('merge-open', 1));
    const confirm = el('merge-confirm', 1);
    expect(confirm.hidden).toBe(false);
    expect(confirm.textContent).toContain('Merge \u201CDuplicate <b>x</b>\u201D into \u201CKept\u201D?');
    expect(confirm.textContent).toContain('Its votes move to \u201CKept\u201D (each person counted once) and it disappears from the Ideas page. This cannot be undone.');
    expect(confirm.querySelector('b')).toBeNull();
    expect(doc.activeElement).toBe(confirm);
    expect([...confirm.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Merge', 'Cancel']);
    expect(fetchMock).not.toHaveBeenCalled();
    click(confirm.querySelector('.merge-cancel'));
    expect(confirm.hidden).toBe(true);
    expect(doc.activeElement).toBe(el('merge-open', 1));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('confirming sends one request with { into }, then removes the item and option, announces and refreshes history', async () => {
    let finish;
    page((url, init) => (init?.method === 'POST' ? new Promise((r) => { finish = r; }) : reply(200, [mergeRow])));
    choose(1, 2);
    click(el('merge-open', 1));
    const go = el('merge-confirm', 1).querySelector('.merge-go');
    click(go);
    click(go);
    await tick();
    expect(go.disabled).toBe(true);
    expect(go.textContent).toBe('Merging\u2026');
    expect(posts()).toHaveLength(1);
    expect(posts()[0][0]).toBe('/api/admin/ideas/1/merge');
    expect(posts()[0][1].headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(posts()[0][1].body)).toEqual({ into: 2 });

    finish({ status: 200, json: () => Promise.resolve({ id: 1, into: 2, votes: 3 }) });
    await tick();
    await tick();
    expect(doc.querySelector('li[data-id="1"]')).toBeNull();
    expect(doc.querySelectorAll('#admin-ideas > li')).toHaveLength(2);
    for (const n of [2, 3]) expect(el('merge-into', n).querySelector('option[value="1"]')).toBeNull();
    expect(doc.getElementById('admin-merged').textContent).toBe('Merged.');
    expect(doc.getElementById('admin-merged').getAttribute('role')).toBe('status');
    expect(fetchMock.mock.calls.at(-1)[0]).toBe('/api/admin/history');
    const row = doc.querySelector('#history-list li');
    expect(row.querySelector('.history-title').textContent).toBe('Duplicate <b>x</b>');
    expect(row.querySelector('.history-change').textContent).toBe('Merged into \u201CKept\u201D');
  });

  it('keeps the choice and confirmation fixed while a merge is out (finding 1)', async () => {
    const finishes = [];
    page((url, init) => (init?.method === 'POST' ? new Promise((r) => { finishes.push(r); }) : reply(200, [])));
    choose(1, 2);
    click(el('merge-open', 1));
    const confirm = el('merge-confirm', 1);
    const text = el('merge-confirm-text', 1).textContent;
    click(confirm.querySelector('.merge-go'));
    await tick();
    // The choice and Merge… are locked while the request names idea 2.
    expect(el('merge-into', 1).disabled).toBe(true);
    expect(el('merge-open', 1).disabled).toBe(true);
    // A different choice and Merge… (even when the click still arrives) change nothing.
    choose(1, 3);
    click(el('merge-open', 1));
    expect(el('merge-confirm-text', 1).textContent).toBe(text);
    expect(el('merge-confirm-text', 1).textContent).not.toContain('\u201CThird\u201D');
    expect(confirm.hidden).toBe(false);
    expect(confirm.dataset.into).toBe('2');
    // Cancel is locked too and does not hide the confirmation of the request that is out.
    click(confirm.querySelector('.merge-cancel'));
    expect(confirm.hidden).toBe(false);
    // Another idea merged away meanwhile does not unlock the pending idea's choice.
    choose(3, 2);
    click(el('merge-open', 3));
    click(el('merge-confirm', 3).querySelector('.merge-go'));
    finishes[1]({ status: 200, json: () => Promise.resolve({ id: 3, into: 2, votes: 0 }) });
    await tick();
    await tick();
    expect(doc.querySelector('li[data-id="3"]')).toBeNull();
    expect(el('merge-into', 1).disabled).toBe(true);
    expect(el('merge-open', 1).disabled).toBe(true);
    expect(el('merge-confirm-text', 1).textContent).toBe(text);
    expect(posts()).toHaveLength(2);
    expect(JSON.parse(posts()[0][1].body)).toEqual({ into: 2 });
    // A refusal unlocks the choice again so a new attempt can be made.
    finishes[0]({ status: 409, json: () => Promise.resolve({ error: 'Already merged.' }) });
    await tick();
    await tick();
    expect(el('merge-into', 1).disabled).toBe(false);
    expect(el('merge-open', 1).disabled).toBe(false);
    choose(1, 2);
    click(el('merge-open', 1));
    expect(el('merge-confirm', 1).hidden).toBe(false);
    expect(el('merge-confirm-text', 1).textContent).toContain('into \u201CKept\u201D');
  });

  it('disables the choice of the last remaining idea once the others are merged away', async () => {
    page((url, init) => (init?.method === 'POST' ? reply(200, { id: 1, into: 2, votes: 0 }) : reply(200, [])));
    choose(1, 2);
    click(el('merge-open', 1));
    click(el('merge-confirm', 1).querySelector('.merge-go'));
    await tick();
    await tick();
    expect(el('merge-open', 3).disabled).toBe(false);
    choose(3, 2);
    click(el('merge-open', 3));
    click(el('merge-confirm', 3).querySelector('.merge-go'));
    await tick();
    await tick();
    expect(el('merge-open', 2).disabled).toBe(true);
    expect(el('merge-into', 2).disabled).toBe(true);
  });

  it('shows the server message for a 409 and keeps the idea', async () => {
    page((url, init) => (init?.method === 'POST' ? reply(409, { error: 'That idea was already merged.' }) : reply(200, [])));
    choose(1, 2);
    click(el('merge-open', 1));
    click(el('merge-confirm', 1).querySelector('.merge-go'));
    await tick();
    await tick();
    expect(el('merge-fail', 1).textContent).toBe('That idea was already merged.');
    expect(el('merge-fail', 1).getAttribute('role')).toBe('alert');
    expect(doc.querySelector('li[data-id="1"]')).not.toBeNull();
    expect(el('merge-confirm', 1).querySelector('.merge-go').disabled).toBe(false);
    expect(doc.getElementById('admin-merged').textContent).toBe('');
    expect(fetchMock.mock.calls.filter(([u]) => u === '/api/admin/history')).toHaveLength(0);
  });

  it('shows the session-ended message for 401 and 403', async () => {
    for (const status of [401, 403]) {
      page((url, init) => (init?.method === 'POST' ? reply(status, { error: 'x' }) : reply(200, [])));
      choose(1, 2);
      click(el('merge-open', 1));
      click(el('merge-confirm', 1).querySelector('.merge-go'));
      await tick();
      await tick();
      expect(el('merge-fail', 1).textContent).toBe('Your admin session ended. Sign in again, then save.');
      expect(doc.querySelector('li[data-id="1"]')).not.toBeNull();
    }
  });

  it('says "Couldn\'t merge. Please try again." on a network failure or a 500', async () => {
    page((url, init) => (init?.method === 'POST' ? Promise.reject(new Error('offline')) : reply(200, [])));
    choose(1, 2);
    click(el('merge-open', 1));
    click(el('merge-confirm', 1).querySelector('.merge-go'));
    await tick();
    await tick();
    expect(el('merge-fail', 1).textContent).toBe("Couldn't merge. Please try again.");
    expect(doc.querySelector('li[data-id="1"]')).not.toBeNull();
    page((url, init) => (init?.method === 'POST' ? reply(500, { error: 'boom' }) : reply(200, [])));
    choose(1, 2);
    click(el('merge-open', 1));
    click(el('merge-confirm', 1).querySelector('.merge-go'));
    await tick();
    await tick();
    expect(el('merge-fail', 1).textContent).toBe("Couldn't merge. Please try again.");
  });
});

describe('merge styles', () => {
  // The stylesheet with its tokens filled in, so jsdom can resolve the cascade.
  const raw = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const tokens = Object.fromEntries([...raw.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const css = raw.replace(/var\((--[\w-]+)\)/g, (_, name) => tokens[name]);
  const styled = (ideas) => {
    const html = renderAdminPage({ ideas }).replace('</head>', `<style>${css}</style></head>`);
    return new JSDOM(html).window;
  };
  const channels = (color) => color.match(/[\d.]+/g).slice(0, 3).map(Number);
  const luminance = (color) => channels(color)
    .map((c) => { const x = c / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; })
    .reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const ideas = [1, 2].map((id) => ({ id, title: `Idea ${id}`, status: 'under_review', note: '' }));

  it('gives every merge button, enabled or disabled, text with at least 4.5:1 contrast (finding 3)', () => {
    const win = styled(ideas);
    const buttons = [...win.document.querySelectorAll('.admin-merge button')];
    expect(buttons.map((b) => b.className)).toEqual(expect.arrayContaining(['secondary merge-open', 'merge-go', 'secondary merge-cancel']));
    for (const button of buttons) {
      for (const disabled of [false, true]) {
        button.disabled = disabled;
        const style = win.getComputedStyle(button);
        expect(style.backgroundColor, `${button.className} disabled=${disabled}`).not.toBe('rgba(0, 0, 0, 0)');
        expect(contrast(style.color, style.backgroundColor), `${button.className} disabled=${disabled}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('disables the only idea\'s Merge… with readable text, as rendered by the server (finding 3)', () => {
    const win = styled([ideas[0]]);
    const open = win.document.getElementById('merge-open-1');
    expect(open.disabled).toBe(true);
    const style = win.getComputedStyle(open);
    expect(contrast(style.color, style.backgroundColor)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the empty "Merged." live region rendered so it is announced when filled (finding 2)', () => {
    const win = styled(ideas);
    const region = win.document.getElementById('admin-merged');
    expect(region.textContent).toBe('');
    expect(region.getAttribute('role')).toBe('status');
    expect(region.hidden).toBe(false);
    expect(win.getComputedStyle(region).display).not.toBe('none');
    expect(win.getComputedStyle(region).visibility).not.toBe('hidden');
  });
});

// Sign-up accepts emails that look like HTML (finding 1). Whoever is admin,
// their email must show in History as text and never create elements, both as
// rendered by the server and after the script refreshes the history.
describe('changer emails that look like HTML', () => {
  const emails = [
    '<script>alert(1)</script>@evil.com',
    '<img/src=x/onerror=alert(1)>@x.co',
    '"><svg/onload=alert(1)>@x.io',
    'a@<b>x.<i>y',
    '&lt;b&gt;x&amp;@x.io', // already-escaped text stays as typed, not decoded
    'plain.admin@example.com', // an ordinary email still shows as is
  ];
  const elementsMadeByEmail = (root) => root.querySelectorAll('#history-list script, #history-list img, #history-list svg, #history-list b, #history-list i');

  // Signs the email up for real, makes it admin, saves one status change
  // through the API and returns the page /admin renders for it.
  async function adminWith(email) {
    const db = openDatabase(':memory:');
    const app = createApp({ db, auth0: testAuth0() });
    const ideaId = Number(db.prepare("INSERT INTO ideas (title, description, created_at) VALUES ('Dark mode', 'd', '2025-12-10T12:00:00.000Z')").run().lastInsertRowid);
    const own = (r) => r.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
    const up = await own(request(app).post('/api/signup')).send({ email, password: 'correct horse' });
    expect(up.status).toBe(201);
    setAdmin(db, email, 'user_' + email);
    const cookie = clerkCookie(db, email);
    const saved = await own(request(app).post(`/api/admin/ideas/${ideaId}/status`)).set('Cookie', cookie).send({ status: 'planned', note: '' });
    expect(saved.status).toBe(200);
    const res = await request(app).get('/admin').set('Cookie', cookie);
    expect(res.status).toBe(200);
    return { res, ideaId, cookie, app, own };
  }

  for (const email of emails) {
    it(`shows ${email} as text in the History the server renders`, async () => {
      const { res } = await adminWith(email);
      const d = new JSDOM(res.text).window.document;
      const by = d.querySelectorAll('#history-list .history-by');
      expect(by).toHaveLength(1);
      expect(by[0].textContent).toBe(`Changed by ${email}`);
      expect(by[0].children).toHaveLength(0);
      expect(elementsMadeByEmail(d)).toHaveLength(0);
      if (email !== 'plain.admin@example.com') expect(res.text).not.toContain(email);
    });

    it(`shows ${email} as text in the History refreshed after a save`, async () => {
      const { res, ideaId, app, cookie } = await adminWith(email);
      doc = new JSDOM(res.text).window.document;
      // The refresh answers with what the real history route returns.
      const history = await request(app).get('/api/admin/history').set('Cookie', cookie);
      expect(history.body[0].changed_by_email).toBe(email);
      fetchMock = vi.fn((url, init) => (init?.method === 'POST'
        ? reply(200, { id: ideaId, status: 'in_progress', note: '', changed: true })
        : reply(200, [{ ...history.body[0], id: 99, from_status: 'planned', to_status: 'in_progress' }, ...history.body])));
      initAdminPage(doc, fetchMock);
      doc.getElementById(`status-${ideaId}`).value = 'in_progress';
      doc.querySelector('form').dispatchEvent(new doc.defaultView.Event('submit', { bubbles: true, cancelable: true }));
      await tick();
      await tick();
      await tick();
      expect(fetchMock.mock.calls.at(-1)[0]).toBe('/api/admin/history');
      const items = doc.querySelectorAll('#history-list li');
      expect(items).toHaveLength(2);
      expect(items[0].querySelector('.history-change').textContent).toBe('Planned to In progress');
      for (const item of items) {
        const by = item.querySelector('.history-by');
        expect(by.textContent).toBe(`Changed by ${email}`);
        expect(by.children).toHaveLength(0);
      }
      expect(elementsMadeByEmail(doc)).toHaveLength(0);
    });
  }
});

describe('History after admin moves to another account', () => {
  for (const email of ['ada@example.com', '<img/src=x/onerror=alert(1)>@x.co']) {
    it(`keeps showing ${email} as text on entries saved before the transfer, in the page and the API`, async () => {
      const db = openDatabase(':memory:');
      const app = createApp({ db, auth0: testAuth0() });
      const ideaId = Number(db.prepare("INSERT INTO ideas (title, description, created_at) VALUES ('Dark mode', 'd', '2025-12-10T12:00:00.000Z')").run().lastInsertRowid);
      const own = (r) => r.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
      for (const e of [email, 'bob@example.com']) {
        expect((await own(request(app).post('/api/signup')).send({ email: e, password: 'correct horse' })).status).toBe(201);
      }
      setAdmin(db, email, 'user_first');
      const first = clerkCookie(db, email, 'user_first');
      const saved = await own(request(app).post(`/api/admin/ideas/${ideaId}/status`)).set('Cookie', first).send({ status: 'planned', note: '' });
      expect(saved.status).toBe(200);

      setAdmin(db, 'bob@example.com', 'user_bob');
      const bob = clerkCookie(db, 'bob@example.com', 'user_bob');
      expect((await request(app).get('/admin').set('Cookie', first)).status).toBe(403);
      const res = await request(app).get('/admin').set('Cookie', bob);
      expect(res.status).toBe(200);
      const d = new JSDOM(res.text).window.document;
      const by = d.querySelectorAll('#history-list .history-by');
      expect(by).toHaveLength(1);
      expect(by[0].textContent).toBe(`Changed by ${email}`);
      expect(by[0].children).toHaveLength(0);
      expect(d.querySelectorAll('#history-list img, #history-list script')).toHaveLength(0);
      if (email.startsWith('<')) expect(res.text).not.toContain(email);

      const hist = await request(app).get('/api/admin/history').set('Cookie', bob);
      expect(hist.status).toBe(200);
      expect(hist.body.map((h) => h.changed_by_email)).toEqual([email]);
      // The old session is no longer admin, so it cannot read the history.
      expect((await request(app).get('/api/admin/history').set('Cookie', first)).status).toBe(403);
    });
  }
});

describe('History after the admin is linked to an Clerk user id', () => {
  it('still shows the admin email on changes saved before and after linking, and after admin moves', async () => {
    const db = openDatabase(':memory:');
    const app = createApp({ db, auth0: testAuth0() });
    const ideaId = Number(db.prepare("INSERT INTO ideas (title, description, created_at) VALUES ('Dark mode', 'd', '2025-12-10T12:00:00.000Z')").run().lastInsertRowid);
    const own = (r) => r.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
    const signUp = async (email, sub) => {
      await own(request(app).post('/api/signup')).send({ email, password: 'correct horse' });
      return clerkCookie(db, email, sub);
    };
    const adaCookie = await signUp('ada@example.com', 'user_ada1');
    const bobCookie = await signUp('bob@example.com', 'user_bob1');
    const save = (cookie, status) => own(request(app).post(`/api/admin/ideas/${ideaId}/status`)).set('Cookie', cookie).send({ status, note: '' });
    const bys = async (cookie) => {
      const res = await request(app).get('/admin').set('Cookie', cookie);
      expect(res.status).toBe(200);
      return [...new JSDOM(res.text).window.document.querySelectorAll('#history-list .history-by')].map((e) => e.textContent);
    };

    setAdmin(db, 'ada@example.com', 'user_ada1');
    expect((await save(adaCookie, 'planned')).status).toBe(200);
    expect(await bys(adaCookie)).toEqual(['Changed by ada@example.com']);

    setAdmin(db, 'ADA@example.com', 'user_ada1'); // same link again
    expect((await save(adaCookie, 'in_progress')).status).toBe(200);
    expect(await bys(adaCookie)).toEqual(['Changed by ada@example.com', 'Changed by ada@example.com']);
    const hist = await request(app).get('/api/admin/history').set('Cookie', adaCookie);
    expect(hist.body.map((h) => h.changed_by_email)).toEqual(['ada@example.com', 'ada@example.com']);

    setAdmin(db, 'bob@example.com', 'user_bob1'); // admin moves; ada's rows keep her email
    expect((await save(bobCookie, 'done')).status).toBe(200);
    expect(await bys(bobCookie)).toEqual(['Changed by bob@example.com', 'Changed by ada@example.com', 'Changed by ada@example.com']);
  });
});

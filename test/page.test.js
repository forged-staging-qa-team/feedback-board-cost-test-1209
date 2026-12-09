import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { postedLabel } from '../public/format.js';
import { TITLE_MAX, DESCRIPTION_MAX } from '../public/validate.js';
import { initIdeaForm, initIdeaList } from '../public/app.js';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

let doc, fetchMock;
const $ = (id) => doc.getElementById(id);
function setup(fetchImpl) {
  const dom = new JSDOM(html);
  doc = dom.window.document;
  fetchMock = vi.fn(fetchImpl);
  initIdeaForm(doc, fetchMock);
  return dom.window;
}
function type(id, value) {
  $(id).value = value;
  $(id).dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
}
const submit = async () => {
  $('idea-form').dispatchEvent(new doc.defaultView.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
};
const reply = (status, body) => () => Promise.resolve({ status, json: () => Promise.resolve(body) });

describe('GET /', () => {
  it('serves the page with the form and no identity fields', async () => {
    const res = await request(createApp({ db: openDatabase(':memory:') })).get('/');
    expect(res.status).toBe(200);
    const d = new JSDOM(res.text).window.document;
    expect(d.querySelector('h1').textContent).toBe('Ideas');
    expect(d.querySelector('label[for=title]').textContent).toBe('Title');
    expect(d.querySelector('input#title')).not.toBeNull();
    expect(d.querySelector('label[for=description]').textContent).toBe('Description');
    expect(d.querySelector('textarea#description')).not.toBeNull();
    expect(d.getElementById('submit').textContent).toBe('Post idea');
    expect(d.querySelectorAll('input, textarea')).toHaveLength(2);
    expect(d.querySelector('input[type=email], input[type=password]')).toBeNull();
    for (const file of ['/app.js', '/styles.css', '/validate.js']) {
      expect((await request(createApp({ db: openDatabase(':memory:') })).get(file)).status).toBe(200);
    }
  });
});

describe('idea form', () => {
  beforeEach(() => setup(reply(201, {})));

  it('shows live counters using the shared limits', () => {
    expect($('title-count').textContent).toBe(`0 / ${TITLE_MAX}`);
    expect($('description-count').textContent).toBe(`0 / ${DESCRIPTION_MAX}`);
    type('title', 'Hello');
    type('description', '😀😀');
    expect($('title-count').textContent).toBe(`5 / ${TITLE_MAX}`);
    expect($('description-count').textContent).toBe(`2 / ${DESCRIPTION_MAX}`);
  });

  it('shows blank errors under the fields and sends nothing', async () => {
    type('title', '   ');
    await submit();
    expect(fetchMock).not.toHaveBeenCalled();
    expect($('title-error').textContent).toBe('Add a title.');
    expect($('description-error').textContent).toBe('Add a description.');
    expect($('title').getAttribute('aria-invalid')).toBe('true');
    expect($('title').getAttribute('aria-describedby')).toContain('title-error');
    expect($('description').getAttribute('aria-describedby')).toContain('description-error');
  });

  it('refuses over-length text without sending', async () => {
    type('title', 'a'.repeat(TITLE_MAX + 1));
    type('description', 'd'.repeat(DESCRIPTION_MAX));
    await submit();
    expect(fetchMock).not.toHaveBeenCalled();
    expect($('title-error').textContent).toBe(`Keep the title to ${TITLE_MAX} characters or fewer.`);
    expect($('description-error').hidden).toBe(true);
    expect($('description').hasAttribute('aria-invalid')).toBe(false);
  });
});

describe('limits shown and enforced on the page', () => {
  it('leaves the counters to the script instead of copying the limits into the page', () => {
    const d = new JSDOM(html).window.document;
    expect(d.getElementById('title-count').textContent).toBe('');
    expect(d.getElementById('description-count').textContent).toBe('');
  });

  it('starts the counters from the shared limits, whatever they are', async () => {
    vi.resetModules();
    vi.doMock('../public/validate.js', async (importOriginal) => ({
      ...(await importOriginal()), TITLE_MAX: 80, DESCRIPTION_MAX: 400,
    }));
    try {
      const { initIdeaForm: init } = await import('../public/app.js');
      const d = new JSDOM(html).window.document;
      init(d, vi.fn());
      expect(d.getElementById('title-count').textContent).toBe('0 / 80');
      expect(d.getElementById('description-count').textContent).toBe('0 / 400');
    } finally {
      vi.doUnmock('../public/validate.js');
      vi.resetModules();
    }
  });

  it.each([
    ['title with a trailing space', 'title', 'a'.repeat(TITLE_MAX) + ' ', 'Keep the title to'],
    ['title with leading spaces', 'title', '  ' + 'a'.repeat(TITLE_MAX - 1), 'Keep the title to'],
    ['description with a trailing newline', 'description', 'd'.repeat(DESCRIPTION_MAX) + '\n', 'Keep the description to'],
    ['description with a trailing emoji', 'description', 'd'.repeat(DESCRIPTION_MAX) + '😀', 'Keep the description to'],
  ])('refuses a %s that the counter shows as over the limit', async (_n, field, value, message) => {
    setup(reply(201, { title: 't', description: 'd' }));
    type('title', 'Title');
    type('description', 'Description');
    type(field, value);
    const max = field === 'title' ? TITLE_MAX : DESCRIPTION_MAX;
    expect($(`${field}-count`).textContent).toBe(`${max + 1} / ${max}`);
    expect($(`${field}-count`).classList.contains('over')).toBe(true);
    await submit();
    expect(fetchMock).not.toHaveBeenCalled();
    expect($(`${field}-error`).textContent).toContain(message);
    expect($(field).getAttribute('aria-invalid')).toBe('true');
    expect($(field).value).toBe(value);
  });

  it.each([
    ['exactly at both limits', 'a'.repeat(TITLE_MAX), 'd'.repeat(DESCRIPTION_MAX)],
    ['at the limit including spaces', ' ' + 'a'.repeat(TITLE_MAX - 2) + ' ', 'd'.repeat(DESCRIPTION_MAX - 1) + '\n'],
  ])('sends text %s', async (_n, title, description) => {
    setup(reply(201, { title: 't', description: 'd' }));
    type('title', title);
    type('description', description);
    expect($('title-count').classList.contains('over')).toBe(false);
    await submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ title, description });
  });
});

describe('posting', () => {
  it('disables the button while posting, then clears the fields and lists the idea as text', async () => {
    let resolve;
    setup(() => new Promise((r) => { resolve = r; }));
    type('title', '<b>Dark mode</b>');
    type('description', '<img src=x onerror=alert(1)>');
    const pending = submit();
    await pending;
    expect($('submit').disabled).toBe(true);
    expect($('submit').textContent).toBe('Posting…');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/ideas');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ title: '<b>Dark mode</b>', description: '<img src=x onerror=alert(1)>' });
    resolve({ status: 201, json: async () => ({ id: 1, title: '<b>Dark mode</b>', description: '<img src=x onerror=alert(1)>' }) });
    await new Promise((r) => setTimeout(r, 0));
    expect($('submit').disabled).toBe(false);
    expect($('submit').textContent).toBe('Post idea');
    expect($('title').value).toBe('');
    expect($('description').value).toBe('');
    expect($('title-count').textContent).toBe(`0 / ${TITLE_MAX}`);
    const items = $('ideas-list').querySelectorAll('li');
    expect(items).toHaveLength(1);
    expect(items[0].querySelector('h3').textContent).toBe('<b>Dark mode</b>');
    expect(items[0].querySelector('b, img')).toBeNull();
  });

  it.each([
    ['both fields edited', { title: 'Next idea', description: 'Draft for next idea' }, { title: 'Next idea', description: 'Draft for next idea' }],
    ['only the description edited', { description: 'Draft for next idea' }, { title: '', description: 'Draft for next idea' }],
    ['only the title edited', { title: 'Next idea' }, { title: 'Next idea', description: '' }],
    ['nothing edited', {}, { title: '', description: '' }],
  ])('keeps edits made while posting (%s) and clears only unchanged fields', async (_n, edits, expected) => {
    let resolve;
    setup(() => new Promise((r) => { resolve = r; }));
    type('title', 'First idea');
    type('description', 'First description');
    await submit();
    expect($('submit').disabled).toBe(true);
    for (const [id, value] of Object.entries(edits)) type(id, value);
    resolve({ status: 201, json: async () => ({ title: 'First idea', description: 'First description' }) });
    await new Promise((r) => setTimeout(r, 0));
    expect($('title').value).toBe(expected.title);
    expect($('description').value).toBe(expected.description);
    expect($('title-count').textContent).toBe(`${expected.title.length} / ${TITLE_MAX}`);
    expect($('description-count').textContent).toBe(`${expected.description.length} / ${DESCRIPTION_MAX}`);
    expect($('ideas-list').querySelector('h3').textContent).toBe('First idea');
    expect($('submit').disabled).toBe(false);
  });

  it('does not show a 400 message on a field edited while posting', async () => {
    let resolve;
    setup(() => new Promise((r) => { resolve = r; }));
    type('title', 'x');
    type('description', 'y');
    await submit();
    type('title', 'Edited title');
    resolve({ status: 400, json: async () => ({ errors: { title: 'Add a title.', description: 'Add a description.' } }) });
    await new Promise((r) => setTimeout(r, 0));
    expect($('title').value).toBe('Edited title');
    expect($('title-error').hidden).toBe(true);
    expect($('title').hasAttribute('aria-invalid')).toBe(false);
    expect($('description-error').textContent).toBe('Add a description.');
  });

  it.each([
    ['its only error is on the title, edited while posting', { title: 'New title' }, { title: 'Title rejected.' }],
    ['both fields were edited while posting', { title: 'New title', description: 'New description' }, { title: 'Add a title.', description: 'Add a description.' }],
    ['its only error is on the description, edited while posting', { description: 'New description' }, { description: 'Too long.' }],
    ['its errors name no field on the page', {}, { body: 'Bad request.' }],
    ['its errors are not text', {}, { title: 42, description: null }],
  ])('shows a try again message when a 400 has no error for the current draft (%s)', async (_n, edits, errors) => {
    let resolve;
    setup(() => new Promise((r) => { resolve = r; }));
    type('title', 'First title');
    type('description', 'First description');
    await submit();
    for (const [id, value] of Object.entries(edits)) type(id, value);
    resolve({ status: 400, json: async () => ({ errors }) });
    await new Promise((r) => setTimeout(r, 0));
    expect($('form-status').hidden).toBe(false);
    expect($('form-status').textContent).toBe("Couldn't post your idea. Please try again.");
    expect($('title-error').hidden).toBe(true);
    expect($('description-error').hidden).toBe(true);
    expect($('title').hasAttribute('aria-invalid')).toBe(false);
    expect($('title').value).toBe(edits.title ?? 'First title');
    expect($('description').value).toBe(edits.description ?? 'First description');
    expect($('submit').disabled).toBe(false);
  });

  it('shows only the inline message when a 400 error still applies to an unchanged field', async () => {
    let resolve;
    setup(() => new Promise((r) => { resolve = r; }));
    type('title', 'First title');
    type('description', 'First description');
    await submit();
    type('title', 'New title');
    resolve({ status: 400, json: async () => ({ errors: { title: 'Title rejected.', description: 'Description rejected.' } }) });
    await new Promise((r) => setTimeout(r, 0));
    expect($('description-error').textContent).toBe('Description rejected.');
    expect($('title-error').hidden).toBe(true);
    expect($('form-status').hidden).toBe(true);
  });

  it('puts a new idea above earlier ones', async () => {
    let n = 0;
    setup(async () => ({ status: 201, json: async () => ({ title: `T${++n}`, description: 'd' }) }));
    for (let i = 0; i < 2; i++) {
      type('title', 'x');
      type('description', 'y');
      await submit();
    }
    expect([...$('ideas-list').querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['T2', 'T1']);
  });

  it('shows the server field messages on 400 and keeps the draft', async () => {
    setup(reply(400, { errors: { title: 'Add a title.' } }));
    type('title', 'x');
    type('description', 'y');
    await submit();
    expect($('title-error').textContent).toBe('Add a title.');
    expect($('title').value).toBe('x');
    expect($('description').value).toBe('y');
    expect($('submit').disabled).toBe(false);
  });

  it.each([
    ['network error', () => Promise.reject(new Error('offline'))],
    ['server error', reply(500, { error: 'Something went wrong.' })],
  ])('keeps the draft and shows a try again message on %s', async (_n, impl) => {
    setup(impl);
    type('title', 'x');
    type('description', 'y');
    await submit();
    expect($('form-status').textContent).toBe("Couldn't post your idea. Please try again.");
    expect($('form-status').hidden).toBe(false);
    expect($('form-status').getAttribute('role')).toBe('alert');
    expect($('title').value).toBe('x');
    expect($('description').value).toBe('y');
    expect($('ideas-list').children).toHaveLength(0);
    expect($('submit').disabled).toBe(false);
    expect($('submit').textContent).toBe('Post idea');
  });
});

describe('idea list', () => {
  const idea = (id, title, description = 'd', created_at = '2020-04-15T12:00:00.000Z') => ({ id, title, description, created_at });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  // Routes GET to the list reply and POST to the post reply.
  function setupList({ list, post }) {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    fetchMock = vi.fn((url, init) => (init?.method === 'POST' ? post() : list()));
    initIdeaForm(doc, fetchMock);
    const loaded = initIdeaList(doc, fetchMock);
    return loaded;
  }
  const titles = () => [...$('ideas-list').querySelectorAll('h3')].map((h) => h.textContent);
  const visible = (id) => !$(id).hidden;

  it('loads once and renders every idea as text in server order with date and count', async () => {
    const items = [
      idea(3, '<b>Third</b>', '<img src=x onerror=alert(1)>', '2020-04-15T12:00:00.000Z'),
      idea(2, 'Second', 'line one\nline two'),
      idea(1, 'First'),
    ];
    await setupList({ list: reply(200, items) });
    const gets = fetchMock.mock.calls.filter(([, init]) => !init);
    expect(gets).toHaveLength(1);
    expect(gets[0][0]).toBe('/api/ideas');
    expect(titles()).toEqual(['<b>Third</b>', 'Second', 'First']);
    const first = $('ideas-list').querySelector('li');
    expect(first.querySelector('p').textContent).toBe('<img src=x onerror=alert(1)>');
    expect(first.querySelector('b, img')).toBeNull();
    const time = first.querySelector('time');
    expect(time.textContent).toBe('Posted Apr 15, 2020');
    expect(time.getAttribute('datetime')).toBe('2020-04-15T12:00:00.000Z');
    expect($('ideas-list').querySelectorAll('li')[1].querySelector('p').textContent).toBe('line one\nline two');
    expect($('ideas-count').textContent).toBe('3 ideas');
    expect(visible('ideas-count')).toBe(true);
    expect(visible('ideas-empty')).toBe(false);
    expect(visible('ideas-error')).toBe(false);
    expect(visible('ideas-loading')).toBe(false);
    expect(doc.querySelector('button:not(#submit)')).toBeNull();
  });

  it('shows the date without a year for the current year', async () => {
    const now = new Date().toISOString();
    await setupList({ list: reply(200, [idea(1, 'T', 'd', now)]) });
    expect($('ideas-list').querySelector('time').textContent).toBe(postedLabel(now));
    expect($('ideas-list').querySelector('time').textContent).not.toMatch(/\d{4}/);
  });

  it('says "1 idea" for a single idea', async () => {
    await setupList({ list: reply(200, [idea(1, 'Only')]) });
    expect($('ideas-count').textContent).toBe('1 idea');
  });

  it('shows nothing misleading while loading', async () => {
    let resolve;
    const loaded = setupList({ list: () => new Promise((r) => { resolve = r; }) });
    expect(visible('ideas-loading')).toBe(true);
    expect(visible('ideas-count')).toBe(false);
    expect(visible('ideas-empty')).toBe(false);
    expect(visible('ideas-error')).toBe(false);
    resolve({ status: 200, json: async () => [] });
    await loaded;
    expect(visible('ideas-loading')).toBe(false);
  });

  it('shows the empty message and no count when there are no ideas', async () => {
    await setupList({ list: reply(200, []) });
    expect($('ideas-empty').textContent).toBe('No ideas yet. Be the first to post one.');
    expect(visible('ideas-empty')).toBe(true);
    expect($('ideas-count').hidden).toBe(false);
    expect($('ideas-count').textContent).toBe('0 ideas');
    expect(visible('ideas-error')).toBe(false);
  });

  it.each([
    ['network error', () => Promise.reject(new Error('offline'))],
    ['server error', reply(500, { error: 'x' })],
    ['body that is not an array', reply(200, { ideas: [] })],
    ['unreadable body', () => Promise.resolve({ status: 200, json: () => Promise.reject(new Error('bad json')) })],
  ])('shows the load error, without the empty message or a count, on %s', async (_n, impl) => {
    await setupList({ list: impl });
    expect($('ideas-error').textContent).toBe("Couldn't load ideas. Refresh to try again.");
    expect($('ideas-error').hidden).toBe(false);
    expect($('ideas-error').getAttribute('role')).toBe('alert');
    expect($('ideas-empty').hidden).toBe(true);
    expect($('ideas-count').hidden).toBe(true);
    expect($('ideas-count').textContent).toBe('');
    expect(visible('ideas-loading')).toBe(false);
  });

  it('adds a posted idea at the top with its date, updates the count and clears the empty message', async () => {
    await setupList({
      list: reply(200, []),
      post: reply(201, idea(9, 'Fresh', 'new', '2020-04-16T12:00:00.000Z')),
    });
    expect(visible('ideas-empty')).toBe(true);
    type('title', 'Fresh');
    type('description', 'new');
    await submit();
    expect(visible('ideas-empty')).toBe(false);
    expect($('ideas-count').textContent).toBe('1 idea');
    expect($('ideas-list').querySelector('time').textContent).toBe('Posted Apr 16, 2020');
    await setupList({ list: reply(200, [idea(2, 'Old')]), post: reply(201, idea(9, 'Fresh')) });
    type('title', 'Fresh');
    type('description', 'new');
    await submit();
    expect(titles()).toEqual(['Fresh', 'Old']);
    expect($('ideas-count').textContent).toBe('2 ideas');
  });

  it('does not show a post twice when it succeeds before the list arrives', async () => {
    let resolve;
    const loaded = setupList({
      list: () => new Promise((r) => { resolve = r; }),
      post: reply(201, idea(5, 'Mine')),
    });
    type('title', 'Mine');
    type('description', 'd');
    await submit();
    expect(titles()).toEqual(['Mine']);
    expect(visible('ideas-count')).toBe(false);
    resolve({ status: 200, json: async () => [idea(5, 'Mine'), idea(4, 'Other')] });
    await loaded;
    expect(titles()).toEqual(['Mine', 'Other']);
    expect($('ideas-count').textContent).toBe('2 ideas');
  });

  it.each([
    [
      'a newer idea from someone else is in the response',
      idea(5, 'Mine', 'd', '2026-04-15T12:00:00.000Z'),
      [idea(6, 'Newer', 'd', '2026-04-15T12:00:01.000Z'), idea(5, 'Mine', 'd', '2026-04-15T12:00:00.000Z'), idea(4, 'Older', 'd', '2026-04-15T11:00:00.000Z')],
      ['Newer', 'Mine', 'Older'],
    ],
    [
      'the post is missing from the response but is older than its newest idea',
      idea(5, 'Mine', 'd', '2026-04-15T12:00:00.000Z'),
      [idea(7, 'Newer', 'd', '2026-04-15T12:00:05.000Z'), idea(4, 'Older', 'd', '2026-04-15T11:00:00.000Z')],
      ['Newer', 'Mine', 'Older'],
    ],
    [
      'the post ties another idea on time and has the lower id',
      idea(5, 'Mine', 'd', '2026-04-15T12:00:00.000Z'),
      [idea(6, 'Same time', 'd', '2026-04-15T12:00:00.000Z'), idea(4, 'Older', 'd', '2026-04-15T11:00:00.000Z')],
      ['Same time', 'Mine', 'Older'],
    ],
    [
      'the post ties another idea on time and has the higher id',
      idea(8, 'Mine', 'd', '2026-04-15T12:00:00.000Z'),
      [idea(6, 'Same time', 'd', '2026-04-15T12:00:00.000Z'), idea(4, 'Older', 'd', '2026-04-15T11:00:00.000Z')],
      ['Mine', 'Same time', 'Older'],
    ],
    [
      'the post is newer than everything and missing from the response',
      idea(9, 'Mine', 'd', '2026-04-15T13:00:00.000Z'),
      [idea(6, 'Earlier', 'd', '2026-04-15T12:00:00.000Z')],
      ['Mine', 'Earlier'],
    ],
  ])('merges a post made while loading in newest-first order when %s', async (_n, mine, response, expected) => {
    let resolve;
    const loaded = setupList({
      list: () => new Promise((r) => { resolve = r; }),
      post: reply(201, mine),
    });
    type('title', 'Mine');
    type('description', 'd');
    await submit();
    expect(titles()).toEqual(['Mine']);
    resolve({ status: 200, json: async () => response });
    await loaded;
    expect(titles()).toEqual(expected);
    expect($('ideas-count').textContent).toBe(`${expected.length} ideas`);
  });

  it('still posts and shows the idea when loading failed, without a count or empty message', async () => {
    await setupList({ list: reply(500, {}), post: reply(201, idea(1, 'Mine')) });
    type('title', 'Mine');
    type('description', 'd');
    await submit();
    await tick();
    expect(titles()).toEqual(['Mine']);
    expect(visible('ideas-error')).toBe(true);
    expect(visible('ideas-count')).toBe(false);
    expect(visible('ideas-empty')).toBe(false);
  });
});

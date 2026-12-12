import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { postedLabel } from '../public/format.js';
import { TITLE_MAX, DESCRIPTION_MAX } from '../public/validate.js';
import { startPage, initIdeaForm, initIdeaList, initAccountBar, openSignInForm, isSignedIn, onUserChange } from '../public/app.js';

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
    expect(d.querySelector('h1').textContent).toBe('Ideas board');
    expect(d.title).toBe('Ideas');
    expect(d.querySelector('footer').textContent).toContain('Feedback Board, built with Forged');
    expect(d.querySelector('footer span.site-footer-text a')).toBeNull();
    expect(d.querySelector('label[for=title]').textContent).toBe('Title');
    expect(d.querySelector('input#title')).not.toBeNull();
    expect(d.querySelector('label[for=description]').textContent).toBe('Description');
    expect(d.querySelector('textarea#description')).not.toBeNull();
    expect(d.getElementById('submit').textContent).toBe('Post idea');
    const ideaForm = d.getElementById('idea-form');
    expect(ideaForm.querySelectorAll('input, textarea')).toHaveLength(2);
    expect(ideaForm.querySelector('input[type=email], input[type=password]')).toBeNull();
    expect(d.getElementById('account-form').closest('#idea-form')).toBeNull();
    const bar = d.getElementById('account-bar');
    const weather = d.querySelector('h1').nextElementSibling;
    expect(weather.id).toBe('weather');
    expect(weather.tagName).toBe('P');
    expect(weather.classList.contains('weather')).toBe(true);
    expect(weather.hasAttribute('hidden')).toBe(true);
    expect(weather.textContent).toBe('');
    expect(weather.children).toHaveLength(0);
    expect(weather.nextElementSibling).toBe(bar);
    expect(bar.querySelector('#sign-in-button').textContent).toBe('Sign in');
    expect(bar.querySelector('#create-account-button').textContent).toBe('Create account');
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
    expect(gets[0][0]).toBe('/api/ideas?sort=votes');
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
    // No Load more or paging: the only other buttons are the sort switch's two.
    const others = [...$('ideas-list').closest('section').querySelectorAll('button:not(.vote-button)')].map((b) => b.textContent);
    expect(others).toEqual(['Most votes', 'Newest']);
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

describe('votes on cards', () => {
  const win = () => doc.defaultView;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const idea = (id, title, extra = {}) => ({ id, title, description: 'd', created_at: '2020-04-15T12:00:00.000Z', votes: 0, voted: false, ...extra });
  const card = (id) => $('ideas-list').querySelector(`li[data-id="${id}"]`);
  const voteButton = (id) => card(id).querySelector('button.vote-button');
  const clickVote = async (id) => {
    voteButton(id).dispatchEvent(new (win().MouseEvent)('click', { bubbles: true, cancelable: true }));
    await flush();
  };
  const order = () => [...$('ideas-list').children].map((li) => li.dataset.id);
  const voteCalls = () => fetchMock.mock.calls.filter(([url]) => /\/vote$/.test(url));
  const listGets = () => fetchMock.mock.calls.filter(([url, init]) => url === '/api/ideas?sort=votes' && !init);
  // Signed in from the first /api/me answer: the first list load plus the one
  // refresh that sign-in sends. A vote never adds to this.
  const SIGNED_IN_GETS = 2;
  const deferred = () => {
    const pending = [];
    const call = () => new Promise((resolve) => pending.push(resolve));
    const answer = (status, body) => pending.shift()({ status, json: () => Promise.resolve(body) });
    return { call, answer };
  };
  // routes: { list, post, vote, me } handlers; vote receives (url, init).
  async function start({ list, post, vote, me = { email: 'me@example.com' }, wait = true } = {}) {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    fetchMock = vi.fn((url, init) => {
      if (url === '/api/me') return reply(200, me)();
      if (url === '/api/signout') return reply(204, {})();
      if (url === '/api/ideas' && init?.method === 'POST') return post();
      if (url === '/api/ideas?sort=votes' && !init) return list();
      if (/\/vote$/.test(url)) return vote(url, init);
      return reply(500, {})();
    });
    initIdeaForm(doc, fetchMock);
    const bar = initAccountBar(doc, fetchMock);
    const loaded = initIdeaList(doc, fetchMock);
    if (wait) {
      await bar.ready;
      await loaded;
      await flush();
    }
    return { bar, loaded };
  }
  const alertOf = (id) => card(id).querySelector('[role=alert]');

  it('shows the total and a Vote button on loaded cards, signed in or out', async () => {
    const items = [idea(3, 'Three', { votes: 5, voted: true }), idea(2, 'Two', { votes: 1 }), idea(1, 'One', { votes: undefined })];
    // A signed-out page never shows a pressed button, whatever the list says.
    for (const [me, pressed] of [[{ email: 'me@example.com' }, 'true'], [{ email: null }, 'false']]) {
      await start({ list: reply(200, items), me });
      expect(card(3).querySelector('.votes').textContent).toBe('5 votes');
      expect(card(2).querySelector('.votes').textContent).toBe('1 vote');
      expect(card(1).querySelector('.votes').textContent).toBe('0 votes');
      expect(voteButton(2).textContent).toBe('Vote');
      expect(voteButton(2).getAttribute('aria-pressed')).toBe('false');
      expect(voteButton(3).getAttribute('aria-pressed')).toBe(pressed);
      expect(voteButton(3).textContent).toBe(pressed === 'true' ? 'Voted' : 'Vote');
      expect(voteButton(2).getAttribute('aria-label')).toContain('Two');
    }
  });

  it('treats an invalid votes value as 0 votes', async () => {
    await start({ list: reply(200, [idea(1, 'One', { votes: 'lots' }), idea(2, 'Two', { votes: -3 })]) });
    expect(card(1).querySelector('.votes').textContent).toBe('0 votes');
    expect(card(2).querySelector('.votes').textContent).toBe('0 votes');
  });

  it('shows the label on a just posted card and votes on it through the same listener', async () => {
    await start({
      list: reply(200, [idea(1, 'Old')]),
      post: reply(201, idea(9, 'Fresh', { created_at: '2020-04-16T12:00:00.000Z' })),
      vote: reply(200, { votes: 1, voted: true }),
    });
    type('title', 'Fresh');
    type('description', 'd');
    await submit();
    expect(card(9).querySelector('.votes').textContent).toBe('0 votes');
    expect(voteButton(9)).not.toBeNull();
    await clickVote(9);
    expect(voteCalls()[0][0]).toBe('/api/ideas/9/vote');
    expect(card(9).querySelector('.votes').textContent).toBe('1 vote');
    expect(voteButton(9).getAttribute('aria-pressed')).toBe('true');
  });

  it('signed out: sends nothing and opens sign-in with "Sign in to vote."', async () => {
    await start({ list: reply(200, [idea(1, 'One')]), me: { email: null } });
    await clickVote(1);
    expect(voteCalls()).toHaveLength(0);
    expect($('account-form').hidden).toBe(false);
    expect($('account-message').textContent).toBe('Sign in to vote.');
    expect($('account-form-title').textContent).toBe('Sign in');
  });

  it('a click before the account bar has answered counts as signed out', async () => {
    const me = deferred();
    const dom = new JSDOM(html);
    doc = dom.window.document;
    fetchMock = vi.fn((url) => (url === '/api/me' ? me.call() : reply(200, [idea(1, 'One')])()));
    initIdeaForm(doc, fetchMock);
    initAccountBar(doc, fetchMock);
    await initIdeaList(doc, fetchMock);
    await clickVote(1);
    expect(voteCalls()).toHaveLength(0);
    expect($('account-message').textContent).toBe('Sign in to vote.');
  });

  it('vote then unvote follows the server, in place, without re-sorting or fetching the list', async () => {
    const answers = [{ votes: 3, voted: true }, { votes: 2, voted: false }];
    await start({
      list: reply(200, [idea(2, 'Two', { votes: 2 }), idea(1, 'One', { votes: 7 })]),
      vote: () => reply(200, answers.shift())(),
    });
    const element = card(1);
    await clickVote(1);
    expect(voteCalls()[0][1]).toEqual({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(card(1).querySelector('.votes').textContent).toBe('3 votes');
    expect(voteButton(1).getAttribute('aria-pressed')).toBe('true');
    expect(voteButton(1).disabled).toBe(false);
    await clickVote(1);
    expect(voteCalls()[1][1].method).toBe('DELETE');
    expect(voteCalls()[1][1].body).toBe('{}');
    expect(card(1).querySelector('.votes').textContent).toBe('2 votes');
    expect(voteButton(1).getAttribute('aria-pressed')).toBe('false');
    expect(card(1)).toBe(element);
    expect(order()).toEqual(['2', '1']);
    expect(listGets()).toHaveLength(SIGNED_IN_GETS);
  });

  it('a double click sends one request and disables the button meanwhile', async () => {
    const vote = deferred();
    await start({ list: reply(200, [idea(1, 'One')]), vote: vote.call });
    voteButton(1).click();
    voteButton(1).click();
    voteButton(1).dispatchEvent(new (win().MouseEvent)('click', { bubbles: true }));
    expect(voteButton(1).disabled).toBe(true);
    expect(voteCalls()).toHaveLength(1);
    vote.answer(200, { votes: 1, voted: true });
    await flush();
    expect(voteCalls()).toHaveLength(1);
    expect(voteButton(1).disabled).toBe(false);
    expect(card(1).querySelector('.votes').textContent).toBe('1 vote');
  });

  it.each([
    ['network error', () => Promise.reject(new Error('offline'))],
    ['server error', reply(500, { error: 'x' })],
    ['forbidden', reply(403, {})],
    ['not found', reply(404, {})],
    ['unreadable body', () => Promise.resolve({ status: 200, json: () => Promise.reject(new Error('bad')) })],
  ])('keeps the previous count and state and shows the message on %s, then recovers', async (_n, impl) => {
    const answers = [impl, reply(200, { votes: 5, voted: true })];
    await start({ list: reply(200, [idea(1, 'One', { votes: 4 })]), vote: (...a) => answers.shift()(...a) });
    await clickVote(1);
    expect(card(1).querySelector('.votes').textContent).toBe('4 votes');
    expect(voteButton(1).getAttribute('aria-pressed')).toBe('false');
    expect(alertOf(1).textContent).toBe("Couldn't save your vote. Please try again.");
    expect(alertOf(1).hidden).toBe(false);
    expect(voteButton(1).disabled).toBe(false);
    await clickVote(1);
    expect(alertOf(1).textContent).toBe('');
    expect(card(1).querySelector('.votes').textContent).toBe('5 votes');
    expect(listGets()).toHaveLength(SIGNED_IN_GETS);
  });

  it('a failed unvote puts back the voted state', async () => {
    await start({ list: reply(200, [idea(1, 'One', { votes: 4, voted: true })]), vote: reply(500, {}) });
    await clickVote(1);
    expect(voteCalls()[0][1].method).toBe('DELETE');
    expect(card(1).querySelector('.votes').textContent).toBe('4 votes');
    expect(voteButton(1).getAttribute('aria-pressed')).toBe('true');
  });

  it('a 401 for a vote sent before sign-out is dropped whole: the card is usable and no form opens', async () => {
    const vote = deferred();
    await start({ list: reply(200, [idea(1, 'One', { votes: 4 })]), vote: vote.call });
    voteButton(1).click();
    expect(voteButton(1).disabled).toBe(true);
    // The visitor signs out while the vote is out.
    $('sign-out-button').dispatchEvent(new (win().MouseEvent)('click', { bubbles: true }));
    await flush();
    expect($('account-signed-out').hidden).toBe(false);
    expect($('account-form').hidden).toBe(true);
    vote.answer(401, { error: 'Sign in to vote.' });
    await flush();
    expect(card(1).querySelector('.votes').textContent).toBe('4 votes');
    expect(voteButton(1).getAttribute('aria-pressed')).toBe('false');
    expect(voteButton(1).disabled).toBe(false);
    expect(alertOf(1).textContent).toBe('');
    expect($('account-signed-out').hidden).toBe(false);
    expect($('account-form').hidden).toBe(true);
    expect($('account-message').textContent).toBe('');
    expect(listGets()).toHaveLength(SIGNED_IN_GETS);
  });

  it.each([
    ['Create account', 'create-account-button', 'new-password'],
    ['Sign in', 'sign-in-button', 'current-password'],
  ])('a 401 for a vote sent before sign-out leaves a newer open %s form exactly as it is', async (title, opener, autocomplete) => {
    const vote = deferred();
    await start({ list: reply(200, [idea(1, 'One', { votes: 4 })]), vote: vote.call });
    voteButton(1).click();
    $('sign-out-button').click();
    await flush();
    $(opener).click();
    $('account-email-input').value = 'new@example.com';
    $('account-password').value = 'password123';
    $('account-password').focus();
    expect($('account-form-title').textContent).toBe(title);
    vote.answer(401, { error: 'Sign in to vote.' });
    await flush();
    expect($('account-form').hidden).toBe(false);
    expect($('account-form-title').textContent).toBe(title);
    expect($('account-submit').textContent).toBe(title);
    expect($('account-password').getAttribute('autocomplete')).toBe(autocomplete);
    expect($('account-message').textContent).toBe('');
    expect($('account-email-input').value).toBe('new@example.com');
    expect($('account-password').value).toBe('password123');
    expect(doc.activeElement).toBe($('account-password'));
    expect(card(1).querySelector('.votes').textContent).toBe('4 votes');
    expect(voteButton(1).disabled).toBe(false);
  });

  it.each([
    ['vote', { votes: 4, voted: false }, 'POST', '4 votes', 'false'],
    // The failed removal keeps the card pressed while sign-in opens.
    ['unvote', { votes: 6, voted: true }, 'DELETE', '6 votes', 'true'],
    ['vote on a 1-vote idea', { votes: 1, voted: false }, 'POST', '1 vote', 'false'],
  ])('a 401 while the bar still shows signed in (%s) signs the bar out, opens sign-in and keeps the count', async (_n, state, method, label, pressed) => {
    const changes = [];
    const { bar } = await start({ list: reply(200, [idea(1, 'One', state)]), vote: reply(401, { error: 'Sign in to vote.' }) });
    bar.onUserChange((known) => changes.push(known));
    expect($('account-signed-in').hidden).toBe(false);
    await clickVote(1);
    expect(voteCalls()[0][1].method).toBe(method);
    expect($('account-signed-in').hidden).toBe(true);
    expect($('account-signed-out').hidden).toBe(false);
    expect($('account-email').textContent).toBe('');
    expect(changes).toEqual([false]);
    expect($('account-form').hidden).toBe(false);
    expect($('account-form-title').textContent).toBe('Sign in');
    expect($('account-message').textContent).toBe('Sign in to vote.');
    expect(card(1).querySelector('.votes').textContent).toBe(label);
    expect(voteButton(1).getAttribute('aria-pressed')).toBe(pressed);
    expect(voteButton(1).disabled).toBe(false);
    expect(alertOf(1).textContent).toBe('');
    expect(listGets()).toHaveLength(SIGNED_IN_GETS);
    // A later click is now a signed-out click: nothing is sent.
    await clickVote(1);
    expect(voteCalls()).toHaveLength(1);
  });

  it('a 401 for a vote sent before the visitor signed in again leaves the new session alone', async () => {
    const vote = deferred();
    await start({
      list: reply(200, [idea(1, 'One', { votes: 4 })]),
      vote: vote.call,
    });
    voteButton(1).click();
    $('sign-out-button').click();
    await flush();
    $('sign-in-button').click();
    $('account-email-input').value = 'other@example.com';
    $('account-password').value = 'password123';
    fetchMock.mockImplementationOnce(() => reply(200, { email: 'other@example.com' })());
    $('account-form').dispatchEvent(new (win().Event)('submit', { cancelable: true }));
    await flush();
    expect($('account-email').textContent).toBe('other@example.com');
    vote.answer(401, { error: 'Sign in to vote.' });
    await flush();
    expect($('account-signed-in').hidden).toBe(false);
    expect($('account-email').textContent).toBe('other@example.com');
    expect($('account-form').hidden).toBe(true);
    expect(card(1).querySelector('.votes').textContent).toBe('4 votes');
  });

  it('lands a vote on a card posted while the list loads on the card shown after the list arrives', async () => {
    const list = deferred();
    const vote = deferred();
    const { bar, loaded } = await start({
      list: list.call,
      post: reply(201, idea(5, 'Mine', { created_at: '2020-04-16T12:00:00.000Z' })),
      vote: vote.call,
      wait: false,
    });
    await bar.ready;
    type('title', 'Mine');
    type('description', 'd');
    await submit();
    const mine = card(5);
    voteButton(5).click();
    expect(voteButton(5).disabled).toBe(true);
    list.answer(200, [idea(5, 'Mine', { created_at: '2020-04-16T12:00:00.000Z' }), idea(4, 'Other')]);
    await loaded;
    expect($('ideas-list').querySelectorAll('li[data-id="5"]')).toHaveLength(1);
    expect(card(5)).toBe(mine);
    expect(order()).toEqual(['5', '4']);
    expect(voteButton(5).disabled).toBe(true);
    vote.answer(200, { votes: 1, voted: true });
    await flush();
    expect(card(5).querySelector('.votes').textContent).toBe('1 vote');
    expect(voteButton(5).getAttribute('aria-pressed')).toBe('true');
    expect(voteButton(5).disabled).toBe(false);
    expect(listGets()).toHaveLength(SIGNED_IN_GETS);
  });

  it('moves a kept card to the server position without replacing its element', async () => {
    const list = deferred();
    const { bar, loaded } = await start({
      list: list.call,
      post: reply(201, idea(5, 'Mine', { created_at: '2020-04-15T12:00:00.000Z' })),
      wait: false,
    });
    await bar.ready;
    type('title', 'Mine');
    type('description', 'd');
    await submit();
    const mine = card(5);
    list.answer(200, [idea(6, 'Newer', { created_at: '2020-04-17T12:00:00.000Z' }), idea(5, 'Mine', { votes: 2 }), idea(4, 'Older', { created_at: '2020-04-14T12:00:00.000Z' })]);
    await loaded;
    expect(order()).toEqual(['6', '5', '4']);
    expect(card(5)).toBe(mine);
    expect(card(5).querySelector('.votes').textContent).toBe('2 votes');
  });

  it('an answer for a card that was removed changes nothing and throws nothing', async () => {
    const vote = deferred();
    await start({ list: reply(200, [idea(1, 'One')]), vote: vote.call });
    voteButton(1).click();
    card(1).remove();
    vote.answer(200, { votes: 1, voted: true });
    await flush();
    expect($('ideas-list').children).toHaveLength(0);
  });

  it('sets titles and the alert as text', async () => {
    await start({ list: reply(200, [idea(1, '<img src=x onerror=alert(1)>')]), vote: reply(500, {}) });
    await clickVote(1);
    expect(card(1).querySelector('img')).toBeNull();
    expect(voteButton(1).getAttribute('aria-label')).toBe('Vote for <img src=x onerror=alert(1)>');
  });
});

describe('votes follow the account', () => {
  const win = () => doc.defaultView;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const idea = (id, title, extra = {}) => ({ id, title, description: 'd', created_at: '2020-04-15T12:00:00.000Z', votes: 0, voted: false, ...extra });
  const card = (id) => $('ideas-list').querySelector(`li[data-id="${id}"]`);
  const voteButton = (id) => card(id).querySelector('button.vote-button');
  const countOf = (id) => card(id).querySelector('.votes').textContent;
  const pressedOf = (id) => voteButton(id).getAttribute('aria-pressed');
  const order = () => [...$('ideas-list').children].map((li) => li.dataset.id);
  const pressedIds = () => [...$('ideas-list').querySelectorAll('button.vote-button[aria-pressed="true"]')].map((b) => b.closest('li').dataset.id);
  const listGets = () => fetchMock.mock.calls.filter(([url, init]) => url === '/api/ideas?sort=votes' && !init);
  const answer = (call, status, body) => call.resolve({ status, json: () => Promise.resolve(body) });
  let lists, votes, me, signouts, holdSignOut, accountEmail;

  // Every GET /api/ideas, vote and /api/me call waits for the test to answer
  // it (lists[i], votes[i], me[i]), in whatever order the test picks; so does
  // POST /api/signout (signouts[i]) once a test sets holdSignOut.
  function start() {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    lists = [];
    votes = [];
    me = [];
    signouts = [];
    holdSignOut = false;
    const held = (queue, url, init) => new Promise((resolve, reject) => queue.push({ url, init, resolve, reject }));
    fetchMock = vi.fn((url, init) => {
      if (url === '/api/me') return held(me, url, init);
      if (url === '/api/signin' || url === '/api/signup') return reply(url === '/api/signup' ? 201 : 200, { email: accountEmail })();
      if (url === '/api/signout') return holdSignOut ? held(signouts, url, init) : reply(204, {})();
      if (url === '/api/ideas?sort=votes' && !init) return held(lists, url, init);
      if (/\/vote$/.test(url)) return held(votes, url, init);
      return reply(500, {})();
    });
    initIdeaForm(doc, fetchMock);
    initIdeaList(doc, fetchMock);
    initAccountBar(doc, fetchMock);
  }
  async function signIn(email, mode = 'sign-in-button') {
    accountEmail = email;
    $(mode).click();
    $('account-email-input').value = email;
    $('account-password').value = 'longenough1';
    $('account-form').dispatchEvent(new (win().Event)('submit', { cancelable: true }));
    await flush();
    expect($('account-email').textContent).toBe(email);
  }
  async function signOut() {
    $('sign-out-button').click();
    await flush();
    expect($('account-signed-out').hidden).toBe(false);
  }
  async function clickVote(id) {
    voteButton(id).click();
    await flush();
  }
  // A page whose first /api/me answer is `email` and whose first list load
  // answers `items`, in that order.
  async function loaded(email, items) {
    start();
    answer(me[0], 200, { email });
    await flush();
    answer(lists[0], 200, items);
    await flush();
  }

  it.each([['signing in', 'sign-in-button'], ['signing up', 'create-account-button']])('%s refreshes counts and pressed states in place, without reordering', async (_n, button) => {
    await loaded(null, [idea(3, 'Three', { votes: 5 }), idea(2, 'Two', { votes: 1 }), idea(1, 'One', { votes: 2 })]);
    const elements = order().map(card);
    expect(pressedIds()).toEqual([]);
    await signIn('me@example.com', button);
    expect(listGets()).toHaveLength(2);
    // The answer lists the ideas in another order, misses one and adds one.
    answer(lists[1], 200, [idea(1, 'One', { votes: 3, voted: true }), idea(9, 'New'), idea(3, 'Three', { votes: 6, voted: true })]);
    await flush();
    expect(order()).toEqual(['3', '2', '1']);
    expect(order().map(card)).toEqual(elements);
    expect(pressedIds()).toEqual(['3', '1']);
    expect(voteButton(1).textContent).toBe('Voted');
    expect([countOf(3), countOf(2), countOf(1)]).toEqual(['6 votes', '1 vote', '3 votes']);
    expect(listGets()).toHaveLength(2);
  });

  it('a failed refresh keeps the counts, unpressed, with no message and no retry', async () => {
    await loaded(null, [idea(1, 'One', { votes: 2 })]);
    await signIn('me@example.com');
    answer(lists[1], 500, {});
    await flush();
    expect(countOf(1)).toBe('2 votes');
    expect(pressedOf(1)).toBe('false');
    expect(card(1).querySelector('[role=alert]').hidden).toBe(true);
    expect($('ideas-error').hidden).toBe(true);
    expect(listGets()).toHaveLength(2);
  });

  it('signing out shows none pressed at once, keeps counts and sends no request', async () => {
    await loaded('me@example.com', [idea(2, 'Two', { votes: 4 }), idea(1, 'One', { votes: 7 })]);
    answer(lists[1], 200, [idea(2, 'Two', { votes: 4, voted: true }), idea(1, 'One', { votes: 7, voted: true })]);
    await flush();
    expect(pressedIds()).toEqual(['2', '1']);
    const calls = fetchMock.mock.calls.length;
    await signOut();
    expect(pressedIds()).toEqual([]);
    expect([countOf(2), countOf(1)]).toEqual(['4 votes', '7 votes']);
    expect(fetchMock.mock.calls.slice(calls).map(([url]) => url)).toEqual(['/api/signout']);
    expect(listGets()).toHaveLength(2);
  });

  it('a new account never shows the previous account\'s votes, even before its refresh answers', async () => {
    await loaded('a@example.com', [idea(1, 'One', { votes: 1 })]);
    answer(lists[1], 200, [idea(1, 'One', { votes: 1, voted: true })]);
    await flush();
    expect(pressedOf(1)).toBe('true');
    await signOut();
    await signIn('b@example.com');
    expect(pressedOf(1)).toBe('false');
    answer(lists[2], 200, [idea(1, 'One', { votes: 1, voted: false })]);
    await flush();
    expect(pressedOf(1)).toBe('false');
  });

  it('a vote answer arriving after sign-out changes nothing', async () => {
    await loaded('me@example.com', [idea(1, 'One', { votes: 4 })]);
    answer(lists[1], 200, [idea(1, 'One', { votes: 4 })]);
    await flush();
    await clickVote(1);
    expect(voteButton(1).disabled).toBe(true);
    await signOut();
    expect(voteButton(1).disabled).toBe(false);
    answer(votes[0], 200, { votes: 5, voted: true });
    await flush();
    expect(countOf(1)).toBe('4 votes');
    expect(pressedOf(1)).toBe('false');
    expect(card(1).querySelector('[role=alert]').hidden).toBe(true);
    expect(listGets()).toHaveLength(2);
  });

  it('an older refresh arriving after a newer one changes nothing', async () => {
    await loaded(null, [idea(1, 'One', { votes: 2 }), idea(2, 'Two', { votes: 1 })]);
    await signIn('a@example.com');
    await signOut();
    await signIn('b@example.com');
    expect(listGets()).toHaveLength(3);
    answer(lists[2], 200, [idea(1, 'One', { votes: 10, voted: true }), idea(2, 'Two', { votes: 1 })]);
    await flush();
    answer(lists[1], 200, [idea(1, 'One', { votes: 3 }), idea(2, 'Two', { votes: 8, voted: true })]);
    await flush();
    expect([countOf(1), pressedOf(1)]).toEqual(['10 votes', 'true']);
    expect([countOf(2), pressedOf(2)]).toEqual(['1 vote', 'false']);
  });

  it('an earlier account\'s refresh arriving after sign-out or before the new account\'s refresh changes nothing', async () => {
    await loaded(null, [idea(1, 'One', { votes: 2 })]);
    await signIn('a@example.com');
    await signOut();
    answer(lists[1], 200, [idea(1, 'One', { votes: 9, voted: true })]);
    await flush();
    expect([countOf(1), pressedOf(1)]).toEqual(['2 votes', 'false']);
    await signIn('b@example.com');
    expect(listGets()).toHaveLength(3);
    expect([countOf(1), pressedOf(1)]).toEqual(['2 votes', 'false']);
  });

  it('the first list load, sent before signing in, builds the cards with their counts and none pressed', async () => {
    start();
    answer(me[0], 200, { email: null });
    await flush();
    await signIn('me@example.com');
    expect(listGets()).toHaveLength(2);
    answer(lists[0], 200, [idea(2, 'Two', { votes: 3, voted: true }), idea(1, 'One', { votes: 1, voted: true })]);
    await flush();
    expect(order()).toEqual(['2', '1']);
    expect([countOf(2), countOf(1)]).toEqual(['3 votes', '1 vote']);
    expect(pressedIds()).toEqual([]);
    answer(lists[1], 200, [idea(2, 'Two', { votes: 3 }), idea(1, 'One', { votes: 2, voted: true })]);
    await flush();
    expect(pressedIds()).toEqual(['1']);
    expect(countOf(1)).toBe('2 votes');
  });

  it('a first list load sent before signing in and answered after the refresh keeps the refresh\'s states', async () => {
    start();
    answer(me[0], 200, { email: null });
    await flush();
    await signIn('me@example.com');
    answer(lists[1], 200, [idea(2, 'Two', { votes: 4 }), idea(1, 'One', { votes: 2, voted: true })]);
    await flush();
    answer(lists[0], 200, [idea(2, 'Two', { votes: 3, voted: true }), idea(1, 'One', { votes: 1 })]);
    await flush();
    expect(order()).toEqual(['2', '1']);
    expect(pressedIds()).toEqual(['1']);
    expect([countOf(2), countOf(1)]).toEqual(['4 votes', '2 votes']);
  });

  it('a first list load answered after a first /api/me that turns out signed in shows none pressed until the refresh', async () => {
    start();
    answer(me[0], 200, { email: 'me@example.com' });
    await flush();
    expect(listGets()).toHaveLength(2);
    answer(lists[0], 200, [idea(2, 'Two', { votes: 3, voted: true }), idea(1, 'One', { votes: 1, voted: true })]);
    await flush();
    expect(pressedIds()).toEqual([]);
    answer(lists[1], 200, [idea(2, 'Two', { votes: 3, voted: true }), idea(1, 'One', { votes: 1 })]);
    await flush();
    expect(pressedIds()).toEqual(['2']);
    expect(listGets()).toHaveLength(2);
  });

  it('a vote out on one card does not stop another card from updating or cause any extra GET /api/ideas', async () => {
    await loaded(null, [idea(2, 'Two', { votes: 1 }), idea(1, 'One', { votes: 4 })]);
    await signIn('me@example.com');
    await clickVote(1);
    expect(voteButton(1).disabled).toBe(true);
    answer(lists[1], 200, [idea(2, 'Two', { votes: 5, voted: true }), idea(1, 'One', { votes: 9, voted: true })]);
    await flush();
    expect([countOf(2), pressedOf(2), voteButton(2).disabled]).toEqual(['5 votes', 'true', false]);
    expect([countOf(1), pressedOf(1), voteButton(1).disabled]).toEqual(['4 votes', 'false', true]);
    answer(votes[0], 200, { votes: 5, voted: true });
    await flush();
    expect([countOf(1), pressedOf(1), voteButton(1).disabled]).toEqual(['5 votes', 'true', false]);
    expect(listGets()).toHaveLength(2);
  });

  it.each([
    ['server error', (call) => answer(call, 500, {})],
    ['network error', (call) => call.reject(new Error('offline'))],
    ['401', (call) => answer(call, 401, { error: 'Sign in to vote.' })],
  ])('a failed vote (%s) keeps its pre-click state through a snapshot that arrived while it was out', async (name, fail) => {
    await loaded(null, [idea(1, 'One', { votes: 4 })]);
    await signIn('me@example.com');
    await clickVote(1);
    answer(lists[1], 200, [idea(1, 'One', { votes: 7, voted: true })]);
    await flush();
    expect([countOf(1), pressedOf(1)]).toEqual(['4 votes', 'false']);
    fail(votes[0]);
    await flush();
    expect([countOf(1), pressedOf(1), voteButton(1).disabled]).toEqual(['4 votes', 'false', false]);
    expect(card(1).querySelector('[role=alert]').hidden).toBe(name === '401');
    expect(listGets()).toHaveLength(2);
  });

  it('an unvote answered 401 keeps the pre-click count and pressed state through a snapshot that arrived while it was out', async () => {
    await loaded(null, [idea(1, 'One', { votes: 5 })]);
    await signIn('me@example.com');
    // Vote first (the sign-in refresh lists[1] stays unanswered), then unvote.
    await clickVote(1);
    answer(votes[0], 200, { votes: 6, voted: true });
    await flush();
    expect([countOf(1), pressedOf(1)]).toEqual(['6 votes', 'true']);
    await clickVote(1);
    expect(votes[1].init.method).toBe('DELETE');
    expect(voteButton(1).disabled).toBe(true);
    // The refresh is answered while the unvote is out: the card is held back.
    answer(lists[1], 200, [idea(1, 'One', { votes: 2, voted: false })]);
    await flush();
    expect([countOf(1), pressedOf(1)]).toEqual(['6 votes', 'true']);
    answer(votes[1], 401, { error: 'Sign in to vote.' });
    await flush();
    expect([countOf(1), pressedOf(1), voteButton(1).disabled]).toEqual(['6 votes', 'true', false]);
    expect($('account-signed-out').hidden).toBe(false);
    expect($('account-form').hidden).toBe(false);
    expect($('account-form-title').textContent).toBe('Sign in');
    expect($('account-message').textContent).toBe('Sign in to vote.');
  });

  describe('explicit sign-out while an unvote is out', () => {
    // Signed in with two pressed cards: 1 at 6 votes, 2 at 3 votes. Card 1's
    // unvote and a sign-out are both out, answered in the order the test picks.
    async function unvoteThenSignOut() {
      await loaded('me@example.com', [idea(2, 'Two', { votes: 3 }), idea(1, 'One', { votes: 6 })]);
      answer(lists[1], 200, [idea(2, 'Two', { votes: 3, voted: true }), idea(1, 'One', { votes: 6, voted: true })]);
      await flush();
      expect(pressedIds()).toEqual(['2', '1']);
      await clickVote(1);
      expect(votes[0].init.method).toBe('DELETE');
      holdSignOut = true;
      $('sign-out-button').click();
      await flush();
      expect(signouts).toHaveLength(1);
    }

    it('an unvote 401 answered before the sign-out leaves no card pressed once sign-out completes', async () => {
      await unvoteThenSignOut();
      answer(votes[0], 401, { error: 'Sign in to vote.' });
      await flush();
      // The failed unvote keeps its pre-click state while sign-in opens.
      expect([countOf(1), pressedOf(1)]).toEqual(['6 votes', 'true']);
      expect($('account-message').textContent).toBe('Sign in to vote.');
      answer(signouts[0], 204, {});
      await flush();
      expect(pressedIds()).toEqual([]);
      expect([voteButton(1).textContent, voteButton(2).textContent]).toEqual(['Vote', 'Vote']);
      expect([countOf(2), countOf(1)]).toEqual(['3 votes', '6 votes']);
      expect(card(1).querySelector('[role=alert]').hidden).toBe(true);
      expect($('account-signed-out').hidden).toBe(false);
      expect(listGets()).toHaveLength(2);
    });

    it('an unvote 401 answered after the sign-out is dropped and leaves no card pressed', async () => {
      await unvoteThenSignOut();
      answer(signouts[0], 204, {});
      await flush();
      expect(pressedIds()).toEqual([]);
      answer(votes[0], 401, { error: 'Sign in to vote.' });
      await flush();
      expect(pressedIds()).toEqual([]);
      expect([countOf(2), countOf(1)]).toEqual(['3 votes', '6 votes']);
      expect($('account-form').hidden).toBe(true);
      expect(listGets()).toHaveLength(2);
    });

    it('an unvote 401 with a snapshot answered while it was out still leaves no card pressed once sign-out completes', async () => {
      await loaded(null, [idea(1, 'One', { votes: 5 })]);
      await signIn('me@example.com');
      // Vote first (the sign-in refresh lists[1] stays unanswered), then unvote.
      await clickVote(1);
      answer(votes[0], 200, { votes: 6, voted: true });
      await flush();
      await clickVote(1);
      expect(votes[1].init.method).toBe('DELETE');
      holdSignOut = true;
      $('sign-out-button').click();
      await flush();
      expect(signouts).toHaveLength(1);
      answer(lists[1], 200, [idea(1, 'One', { votes: 2, voted: false })]);
      await flush();
      answer(votes[1], 401, { error: 'Sign in to vote.' });
      await flush();
      expect([countOf(1), pressedOf(1)]).toEqual(['6 votes', 'true']);
      answer(signouts[0], 200, {});
      await flush();
      expect([countOf(1), pressedOf(1), voteButton(1).disabled]).toEqual(['6 votes', 'false', false]);
    });

    it('without a sign-out the failed unvote stays pressed after sign-in opens', async () => {
      await loaded('me@example.com', [idea(1, 'One', { votes: 6 })]);
      answer(lists[1], 200, [idea(1, 'One', { votes: 6, voted: true })]);
      await flush();
      await clickVote(1);
      answer(votes[0], 401, { error: 'Sign in to vote.' });
      await flush();
      expect([countOf(1), pressedOf(1), voteButton(1).disabled]).toEqual(['6 votes', 'true', false]);
      expect($('account-form').hidden).toBe(false);
    });
  });

  it('a vote out from an earlier account does not stop the new account\'s refresh from updating that card', async () => {
    await loaded('a@example.com', [idea(1, 'One', { votes: 4 })]);
    answer(lists[1], 200, [idea(1, 'One', { votes: 4 })]);
    await flush();
    await clickVote(1);
    await signOut();
    await signIn('b@example.com');
    expect(voteButton(1).disabled).toBe(false);
    answer(lists[2], 200, [idea(1, 'One', { votes: 6, voted: true })]);
    await flush();
    expect([countOf(1), pressedOf(1), voteButton(1).disabled]).toEqual(['6 votes', 'true', false]);
    answer(votes[0], 200, { votes: 5, voted: false });
    await flush();
    expect([countOf(1), pressedOf(1)]).toEqual(['6 votes', 'true']);
    // The new account can vote on it at once; the old answer never clears it.
    await clickVote(1);
    expect(votes).toHaveLength(2);
    expect(voteButton(1).disabled).toBe(true);
    answer(votes[1], 200, { votes: 5, voted: false });
    await flush();
    expect([countOf(1), pressedOf(1), voteButton(1).disabled]).toEqual(['5 votes', 'false', false]);
  });
});

describe('sort switch', () => {
  const win = () => doc.defaultView;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const idea = (id, title, extra = {}) => ({ id, title, description: 'd', created_at: '2020-04-15T12:00:00.000Z', votes: 0, voted: false, ...extra });
  const card = (id) => $('ideas-list').querySelector(`li[data-id="${id}"]`);
  const voteButton = (id) => card(id).querySelector('button.vote-button');
  const countOf = (id) => card(id).querySelector('.votes').textContent;
  const pressedOf = (id) => voteButton(id).getAttribute('aria-pressed');
  const order = () => [...$('ideas-list').children].map((li) => li.dataset.id);
  const option = (label) => [...$('sort-switch').querySelectorAll('button')].find((b) => b.textContent === label);
  const pressedOptions = () => [...$('sort-switch').querySelectorAll('button[aria-pressed="true"]')].map((b) => b.textContent);
  const listUrls = () => fetchMock.mock.calls.filter(([url, init]) => url.startsWith('/api/ideas') && !init).map(([url]) => url);
  const visible = (id) => !$(id).hidden;
  const answer = (call, status, body) => call.resolve({ status, json: () => Promise.resolve(body) });
  const press = async (label) => {
    option(label).dispatchEvent(new (win().MouseEvent)('click', { bubbles: true, cancelable: true }));
    await flush();
  };
  // Three ideas: by votes 1, 2, 3; newest first 3, 2, 1.
  const BY_VOTES = [idea(1, 'One', { votes: 9 }), idea(2, 'Two', { votes: 5, created_at: '2020-04-16T12:00:00.000Z' }), idea(3, 'Three', { votes: 1, created_at: '2020-04-17T12:00:00.000Z' })];
  const BY_NEW = [BY_VOTES[2], BY_VOTES[1], BY_VOTES[0]];
  let lists, votes, posts, me;

  // Every GET /api/ideas, vote, post and /api/me waits for the test to answer
  // it (lists[i], votes[i], posts[i], me[i]).
  function start() {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    lists = [];
    votes = [];
    posts = [];
    me = [];
    const held = (queue, url, init) => new Promise((resolve, reject) => queue.push({ url, init, resolve, reject }));
    fetchMock = vi.fn((url, init) => {
      if (url === '/api/me') return held(me, url, init);
      if (url === '/api/signin') return reply(200, { email: 'me@example.com' })();
      if (url === '/api/ideas' && init?.method === 'POST') return held(posts, url, init);
      if (url.startsWith('/api/ideas') && !init) return held(lists, url, init);
      if (/\/vote$/.test(url)) return held(votes, url, init);
      return reply(500, {})();
    });
    initIdeaForm(doc, fetchMock);
    initIdeaList(doc, fetchMock);
    initAccountBar(doc, fetchMock);
  }
  // Signed in (`email`) or out (null), with the first load answered by
  // vote order and, when signed in, the sign-in refresh answered too.
  async function loaded(email = null, items = BY_VOTES) {
    start();
    answer(me[0], 200, { email });
    await flush();
    answer(lists[0], 200, items);
    await flush();
    if (email) {
      answer(lists[1], 200, items);
      await flush();
    }
  }

  it('opens on Most votes, under "All ideas", and the first list request asks for sort=votes', async () => {
    start();
    const group = $('sort-switch');
    expect($('list-heading').textContent).toBe('All ideas');
    expect($('list-heading').nextElementSibling).toBe(group);
    expect(group.getAttribute('role')).toBe('group');
    expect(group.getAttribute('aria-label')).toBe('Sort ideas');
    const buttons = [...group.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Most votes', 'Newest']);
    expect(buttons.map((b) => b.type)).toEqual(['button', 'button']);
    expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(listUrls()).toEqual(['/api/ideas?sort=votes']);
    answer(me[0], 200, { email: null });
    answer(lists[0], 200, BY_VOTES);
    await flush();
    expect(order()).toEqual(['1', '2', '3']);
    expect(pressedOptions()).toEqual(['Most votes']);
  });

  it('switching to Newest and back follows each server answer, reusing each card, with the loading message meanwhile', async () => {
    await loaded();
    const elements = { 1: card(1), 2: card(2), 3: card(3) };
    await press('Newest');
    expect(pressedOptions()).toEqual(['Newest']);
    expect(listUrls()).toEqual(['/api/ideas?sort=votes', '/api/ideas?sort=new']);
    // The cards stay while the switch's request is out.
    expect(order()).toEqual(['1', '2', '3']);
    expect(visible('ideas-loading')).toBe(true);
    expect($('ideas-loading').textContent).toBe('Loading ideas…');
    expect(visible('ideas-count')).toBe(false);
    answer(lists[1], 200, BY_NEW);
    await flush();
    expect(order()).toEqual(['3', '2', '1']);
    expect([1, 2, 3].map(card)).toEqual([elements[1], elements[2], elements[3]]);
    expect(visible('ideas-loading')).toBe(false);
    expect($('ideas-count').textContent).toBe('3 ideas');
    expect(visible('ideas-count')).toBe(true);
    expect(visible('ideas-error')).toBe(false);
    await press('Most votes');
    expect(pressedOptions()).toEqual(['Most votes']);
    expect(listUrls()[2]).toBe('/api/ideas?sort=votes');
    answer(lists[2], 200, BY_VOTES);
    await flush();
    expect(order()).toEqual(['1', '2', '3']);
    expect([1, 2, 3].map(card)).toEqual([elements[1], elements[2], elements[3]]);
    expect($('ideas-count').textContent).toBe('3 ideas');
  });

  it('a switch removes ideas no longer listed, renders new ones and updates counts', async () => {
    await loaded();
    await press('Newest');
    answer(lists[1], 200, [idea(4, 'Four', { votes: 2, created_at: '2020-04-18T12:00:00.000Z' }), idea(1, 'One', { votes: 10 })]);
    await flush();
    expect(order()).toEqual(['4', '1']);
    expect(countOf(1)).toBe('10 votes');
    expect(countOf(4)).toBe('2 votes');
    expect($('ideas-count').textContent).toBe('2 ideas');
  });

  it('pressing the pressed option does nothing', async () => {
    await loaded();
    await press('Most votes');
    expect(listUrls()).toHaveLength(1);
    expect(pressedOptions()).toEqual(['Most votes']);
    expect(visible('ideas-loading')).toBe(false);
    await press('Newest');
    await press('Newest');
    expect(listUrls()).toHaveLength(2);
  });

  it('a switch answered with no ideas shows the empty message, as on first load', async () => {
    await loaded();
    await press('Newest');
    answer(lists[1], 200, []);
    await flush();
    expect(order()).toEqual([]);
    expect($('ideas-empty').textContent).toBe('No ideas yet. Be the first to post one.');
    expect(visible('ideas-empty')).toBe(true);
    expect($('ideas-count').textContent).toBe('0 ideas');
  });

  it.each([
    ['server error', (call) => answer(call, 500, {})],
    ['network error', (call) => call.reject(new Error('offline'))],
    ['body that is not an array', (call) => answer(call, 200, { ideas: [] })],
  ])('a failed switch (%s) shows the load error and no count, and switching again retries', async (_n, fail) => {
    await loaded();
    await press('Newest');
    fail(lists[1]);
    await flush();
    expect($('ideas-error').textContent).toBe("Couldn't load ideas. Refresh to try again.");
    expect(visible('ideas-error')).toBe(true);
    expect(visible('ideas-count')).toBe(false);
    expect($('ideas-count').textContent).toBe('');
    expect(visible('ideas-empty')).toBe(false);
    expect(visible('ideas-loading')).toBe(false);
    expect(pressedOptions()).toEqual(['Newest']);
    await press('Most votes');
    expect(listUrls()[2]).toBe('/api/ideas?sort=votes');
    expect(visible('ideas-error')).toBe(false);
    expect(visible('ideas-loading')).toBe(true);
    answer(lists[2], 200, BY_VOTES);
    await flush();
    expect(order()).toEqual(['1', '2', '3']);
    expect(visible('ideas-error')).toBe(false);
    expect($('ideas-count').textContent).toBe('3 ideas');
  });

  it('a late answer from an earlier switch changes nothing: not the order, the count or the votes', async () => {
    await loaded();
    await press('Newest');
    await press('Most votes');
    answer(lists[2], 200, BY_VOTES);
    await flush();
    expect(order()).toEqual(['1', '2', '3']);
    answer(lists[1], 200, [idea(3, 'Three', { votes: 40 }), idea(1, 'One')]);
    await flush();
    expect(order()).toEqual(['1', '2', '3']);
    expect(countOf(3)).toBe('1 vote');
    expect($('ideas-count').textContent).toBe('3 ideas');
    expect(visible('ideas-error')).toBe(false);
    expect(pressedOptions()).toEqual(['Most votes']);
  });

  it.each([
    ['server error', (call) => answer(call, 500, {})],
    ['network error', (call) => call.reject(new Error('offline'))],
  ])('a late failure (%s) from an earlier switch shows no error and leaves the newer load alone', async (_n, fail) => {
    await loaded();
    await press('Newest');
    await press('Most votes');
    // Failing before the newer switch answers: the loading message stays.
    fail(lists[1]);
    await flush();
    expect(visible('ideas-error')).toBe(false);
    expect(visible('ideas-loading')).toBe(true);
    answer(lists[2], 200, BY_VOTES);
    await flush();
    expect(order()).toEqual(['1', '2', '3']);
    expect(visible('ideas-error')).toBe(false);
    expect($('ideas-count').textContent).toBe('3 ideas');
  });

  it('a late failure from an earlier switch arriving after the newer answer changes nothing', async () => {
    await loaded();
    await press('Newest');
    await press('Most votes');
    answer(lists[2], 200, BY_VOTES);
    await flush();
    lists[1].reject(new Error('offline'));
    await flush();
    expect(visible('ideas-error')).toBe(false);
    expect(visible('ideas-count')).toBe(true);
    expect($('ideas-count').textContent).toBe('3 ideas');
    expect(order()).toEqual(['1', '2', '3']);
  });

  it('fast clicking back and forth ends on the order of the last pressed option, whatever order the answers arrive in', async () => {
    await loaded();
    await press('Newest');
    await press('Most votes');
    await press('Newest');
    expect(listUrls().slice(1)).toEqual(['/api/ideas?sort=new', '/api/ideas?sort=votes', '/api/ideas?sort=new']);
    expect(pressedOptions()).toEqual(['Newest']);
    answer(lists[3], 200, BY_NEW);
    await flush();
    answer(lists[2], 200, BY_VOTES);
    answer(lists[1], 200, [idea(1, 'One')]);
    await flush();
    expect(order()).toEqual(['3', '2', '1']);
    expect($('ideas-count').textContent).toBe('3 ideas');
  });

  it('a vote in flight during a switch lands on its card after the reorder, and the vote never reorders', async () => {
    await loaded('me@example.com');
    const one = card(1);
    voteButton(2).click();
    await flush();
    expect(voteButton(2).disabled).toBe(true);
    await press('Newest');
    answer(lists[2], 200, [BY_NEW[0], idea(2, 'Two', { votes: 7, voted: true, created_at: '2020-04-16T12:00:00.000Z' }), idea(1, 'One', { votes: 9, voted: true })]);
    await flush();
    expect(order()).toEqual(['3', '2', '1']);
    expect(card(1)).toBe(one);
    expect([countOf(1), pressedOf(1)]).toEqual(['9 votes', 'true']);
    // The card with the vote out is held back until its answer.
    expect([countOf(2), pressedOf(2), voteButton(2).disabled]).toEqual(['5 votes', 'false', true]);
    answer(votes[0], 200, { votes: 6, voted: true });
    await flush();
    expect([countOf(2), pressedOf(2), voteButton(2).disabled]).toEqual(['6 votes', 'true', false]);
    expect(order()).toEqual(['3', '2', '1']);
    // A vote that would change the vote order still never reorders the list.
    voteButton(3).click();
    await flush();
    answer(votes[1], 200, { votes: 50, voted: true });
    await flush();
    expect(countOf(3)).toBe('50 votes');
    await press('Most votes');
    answer(lists[3], 200, BY_VOTES);
    await flush();
    expect(order()).toEqual(['1', '2', '3']);
    voteButton(3).click();
    await flush();
    answer(votes[2], 200, { votes: 49, voted: false });
    await flush();
    expect(order()).toEqual(['1', '2', '3']);
    expect(fetchMock.mock.calls.filter(([url, init]) => url.startsWith('/api/ideas?') && !init)).toHaveLength(4);
  });

  it.each([
    ['the switch answer includes it', true],
    ['the switch answer misses it', false],
  ])('an idea posted during a switch appears exactly once when %s', async (_n, included) => {
    await loaded();
    await press('Newest');
    type('title', 'Mine');
    type('description', 'd');
    $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
    await flush();
    const mine = idea(5, 'Mine', { created_at: '2020-04-19T12:00:00.000Z' });
    answer(posts[0], 201, mine);
    await flush();
    expect($('ideas-list').querySelectorAll('li[data-id="5"]')).toHaveLength(1);
    const element = card(5);
    answer(lists[1], 200, included ? [mine, ...BY_NEW] : BY_NEW);
    await flush();
    expect($('ideas-list').querySelectorAll('li[data-id="5"]')).toHaveLength(1);
    expect(card(5)).toBe(element);
    expect(order().filter((id) => id !== '5')).toEqual(['3', '2', '1']);
    expect($('ideas-count').textContent).toBe('4 ideas');
  });

  // Placing a new post: by the pressed sort, scrolled into view, announced.
  describe('placing a new post', () => {
    // Cards by votes: 4 (7 votes, old), 5 (3 votes, old), 6 (0 votes, newer), 7 (0 votes, oldest).
    const LIST = [
      idea(4, 'Four', { votes: 7, created_at: '2020-04-10T12:00:00.000Z' }),
      idea(5, 'Five', { votes: 3, created_at: '2020-04-11T12:00:00.000Z' }),
      idea(6, 'Six', { created_at: '2020-04-13T12:00:00.000Z' }),
      idea(7, 'Seven', { created_at: '2020-04-12T12:00:00.000Z' }),
    ];
    const NEW_ORDER = [LIST[2], LIST[3], LIST[1], LIST[0]];
    const mine = (id = 9, at = '2020-04-20T12:00:00.000Z') => idea(id, 'Mine', { created_at: at });
    let scrolls;
    beforeEach(() => { scrolls = null; });
    async function post(body, status = 201) {
      if (!scrolls) stubScroll();
      type('title', 'Mine');
      type('description', 'd');
      $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
      await flush();
      answer(posts[posts.length - 1], status, body);
      await flush();
    }
    // jsdom has no layout and no scrollIntoView: stub it once the page exists.
    // window.scrollTo (used to stop a running smooth scroll) is recorded in
    // `stops`.
    let stops;
    const stubScroll = () => {
      scrolls = [];
      stops = [];
      // Each scroll records what sits above the list at that moment, since a
      // change there after the scroll is aimed pushes the card off target.
      win().HTMLElement.prototype.scrollIntoView = function scrollIntoView(arg) {
        scrolls.push({
          id: this.dataset.id,
          arg,
          announce: $('form-announce').textContent,
          button: $('submit').textContent,
          loadingHidden: $('ideas-loading').hidden,
          count: $('ideas-count').hidden ? null : $('ideas-count').textContent,
        });
      };
      win().scrollTo = (arg) => { stops.push(arg); };
    };

    it('under Most votes the post lands after ideas with votes and first among the 0-vote ideas', async () => {
      await loaded(null, LIST);
      expect(order()).toEqual(['4', '5', '6', '7']);
      await post(mine());
      expect(order()).toEqual(['4', '5', '9', '6', '7']);
      expect($('ideas-count').textContent).toBe('5 ideas');
    });

    it('under Most votes a post older than the 0-vote ideas still lands after the ideas with votes', async () => {
      await loaded(null, LIST);
      await post(mine(9, '2020-04-01T12:00:00.000Z'));
      expect(order()).toEqual(['4', '5', '6', '7', '9']);
    });

    it('uses the vote total a card currently shows, not the one from the last load', async () => {
      await loaded('me@example.com', LIST);
      voteButton(6).click();
      await flush();
      answer(votes[0], 200, { votes: 1, voted: true });
      await flush();
      expect(countOf(6)).toBe('1 vote');
      expect(order()).toEqual(['4', '5', '6', '7']);
      await post(mine());
      expect(order()).toEqual(['4', '5', '6', '9', '7']);
    });

    // Finding 1: votes never reorder the list, so after vote changes the cards
    // can be out of vote order; the post still lands after every card that
    // shows votes, and no other card moves.
    describe('when vote changes left the cards out of vote order', () => {
      // 1 (5 votes, oldest), 2 (1 vote, mine), 3 (0 votes, newest of the three).
      const VOTED = [
        idea(1, 'One', { votes: 5, created_at: '2020-01-01T00:00:00.000Z' }),
        idea(2, 'Two', { votes: 1, voted: true, created_at: '2020-01-02T00:00:00.000Z' }),
        idea(3, 'Three', { created_at: '2020-01-03T00:00:00.000Z' }),
      ];
      const click = async (id, result) => {
        voteButton(id).click();
        await flush();
        answer(votes[votes.length - 1], 200, result);
        await flush();
      };

      it('a post lands after a later card that gained votes, not before it', async () => {
        await loaded('me@example.com', VOTED);
        await click(2, { votes: 0, voted: false });
        await click(3, { votes: 1, voted: true });
        expect(order()).toEqual(['1', '2', '3']);
        const others = [...$('ideas-list').children];
        await post(mine(4, '2026-01-01T00:00:00.000Z'));
        expect(order()).toEqual(['1', '2', '3', '4']);
        expect([...$('ideas-list').children].filter((li) => li.dataset.id !== '4')).toEqual(others);
      });

      it('a post lands after a later card that gained votes even with older 0-vote cards after it', async () => {
        await loaded('me@example.com', [...VOTED, idea(5, 'Five', { created_at: '2019-01-01T00:00:00.000Z' })]);
        await click(2, { votes: 0, voted: false });
        await click(3, { votes: 1, voted: true });
        await post(mine(4, '2026-01-01T00:00:00.000Z'));
        expect(order()).toEqual(['1', '2', '3', '4', '5']);
      });

      it('a post older than every card lands at the end', async () => {
        await loaded('me@example.com', VOTED);
        await click(2, { votes: 0, voted: false });
        await click(3, { votes: 1, voted: true });
        await post(mine(4, '2010-01-01T00:00:00.000Z'));
        expect(order()).toEqual(['1', '2', '3', '4']);
      });

      it('a card that lost its votes does not hold the post back when nothing after it has votes', async () => {
        await loaded('me@example.com', [...VOTED, idea(5, 'Five', { created_at: '2019-01-01T00:00:00.000Z' })]);
        await click(2, { votes: 0, voted: false });
        await post(mine(4, '2026-01-01T00:00:00.000Z'));
        expect(order()).toEqual(['1', '4', '2', '3', '5']);
      });

      it('under Newest the post still lands at the top', async () => {
        await loaded('me@example.com', VOTED);
        await press('Newest');
        answer(lists[lists.length - 1], 200, [VOTED[2], VOTED[1], VOTED[0]]);
        await flush();
        await click(1, { votes: 6, voted: true });
        await post(mine(4, '2026-01-01T00:00:00.000Z'));
        expect(order()).toEqual(['4', '3', '2', '1']);
      });
    });

    it('under Newest the post lands at the top and no other card moves', async () => {
      await loaded(null, LIST);
      await press('Newest');
      answer(lists[1], 200, NEW_ORDER);
      await flush();
      const others = [...$('ideas-list').children];
      await post(mine());
      expect(order()).toEqual(['9', '6', '7', '5', '4']);
      expect([...$('ideas-list').children].slice(1)).toEqual(others);
    });

    it('a post made while a switch to Newest is loading lands by Newest and appears once', async () => {
      await loaded(null, LIST);
      await press('Newest');
      await post(mine());
      answer(lists[1], 200, NEW_ORDER);
      await flush();
      expect(order()).toEqual(['9', '6', '7', '5', '4']);
    });

    it('a post made while a switch to Most votes is loading lands by Most votes', async () => {
      await loaded(null, LIST);
      await press('Newest');
      answer(lists[1], 200, NEW_ORDER);
      await flush();
      await press('Most votes');
      await post(mine());
      answer(lists[2], 200, LIST);
      await flush();
      expect(order()).toEqual(['4', '5', '9', '6', '7']);
    });

    it('a post made during the first load, missing from the answer, lands by Most votes', async () => {
      start();
      answer(me[0], 200, { email: null });
      await flush();
      await post(mine());
      answer(lists[0], 200, LIST);
      await flush();
      expect(order()).toEqual(['4', '5', '9', '6', '7']);
      expect($('ideas-list').querySelectorAll('li[data-id="9"]')).toHaveLength(1);
    });

    it('scrolls the new card into view smoothly and says so in a polite live region', async () => {
      await loaded(null, LIST);
      await post(mine());
      expect(scrolls).toHaveLength(1);
      expect(scrolls[0].id).toBe('9');
      expect(scrolls[0].arg.behavior).toBe('smooth');
      const live = $('form-announce');
      expect(live.textContent).toBe('Idea posted.');
      expect(live.getAttribute('role')).toBe('status');
      expect(live.children).toHaveLength(0);
      expect(live.closest('#idea-form')).not.toBeNull();
    });

    // Finding 5: the scroll is aimed only after everything the post changes
    // above the list (the live message, the button label) is in place, so the
    // card is not pushed off screen once the scroll ends.
    describe('the scroll is aimed after the page above the list has settled', () => {
      it('after a post: the live message and button label are already set', async () => {
        await loaded(null, LIST);
        await post(mine());
        expect(scrolls).toHaveLength(1);
        expect(scrolls[0].announce).toBe('Idea posted.');
        expect(scrolls[0].button).toBe('Post idea');
      });

      it('after a second post: the message cleared on submit is set again before the scroll', async () => {
        await loaded(null, LIST);
        await post(mine());
        await post(mine(10, '2020-04-21T12:00:00.000Z'));
        expect(scrolls).toHaveLength(2);
        expect(scrolls[1].id).toBe('10');
        expect(scrolls[1].announce).toBe('Idea posted.');
        expect(scrolls[1].button).toBe('Post idea');
      });

      it('with reduced motion: the message is set before the instant scroll too', async () => {
        await loaded(null, LIST);
        win().matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)' });
        await post(mine());
        expect(scrolls[0].arg.behavior).toBe('auto');
        expect(scrolls[0].announce).toBe('Idea posted.');
      });

      it('when a load answer scrolls to the post again: the count replaces the loading message first', async () => {
        start();
        answer(me[0], 200, { email: null });
        await flush();
        win().innerHeight = 768;
        win().HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
          const li = this.closest('li');
          const index = li?.parentNode ? [...li.parentNode.children].indexOf(li) : 0;
          const top = 900 + index * 400;
          return { top, bottom: top + 50, left: 0, right: 100, width: 100, height: 50, x: 0, y: top };
        };
        await post(mine());
        expect(scrolls[0].loadingHidden).toBe(false);
        answer(lists[0], 200, LIST);
        await flush();
        expect(scrolls).toHaveLength(2);
        expect(scrolls[1].loadingHidden).toBe(true);
        expect(scrolls[1].count).toBe('5 ideas');
        expect(scrolls[1].announce).toBe('Idea posted.');
      });
    });

    it('does not scroll smoothly when the visitor asked for reduced motion', async () => {
      await loaded(null, LIST);
      win().matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)' });
      await post(mine());
      expect(scrolls).toHaveLength(1);
      expect(scrolls[0].arg.behavior).toBe('auto');
    });

    it('keeps keyboard focus in the form', async () => {
      await loaded(null, LIST);
      type('title', 'Mine');
      type('description', 'd');
      $('description').focus();
      $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
      await flush();
      answer(posts[0], 201, mine());
      await flush();
      expect(doc.activeElement).toBe($('description'));
    });

    // Finding 2: disabling the focused Post idea button drops focus to the
    // page in browsers (jsdom does not, so the test blurs it the same way).
    describe('posting from the focused Post idea button', () => {
      // Chromium drops focus from a button the moment it is disabled; jsdom
      // does not, so the button is made to do the same here.
      const blurWhenDisabled = (button) => {
        const own = Object.getOwnPropertyDescriptor(win().HTMLButtonElement.prototype, 'disabled');
        Object.defineProperty(button, 'disabled', {
          configurable: true,
          get() { return own.get.call(this); },
          set(value) {
            if (value && doc.activeElement === this) this.blur();
            own.set.call(this, value);
          },
        });
      };
      const sendFromButton = async () => {
        if (!scrolls) stubScroll();
        blurWhenDisabled($('submit'));
        type('title', 'Mine');
        type('description', 'd');
        $('submit').focus();
        $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
        expect($('submit').disabled).toBe(true);
        await flush();
      };

      it('keeps keyboard focus in the form while the post is out', async () => {
        await loaded(null, LIST);
        await sendFromButton();
        expect($('submit').disabled).toBe(true);
        expect(doc.activeElement === doc.body).toBe(false);
        expect($('idea-form').contains(doc.activeElement)).toBe(true);
        expect(posts).toHaveLength(1);
        answer(posts[0], 201, mine());
        await flush();
        expect(doc.activeElement).toBe($('submit'));
      });

      it('a second Enter while the post is out sends nothing more', async () => {
        await loaded(null, LIST);
        await sendFromButton();
        $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
        await flush();
        expect(posts).toHaveLength(1);
        answer(posts[0], 201, mine());
        await flush();
        expect($('ideas-list').querySelectorAll('li[data-id="9"]')).toHaveLength(1);
      });

      it('a failed post keeps focus in the form throughout and gives it back to the button', async () => {
        await loaded(null, LIST);
        await sendFromButton();
        expect($('idea-form').contains(doc.activeElement)).toBe(true);
        answer(posts[0], 500, {});
        await flush();
        expect(doc.activeElement).toBe($('submit'));
        expect($('form-announce').textContent).toBe('');
      });

      it('focus moved by the visitor from the form to the page while posting is not pulled back', async () => {
        await loaded(null, LIST);
        await sendFromButton();
        doc.activeElement.blur();
        expect(doc.activeElement === doc.body).toBe(true);
        answer(posts[0], 201, mine());
        await flush();
        expect(doc.activeElement === doc.body).toBe(true);
      });

      it('a successful post gives focus back to the button', async () => {
        await loaded(null, LIST);
        await sendFromButton();
        answer(posts[0], 201, mine());
        await flush();
        expect(doc.activeElement).toBe($('submit'));
        expect($('form-announce').textContent).toBe('Idea posted.');
      });

      it('a failed post gives focus back to the button too', async () => {
        await loaded(null, LIST);
        await sendFromButton();
        answer(posts[0], 500, {});
        await flush();
        expect(doc.activeElement).toBe($('submit'));
        expect($('form-announce').textContent).toBe('');
      });

      it('focus the visitor moved elsewhere while posting is left there', async () => {
        await loaded(null, LIST);
        await sendFromButton();
        $('title').focus();
        answer(posts[0], 201, mine());
        await flush();
        expect(doc.activeElement).toBe($('title'));
      });

      it('focus the visitor moved out of the form and back to the page is not pulled back', async () => {
        await loaded(null, LIST);
        await sendFromButton();
        option('Newest').focus();
        option('Newest').blur();
        answer(posts[0], 201, mine());
        await flush();
        expect(doc.activeElement === doc.body).toBe(true);
      });
    });

    // Finding 3: a post made while a load is out is scrolled to at once; when
    // the answer then places it among the loaded cards, it is kept in view.
    describe('a post made while a load is out stays in view when the answer places it', () => {
      // Cards are 50px tall and 400px apart from `base` in a 768px window.
      const layout = (base = 100) => {
        win().innerHeight = 768;
        win().HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
          const li = this.closest('li');
          const index = li?.parentNode ? [...li.parentNode.children].indexOf(li) : 0;
          const top = base + index * 400;
          return { top, bottom: top + 50, left: 0, right: 100, width: 100, height: 50, x: 0, y: top };
        };
      };
      const scrollsOf = (id) => scrolls.filter((s) => s.id === id);

      it('during the first load: the post moved below the screen is scrolled back to', async () => {
        start();
        answer(me[0], 200, { email: null });
        await flush();
        layout();
        await post(mine());
        expect(scrollsOf('9')).toHaveLength(1);
        answer(lists[0], 200, LIST);
        await flush();
        expect(order()).toEqual(['4', '5', '9', '6', '7']);
        expect(scrollsOf('9')).toHaveLength(2);
        expect(scrollsOf('9')[1].arg).toEqual({ behavior: 'smooth', block: 'nearest' });
      });

      it('during the first load with reduced motion: scrolled back to without smooth motion', async () => {
        start();
        answer(me[0], 200, { email: null });
        await flush();
        win().matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)' });
        layout();
        await post(mine());
        answer(lists[0], 200, LIST);
        await flush();
        expect(scrollsOf('9')).toHaveLength(2);
        expect(scrollsOf('9')[1].arg).toEqual({ behavior: 'auto', block: 'nearest' });
      });

      it('during a switch whose answer includes the post: scrolled back to where the server put it', async () => {
        await loaded(null, LIST);
        await press('Newest');
        layout();
        await post(mine());
        expect(order()).toEqual(['9', '4', '5', '6', '7']);
        answer(lists[1], 200, [...LIST, mine()]);
        await flush();
        expect(order()).toEqual(['4', '5', '6', '7', '9']);
        expect(scrollsOf('9')).toHaveLength(2);
      });

      // The smooth scroll started by the post is still running when the
      // answer arrives, so the card is not on screen yet; it is scrolled to
      // again at its new place.
      describe('while the scroll to the post is still running', () => {
        it('during a switch to Newest', async () => {
          await loaded(null, LIST);
          await press('Newest');
          layout(900);
          await post(mine());
          expect(scrollsOf('9')).toHaveLength(1);
          answer(lists[1], 200, [...NEW_ORDER, ...LIST.map((i) => ({ ...i, id: i.id + 100 }))]);
          await flush();
          expect(order()[0]).toBe('9');
          expect(scrollsOf('9')).toHaveLength(2);
          expect(scrollsOf('9')[1].arg).toEqual({ behavior: 'smooth', block: 'nearest' });
        });

        it('during a switch to Most votes', async () => {
          await loaded(null, LIST);
          await press('Newest');
          answer(lists[1], 200, NEW_ORDER);
          await flush();
          await press('Most votes');
          layout(2000);
          await post(mine());
          answer(lists[2], 200, LIST);
          await flush();
          expect(order()).toEqual(['4', '5', '9', '6', '7']);
          expect(scrollsOf('9')).toHaveLength(2);
        });

        it('during the first load', async () => {
          start();
          answer(me[0], 200, { email: null });
          await flush();
          layout(900);
          await post(mine());
          answer(lists[0], 200, LIST);
          await flush();
          expect(scrollsOf('9')).toHaveLength(2);
        });

        // Finding 3: the answer puts the post fully on screen while the scroll
        // to its old place is still running; that scroll must stop there, or
        // it carries the post off screen.
        it('an answer that puts the post fully on screen stops that scroll where it is', async () => {
          await loaded(null, LIST);
          await press('Newest');
          layout(900);
          await post(mine());
          expect(stops).toHaveLength(0);
          layout(100);
          answer(lists[1], 200, NEW_ORDER);
          await flush();
          expect(order()[0]).toBe('9');
          expect(stops).toEqual([{ left: 0, top: 0, behavior: 'instant' }]);
          expect(scrollsOf('9')).toHaveLength(1);
        });

        it('a post made just before a switch, moved off screen by its answer, is scrolled to again', async () => {
          await loaded(null, LIST);
          layout(900);
          await post(mine());
          expect(order()).toEqual(['4', '5', '9', '6', '7']);
          await press('Newest');
          answer(lists[1], 200, [mine(), ...NEW_ORDER]);
          await flush();
          expect(order()[0]).toBe('9');
          expect(stops).toHaveLength(1);
          expect(scrollsOf('9')).toHaveLength(2);
          expect(scrollsOf('9')[1].arg).toEqual({ behavior: 'smooth', block: 'nearest' });
        });

        it('a post made just before a switch, put fully on screen by its answer, stops that scroll', async () => {
          await loaded(null, LIST);
          layout(900);
          await post(mine());
          await press('Newest');
          layout(100);
          answer(lists[1], 200, [mine(), ...NEW_ORDER]);
          await flush();
          expect(stops).toHaveLength(1);
          expect(scrollsOf('9')).toHaveLength(1);
        });

        it('once the visitor takes over with the wheel, the answer does not pull the page back', async () => {
          start();
          answer(me[0], 200, { email: null });
          await flush();
          layout(900);
          await post(mine());
          doc.dispatchEvent(new (win().Event)('wheel'));
          answer(lists[0], 200, LIST);
          await flush();
          expect(scrollsOf('9')).toHaveLength(1);
        });

        it('once that scroll has ended off screen, the answer does not pull the page back', async () => {
          start();
          answer(me[0], 200, { email: null });
          await flush();
          layout(900);
          await post(mine());
          doc.dispatchEvent(new (win().Event)('scrollend'));
          answer(lists[0], 200, LIST);
          await flush();
          expect(scrollsOf('9')).toHaveLength(1);
        });
      });

      it('a post that stays fully on screen is not scrolled again', async () => {
        start();
        answer(me[0], 200, { email: null });
        await flush();
        layout();
        await post(mine());
        answer(lists[0], 200, []);
        await flush();
        expect(scrollsOf('9')).toHaveLength(1);
      });

      it('a post the visitor scrolled away from before the answer does not pull the page back', async () => {
        start();
        answer(me[0], 200, { email: null });
        await flush();
        layout();
        await post(mine());
        // The scroll to the post ends, then the visitor scrolls away.
        doc.dispatchEvent(new (win().Event)('scrollend'));
        layout(-2000);
        answer(lists[0], 200, LIST);
        await flush();
        expect(scrollsOf('9')).toHaveLength(1);
        expect(stops).toHaveLength(0);
      });
    });

    it('a failed post shows no live message and scrolls nothing; the next success sets it again', async () => {
      await loaded(null, LIST);
      await post({}, 500);
      expect($('form-announce').textContent).toBe('');
      expect(scrolls).toHaveLength(0);
      await post(mine());
      expect($('form-announce').textContent).toBe('Idea posted.');
      type('title', 'Again');
      type('description', 'd');
      $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
      await flush();
      expect($('form-announce').textContent).toBe('');
      answer(posts[2], 500, {});
      await flush();
      expect($('form-announce').textContent).toBe('');
    });
  });

  it('the sign-in refresh after a switch to Newest keeps the newest-first order', async () => {
    await loaded();
    await press('Newest');
    answer(lists[1], 200, BY_NEW);
    await flush();
    $('sign-in-button').click();
    $('account-email-input').value = 'me@example.com';
    $('account-password').value = 'longenough1';
    $('account-form').dispatchEvent(new (win().Event)('submit', { cancelable: true }));
    await flush();
    expect(listUrls()[2]).toBe('/api/ideas?sort=votes');
    expect(visible('ideas-loading')).toBe(false);
    answer(lists[2], 200, [idea(1, 'One', { votes: 9, voted: true }), idea(2, 'Two', { votes: 5 })]);
    await flush();
    expect(order()).toEqual(['3', '2', '1']);
    expect(pressedOf(1)).toBe('true');
    expect($('ideas-count').textContent).toBe('3 ideas');
    expect(pressedOptions()).toEqual(['Newest']);
  });

  // Finding 1: a switch's answer reorders cards without dropping keyboard
  // focus from a control on a card it keeps, and never pulls focus to a card
  // when the visitor is focused elsewhere.
  describe('keyboard focus across a delayed switch', () => {
    const focusOn = (element) => {
      element.focus();
      expect(doc.activeElement).toBe(element);
    };

    it.each([
      ['a card that moves from first to last', 1],
      ['a card that moves from last to first', 3],
      ['a card that keeps its middle place', 2],
    ])('the vote button on %s keeps focus', async (_n, id) => {
      await loaded();
      await press('Newest');
      const button = voteButton(id);
      focusOn(button);
      answer(lists[1], 200, BY_NEW);
      await flush();
      expect(order()).toEqual(['3', '2', '1']);
      expect(voteButton(id)).toBe(button);
      expect(doc.activeElement).toBe(button);
    });

    it('focus stays on the same vote button when switching back the other way', async () => {
      await loaded();
      await press('Newest');
      answer(lists[1], 200, BY_NEW);
      await flush();
      await press('Most votes');
      const button = voteButton(3);
      focusOn(button);
      answer(lists[2], 200, BY_VOTES);
      await flush();
      expect(order()).toEqual(['1', '2', '3']);
      expect(doc.activeElement).toBe(button);
    });

    it('the vote button on an idea posted during the switch keeps focus', async () => {
      await loaded();
      await press('Newest');
      type('title', 'Mine');
      type('description', 'd');
      $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
      await flush();
      answer(posts[0], 201, idea(5, 'Mine', { created_at: '2020-04-19T12:00:00.000Z' }));
      await flush();
      const button = voteButton(5);
      focusOn(button);
      answer(lists[1], 200, BY_NEW);
      await flush();
      expect($('ideas-list').querySelectorAll('li[data-id="5"]')).toHaveLength(1);
      expect(doc.activeElement).toBe(button);
    });

    it.each([
      ['the title field', () => $('title')],
      ['the Newest option', () => option('Newest')],
    ])('focus on %s stays there when the answer arrives', async (_n, target) => {
      await loaded();
      await press('Newest');
      focusOn(voteButton(1));
      // The visitor moves on before the answer arrives.
      focusOn(target());
      answer(lists[1], 200, BY_NEW);
      await flush();
      expect(order()).toEqual(['3', '2', '1']);
      expect(doc.activeElement).toBe(target());
    });

    it('focus on a card the answer no longer lists is not moved to another card', async () => {
      await loaded();
      await press('Newest');
      focusOn(voteButton(2));
      answer(lists[1], 200, [BY_NEW[0], BY_NEW[2]]);
      await flush();
      expect(order()).toEqual(['3', '1']);
      expect($('ideas-list').contains(doc.activeElement)).toBe(false);
    });
  });

  // The control focused when a switch answer arrives stays on screen if it
  // was on screen: each card is drawn `spacing` px below the one before it,
  // starting at `base` px from the top of a 768px tall viewport.
  describe('a focused control stays visible across a delayed switch', () => {
    const HEIGHT = 50;
    const place = (button, base, spacing = 400) => {
      button.getBoundingClientRect = () => {
        const li = button.closest('li');
        const index = li?.parentNode ? [...li.parentNode.children].indexOf(li) : 0;
        const top = base + index * spacing;
        return { top, bottom: top + HEIGHT, left: 0, right: 100, width: 100, height: HEIGHT, x: 0, y: top };
      };
      button.scrollIntoView = vi.fn();
      return button;
    };
    const switchWith = async (id, base, spacing) => {
      await loaded();
      win().innerHeight = 768;
      await press('Newest');
      const button = place(voteButton(id), base, spacing);
      button.focus();
      expect(doc.activeElement).toBe(button);
      answer(lists[1], 200, BY_NEW);
      await flush();
      expect(order()).toEqual(['3', '2', '1']);
      expect(doc.activeElement).toBe(button);
      return button;
    };

    it('a visible vote button moved below the screen is scrolled back into view', async () => {
      const button = await switchWith(1, 100);
      expect(button.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    });

    it('a visible vote button moved above the screen is scrolled back into view', async () => {
      const button = await switchWith(3, -700);
      expect(button.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    });

    it('a vote button partly visible before and moved off screen is scrolled back into view', async () => {
      const button = await switchWith(1, 740);
      expect(button.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    });

    it('a vote button still fully on screen after the move does not scroll the page', async () => {
      const button = await switchWith(1, 100, 200);
      expect(button.scrollIntoView).not.toHaveBeenCalled();
    });

    it('a vote button that keeps its place does not scroll the page', async () => {
      const button = await switchWith(2, 100);
      expect(button.scrollIntoView).not.toHaveBeenCalled();
    });

    it('a vote button that was already off screen does not pull the page to it', async () => {
      const button = await switchWith(3, 100);
      expect(button.scrollIntoView).not.toHaveBeenCalled();
    });

    it('a vote button the visitor left before the answer is neither focused nor scrolled to', async () => {
      await loaded();
      win().innerHeight = 768;
      await press('Newest');
      const button = place(voteButton(1), 100);
      button.focus();
      $('title').focus();
      answer(lists[1], 200, BY_NEW);
      await flush();
      expect(order()).toEqual(['3', '2', '1']);
      expect(doc.activeElement).toBe($('title'));
      expect(button.scrollIntoView).not.toHaveBeenCalled();
    });
  });
});

describe('account bar', () => {
  const win = () => doc.defaultView;
  const click = (id) => $(id).dispatchEvent(new (win().MouseEvent)('click', { bubbles: true, cancelable: true }));
  const submitAccount = async () => {
    $('account-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const typeAccount = (email, password) => {
    $('account-email-input').value = email;
    $('account-password').value = password;
  };
  let bar;
  async function start(routes = {}) {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    fetchMock = vi.fn((url) => {
      const handler = routes[url];
      if (handler) return handler();
      if (url === '/api/me') return reply(200, { email: null })();
      return reply(500, {})();
    });
    initIdeaForm(doc, fetchMock);
    bar = initAccountBar(doc, fetchMock);
    await bar.ready;
  }
  const visible = (id) => !$(id).hidden;

  it('shows the signed-out buttons when /api/me has no email', async () => {
    await start();
    expect(fetchMock).toHaveBeenCalledWith('/api/me');
    expect(visible('account-signed-out')).toBe(true);
    expect(visible('account-signed-in')).toBe(false);
    expect(visible('account-form')).toBe(false);
  });

  it('shows the email and Sign out when /api/me has an email, as text', async () => {
    await start({ '/api/me': reply(200, { email: '<b>x</b>@a.co' }) });
    expect(visible('account-signed-in')).toBe(true);
    expect(visible('account-signed-out')).toBe(false);
    expect($('account-email').textContent).toBe('<b>x</b>@a.co');
    expect($('account-email').children).toHaveLength(0);
    expect($('sign-out-button').textContent).toBe('Sign out');
  });

  it('falls back to signed out when /api/me fails', async () => {
    await start({ '/api/me': () => Promise.reject(new Error('down')) });
    expect(visible('account-signed-out')).toBe(true);
  });

  it('opens the sign-in form with labeled fields, autocomplete and the no-reset note', async () => {
    await start();
    click('sign-in-button');
    expect(visible('account-form')).toBe(true);
    expect(doc.querySelector('label[for=account-email-input]').textContent).toBe('Email');
    expect(doc.querySelector('label[for=account-password]').textContent).toBe('Password');
    expect($('account-email-input').getAttribute('autocomplete')).toBe('email');
    expect($('account-password').getAttribute('autocomplete')).toBe('current-password');
    expect($('account-submit').textContent).toBe('Sign in');
    expect(doc.activeElement).toBe($('account-email-input'));
    expect(visible('account-privacy')).toBe(false);
    expect(visible('account-hint')).toBe(true);
    expect($('account-hint').textContent).toBe("Forgot your password? There's no reset yet. Create a new account instead.");
  });

  it('opens Create account with new-password and no reset note', async () => {
    await start();
    click('create-account-button');
    expect($('account-password').getAttribute('autocomplete')).toBe('new-password');
    expect($('account-submit').textContent).toBe('Create account');
    expect(visible('account-hint')).toBe(false);
    expect(visible('account-privacy')).toBe(true);
    const link = $('account-privacy').querySelector('a');
    expect(link.textContent).toBe('See what we collect and why');
    expect(link.getAttribute('href')).toBe('/privacy');
    expect($('account-submit').compareDocumentPosition(link) & 4).toBeTruthy();
  });

  it('opens every privacy link on the Ideas page in a new tab, so the drafts stay', async () => {
    await start();
    type('title', 'Draft title');
    type('description', 'Draft description');
    click('create-account-button');
    $('account-email-input').value = 'draft@example.com';
    const links = [...doc.querySelectorAll('a[href="/privacy"]')];
    // The sign-up line and the footer link: both leave the page with the drafts unless they open elsewhere.
    expect(links).toHaveLength(2);
    expect(links.includes($('account-privacy').querySelector('a'))).toBe(true);
    expect(links.includes(doc.querySelector('footer a'))).toBe(true);
    for (const link of links) {
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener');
      const note = doc.getElementById(link.getAttribute('aria-describedby'));
      expect(note.textContent).toBe('Opens in a new tab');
    }
    expect($('account-privacy').querySelector('a').textContent).toBe('See what we collect and why');
    expect(doc.querySelector('footer a').textContent).toBe('Privacy');
    // Nothing on the page intercepts the links or resets the drafts or the open form.
    expect($('title').value).toBe('Draft title');
    expect($('description').value).toBe('Draft description');
    expect($('account-email-input').value).toBe('draft@example.com');
    expect(visible('account-form')).toBe(true);
    expect(visible('account-privacy')).toBe(true);
  });

  it('has a footer Changelog link that opens in a new tab, next to an unchanged Privacy link', async () => {
    await start();
    const links = [...doc.querySelectorAll('footer a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/privacy', '/changelog']);
    expect(links[1].textContent).toBe('Changelog');
    expect(links[1].getAttribute('target')).toBe('_blank');
    expect(links[1].getAttribute('rel')).toBe('noopener');
    expect(links[1].getAttribute('aria-describedby')).toBe('new-tab-note');
    expect(links[0].textContent).toBe('Privacy');
    expect(links[0].getAttribute('target')).toBe('_blank');
    expect($('new-tab-note').textContent).toBe('Opens in a new tab');
  });

  it('has a footer Privacy link and no email or password in the idea form', async () => {
    await start();
    expect(doc.querySelector('footer a[href="/privacy"]').textContent).toBe('Privacy');
    expect($('idea-form').querySelector('input[type=email], input[type=password]')).toBeNull();
  });

  it('shows client-side errors from the shared validation and sends nothing', async () => {
    await start();
    click('sign-in-button');
    typeAccount('nope', 'short');
    await submitAccount();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/signin', expect.anything());
    expect($('account-email-error').textContent).toBe('Enter an email like name@example.com.');
    expect($('account-password-error').textContent).toBe('Use at least 8 characters.');
    expect($('account-email-input').getAttribute('aria-invalid')).toBe('true');
    expect($('account-email-input').getAttribute('aria-describedby')).toBe('account-email-error');
    expect($('account-email-input').value).toBe('nope');
  });

  it('creates an account, switches the bar, and signs out again without reload', async () => {
    await start({
      '/api/signup': reply(201, { email: 'a@b.co' }),
      '/api/signout': () => Promise.resolve({ status: 204, json: () => Promise.reject(new Error('empty')) }),
    });
    click('create-account-button');
    typeAccount('A@b.co', 'longenough1');
    await submitAccount();
    const [, init] = fetchMock.mock.calls.find(([u]) => u === '/api/signup');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ email: 'A@b.co', password: 'longenough1' });
    expect(visible('account-signed-in')).toBe(true);
    expect(visible('account-signed-out')).toBe(false);
    expect(visible('account-form')).toBe(false);
    expect($('account-email').textContent).toBe('a@b.co');
    expect($('account-password').value).toBe('');
    click('sign-out-button');
    await flush();
    expect(fetchMock).toHaveBeenCalledWith('/api/signout', expect.objectContaining({ method: 'POST' }));
    expect(visible('account-signed-out')).toBe(true);
    expect(visible('account-signed-in')).toBe(false);
  });

  it('tells listeners once per real change and keeps isSignedIn in step', async () => {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    fetchMock = vi.fn((url) => {
      if (url === '/api/me') return reply(200, { email: null })();
      if (url === '/api/signup') return reply(201, { email: 'a@b.co' })();
      if (url === '/api/signin') return reply(200, { email: 'a@b.co' })();
      if (url === '/api/signout') return Promise.resolve({ status: 204 });
      return reply(500, {})();
    });
    bar = initAccountBar(doc, fetchMock);
    const calls = [];
    const seen = [];
    bar.onUserChange(() => { throw new Error('boom'); });
    bar.onUserChange((signedIn, gen) => { calls.push([signedIn, gen]); seen.push([bar.isSignedIn(), isSignedIn(doc)]); });
    expect(bar.isSignedIn()).toBe(false);
    await bar.ready;
    expect(calls.map((c) => c[0])).toEqual([false]);
    click('create-account-button');
    typeAccount('a@b.co', 'longenough1');
    await submitAccount();
    expect(calls.map((c) => c[0])).toEqual([false, true]);
    expect(bar.isSignedIn()).toBe(true);
    click('sign-out-button');
    await flush();
    expect(calls.map((c) => c[0])).toEqual([false, true, false]);
    click('sign-in-button');
    typeAccount('a@b.co', 'longenough1');
    await submitAccount();
    expect(calls.map((c) => c[0])).toEqual([false, true, false, true]);
    expect(seen).toEqual([[false, false], [true, true], [false, false], [true, true]]);
    const gens = calls.map((c) => c[1]);
    expect(gens).toEqual([...gens].sort((a, b) => a - b));
    expect(new Set(gens).size).toBe(4);
    expect(visible('account-signed-in')).toBe(true);
    expect(fetchMock.mock.calls.filter(([u]) => u === '/api/me')).toHaveLength(1);
    expect(onUserChange(doc, () => {})).toBeTypeOf('function');
  });

  it('keeps the bar signed in and says so when sign-out fails', async () => {
    await start({ '/api/me': reply(200, { email: 'a@b.co' }), '/api/signout': reply(500, {}) });
    click('sign-out-button');
    await flush();
    expect(visible('account-signed-in')).toBe(true);
    expect($('account-bar-status').textContent).not.toBe('');
  });

  it.each([
    ['400', 400, { errors: { email: 'Enter an email like name@example.com.', password: 'Use at least 8 characters.' } }, 'account-email-error', 'Enter an email like name@example.com.'],
    ['409', 409, { errors: { email: 'An account with this email already exists. Sign in instead.' } }, 'account-email-error', 'An account with this email already exists. Sign in instead.'],
    ['401', 401, { error: 'Wrong email or password.' }, 'account-form-status', 'Wrong email or password.'],
    ['429', 429, { error: 'Too many attempts. Please wait a few minutes and try again.' }, 'account-form-status', 'Too many attempts. Please wait a few minutes and try again.'],
  ])('shows the %s message inline and keeps the typed email', async (_n, status, body, id, text) => {
    await start({ '/api/signin': reply(status, body) });
    click('sign-in-button');
    typeAccount('me@example.com', 'longenough1');
    await submitAccount();
    expect($(id).textContent).toBe(text);
    expect($(id).hidden).toBe(false);
    expect($('account-email-input').value).toBe('me@example.com');
    expect(visible('account-form')).toBe(true);
    expect(visible('account-signed-in')).toBe(false);
    expect($('account-submit').disabled).toBe(false);
  });

  it('shows a generic message when the request fails outright', async () => {
    await start({ '/api/signin': () => Promise.reject(new Error('offline')) });
    click('sign-in-button');
    typeAccount('me@example.com', 'longenough1');
    await submitAccount();
    expect($('account-form-status').textContent).not.toBe('');
    expect($('account-email-input').value).toBe('me@example.com');
  });

  it('uses role=alert for form-level errors', async () => {
    await start();
    expect($('account-form-status').getAttribute('role')).toBe('alert');
    expect($('account-bar-status').getAttribute('role')).toBe('alert');
  });

  it('leaves the idea draft untouched when opening, submitting and canceling', async () => {
    await start({ '/api/signin': reply(401, { error: 'Wrong email or password.' }) });
    type('title', 'My title');
    type('description', 'My description');
    const check = () => {
      expect($('title').value).toBe('My title');
      expect($('description').value).toBe('My description');
      expect($('title-count').textContent).toBe(`8 / ${TITLE_MAX}`);
    };
    click('sign-in-button');
    check();
    typeAccount('me@example.com', 'longenough1');
    await submitAccount();
    check();
    click('create-account-button');
    check();
    click('account-cancel');
    check();
    expect(visible('account-form')).toBe(false);
    expect(doc.querySelector('#idea-form input[type=email], #idea-form input[type=password]')).toBeNull();
  });

  it('cancel closes the form and returns focus to the button', async () => {
    await start();
    click('sign-in-button');
    typeAccount('me@example.com', 'x');
    click('account-cancel');
    expect(visible('account-form')).toBe(false);
    expect(doc.activeElement).toBe($('sign-in-button'));
  });

  it('openSignInForm opens the sign-in form with a message', async () => {
    await start();
    openSignInForm(doc, 'Please sign in.');
    expect(visible('account-form')).toBe(true);
    expect($('account-message').textContent).toBe('Please sign in.');
    expect($('account-submit').textContent).toBe('Sign in');
  });

  describe('pending requests never overwrite a newer form state', () => {
    // Each call to the named route returns a promise the test resolves itself.
    function deferredRoute(routes, url) {
      const pending = [];
      routes[url] = () => new Promise((resolve) => pending.push(resolve));
      return (status, body) => pending.shift()({ status, json: () => Promise.resolve(body) });
    }

    it('a sign-in 401 arriving after switching to Create account leaves the new form alone', async () => {
      const routes = {};
      const answer = deferredRoute(routes, '/api/signin');
      await start(routes);
      click('sign-in-button');
      typeAccount('first@example.com', 'original-password');
      await submitAccount();
      click('create-account-button');
      typeAccount('new@example.com', 'new-password');
      answer(401, { error: 'Wrong email or password.' });
      await flush();
      expect($('account-form-title').textContent).toBe('Create account');
      expect($('account-submit').textContent).toBe('Create account');
      expect($('account-submit').disabled).toBe(false);
      expect($('account-password').getAttribute('autocomplete')).toBe('new-password');
      expect($('account-email-input').value).toBe('new@example.com');
      expect($('account-password').value).toBe('new-password');
      expect(visible('account-form-status')).toBe(false);
      expect(doc.activeElement).not.toBe($('account-password'));
    });

    it('a sign-up 409 arriving after cancel and reopening Sign in shows nothing stale', async () => {
      const routes = {};
      const answer = deferredRoute(routes, '/api/signup');
      await start(routes);
      click('create-account-button');
      typeAccount('taken@example.com', 'longenough1');
      await submitAccount();
      click('account-cancel');
      click('sign-in-button');
      typeAccount('other@example.com', 'another-pass');
      answer(409, { errors: { email: 'An account with this email already exists. Sign in instead.' } });
      await flush();
      expect($('account-submit').textContent).toBe('Sign in');
      expect($('account-email-input').value).toBe('other@example.com');
      expect($('account-password').value).toBe('another-pass');
      expect(visible('account-email-error')).toBe(false);
      expect($('account-email-input').hasAttribute('aria-invalid')).toBe(false);
    });

    it('a 429 arriving after the form was canceled keeps it closed and quiet', async () => {
      const routes = {};
      const answer = deferredRoute(routes, '/api/signin');
      await start(routes);
      click('sign-in-button');
      typeAccount('me@example.com', 'longenough1');
      await submitAccount();
      click('account-cancel');
      answer(429, { error: 'Too many attempts. Please wait a few minutes and try again.' });
      await flush();
      expect(visible('account-form')).toBe(false);
      expect(visible('account-form-status')).toBe(false);
      click('sign-in-button');
      expect(visible('account-form-status')).toBe(false);
      expect($('account-submit').textContent).toBe('Sign in');
    });

    it('keeps a second submit from starting while the first is pending, even in the other mode', async () => {
      const routes = {};
      deferredRoute(routes, '/api/signin');
      deferredRoute(routes, '/api/signup');
      await start(routes);
      click('sign-in-button');
      typeAccount('me@example.com', 'longenough1');
      await submitAccount();
      click('create-account-button');
      expect($('account-submit').disabled).toBe(true);
      typeAccount('new@example.com', 'longenough1');
      await submitAccount();
      expect(fetchMock.mock.calls.filter(([u]) => u === '/api/signup')).toHaveLength(0);
      expect($('account-submit').textContent).toBe('Create account');
    });

    it('a sign-in success arriving after switching mode still shows the signed-in bar', async () => {
      const routes = {};
      const answer = deferredRoute(routes, '/api/signin');
      await start(routes);
      click('sign-in-button');
      typeAccount('me@example.com', 'longenough1');
      await submitAccount();
      click('create-account-button');
      answer(200, { email: 'me@example.com' });
      await flush();
      expect(visible('account-signed-in')).toBe(true);
      expect(visible('account-form')).toBe(false);
      expect($('account-email').textContent).toBe('me@example.com');
    });

    it('a slow /api/me answer does not undo a sign-in that finished first', async () => {
      const routes = { '/api/signin': reply(200, { email: 'me@example.com' }) };
      const answerMe = deferredRoute(routes, '/api/me');
      const dom = new JSDOM(html);
      doc = dom.window.document;
      fetchMock = vi.fn((url) => (routes[url] ?? reply(500, {}))());
      bar = initAccountBar(doc, fetchMock);
      click('sign-in-button');
      typeAccount('me@example.com', 'longenough1');
      await submitAccount();
      expect(visible('account-signed-in')).toBe(true);
      answerMe(200, { email: null });
      await bar.ready;
      expect(visible('account-signed-in')).toBe(true);
      expect($('account-email').textContent).toBe('me@example.com');
    });

    it('a current 401 still shows its message, clears the password and keeps the email', async () => {
      const routes = {};
      const answer = deferredRoute(routes, '/api/signin');
      await start(routes);
      click('sign-in-button');
      typeAccount('me@example.com', 'longenough1');
      await submitAccount();
      expect($('account-submit').textContent).toBe('Signing in…');
      answer(401, { error: 'Wrong email or password.' });
      await flush();
      expect($('account-form-status').textContent).toBe('Wrong email or password.');
      expect($('account-email-input').value).toBe('me@example.com');
      expect($('account-password').value).toBe('');
      expect($('account-submit').textContent).toBe('Sign in');
      expect($('account-submit').disabled).toBe(false);
    });
  });

  it('works end to end against the real routes', async () => {
    const app = createApp({ db: openDatabase(':memory:') });
    const agent = request.agent(app);
    const res = await agent.post('/api/signup').set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1').send({ email: 'z@example.com', password: 'longenough1' });
    expect(res.status).toBe(201);
    expect((await agent.get('/api/me')).body).toEqual({ email: 'z@example.com', admin: false });
  });
});

describe('admin link in the account bar', () => {
  const win = () => doc.defaultView;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const link = () => $('admin-link');
  const shown = () => !link().hidden;
  const idea = { id: 1, title: 'One', description: 'd', created_at: '2020-04-15T12:00:00.000Z', votes: 0, voted: false };
  let held;
  let signInBody;

  // Every /api/me answer waits for the test (held.me[i]); sign-in answers with signInBody.
  async function start({ me, wait = true, vote } = {}) {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    held = { me: [] };
    signInBody = { email: 'a@b.co', admin: true };
    fetchMock = vi.fn((url) => {
      if (url === '/api/me') {
        if (me) return reply(200, me)();
        return new Promise((resolve) => held.me.push(resolve));
      }
      if (url === '/api/signin') return reply(200, signInBody)();
      if (url === '/api/signup') return reply(201, signInBody)();
      if (url === '/api/signout') return reply(204, {})();
      if (url === '/api/ideas?sort=votes') return reply(200, [idea])();
      if (/\/vote$/.test(url)) return vote();
      return reply(500, {})();
    });
    initIdeaForm(doc, fetchMock);
    initIdeaList(doc, fetchMock);
    const bar = initAccountBar(doc, fetchMock);
    if (wait) {
      await bar.ready;
      await flush();
    }
    return bar;
  }
  async function signIn(mode = 'sign-in-button') {
    $(mode).click();
    $('account-email-input').value = 'a@b.co';
    $('account-password').value = 'longenough1';
    $('account-form').dispatchEvent(new (win().Event)('submit', { cancelable: true }));
    await flush();
  }

  it('is a plain same-tab link to /admin, hidden by the hidden attribute until the bar says admin', async () => {
    await start({ me: { email: null } });
    expect(link().tagName).toBe('A');
    expect(link().getAttribute('href')).toBe('/admin');
    expect(link().textContent).toBe('Admin');
    expect(link().hasAttribute('target')).toBe(false);
    expect($('account-signed-in').contains(link())).toBe(true);
    expect(link().hasAttribute('hidden')).toBe(true);
  });

  it('is hidden while the first /api/me answer is pending', async () => {
    await start({ wait: false });
    expect(shown()).toBe(false);
  });

  it('is hidden when signed out', async () => {
    await start({ me: { email: null, admin: true } });
    expect(shown()).toBe(false);
  });

  it('is hidden for a signed-in account that is not admin', async () => {
    await start({ me: { email: 'a@b.co', admin: false } });
    expect($('account-signed-in').hidden).toBe(false);
    expect(shown()).toBe(false);
  });

  it.each([['missing', undefined], ['a string', 'true'], ['a number', 1], ['null', null]])('counts %s admin as not admin', async (_, admin) => {
    await start({ me: { email: 'a@b.co', admin } });
    expect(shown()).toBe(false);
    signInBody = { email: 'c@d.co', admin };
    await start({ me: { email: null } });
    signInBody = { email: 'c@d.co', admin };
    await signIn();
    expect($('account-signed-in').hidden).toBe(false);
    expect(shown()).toBe(false);
  });

  it('is shown for the admin on page load, next to Sign out', async () => {
    await start({ me: { email: 'a@b.co', admin: true } });
    expect(shown()).toBe(true);
    expect(link().nextElementSibling).toBe($('sign-out-button'));
    expect(fetchMock.mock.calls.filter(([u]) => u === '/api/me')).toHaveLength(1);
  });

  it.each([['sign-in-button'], ['create-account-button']])('is shown right after the admin signs in or up (%s)', async (mode) => {
    await start({ me: { email: null } });
    await signIn(mode);
    expect(shown()).toBe(true);
    expect(fetchMock.mock.calls.filter(([u]) => u === '/api/me')).toHaveLength(1);
  });

  it('is hidden again after sign-out, and for a non-admin who signs in next', async () => {
    await start({ me: { email: 'a@b.co', admin: true } });
    $('sign-out-button').click();
    await flush();
    expect($('account-signed-out').hidden).toBe(false);
    expect(shown()).toBe(false);
    signInBody = { email: 'n@b.co', admin: false };
    await signIn();
    expect($('account-signed-in').hidden).toBe(false);
    expect(shown()).toBe(false);
  });

  it('is hidden at once when a 401 ends the session', async () => {
    await start({ me: { email: 'a@b.co', admin: true }, vote: reply(401, { error: 'Sign in to vote.' }) });
    expect(shown()).toBe(true);
    doc.querySelector('button.vote-button').click();
    await flush();
    expect($('account-signed-out').hidden).toBe(false);
    expect(shown()).toBe(false);
  });

  it('a late /api/me answer from before a sign-out never shows it', async () => {
    await start({ wait: false });
    // Signed out by the visitor before the first answer: no link, then the late answer arrives.
    $('sign-out-button').hidden = false;
    $('sign-out-button').click();
    await flush();
    held.me[0]({ status: 200, json: () => Promise.resolve({ email: 'a@b.co', admin: true }) });
    await flush();
    expect($('account-signed-out').hidden).toBe(false);
    expect(shown()).toBe(false);
  });

  it('a late /api/me answer from before a sign-in does not replace the newer state', async () => {
    await start({ wait: false });
    signInBody = { email: 'n@b.co', admin: false };
    await signIn();
    held.me[0]({ status: 200, json: () => Promise.resolve({ email: 'a@b.co', admin: true }) });
    await flush();
    expect($('account-email').textContent).toBe('n@b.co');
    expect(shown()).toBe(false);
  });
});

describe('status badge and note on cards', () => {
  const win = () => doc.defaultView;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const idea = (id, title, extra = {}) => ({ id, title, description: 'd', created_at: '2020-04-15T12:00:00.000Z', votes: 0, voted: false, status: 'under_review', note: '', ...extra });
  const card = (id) => $('ideas-list').querySelector(`li[data-id="${id}"]`);
  const badge = (id) => card(id).querySelector('.status-badge')?.textContent;
  const noteOf = (id) => card(id).querySelector('.status-note');
  const answer = (call, status, body) => call.resolve({ status, json: () => Promise.resolve(body) });
  const listUrls = () => fetchMock.mock.calls.filter(([url, init]) => url.startsWith('/api/ideas') && !init).map(([url]) => url);
  let lists, votes, posts, me;

  function start() {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    lists = [];
    votes = [];
    posts = [];
    me = [];
    const held = (queue, url, init) => new Promise((resolve, reject) => queue.push({ url, init, resolve, reject }));
    fetchMock = vi.fn((url, init) => {
      if (url === '/api/me') return held(me, url, init);
      if (url === '/api/ideas' && init?.method === 'POST') return held(posts, url, init);
      if (url.startsWith('/api/ideas') && !init) return held(lists, url, init);
      if (/\/vote$/.test(url)) return held(votes, url, init);
      return reply(500, {})();
    });
    initIdeaForm(doc, fetchMock);
    initIdeaList(doc, fetchMock);
    initAccountBar(doc, fetchMock);
  }
  async function loaded(items, email = null) {
    start();
    answer(me[0], 200, { email });
    await flush();
    answer(lists[0], 200, items);
    await flush();
    if (email) {
      answer(lists[1], 200, items);
      await flush();
    }
  }
  const press = async (label) => {
    [...$('sort-switch').querySelectorAll('button')].find((b) => b.textContent === label)
      .dispatchEvent(new (win().MouseEvent)('click', { bubbles: true, cancelable: true }));
    await flush();
  };

  it('shows each status label and the note as text, and no note element for an empty note', async () => {
    await loaded([
      idea(1, 'A', { status: 'under_review' }),
      idea(2, 'B', { status: 'planned', note: 'Next quarter' }),
      idea(3, 'C', { status: 'in_progress', note: 'Started' }),
      idea(4, 'D', { status: 'done', note: 'Shipped' }),
      idea(5, 'E', { status: 'done', note: '' }),
    ]);
    expect([1, 2, 3, 4, 5].map(badge)).toEqual(['Under review', 'Planned', 'In progress', 'Done', 'Done']);
    expect([1, 2, 3, 4, 5].map((id) => noteOf(id)?.textContent ?? null)).toEqual([null, 'Next quarter', 'Started', 'Shipped', null]);
    // Done ideas stay in the one list.
    expect($('ideas-list').children).toHaveLength(5);
    expect($('ideas-count').textContent).toBe('5 ideas');
    expect(card(1).querySelectorAll('.status-badge')).toHaveLength(1);
  });

  it('a missing or unknown status shows Under review, and a missing note shows nothing', async () => {
    const a = idea(1, 'A');
    delete a.status;
    delete a.note;
    await loaded([a, idea(2, 'B', { status: 'bogus', note: null })]);
    expect([1, 2].map(badge)).toEqual(['Under review', 'Under review']);
    expect(noteOf(1)).toBeNull();
    expect(noteOf(2)).toBeNull();
  });

  it('HTML in a note shows as text', async () => {
    await loaded([idea(1, 'A', { status: 'planned', note: '<img src=x onerror="alert(1)"><b>hi</b>' })]);
    expect(noteOf(1).textContent).toBe('<img src=x onerror="alert(1)"><b>hi</b>');
    expect(card(1).querySelector('img, b')).toBeNull();
  });

  it('the badge reads as part of the card through its own text', async () => {
    await loaded([idea(1, 'A', { status: 'planned' })]);
    expect(card(1).contains(card(1).querySelector('.status-badge'))).toBe(true);
    expect(card(1).textContent).toContain('Planned');
  });

  it('a sort switch whose answer changes status and note repaints the kept card, and a vote in flight still lands', async () => {
    await loaded([idea(1, 'One', { votes: 2, status: 'planned', note: 'Old' }), idea(2, 'Two', { status: 'under_review' })], 'me@example.com');
    const one = card(1);
    const two = card(2);
    card(1).querySelector('button.vote-button').click();
    await flush();
    await press('Newest');
    answer(lists[2], 200, [
      idea(2, 'Two', { status: 'done', note: 'Shipped <3' }),
      idea(1, 'One', { votes: 2, status: 'in_progress', note: '' }),
    ]);
    await flush();
    expect(card(1)).toBe(one);
    expect(card(2)).toBe(two);
    expect([1, 2].map(badge)).toEqual(['In progress', 'Done']);
    expect(noteOf(1)).toBeNull();
    expect(noteOf(2).textContent).toBe('Shipped <3');
    expect(card(1).querySelectorAll('.status-badge, .status-note')).toHaveLength(1);
    answer(votes[0], 200, { votes: 3, voted: true });
    await flush();
    expect(card(1).querySelector('.votes').textContent).toBe('3 votes');
    expect(card(1).querySelector('.vote-button').getAttribute('aria-pressed')).toBe('true');
    expect(badge(1)).toBe('In progress');
    // A later load puts the note back on the same element.
    await press('Most votes');
    answer(lists[3], 200, [idea(1, 'One', { votes: 3, status: 'done', note: 'Back' }), idea(2, 'Two', { status: 'done', note: '' })]);
    await flush();
    expect(card(1)).toBe(one);
    expect([badge(1), noteOf(1).textContent, noteOf(2)]).toEqual(['Done', 'Back', null]);
  });

  it('the sign-in refresh repaints badge and note in place without adding, removing or reordering cards', async () => {
    start();
    answer(me[0], 200, { email: 'me@example.com' });
    await flush();
    answer(lists[0], 200, [idea(1, 'One', { votes: 5 }), idea(2, 'Two')]);
    await flush();
    const cards = [...$('ideas-list').children];
    answer(lists[1], 200, [idea(2, 'Two', { status: 'done', note: 'Fixed' }), idea(3, 'Three'), idea(1, 'One', { votes: 5, status: 'planned', note: 'Soon' })]);
    await flush();
    expect([...$('ideas-list').children]).toEqual(cards);
    expect([1, 2].map(badge)).toEqual(['Planned', 'Done']);
    expect([noteOf(1).textContent, noteOf(2).textContent]).toEqual(['Soon', 'Fixed']);
    expect(card(3)).toBeNull();
    expect(listUrls()).toEqual(['/api/ideas?sort=votes', '/api/ideas?sort=votes']);
  });

  describe('overlapping list and sign-in refresh answers', () => {
    const older = () => [idea(1, 'One', { status: 'under_review', note: 'Old note' }), idea(2, 'Two', { status: 'planned' })];
    const newer = () => [idea(1, 'One', { status: 'done', note: 'New note' }), idea(2, 'Two', { status: 'in_progress', note: 'Going' })];
    const shows = () => [1, 2].map((id) => [badge(id), noteOf(id)?.textContent ?? null]);
    const NEW = [['Done', 'New note'], ['In progress', 'Going']];

    // Sign-in refresh sent first (it is lists[1]), then a sort switch (lists[2]).
    async function refreshThenSort() {
      start();
      answer(me[0], 200, { email: 'me@example.com' });
      await flush();
      answer(lists[0], 200, older());
      await flush();
      const cards = [card(1), card(2)];
      await press('Newest');
      expect(listUrls()).toEqual(['/api/ideas?sort=votes', '/api/ideas?sort=votes', '/api/ideas?sort=new']);
      return cards;
    }

    // Sort switch sent first (lists[1]), then the sign-in refresh (lists[2]).
    async function sortThenRefresh() {
      start();
      answer(lists[0], 200, older());
      await flush();
      const cards = [card(1), card(2)];
      await press('Newest');
      answer(me[0], 200, { email: 'me@example.com' });
      await flush();
      expect(listUrls()).toEqual(['/api/ideas?sort=votes', '/api/ideas?sort=new', '/api/ideas?sort=votes']);
      return cards;
    }

    it('a late older sign-in refresh does not overwrite the newer sort answer', async () => {
      const cards = await refreshThenSort();
      answer(lists[2], 200, newer());
      await flush();
      expect(shows()).toEqual(NEW);
      answer(lists[1], 200, older());
      await flush();
      expect(shows()).toEqual(NEW);
      expect([card(1), card(2)]).toEqual(cards);
    });

    it('an older sign-in refresh arriving first is replaced by the newer sort answer', async () => {
      await refreshThenSort();
      answer(lists[1], 200, older());
      await flush();
      answer(lists[2], 200, newer());
      await flush();
      expect(shows()).toEqual(NEW);
    });

    it('a late older sort answer does not overwrite the newer sign-in refresh, but still orders the list', async () => {
      const cards = await sortThenRefresh();
      answer(lists[2], 200, newer());
      await flush();
      expect(shows()).toEqual(NEW);
      answer(lists[1], 200, [...older()].reverse());
      await flush();
      expect(shows()).toEqual(NEW);
      expect([...$('ideas-list').children]).toEqual([cards[1], cards[0]]);
    });

    it('an older sort answer arriving first is replaced by the newer sign-in refresh', async () => {
      await sortThenRefresh();
      answer(lists[1], 200, older());
      await flush();
      answer(lists[2], 200, newer());
      await flush();
      expect(shows()).toEqual(NEW);
    });

    it('status follows the newest answer even while a vote is out on the card, and the vote still lands', async () => {
      const cards = await refreshThenSort();
      card(1).querySelector('button.vote-button').click();
      await flush();
      answer(lists[2], 200, newer());
      await flush();
      answer(lists[1], 200, older());
      await flush();
      expect(shows()).toEqual(NEW);
      answer(votes[0], 200, { votes: 1, voted: true });
      await flush();
      expect(card(1)).toBe(cards[0]);
      expect(card(1).querySelector('.votes').textContent).toBe('1 vote');
      expect(card(1).querySelector('.vote-button').getAttribute('aria-pressed')).toBe('true');
      expect(shows()).toEqual(NEW);
    });
  });

  it('a just posted idea shows Under review with no note at once', async () => {
    await loaded([]);
    type('title', 'Mine');
    type('description', 'd');
    $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
    await flush();
    answer(posts[0], 201, idea(9, 'Mine'));
    await flush();
    expect(badge(9)).toBe('Under review');
    expect(noteOf(9)).toBeNull();
    expect(listUrls()).toEqual(['/api/ideas?sort=votes']);
  });
});

describe('status badge styling', () => {
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const tokens = Object.fromEntries([...css.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [hi, lo] = [lum(tokens[a]), lum(tokens[b])].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const rule = (selector) => css.match(new RegExp(`${selector.replace(/[[\]().]/g, '\\$&')}\\s*\\{([^}]*)\\}`))[1];
  const pair = (selector, fallbackBg) => {
    const body = rule(selector);
    const fg = body.match(/(?<![-\w])color:\s*var\(--([\w-]+)\)/)?.[1];
    const bg = body.match(/background:\s*var\(--([\w-]+)\)/)?.[1] ?? fallbackBg;
    return [fg, bg];
  };

  it.each([
    ['.status-badge', 'bg', 'text', 'bg'],
    ['.status-badge[data-status="planned"]', 'bg', 'accent', 'bg'],
    ['.status-badge[data-status="in_progress"]', 'bg', 'accent-text', 'accent'],
    ['.status-badge[data-status="done"]', 'bg', 'bg', 'text'],
  ])('%s keeps 4.5:1 text contrast', (selector, inherited, fgExpected, bgExpected) => {
    const [fg, bg] = pair(selector, inherited);
    const textColor = fg ?? pair('.status-badge', inherited)[0];
    expect([textColor, bg]).toEqual([fgExpected, bgExpected]);
    expect(ratio(textColor, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('the note text keeps 4.5:1 against the card surface and wraps long words', () => {
    expect(rule('.ideas .status-note')).toContain('color: var(--muted)');
    expect(ratio('muted', 'surface')).toBeGreaterThanOrEqual(4.5);
    expect(rule('.ideas li')).toContain('overflow-wrap: anywhere');
  });
});

describe('weather line styling', () => {
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const rule = (selector) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[[\]().]/g, '\\$&')}\\s*\\{([^}]*)\\}`))[1];

  it('keeps the icon on the first text line: the items never wrap apart, only the text wraps', () => {
    const line = rule('.weather');
    expect(line).toContain('display: flex');
    expect(line).toContain('flex-wrap: nowrap');
    expect(line).not.toMatch(/flex-wrap:\s*wrap/);
    expect(line).not.toMatch(/(?:^|;)\s*flex-flow:/);
    expect(rule('.weather-icon')).toContain('flex: none');
    expect(rule('.weather-icon')).toMatch(/width: 1\.25em;.*height: 1\.25em/);
    const text = rule('.weather-text');
    expect(text).toContain('flex: 1 1 auto');
    expect(text).toContain('min-width: 0');
    expect(text).toContain('overflow-wrap: anywhere');
  });

  it('really hides the line while it has no reading and uses the muted color', () => {
    expect(rule('.weather[hidden]')).toContain('display: none');
    expect(rule('.weather')).toContain('color: var(--muted)');
  });
});

describe('page start and the weather line', () => {
  const idea = { id: 1, title: 'First idea', description: 'D', created_at: '2024-01-02 03:04:05', votes: 2, voted: false, status: 'under_review', note: '' };
  const reading = { city: 'Berlin', temperature: 12.4, description: 'light rain', icon: '10d' };
  const json = (status, body) => Promise.resolve({ status, ok: status < 300, json: () => Promise.resolve(body) });
  const flushAll = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  function start(weather) {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    fetchMock = vi.fn((url) => {
      if (String(url).startsWith('/api/ideas')) return json(200, [idea]);
      if (url === '/api/me') return json(200, { email: 'me@example.com' });
      if (url === '/api/weather') return weather();
      return Promise.reject(new Error(`unexpected ${url}`));
    });
    startPage(doc, fetchMock);
    return flushAll();
  }
  const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));

  it('requests /api/weather once, alongside the ideas and the account', async () => {
    await start(() => json(200, reading));
    expect(urls().filter((u) => u === '/api/weather')).toHaveLength(1);
    expect(urls().some((u) => u.startsWith('/api/ideas'))).toBe(true);
    expect(urls()).toContain('/api/me');
  });

  it('shows a good reading under the heading, with its icon and text', async () => {
    await start(() => json(200, reading));
    const line = $('weather');
    expect(line.hidden).toBe(false);
    expect(doc.querySelector('h1').nextElementSibling).toBe(line);
    expect(line.querySelector('svg')).not.toBeNull();
    expect(line.textContent).toBe('Berlin, 12°C, Light rain');
  });

  it.each([
    ['never resolves', () => new Promise(() => {})],
    ['rejects', () => Promise.reject(new Error('down'))],
    ['answers 502', () => json(502, { error: 'x' })],
  ])('still renders the list and account bar when the weather fetch %s, with no weather text', async (_n, weather) => {
    await start(weather);
    expect($('ideas-list').textContent).toContain('First idea');
    expect($('ideas-loading').hidden).toBe(true);
    expect($('ideas-error').hidden).toBe(true);
    expect($('account-signed-in').hidden).toBe(false);
    expect($('account-signed-out').hidden).toBe(true);
    expect($('weather').hidden).toBe(true);
    expect($('weather').textContent).toBe('');
    expect(doc.body.textContent.toLowerCase()).not.toContain('weather');
  });
});

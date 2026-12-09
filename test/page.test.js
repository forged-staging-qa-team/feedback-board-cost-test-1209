import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { postedLabel } from '../public/format.js';
import { TITLE_MAX, DESCRIPTION_MAX } from '../public/validate.js';
import { initIdeaForm, initIdeaList, initAccountBar, openSignInForm } from '../public/app.js';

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
    const ideaForm = d.getElementById('idea-form');
    expect(ideaForm.querySelectorAll('input, textarea')).toHaveLength(2);
    expect(ideaForm.querySelector('input[type=email], input[type=password]')).toBeNull();
    expect(d.getElementById('account-form').closest('#idea-form')).toBeNull();
    const bar = d.getElementById('account-bar');
    expect(d.querySelector('h1').nextElementSibling).toBe(bar);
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
    // No Load more or paging button: the only buttons are the cards' Vote buttons.
    const buttons = [...$('ideas-list').closest('section').querySelectorAll('button')];
    expect(buttons).toHaveLength(3);
    expect(buttons.every((b) => b.classList.contains('vote'))).toBe(true);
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
    expect(visible('account-hint')).toBe(true);
    expect($('account-hint').textContent).toBe("Forgot your password? There's no reset yet. Create a new account instead.");
  });

  it('opens Create account with new-password and no reset note', async () => {
    await start();
    click('create-account-button');
    expect($('account-password').getAttribute('autocomplete')).toBe('new-password');
    expect($('account-submit').textContent).toBe('Create account');
    expect(visible('account-hint')).toBe(false);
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
    expect((await agent.get('/api/me')).body).toEqual({ email: 'z@example.com' });
  });
});

describe('voting on idea cards', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const win = () => doc.defaultView;
  const click = (el) => el.dispatchEvent(new (win().MouseEvent)('click', { bubbles: true, cancelable: true }));
  const cards = () => [...$('ideas-list').querySelectorAll('li')];
  const voteButton = (i) => cards()[i].querySelector('button.vote');
  const totals = () => cards().map((c) => c.querySelector('.votes').textContent);
  const pressed = () => cards().map((c) => c.querySelector('button.vote').getAttribute('aria-pressed'));
  const idea = (id, votes, voted = false) => ({ id, title: `Idea ${id}`, description: 'd', created_at: '2020-04-15T12:00:00.000Z', votes, voted });
  const json = (status, body) => ({ status, json: () => Promise.resolve(body) });
  // Every call is answered by `routes`: a function of (url, init), or a queue of deferred answers.
  async function start({ me = null, ideas, vote }) {
    const dom = new JSDOM(html);
    doc = dom.window.document;
    const state = { me, ideas };
    fetchMock = vi.fn((url, init) => {
      if (url === '/api/me') return Promise.resolve(json(200, { email: state.me }));
      if (url === '/api/ideas' && !init) return Promise.resolve(json(200, state.ideas));
      if (url === '/api/signin') { state.me = 'me@example.com'; return Promise.resolve(json(200, { email: 'me@example.com' })); }
      if (url === '/api/signout') { state.me = null; return Promise.resolve({ status: 204, json: () => Promise.resolve(null) }); }
      if (/^\/api\/ideas\/\d+\/vote$/.test(url)) return vote(url, init, state);
      return Promise.resolve(json(500, {}));
    });
    initIdeaForm(doc, fetchMock);
    const bar = initAccountBar(doc, fetchMock);
    await Promise.all([initIdeaList(doc, fetchMock), bar.ready]);
    return state;
  }
  const voteCalls = () => fetchMock.mock.calls.filter(([u]) => /\/vote$/.test(u));
  const ideasGets = () => fetchMock.mock.calls.filter(([u, init]) => u === '/api/ideas' && !init);

  it('shows every card total with the right label and a Vote button, signed in or out', async () => {
    await start({ ideas: [idea(3, 0), idea(2, 1), idea(1, 7), { id: 0.5, title: 'x', description: 'y', votes: 'many' }] });
    expect(totals()).toEqual(['0 votes', '1 vote', '7 votes', '0 votes']);
    expect(cards().map((c) => c.querySelector('button.vote').textContent)).toEqual(['Vote', 'Vote', 'Vote', 'Vote']);
    expect(pressed()).toEqual(['false', 'false', 'false', 'false']);
    expect(voteButton(0).getAttribute('aria-label')).toBe('Vote for Idea 3');
  });

  it('shows a freshly posted idea with 0 votes and a Vote button', async () => {
    await start({ ideas: [] });
    fetchMock.mockImplementationOnce(() => Promise.resolve(json(201, { id: 5, title: 'New', description: 'd', created_at: '2021-01-01T00:00:00.000Z', votes: 0, voted: false })));
    $('title').value = 'New';
    $('description').value = 'd';
    $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(totals()).toEqual(['0 votes']);
    expect(voteButton(0).textContent).toBe('Vote');
  });

  it('signed out: clicking Vote sends nothing and opens sign-in with the message', async () => {
    await start({ ideas: [idea(1, 2)] });
    const before = fetchMock.mock.calls.length;
    click(voteButton(0));
    await tick();
    expect(fetchMock.mock.calls.length).toBe(before);
    expect($('account-form').hidden).toBe(false);
    expect($('account-form-title').textContent).toBe('Sign in');
    expect($('account-message').textContent).toBe('Sign in to vote.');
    expect(totals()).toEqual(['2 votes']);
  });

  it('signed in: vote and unvote follow the server answer in place, without moving or re-fetching', async () => {
    await start({
      me: 'me@example.com',
      ideas: [idea(2, 5), idea(1, 0)],
      vote: (url, init) => Promise.resolve(init.method === 'POST' ? json(200, { votes: 6, voted: true }) : json(200, { votes: 5, voted: false })),
    });
    const second = cards()[1];
    const first = cards()[0];
    click(voteButton(1));
    await tick();
    expect(voteCalls()).toHaveLength(1);
    expect(voteCalls()[0][0]).toBe('/api/ideas/1/vote');
    expect(voteCalls()[0][1]).toEqual({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(totals()).toEqual(['5 votes', '6 votes']);
    expect(pressed()).toEqual(['false', 'true']);
    expect(voteButton(1).textContent).toBe('Voted');
    click(voteButton(1));
    await tick();
    expect(voteCalls()[1][1].method).toBe('DELETE');
    expect(totals()).toEqual(['5 votes', '5 votes']);
    expect(pressed()).toEqual(['false', 'false']);
    // Same elements, same order, no list reload.
    expect(cards()[0]).toBe(first);
    expect(cards()[1]).toBe(second);
    expect(ideasGets()).toHaveLength(1);
  });

  it('a double click sends one request and the button is disabled meanwhile', async () => {
    let answer;
    await start({ me: 'me@example.com', ideas: [idea(1, 0)], vote: () => new Promise((r) => { answer = r; }) });
    click(voteButton(0));
    click(voteButton(0));
    expect(voteButton(0).disabled).toBe(true);
    expect(voteCalls()).toHaveLength(1);
    answer(json(200, { votes: 1, voted: true }));
    await tick();
    expect(voteButton(0).disabled).toBe(false);
    expect(totals()).toEqual(['1 vote']);
  });

  it.each([[500], [403], [404]])('a %i keeps the count and state, shows an alert and re-enables the button', async (status) => {
    await start({ me: 'me@example.com', ideas: [idea(1, 3, true)], vote: () => Promise.resolve(json(status, {})) });
    click(voteButton(0));
    await tick();
    const alert = cards()[0].querySelector('[role=alert]');
    expect(alert.textContent).toBe("Couldn't save your vote. Please try again.");
    expect(alert.hidden).toBe(false);
    expect(totals()).toEqual(['3 votes']);
    expect(pressed()).toEqual(['true']);
    expect(voteButton(0).disabled).toBe(false);
  });

  it('a network error shows the alert, and the next success clears it', async () => {
    let fail = true;
    await start({
      me: 'me@example.com',
      ideas: [idea(1, 3)],
      vote: () => (fail ? Promise.reject(new Error('down')) : Promise.resolve(json(200, { votes: 4, voted: true }))),
    });
    click(voteButton(0));
    await tick();
    expect(cards()[0].querySelector('[role=alert]').hidden).toBe(false);
    expect(totals()).toEqual(['3 votes']);
    fail = false;
    click(voteButton(0));
    await tick();
    expect(cards()[0].querySelector('[role=alert]').hidden).toBe(true);
    expect(totals()).toEqual(['4 votes']);
  });

  it('a 200 with a malformed body counts as a failure', async () => {
    await start({ me: 'me@example.com', ideas: [idea(1, 3)], vote: () => Promise.resolve(json(200, { votes: 'x' })) });
    click(voteButton(0));
    await tick();
    expect(totals()).toEqual(['3 votes']);
    expect(cards()[0].querySelector('[role=alert]').hidden).toBe(false);
  });

  it('a 401 opens sign-in with the message, leaves the count and shows the signed-out bar', async () => {
    await start({ me: 'me@example.com', ideas: [idea(1, 3)], vote: () => Promise.resolve(json(401, { error: 'Sign in to vote.' })) });
    click(voteButton(0));
    await tick();
    expect($('account-form').hidden).toBe(false);
    expect($('account-message').textContent).toBe('Sign in to vote.');
    expect($('account-signed-out').hidden).toBe(false);
    expect(totals()).toEqual(['3 votes']);
    expect(cards()[0].querySelector('[role=alert]').hidden).toBe(true);
    expect(voteButton(0).disabled).toBe(false);
  });

  it('signing in refreshes counts and pressed states in place, without reordering', async () => {
    const state = await start({ ideas: [idea(2, 4), idea(1, 2)] });
    const before = cards();
    state.ideas = [idea(2, 4), idea(1, 2, true)];
    $('sign-in-button').dispatchEvent(new (win().MouseEvent)('click', { bubbles: true }));
    $('account-email-input').value = 'me@example.com';
    $('account-password').value = 'longenough1';
    $('account-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    expect(ideasGets()).toHaveLength(2);
    expect(pressed()).toEqual(['false', 'true']);
    expect(cards()).toEqual(before);
    expect(cards()[0]).toBe(before[0]);
    // Signing out refreshes again and nothing stays pressed.
    state.ideas = [idea(2, 4), idea(1, 2, false)];
    click($('sign-out-button'));
    await tick();
    await tick();
    expect(ideasGets()).toHaveLength(3);
    expect(pressed()).toEqual(['false', 'false']);
  });

  it('after sign-out nothing is pressed even if the refresh fails', async () => {
    const state = await start({ me: 'me@example.com', ideas: [idea(1, 2, true)] });
    expect(pressed()).toEqual(['true']);
    state.ideas = null;
    fetchMock.mockImplementation((url, init) => {
      if (url === '/api/signout') return Promise.resolve({ status: 204, json: () => Promise.resolve(null) });
      return Promise.reject(new Error('down'));
    });
    click($('sign-out-button'));
    await tick();
    await tick();
    expect(pressed()).toEqual(['false']);
    expect(totals()).toEqual(['2 votes']);
  });

  it('a vote answer that arrives after sign-out does not change the card', async () => {
    let answer;
    await start({ me: 'me@example.com', ideas: [idea(1, 2)], vote: () => new Promise((r) => { answer = r; }) });
    click(voteButton(0));
    click($('sign-out-button'));
    await tick();
    await tick();
    answer(json(200, { votes: 3, voted: true }));
    await tick();
    expect(totals()).toEqual(['2 votes']);
    expect(pressed()).toEqual(['false']);
    expect(voteButton(0).disabled).toBe(false);
  });

  it('an older refresh arriving after a newer one does not overwrite it', async () => {
    const state = await start({ ideas: [idea(1, 0)] });
    const pendingLists = [];
    fetchMock.mockImplementation((url, init) => {
      if (url === '/api/ideas' && !init) return new Promise((r) => pendingLists.push(r));
      if (url === '/api/signin') return Promise.resolve(json(200, { email: 'me@example.com' }));
      if (url === '/api/signout') return Promise.resolve({ status: 204, json: () => Promise.resolve(null) });
      return Promise.resolve(json(500, {}));
    });
    $('sign-in-button').dispatchEvent(new (win().MouseEvent)('click', { bubbles: true }));
    $('account-email-input').value = 'me@example.com';
    $('account-password').value = 'longenough1';
    $('account-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
    await tick();
    click($('sign-out-button'));
    await tick();
    expect(pendingLists).toHaveLength(2);
    pendingLists[1](json(200, [idea(1, 5, false)]));
    await tick();
    pendingLists[0](json(200, [idea(1, 9, true)]));
    await tick();
    expect(totals()).toEqual(['5 votes']);
    expect(pressed()).toEqual(['false']);
    expect(state).toBeTruthy();
  });

  it('a vote cannot start while a sign-in refresh is out, so the refresh cannot undo it', async () => {
    let answerVote;
    await start({ me: 'me@example.com', ideas: [idea(1, 1)], vote: () => new Promise((r) => { answerVote = r; }) });
    const pendingLists = [];
    const voteImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((url, init) => {
      if (url === '/api/ideas' && !init) return new Promise((r) => pendingLists.push(r));
      return voteImpl(url, init);
    });
    // A sign-in change starts a refresh; the button stays off until it answers.
    doc.dispatchEvent(new (win().CustomEvent)('accountchange'));
    click(voteButton(0));
    expect(voteCalls()).toHaveLength(0);
    pendingLists[0](json(200, [idea(1, 1, false)]));
    await tick();
    click(voteButton(0));
    answerVote(json(200, { votes: 2, voted: true }));
    await tick();
    expect(totals()).toEqual(['2 votes']);
    expect(pressed()).toEqual(['true']);
  });

  describe('stale answers never overwrite newer card state', () => {
    const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
    const signIn = () => {
      click($('sign-in-button'));
      $('account-email-input').value = 'me@example.com';
      $('account-password').value = 'longenough1';
      $('account-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
    };
    const postIdea = () => {
      $('title').value = 'New';
      $('description').value = 'd';
      $('idea-form').dispatchEvent(new (win().Event)('submit', { bubbles: true, cancelable: true }));
    };

    // Finding 1: the refresh a 401 triggers must not change the failed card's count.
    it.each([
      ['a higher total', 4, '2 votes'],
      ['a lower total', 0, '2 votes'],
      ['the same total', 2, '2 votes'],
    ])('a 401 keeps the failed card count when the refresh returns %s, while other cards refresh', async (_, refreshed, expected) => {
      const state = await start({ me: 'me@example.com', ideas: [idea(2, 2, true), idea(1, 5)], vote: (url) => Promise.resolve(url === '/api/ideas/2/vote' ? json(401, {}) : json(500, {})) });
      state.ideas = [idea(2, refreshed, false), idea(1, 6, false)];
      click(voteButton(0));
      await tick();
      await tick();
      expect(ideasGets()).toHaveLength(2);
      expect(totals()).toEqual([expected, '6 votes']);
      expect(pressed()).toEqual(['false', 'false']);
      expect($('account-message').textContent).toBe('Sign in to vote.');
    });

    // Finding 2: the first list answer must not replace a posted card whose vote is out or answered.
    it.each([
      ['before the vote answers', false],
      ['after the vote answered', true],
    ])('voting on a posted card while the list loads keeps that card and its vote (list arrives %s)', async (_, answerFirst) => {
      const dom = new JSDOM(html);
      doc = dom.window.document;
      const list = deferred();
      let answerVote;
      fetchMock = vi.fn((url, init) => {
        if (url === '/api/me') return Promise.resolve(json(200, { email: 'me@example.com' }));
        if (url === '/api/ideas' && init?.method === 'POST') return Promise.resolve(json(201, { ...idea(7, 0), created_at: '2021-01-01T00:00:00.000Z' }));
        if (url === '/api/ideas') return list.promise;
        if (/\/vote$/.test(url)) return new Promise((r) => { answerVote = r; });
        return Promise.resolve(json(500, {}));
      });
      initIdeaForm(doc, fetchMock);
      const bar = initAccountBar(doc, fetchMock);
      const loaded = initIdeaList(doc, fetchMock);
      await bar.ready;
      postIdea();
      await tick();
      const card = cards()[0];
      click(voteButton(0));
      if (answerFirst) { answerVote(json(200, { votes: 1, voted: true })); await tick(); }
      list.resolve(json(200, [idea(9, 3), { ...idea(7, 0), created_at: '2021-01-01T00:00:00.000Z' }]));
      await loaded;
      if (!answerFirst) { answerVote(json(200, { votes: 1, voted: true })); await tick(); }
      expect(cards()[1]).toBe(card);
      expect(cards().map((c) => c.dataset.id)).toEqual(['9', '7']);
      expect(totals()).toEqual(['3 votes', '1 vote']);
      expect(pressed()).toEqual(['false', 'true']);
      expect(voteButton(1).disabled).toBe(false);
    });

    // Finding 5: a list snapshot that includes a card posted while it loaded is
    // newer than the post's own answer, so its total and pressed state apply,
    // and the next click follows them.
    it.each([
      ['5 votes, voted by me', 5, true, '5 votes', 'true', 'DELETE'],
      ['3 votes, not by me', 3, false, '3 votes', 'false', 'POST'],
      ['1 vote, voted by me', 1, true, '1 vote', 'true', 'DELETE'],
      ['the same 0 votes', 0, false, '0 votes', 'false', 'POST'],
    ])('the first list applies its newer state to a card posted while it loaded (%s)', async (_, votes, voted, label, isPressed, method) => {
      const dom = new JSDOM(html);
      doc = dom.window.document;
      const list = deferred();
      const posted = { ...idea(7, 0), created_at: '2021-01-01T00:00:00.000Z' };
      fetchMock = vi.fn((url, init) => {
        if (url === '/api/me') return Promise.resolve(json(200, { email: 'me@example.com' }));
        if (url === '/api/ideas' && init?.method === 'POST') return Promise.resolve(json(201, posted));
        if (url === '/api/ideas') return list.promise;
        if (/\/vote$/.test(url)) return Promise.resolve(json(200, init.method === 'DELETE' ? { votes: votes - 1, voted: false } : { votes: votes + 1, voted: true }));
        return Promise.resolve(json(500, {}));
      });
      initIdeaForm(doc, fetchMock);
      const bar = initAccountBar(doc, fetchMock);
      const loaded = initIdeaList(doc, fetchMock);
      await bar.ready;
      postIdea();
      await tick();
      const card = cards()[0];
      list.resolve(json(200, [idea(9, 2, true), { ...posted, votes, voted }]));
      await loaded;
      expect(cards()[1]).toBe(card);
      expect(cards().map((c) => c.dataset.id)).toEqual(['9', '7']);
      expect(totals()).toEqual(['2 votes', label]);
      expect(pressed()).toEqual(['true', isPressed]);
      click(voteButton(1));
      await tick();
      expect(voteCalls().map(([, init]) => init.method)).toEqual([method]);
    });

    // Finding 6: a list snapshot arriving while a vote on a posted card is out
    // must not change that card, so a failed vote leaves its earlier state.
    it.each([
      ['401', 401],
      ['500', 500],
      ['403', 403],
      ['a network error', 0],
    ])('a vote on a posted card that fails with %s keeps its earlier state when the first list arrives meanwhile', async (_, status) => {
      const dom = new JSDOM(html);
      doc = dom.window.document;
      const list = deferred();
      const posted = { ...idea(7, 0), created_at: '2021-01-01T00:00:00.000Z' };
      let answerVote;
      let listCalls = 0;
      fetchMock = vi.fn((url, init) => {
        if (url === '/api/me') return Promise.resolve(json(200, { email: 'me@example.com' }));
        if (url === '/api/signout') return Promise.resolve({ status: 204, json: () => Promise.resolve(null) });
        if (url === '/api/ideas' && init?.method === 'POST') return Promise.resolve(json(201, posted));
        if (url === '/api/ideas') {
          listCalls += 1;
          return listCalls === 1 ? list.promise : Promise.resolve(json(200, [{ ...posted, votes: 5, voted: false }]));
        }
        if (/\/vote$/.test(url)) return new Promise((resolve, reject) => { answerVote = status === 0 ? reject : resolve; });
        return Promise.resolve(json(500, {}));
      });
      initIdeaForm(doc, fetchMock);
      const bar = initAccountBar(doc, fetchMock);
      const loaded = initIdeaList(doc, fetchMock);
      await bar.ready;
      postIdea();
      await tick();
      const card = cards()[0];
      click(voteButton(0));
      list.resolve(json(200, [{ ...posted, votes: 5, voted: true }]));
      await loaded;
      answerVote(status === 0 ? new Error('offline') : json(status, {}));
      await tick();
      await tick();
      expect(cards()[0]).toBe(card);
      expect(totals()).toEqual(['0 votes']);
      expect(pressed()).toEqual(['false']);
      if (status === 401) expect($('account-message').textContent).toBe('Sign in to vote.');
      else expect(card.querySelector('.vote-error').textContent).toBe("Couldn't save your vote. Please try again.");
      expect(voteButton(0).disabled).toBe(false);
    });

    // Finding 6 (try 2): a refresh after an account change, or an older first
    // list, must not replace the state of a card whose vote fails.
    describe('a failed vote keeps the earlier state through list answers (finding 6)', () => {
      const posted = { ...idea(7, 0), created_at: '2021-01-01T00:00:00.000Z' };
      async function setup({ me = null, refreshes }) {
        const dom = new JSDOM(html);
        doc = dom.window.document;
        const first = deferred();
        let answerVote;
        let gets = 0;
        fetchMock = vi.fn((url, init) => {
          if (url === '/api/me') return Promise.resolve(json(200, { email: me }));
          if (url === '/api/signin') return Promise.resolve(json(200, { email: 'me@example.com' }));
          if (url === '/api/ideas' && init?.method === 'POST') return Promise.resolve(json(201, posted));
          if (url === '/api/ideas') {
            gets += 1;
            return gets === 1 ? first.promise : Promise.resolve(refreshes(gets));
          }
          if (/\/vote$/.test(url)) return new Promise((resolve, reject) => { answerVote = (status, body) => (status === 0 ? reject(new Error('offline')) : resolve(json(status, body))); });
          return Promise.resolve(json(500, {}));
        });
        initIdeaForm(doc, fetchMock);
        const bar = initAccountBar(doc, fetchMock);
        const loaded = initIdeaList(doc, fetchMock);
        await bar.ready;
        return { first, loaded, answer: (...a) => answerVote(...a) };
      }
      const alertText = () => cards()[0].querySelector('.vote-error').textContent;

      it.each([['500', 500], ['401', 401], ['403', 403], ['a network error', 0]])(
        'an account change while loading: the refresh and the stale first list cannot change a card whose vote then fails with %s', async (_, status) => {
          const { first, loaded, answer } = await setup({ refreshes: (n) => json(200, n === 2 ? [] : [{ ...posted, votes: 5, voted: false }]) });
          signIn();
          await tick();
          await tick();
          postIdea();
          await tick();
          const card = cards()[0];
          click(voteButton(0));
          first.resolve(json(200, [{ ...posted, votes: 5, voted: true }]));
          await loaded;
          await tick();
          expect(totals()).toEqual(['0 votes']);
          answer(status, {});
          await tick();
          await tick();
          expect(cards()[0]).toBe(card);
          expect(totals()).toEqual(['0 votes']);
          expect(pressed()).toEqual(['false']);
          if (status === 401) expect($('account-message').textContent).toBe('Sign in to vote.');
          else expect(alertText()).toBe("Couldn't save your vote. Please try again.");
        });

      it('an older first list arriving after a vote already failed does not replace the card, and the next click reloads first', async () => {
        const { first, loaded, answer } = await setup({ me: 'me@example.com', refreshes: () => json(200, [{ ...posted, votes: 2, voted: true }]) });
        postIdea();
        await tick();
        click(voteButton(0));
        answer(500, {});
        await tick();
        await tick();
        expect(alertText()).toBe("Couldn't save your vote. Please try again.");
        first.resolve(json(200, [{ ...posted, votes: 5, voted: true }]));
        await loaded;
        expect(totals()).toEqual(['0 votes']);
        expect(pressed()).toEqual(['false']);
        expect(voteButton(0).disabled).toBe(false);
        // The state is unconfirmed, so a click loads it before voting; the vote is already there, so nothing is sent.
        click(voteButton(0));
        await tick();
        await tick();
        expect(totals()).toEqual(['2 votes']);
        expect(pressed()).toEqual(['true']);
        expect(voteCalls()).toHaveLength(1);
      });

      it('a vote that succeeds is not undone by a first list sent before it', async () => {
        const { first, loaded, answer } = await setup({ me: 'me@example.com', refreshes: () => json(200, []) });
        postIdea();
        await tick();
        click(voteButton(0));
        answer(200, { votes: 1, voted: true });
        await tick();
        await tick();
        first.resolve(json(200, [{ ...posted, votes: 0, voted: false }]));
        await loaded;
        expect(totals()).toEqual(['1 vote']);
        expect(pressed()).toEqual(['true']);
      });
    });

    // Finding 7: a first list sent under an earlier account must not show that
    // account's pressed votes to the current account.
    describe('a first list from an earlier account shows no pressed votes (finding 7)', () => {
      async function setup({ recovery }) {
        const dom = new JSDOM(html);
        doc = dom.window.document;
        const first = deferred();
        let gets = 0;
        let me = 'a@example.com';
        fetchMock = vi.fn((url) => {
          if (url === '/api/me') return Promise.resolve(json(200, { email: me }));
          if (url === '/api/signout') { me = null; return Promise.resolve({ status: 204, json: () => Promise.resolve(null) }); }
          if (url === '/api/signin') { me = 'b@example.com'; return Promise.resolve(json(200, { email: me })); }
          if (url === '/api/ideas') {
            gets += 1;
            if (gets === 1) return first.promise;
            return Promise.resolve(recovery(gets));
          }
          return Promise.resolve(json(500, {}));
        });
        initIdeaForm(doc, fetchMock);
        const bar = initAccountBar(doc, fetchMock);
        const loaded = initIdeaList(doc, fetchMock);
        await bar.ready;
        click($('sign-out-button'));
        await tick();
        signIn();
        await tick();
        return { first, loaded };
      }

      it.each([
        ['a failed recovery refresh (5xx)', () => json(500, {})],
        ['a network error on recovery', () => Promise.reject(new Error('offline'))],
        ['a malformed recovery body', () => json(200, { nope: true })],
      ])('with %s, account B sees none of account A\'s pressed votes', async (_, recovery) => {
        const { first, loaded } = await setup({ recovery: (n) => (n === 2 ? json(200, []) : recovery()) });
        first.resolve(json(200, [idea(2, 3, true), idea(1, 1, false)]));
        await loaded;
        await tick();
        await tick();
        expect(totals()).toEqual(['3 votes', '1 vote']);
        expect(pressed()).toEqual(['false', 'false']);
      });

      it('with a successful recovery, account B sees its own votes', async () => {
        const { first, loaded } = await setup({ recovery: (n) => json(200, n === 2 ? [] : [idea(2, 3, false), idea(1, 1, true)]) });
        first.resolve(json(200, [idea(2, 3, true), idea(1, 1, false)]));
        await loaded;
        await tick();
        await tick();
        expect(pressed()).toEqual(['false', 'true']);
      });

      it('without an account change the first list still shows the pressed votes', async () => {
        const dom = new JSDOM(html);
        doc = dom.window.document;
        fetchMock = vi.fn((url) => Promise.resolve(url === '/api/me' ? json(200, { email: 'a@example.com' }) : json(200, [idea(2, 3, true), idea(1, 1, false)])));
        initIdeaForm(doc, fetchMock);
        const bar = initAccountBar(doc, fetchMock);
        await Promise.all([initIdeaList(doc, fetchMock), bar.ready]);
        expect(pressed()).toEqual(['true', 'false']);
      });
    });

    // Finding 3: no vote is sent while the new account's state is unknown.
    it('a returning voter cannot vote while the sign-in refresh is pending, then sees the vote as pressed', async () => {
      await start({ ideas: [idea(1, 2), idea(2, 1)], vote: () => Promise.resolve(json(200, { votes: 2, voted: true })) });
      const refresh = deferred();
      const impl = fetchMock.getMockImplementation();
      fetchMock.mockImplementation((url, init) => (url === '/api/ideas' && !init ? refresh.promise : impl(url, init)));
      signIn();
      await tick();
      expect($('account-signed-in').hidden).toBe(false);
      expect(voteButton(0).disabled).toBe(true);
      click(voteButton(0));
      voteButton(0).click();
      await tick();
      expect(voteCalls()).toHaveLength(0);
      refresh.resolve(json(200, [idea(1, 2, true), idea(2, 1)]));
      await tick();
      expect(pressed()).toEqual(['true', 'false']);
      expect(voteButton(0).disabled).toBe(false);
      click(voteButton(0));
      await tick();
      expect(voteCalls()).toHaveLength(1);
      expect(voteCalls()[0][1].method).toBe('DELETE');
    });

    it('when the sign-in refresh fails, a click reloads the state first and votes only if it still matches', async () => {
      await start({ ideas: [idea(1, 2), idea(2, 1)], vote: () => Promise.resolve(json(200, { votes: 2, voted: true })) });
      const impl = fetchMock.getMockImplementation();
      const lists = [];
      fetchMock.mockImplementation((url, init) => (url === '/api/ideas' && !init ? new Promise((r) => lists.push(r)) : impl(url, init)));
      signIn();
      await tick();
      lists[0](json(500, {}));
      await tick();
      // Unknown state: idea 1 already has this account's vote but shows unpressed.
      click(voteButton(0));
      await tick();
      expect(voteCalls()).toHaveLength(0);
      expect(lists).toHaveLength(2);
      lists[1](json(200, [idea(1, 2, true), idea(2, 1)]));
      await tick();
      await tick();
      expect(voteCalls()).toHaveLength(0);
      expect(pressed()).toEqual(['true', 'false']);
      // Idea 2 is not voted, as shown, so the click goes through as a POST.
      click(voteButton(1));
      await tick();
      expect(voteCalls()).toHaveLength(1);
      expect(voteCalls()[0][0]).toBe('/api/ideas/2/vote');
      expect(voteCalls()[0][1].method).toBe('POST');
    });

    it('when the state cannot be reloaded, the click shows the vote error and sends nothing', async () => {
      await start({ ideas: [idea(1, 2)], vote: () => Promise.resolve(json(200, { votes: 3, voted: true })) });
      const impl = fetchMock.getMockImplementation();
      fetchMock.mockImplementation((url, init) => (url === '/api/ideas' && !init ? Promise.resolve(json(500, {})) : impl(url, init)));
      signIn();
      await tick();
      await tick();
      click(voteButton(0));
      await tick();
      await tick();
      expect(voteCalls()).toHaveLength(0);
      expect(cards()[0].querySelector('[role=alert]').textContent).toBe("Couldn't save your vote. Please try again.");
      expect(voteButton(0).disabled).toBe(false);
      expect(totals()).toEqual(['2 votes']);
    });

    it('signing out shows no vote pressed even while its refresh is pending', async () => {
      await start({ me: 'me@example.com', ideas: [idea(1, 2, true)] });
      const impl = fetchMock.getMockImplementation();
      fetchMock.mockImplementation((url, init) => (url === '/api/ideas' && !init ? new Promise(() => {}) : impl(url, init)));
      click($('sign-out-button'));
      await tick();
      expect(pressed()).toEqual(['false']);
      click(voteButton(0));
      await tick();
      expect(voteCalls()).toHaveLength(0);
      expect($('account-message').textContent).toBe('Sign in to vote.');
    });

    // Finding 4: a vote body read after sign-out must not overwrite the signed-out card.
    it.each([
      ['an add answer', [idea(1, 2, false)], { votes: 3, voted: true }],
      ['a remove answer', [idea(1, 2, true)], { votes: 1, voted: false }],
    ])('%s whose body is read after sign-out leaves the signed-out card alone', async (_, ideas, answer) => {
      const body = deferred();
      const state = await start({ me: 'me@example.com', ideas, vote: () => Promise.resolve({ status: 200, json: () => body.promise }) });
      state.ideas = [idea(1, 2, false)];
      click(voteButton(0));
      await tick();
      click($('sign-out-button'));
      await tick();
      await tick();
      const after = [totals(), pressed()];
      expect(after).toEqual([['2 votes'], ['false']]);
      body.resolve(answer);
      await tick();
      expect([totals(), pressed()]).toEqual(after);
      expect(cards()[0].querySelector('[role=alert]').hidden).toBe(true);
    });

    it('a vote body read in the same session still applies', async () => {
      const body = deferred();
      await start({ me: 'me@example.com', ideas: [idea(1, 2)], vote: () => Promise.resolve({ status: 200, json: () => body.promise }) });
      click(voteButton(0));
      await tick();
      body.resolve({ votes: 3, voted: true });
      await tick();
      expect(totals()).toEqual(['3 votes']);
      expect(pressed()).toEqual(['true']);
    });
  });

  it('renders titles as text in the accessible name', async () => {
    await start({ ideas: [{ ...idea(1, 0), title: '<b>x</b>' }] });
    expect(voteButton(0).getAttribute('aria-label')).toBe('Vote for <b>x</b>');
    expect(cards()[0].querySelector('b')).toBeNull();
  });
});

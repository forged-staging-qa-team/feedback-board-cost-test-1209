import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { initAdminLogin } from '../public/admin-login.js';

const TOKEN = 'tok.secret.value';
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => { for (let i = 0; i < 5; i++) await tick(); };
const reply = (status, extra = {}) => Promise.resolve({ status, type: 'basic', redirected: false, ...extra });

let dom, doc, win, assign, listeners, clerk, fetchMock, logs;

function makeClerk(session) {
  listeners = [];
  return {
    session,
    load: vi.fn(() => Promise.resolve()),
    mountSignIn: vi.fn(),
    addListener: vi.fn((fn) => { listeners.push(fn); return () => {}; }),
  };
}
const session = (id = 'sess_1') => ({ id, getToken: vi.fn(() => Promise.resolve(TOKEN)) });
const start = (opts = {}) => initAdminLogin({ doc, win, fetchImpl: fetchMock, getClerk: () => clerk, waitMs: 20, pollMs: 2, ...opts });
const status = () => doc.getElementById('clerk-status').textContent;
const alertEl = () => doc.getElementById('clerk-error');

beforeEach(() => {
  dom = new JSDOM(`<div id="clerk-sign-in"></div><p id="clerk-status"></p><p id="clerk-error" hidden></p>`, { url: 'http://localhost/admin/login' });
  doc = dom.window.document;
  assign = vi.fn();
  win = { location: { assign }, setTimeout: (...a) => dom.window.setTimeout(...a) };
  fetchMock = vi.fn(() => reply(200));
  clerk = makeClerk(null);
  logs = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) vi.spyOn(console, m).mockImplementation((...a) => logs.push(a.join(' ')));
});
afterEach(() => vi.restoreAllMocks());

describe('admin sign-in script', () => {
  it('mounts Clerk in the mount element and sends nothing without a session', async () => {
    start();
    await flush();
    expect(clerk.load).toHaveBeenCalled();
    expect(clerk.mountSignIn).toHaveBeenCalledWith(doc.getElementById('clerk-sign-in'));
    listeners[0]({});
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a session already present on load, once, with the right request', async () => {
    clerk = makeClerk(session());
    start();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/auth/session');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ token: TOKEN });
    expect(init.credentials).toBe('same-origin');
    expect(init.redirect).toBe('manual');
    expect(assign).toHaveBeenCalledWith('/admin');
  });

  it('sends one request for a session reported late, and repeated listener calls add none', async () => {
    start();
    await flush();
    clerk.session = session();
    listeners[0]({});
    listeners[0]({});
    await flush();
    listeners[0]({});
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/admin');
  });

  it('sends nothing more while the request is out', async () => {
    let finish;
    fetchMock.mockImplementation(() => new Promise((r) => { finish = r; }));
    clerk = makeClerk(session());
    start();
    await flush();
    expect(status()).toBe('Signing you in…');
    listeners[0]({});
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finish({ status: 200, type: 'basic' });
    await flush();
    expect(assign).toHaveBeenCalledWith('/admin');
  });

  it('sends again for a different session', async () => {
    clerk = makeClerk(session('a'));
    start();
    await flush();
    clerk.session = session('b');
    listeners[0]({});
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  for (const [code, text] of [
    [403, 'This Clerk account is not the admin for this board.'],
    [429, 'Too many attempts. Please wait a few minutes and try again.'],
    [503, "Admin sign-in isn't set up yet."],
    [500, 'Sign-in failed. Please try again.'],
    [401, 'Sign-in failed. Please try again.'],
  ]) {
    it(`shows the fixed message for ${code} and does not redirect`, async () => {
      fetchMock.mockImplementation(() => reply(code, { json: () => Promise.resolve({ error: 'server words' }) }));
      clerk = makeClerk(session());
      start();
      await flush();
      expect(alertEl().textContent).toBe(text);
      expect(alertEl().hidden).toBe(false);
      expect(status()).toBe('');
      expect(assign).not.toHaveBeenCalled();
    });
  }

  it('treats a redirect answer as a failure', async () => {
    for (const answer of [{ status: 0, type: 'opaqueredirect' }, { status: 200, type: 'basic', redirected: true }, { status: 302, type: 'basic' }]) {
      fetchMock.mockImplementation(() => Promise.resolve(answer));
      clerk = makeClerk(session());
      start();
      await flush();
      expect(alertEl().textContent).toBe('Sign-in failed. Please try again.');
      expect(assign).not.toHaveBeenCalled();
    }
  });

  it('shows the failure message on a network error or when getToken fails', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')));
    clerk = makeClerk(session());
    start();
    await flush();
    expect(alertEl().textContent).toBe('Sign-in failed. Please try again.');
    const bad = session();
    bad.getToken.mockImplementation(() => Promise.reject(new Error('nope')));
    clerk = makeClerk(bad);
    fetchMock.mockClear();
    start();
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(alertEl().textContent).toBe('Sign-in failed. Please try again.');
  });

  it('shows the failure message when Clerk never arrives or fails to load or mount', async () => {
    clerk = undefined;
    start();
    await new Promise((r) => setTimeout(r, 60));
    expect(alertEl().textContent).toBe('Sign-in failed. Please try again.');

    clerk = makeClerk(null);
    clerk.load.mockImplementation(() => Promise.reject(new Error('x')));
    start();
    await flush();
    expect(alertEl().textContent).toBe('Sign-in failed. Please try again.');

    recoverAll();
    clerk = makeClerk(null);
    clerk.mountSignIn.mockImplementation(() => { throw new Error('x'); });
    start();
    await flush();
    expect(alertEl().textContent).toBe('Sign-in failed. Please try again.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits for Clerk to appear after the script ran', async () => {
    clerk = undefined;
    start();
    await tick();
    clerk = makeClerk(null);
    await new Promise((r) => setTimeout(r, 10));
    expect(clerk.mountSignIn).toHaveBeenCalled();
    expect(alertEl().hidden).toBe(true);
  });

  it('returns fail and recover hooks that use the fixed texts', async () => {
    const hooks = start();
    await flush();
    hooks.fail();
    expect(alertEl().textContent).toBe('Sign-in failed. Please try again.');
    hooks.recover();
    expect(alertEl().hidden).toBe(true);
    expect(alertEl().textContent).toBe('');
  });

  it('never logs or stores the token', async () => {
    clerk = makeClerk(session());
    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')));
    start();
    await flush();
    expect(logs.join('\n')).not.toContain(TOKEN);
    expect(dom.window.document.cookie).toBe('');
    expect(dom.window.localStorage.length).toBe(0);
    expect(dom.window.sessionStorage.length).toBe(0);
    expect(doc.body.innerHTML).not.toContain(TOKEN);
    expect(fetchMock.mock.calls.every(([url]) => url === '/auth/session')).toBe(true);
  });
});

function recoverAll() { doc.getElementById('clerk-error').hidden = true; }

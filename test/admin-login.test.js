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

// Deterministic timing tests: fake timers and promises resolved by hand.
describe('admin sign-in script timing', () => {
  const microFlush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  const deferred = () => { let resolve, reject; const p = new Promise((res, rej) => { resolve = res; reject = rej; }); return { p, resolve, reject }; };
  const startFake = (opts = {}) => initAdminLogin({
    doc, win: { location: { assign }, setTimeout: (...a) => setTimeout(...a) },
    fetchImpl: fetchMock, getClerk: () => clerk, waitMs: 1000, pollMs: 50, ...opts,
  });
  const tokens = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).token);
  const sessionWith = (id, token) => ({ id, getToken: vi.fn(() => Promise.resolve(token)) });

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends a newer session reported while the first request is out, once the first fails', async () => {
    const first = deferred();
    fetchMock.mockImplementationOnce(() => first.p).mockImplementation(() => reply(200));
    clerk = makeClerk(sessionWith('a', 'token-a'));
    startFake();
    await microFlush();
    expect(tokens()).toEqual(['token-a']);
    clerk.session = sessionWith('b', 'token-b');
    listeners[0]({});
    await microFlush();
    expect(tokens()).toEqual(['token-a']);
    first.resolve({ status: 403, type: 'basic', redirected: false });
    await microFlush();
    expect(tokens()).toEqual(['token-a', 'token-b']);
    expect(assign).toHaveBeenCalledWith('/admin');
  });

  it('sends a newer session reported while getToken is still running for the first', async () => {
    const tokenA = deferred();
    clerk = makeClerk({ id: 'a', getToken: () => tokenA.p });
    fetchMock.mockImplementationOnce(() => Promise.reject(new Error('offline'))).mockImplementation(() => reply(403));
    startFake();
    await microFlush();
    clerk.session = sessionWith('b', 'token-b');
    listeners[0]({});
    tokenA.resolve('token-a');
    await microFlush();
    expect(tokens()).toEqual(['token-a', 'token-b']);
    expect(status()).toBe('This Clerk account is not the admin for this board.');
  });

  it('does not send the same session twice, nor a newer one after the first succeeded', async () => {
    const first = deferred();
    fetchMock.mockImplementationOnce(() => first.p).mockImplementation(() => reply(200));
    clerk = makeClerk(sessionWith('a', 'token-a'));
    startFake();
    await microFlush();
    listeners[0]({});
    listeners[0]({});
    clerk.session = sessionWith('b', 'token-b');
    listeners[0]({});
    first.resolve({ status: 200, type: 'basic', redirected: false });
    await microFlush();
    expect(tokens()).toEqual(['token-a']);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('mounts and sends the session when Clerk arrives after the wait has timed out', async () => {
    clerk = undefined;
    startFake();
    await vi.advanceTimersByTimeAsync(1500);
    expect(status()).toBe('Sign-in failed. Please try again.');
    clerk = makeClerk(sessionWith('late', 'late-token'));
    await vi.advanceTimersByTimeAsync(100);
    await microFlush();
    expect(clerk.mountSignIn).toHaveBeenCalledTimes(1);
    expect(tokens()).toEqual(['late-token']);
    expect(assign).toHaveBeenCalledWith('/admin');
  });

  it('clears the failure when Clerk arrives late without a session, then sends a later session', async () => {
    clerk = undefined;
    startFake();
    await vi.advanceTimersByTimeAsync(5000);
    expect(status()).toBe('Sign-in failed. Please try again.');
    clerk = makeClerk(null);
    await vi.advanceTimersByTimeAsync(100);
    await microFlush();
    expect(clerk.mountSignIn).toHaveBeenCalledTimes(1);
    expect(status()).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
    clerk.session = sessionWith('s', 'tok-s');
    listeners[0]({});
    await microFlush();
    expect(tokens()).toEqual(['tok-s']);
  });

  it('shows no failure when Clerk arrives before the timeout, and the failure when it never arrives', async () => {
    clerk = undefined;
    startFake();
    await vi.advanceTimersByTimeAsync(500);
    clerk = makeClerk(null);
    await vi.advanceTimersByTimeAsync(2000);
    await microFlush();
    expect(clerk.mountSignIn).toHaveBeenCalledTimes(1);
    expect(status()).toBe('');

    doc.getElementById('clerk-status').textContent = '';
    clerk = undefined;
    const getClerk = vi.fn(() => undefined);
    startFake({ getClerk });
    await vi.advanceTimersByTimeAsync(999);
    expect(status()).toBe('');
    await vi.advanceTimersByTimeAsync(2);
    expect(status()).toBe('Sign-in failed. Please try again.');
  });

  it('shows the failure in the status line when mountSignIn rejects asynchronously', async () => {
    clerk = makeClerk(sessionWith('a', 'token-a'));
    clerk.mountSignIn.mockImplementation(() => Promise.reject(new Error('mount rejected')));
    startFake();
    await microFlush();
    expect(status()).toBe('Sign-in failed. Please try again.');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

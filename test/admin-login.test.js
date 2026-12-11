import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { renderClerkLoginPage } from '../src/admin.js';
import { initAdminLogin } from '../public/admin-login.js';

const render = (o = {}) => renderClerkLoginPage({ publishableKey: 'pk_test_abc', frontendApi: 'clerk.example.com', ...o });
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => { for (let i = 0; i < 5; i++) await tick(); };

describe('renderClerkLoginPage', () => {
  it('has the title, heading, mount element, status line, back link, stylesheet and footer', () => {
    const d = new JSDOM(render()).window.document;
    expect(d.title).toBe('Admin sign-in');
    expect(d.querySelector('h1').textContent).toBe('Admin sign-in');
    expect(d.getElementById('clerk-sign-in')).not.toBeNull();
    const status = d.getElementById('login-status');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(d.querySelector('main a[href="/"]').textContent).toBe('Back to Ideas');
    expect(d.querySelector('link[rel=stylesheet]').getAttribute('href')).toBe('/styles.css');
    expect(d.querySelector('.site-footer a').getAttribute('href')).toBe('/privacy');
    expect(d.querySelector('input')).toBeNull();
  });

  it('loads Clerk from the frontend API host with the publishable key, and the local module', () => {
    const d = new JSDOM(render()).window.document;
    const s = d.querySelector('script[data-clerk-publishable-key]');
    expect(s.getAttribute('data-clerk-publishable-key')).toBe('pk_test_abc');
    expect(s.getAttribute('src')).toMatch(/^https:\/\/clerk\.example\.com\/npm\/@clerk\/clerk-js@5\/dist\/clerk\.browser\.js$/);
    expect(d.querySelector('script[type=module]').getAttribute('src')).toBe('/admin-login.js');
  });

  it('HTML-escapes both values', () => {
    const html = render({ publishableKey: 'pk"><script>x()</script>', frontendApi: 'a"><img src=x onerror=y>.com' });
    expect(html).not.toContain('<script>x()');
    expect(html).not.toContain('<img');
    const d = new JSDOM(html).window.document;
    expect(d.querySelector('script[data-clerk-publishable-key]').getAttribute('data-clerk-publishable-key')).toBe('pk"><script>x()</script>');
    expect(d.querySelectorAll('script')).toHaveLength(2);
  });
});

function setup({ session = null, status = 200, fetchImpl, timeoutMs } = {}) {
  const dom = new JSDOM(render(), { url: 'http://localhost/auth/login' });
  const doc = dom.window.document;
  let listener;
  const clerk = {
    session,
    load: vi.fn(async () => {}),
    mountSignIn: vi.fn(),
    addListener: vi.fn((fn) => { listener = fn; }),
  };
  dom.window.Clerk = clerk;
  const fetchMock = vi.fn(fetchImpl || (async () => ({ status, json: async () => ({ error: 'server words' }) })));
  const navigate = vi.fn();
  const api = initAdminLogin(doc, fetchMock, navigate, timeoutMs);
  return { doc, clerk, fetchMock, navigate, api, signIn: (s) => { clerk.session = s; listener(); } };
}
const sessionWith = (token = 'tok_123') => ({ getToken: vi.fn(async () => token) });
const text = (doc) => doc.getElementById('login-status').textContent;

describe('admin sign-in script', () => {
  it('mounts Clerk\'s sign-in box and sends nothing when there is no session', async () => {
    const t = setup();
    await t.api.ready;
    expect(t.clerk.mountSignIn).toHaveBeenCalledTimes(1);
    expect(t.clerk.mountSignIn.mock.calls[0][0]).toBe(t.doc.getElementById('clerk-sign-in'));
    expect(t.fetchMock).not.toHaveBeenCalled();
    expect(t.navigate).not.toHaveBeenCalled();
    expect(text(t.doc)).toBe('');
  });

  it('posts the token once as same-origin JSON after sign-in, shows Signing you in…, and goes to /admin on 200', async () => {
    let finish;
    const t = setup({ fetchImpl: () => new Promise((r) => { finish = r; }) });
    await t.api.ready;
    const session = sessionWith();
    t.signIn(session);
    t.signIn(session); // a second event must not send again
    await flush();
    expect(text(t.doc)).toBe('Signing you in\u2026');
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = t.fetchMock.mock.calls[0];
    expect(url).toBe('/auth/session');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ token: 'tok_123' });
    expect(t.navigate).not.toHaveBeenCalled();
    finish({ status: 200 });
    await flush();
    expect(t.navigate).toHaveBeenCalledWith('/admin');
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('posts once on load when already signed in at Clerk, without mounting the box', async () => {
    const t = setup({ session: sessionWith('tok_old') });
    await t.api.ready;
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(t.fetchMock.mock.calls[0][1].body)).toEqual({ token: 'tok_old' });
    expect(t.navigate).toHaveBeenCalledWith('/admin');
    expect(t.clerk.mountSignIn).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'This Clerk account is not the admin for this board.'],
    [429, 'Too many attempts. Please wait a few minutes and try again.'],
    [503, "Admin sign-in isn't set up yet."],
    [500, 'Sign-in failed. Please try again.'],
    [401, 'Sign-in failed. Please try again.'],
    [400, 'Sign-in failed. Please try again.'],
  ])('shows the fixed message for %i and does not navigate', async (status, message) => {
    const t = setup({ status });
    await t.api.ready;
    t.signIn(sessionWith());
    await flush();
    expect(text(t.doc)).toBe(message);
    expect(t.navigate).not.toHaveBeenCalled();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shows the failure message on a network error', async () => {
    const t = setup({ fetchImpl: async () => { throw new TypeError('network'); } });
    await t.api.ready;
    t.signIn(sessionWith());
    await flush();
    expect(text(t.doc)).toBe('Sign-in failed. Please try again.');
    expect(t.navigate).not.toHaveBeenCalled();
  });

  it('sends nothing and shows the failure message when Clerk gives no token', async () => {
    const t = setup();
    await t.api.ready;
    t.signIn({ getToken: async () => null });
    await flush();
    expect(t.fetchMock).not.toHaveBeenCalled();
    expect(text(t.doc)).toBe('Sign-in failed. Please try again.');
  });

  it('shows the failure message when Clerk fails to load', async () => {
    const t = setup();
    t.clerk.load.mockRejectedValue(new Error('boom'));
    await t.api.ready;
    expect(text(t.doc)).toBe('Sign-in failed. Please try again.');
    expect(t.fetchMock).not.toHaveBeenCalled();
  });

  it('shows the failure message when Clerk never appears', async () => {
    const dom = new JSDOM(render());
    const navigate = vi.fn();
    const fetchMock = vi.fn();
    const api = initAdminLogin(dom.window.document, fetchMock, navigate, 30);
    await api.ready;
    expect(dom.window.document.getElementById('login-status').textContent).toBe('Sign-in failed. Please try again.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the server message text only as plain text, never the server\'s own words', async () => {
    const t = setup({ status: 403 });
    await t.api.ready;
    t.signIn(sessionWith());
    await flush();
    expect(text(t.doc)).not.toContain('server words');
    expect(t.doc.getElementById('login-status').children).toHaveLength(0);
  });
});

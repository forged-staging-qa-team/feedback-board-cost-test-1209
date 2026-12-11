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
// A stand-in for what Clerk draws: its outer root, a card, and the sign-in form.
const clerkRoot = (doc) => {
  const root = doc.createElement('div');
  root.className = 'cl-rootBox cl-signIn-root';
  return root;
};
const clerkCard = (doc) => {
  const card = doc.createElement('div');
  card.className = 'cl-card';
  card.innerHTML = '<form><label>Email address<input name="identifier" type="email"></label><button type="submit">Continue</button></form>';
  return card;
};
const clerkBox = (doc) => { const root = clerkRoot(doc); root.appendChild(clerkCard(doc)); return root; };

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

describe('admin sign-in script: stalled or failed start-up (finding 2)', () => {
  // Fake timers, so the deadlines pass without real waiting.
  function start({ load, mountSignIn, timeoutMs = 1000 } = {}) {
    const dom = new JSDOM(render(), { url: 'http://localhost/auth/login' });
    const doc = dom.window.document;
    const clerk = {
      session: null,
      load: vi.fn(load || (async () => {})),
      mountSignIn: vi.fn(mountSignIn || ((el) => { el.appendChild(clerkBox(doc)); })),
      addListener: vi.fn(),
    };
    dom.window.Clerk = clerk;
    const fetchMock = vi.fn();
    const api = initAdminLogin(doc, fetchMock, vi.fn(), timeoutMs);
    return { doc, clerk, fetchMock, api };
  }

  it('shows the failure message when Clerk\'s load never finishes', async () => {
    vi.useFakeTimers();
    try {
      const t = start({ load: () => new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(999);
      expect(text(t.doc)).toBe('');
      await vi.advanceTimersByTimeAsync(2);
      expect(text(t.doc)).toBe('Sign-in failed. Please try again.');
      expect(t.clerk.mountSignIn).not.toHaveBeenCalled();
      expect(t.fetchMock).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('shows the failure message when the sign-in box never appears after mounting', async () => {
    vi.useFakeTimers();
    try {
      const t = start({ mountSignIn: () => {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.clerk.mountSignIn).toHaveBeenCalledTimes(1);
      expect(text(t.doc)).toBe('');
      await vi.advanceTimersByTimeAsync(1100);
      expect(text(t.doc)).toBe('Sign-in failed. Please try again.');
      await t.api.ready;
    } finally { vi.useRealTimers(); }
  });

  it('shows the failure message when Clerk\'s sign-in box fails to load in the background', async () => {
    vi.useFakeTimers();
    try {
      const t = start({ mountSignIn: () => { Promise.reject(new Error('UI failed')).catch(() => {}); } });
      await vi.advanceTimersByTimeAsync(1100);
      expect(text(t.doc)).toBe('Sign-in failed. Please try again.');
    } finally { vi.useRealTimers(); }
  });

  it('shows no failure when the box appears a little after mounting', async () => {
    vi.useFakeTimers();
    try {
      let el;
      const t = start({ mountSignIn: (m) => { el = m; } });
      await vi.advanceTimersByTimeAsync(500);
      el.appendChild(clerkBox(t.doc));
      await vi.advanceTimersByTimeAsync(2000);
      expect(text(t.doc)).toBe('');
      await t.api.ready;
    } finally { vi.useRealTimers(); }
  });

  it('shows no failure when Clerk loads slowly but within the time limit', async () => {
    vi.useFakeTimers();
    try {
      const t = start({ load: () => new Promise((r) => setTimeout(r, 800)) });
      await vi.advanceTimersByTimeAsync(3000);
      expect(t.clerk.mountSignIn).toHaveBeenCalledTimes(1);
      expect(text(t.doc)).toBe('');
      await t.api.ready;
    } finally { vi.useRealTimers(); }
  });
});

describe('admin sign-in script: redirects (finding 1)', () => {
  it('asks fetch to refuse redirects, so the token never follows one', async () => {
    const t = setup();
    await t.api.ready;
    t.signIn(sessionWith());
    await flush();
    expect(t.fetchMock.mock.calls[0][1].redirect).toBe('error');
  });

  it.each([
    ['a refused redirect (fetch rejects)', async () => { throw new TypeError('redirect'); }],
    ['a manual redirect answer', async () => ({ status: 0, type: 'opaqueredirect' })],
    ['an answer that was redirected', async () => ({ status: 200, redirected: true })],
  ])('treats %s as a failure and does not go to /admin', async (_name, fetchImpl) => {
    const t = setup({ fetchImpl });
    await t.api.ready;
    t.signIn(sessionWith());
    await flush();
    expect(text(t.doc)).toBe('Sign-in failed. Please try again.');
    expect(t.navigate).not.toHaveBeenCalled();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('admin sign-in script: the status line follows the sign-in box after start-up (findings 2, 3, 4)', () => {
  // Fake timers and promises resolved by hand, so nothing depends on real waits.
  function start({ load, mountSignIn, session = null, timeoutMs = 1000, defineClerk = true } = {}) {
    const dom = new JSDOM(render(), { url: 'http://localhost/auth/login' });
    const doc = dom.window.document;
    let listener;
    const clerk = {
      session,
      load: vi.fn(load || (async () => {})),
      mountSignIn: vi.fn(mountSignIn || ((el) => { el.appendChild(clerkBox(doc)); })),
      addListener: vi.fn((fn) => { listener = fn; }),
    };
    if (defineClerk) dom.window.Clerk = clerk;
    const fetchMock = vi.fn(async () => ({ status: 200 }));
    const navigate = vi.fn();
    const api = initAdminLogin(doc, fetchMock, navigate, timeoutMs);
    const mount = doc.getElementById('clerk-sign-in');
    return {
      dom, doc, clerk, fetchMock, navigate, api, mount,
      signIn: (s) => { clerk.session = s; listener(); },
    };
  }
  const slowLoad = () => {
    let finish;
    return { load: () => new Promise((r) => { finish = r; }), finish: () => finish() };
  };
  const FAILED = 'Sign-in failed. Please try again.';
  const run = async (fn) => {
    vi.useFakeTimers();
    try { await fn(); } finally { vi.useRealTimers(); }
  };

  // Finding 2: a box that was there at the deadline and later goes away.
  it('shows the failure message when the mounted sign-in box disappears after the deadline', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe('');
    t.mount.replaceChildren();
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe(FAILED);
    expect(t.doc.getElementById('login-status').getAttribute('role')).toBe('alert');
    expect(t.fetchMock).not.toHaveBeenCalled();
  }));

  it('shows the failure message when the sign-in box disappears before the deadline', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(100);
    t.mount.replaceChildren();
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe(FAILED);
  }));

  it('shows no failure when Clerk swaps the box\'s contents in one step', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(1100);
    t.mount.replaceChildren(clerkBox(t.doc));
    await vi.advanceTimersByTimeAsync(5000);
    expect(text(t.doc)).toBe('');
  }));

  it('keeps "Signing you in…" when the box goes away after the token was sent', () => run(async () => {
    const t = start();
    t.fetchMock.mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(1100);
    t.signIn(sessionWith());
    await vi.advanceTimersByTimeAsync(0);
    t.mount.replaceChildren();
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe('Signing you in\u2026');
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
  }));

  // Finding 4: a box that arrives after the deadline clears the stale failure.
  it('clears the failure message when the sign-in box appears after the deadline', () => run(async () => {
    const t = start({ mountSignIn: () => {} });
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe(FAILED);
    t.mount.appendChild(clerkBox(t.doc));
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe('');
    expect(t.doc.getElementById('login-status').getAttribute('role')).toBe('status');
    expect(t.doc.getElementById('login-status').classList.contains('error')).toBe(false);
  }));

  it('mounts the box and clears the failure when Clerk finishes loading after the deadline', () => run(async () => {
    const slow = slowLoad();
    const t = start({ load: slow.load });
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe(FAILED);
    slow.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.clerk.mountSignIn).toHaveBeenCalledTimes(1);
    expect(text(t.doc)).toBe('');
    expect(t.fetchMock).not.toHaveBeenCalled();
  }));

  it('keeps the failure message when Clerk\'s load fails, even after the deadline', () => run(async () => {
    const t = start({ load: async () => { throw new Error('boom'); } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(text(t.doc)).toBe(FAILED);
    expect(t.clerk.mountSignIn).not.toHaveBeenCalled();
  }));

  // Finding 3: a session reported after the deadline is still handed over.
  it('hands over an existing session reported by a load that finishes after the deadline', () => run(async () => {
    const slow = slowLoad();
    const t = start({ load: slow.load });
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe(FAILED);
    t.clerk.session = sessionWith('tok_late');
    slow.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(t.fetchMock.mock.calls[0][1].body)).toEqual({ token: 'tok_late' });
    expect(t.navigate).toHaveBeenCalledWith('/admin');
  }));

  it('hands over a session when Clerk\'s script itself arrives after the deadline', () => run(async () => {
    const t = start({ defineClerk: false });
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe(FAILED);
    t.clerk.session = sessionWith('tok_script');
    t.dom.window.Clerk = t.clerk;
    await vi.advanceTimersByTimeAsync(100);
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    expect(t.navigate).toHaveBeenCalledWith('/admin');
  }));

  it('hands over a sign-in made in a box that appeared after the deadline, once', () => run(async () => {
    const t = start({ mountSignIn: () => {} });
    await vi.advanceTimersByTimeAsync(1100);
    t.mount.appendChild(clerkBox(t.doc));
    t.signIn(sessionWith());
    t.signIn(sessionWith());
    await vi.advanceTimersByTimeAsync(0);
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    expect(t.navigate).toHaveBeenCalledWith('/admin');
  }));

  it('sends nothing when a load that finishes after the deadline has no session', () => run(async () => {
    const slow = slowLoad();
    const t = start({ load: slow.load });
    await vi.advanceTimersByTimeAsync(1100);
    slow.finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.fetchMock).not.toHaveBeenCalled();
    expect(t.navigate).not.toHaveBeenCalled();
  }));
});

describe('admin sign-in script: Clerk\'s outer root stays but its sign-in content is missing (finding 2)', () => {
  // Fake timers, so the deadline passes without real waiting.
  function start({ mountSignIn, timeoutMs = 1000 } = {}) {
    const dom = new JSDOM(render(), { url: 'http://localhost/auth/login' });
    const doc = dom.window.document;
    const clerk = {
      session: null,
      load: vi.fn(async () => {}),
      mountSignIn: vi.fn(mountSignIn || ((el) => { el.appendChild(clerkBox(doc)); })),
      addListener: vi.fn(),
    };
    dom.window.Clerk = clerk;
    const fetchMock = vi.fn();
    const api = initAdminLogin(doc, fetchMock, vi.fn(), timeoutMs);
    return { doc, clerk, fetchMock, api, mount: doc.getElementById('clerk-sign-in') };
  }
  const FAILED = 'Sign-in failed. Please try again.';
  const run = async (fn) => {
    vi.useFakeTimers();
    try { await fn(); } finally { vi.useRealTimers(); }
  };

  it('shows the failure message when only an empty root is drawn by the deadline', () => run(async () => {
    const t = start({ mountSignIn: (el) => { el.appendChild(clerkRoot(t.doc)); } });
    await vi.advanceTimersByTimeAsync(999);
    expect(text(t.doc)).toBe('');
    await vi.advanceTimersByTimeAsync(2);
    expect(text(t.doc)).toBe(FAILED);
    expect(t.doc.getElementById('login-status').getAttribute('role')).toBe('alert');
    await t.api.ready;
  }));

  it('shows the failure message when the root holds only a card with no controls', () => run(async () => {
    const t = start({
      mountSignIn: (el) => {
        const root = clerkRoot(t.doc);
        root.innerHTML = '<div class="cl-card"><div class="cl-spinner"></div><p>Secured by Clerk</p></div>';
        el.appendChild(root);
      },
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe(FAILED);
  }));

  it('shows the failure message when the sign-in content disappears inside a retained root, after the deadline', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe('');
    const root = t.mount.firstElementChild;
    root.replaceChildren();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.mount.firstElementChild).toBe(root);
    expect(text(t.doc)).toBe(FAILED);
    expect(t.fetchMock).not.toHaveBeenCalled();
  }));

  it('shows the failure message when the sign-in content disappears inside a retained root, before the deadline', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(100);
    t.mount.querySelector('.cl-card').remove();
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe(FAILED);
  }));

  it('shows the failure message when only the form inside the card goes away', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(1100);
    t.mount.querySelector('form').remove();
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe(FAILED);
  }));

  it('clears the failure message when the sign-in content comes back inside the retained root', () => run(async () => {
    const t = start({ mountSignIn: (el) => { el.appendChild(clerkRoot(t.doc)); } });
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe(FAILED);
    t.mount.firstElementChild.appendChild(clerkCard(t.doc));
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe('');
    expect(t.doc.getElementById('login-status').getAttribute('role')).toBe('status');
  }));

  it('shows no failure when Clerk swaps the card inside the root in one step', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(1100);
    t.mount.firstElementChild.replaceChildren(clerkCard(t.doc));
    await vi.advanceTimersByTimeAsync(5000);
    expect(text(t.doc)).toBe('');
  }));
});

describe('admin sign-in script: Clerk\'s sign-in content is still there but hidden (finding 2)', () => {
  // Fake timers, so the deadline and re-checks pass without real waiting.
  function start({ mountSignIn, timeoutMs = 1000, browserApi } = {}) {
    const dom = new JSDOM(render(), { url: 'http://localhost/auth/login' });
    const doc = dom.window.document;
    if (browserApi) browserApi(dom.window);
    const clerk = {
      session: null,
      load: vi.fn(async () => {}),
      mountSignIn: vi.fn(mountSignIn || ((el) => { el.appendChild(clerkBox(doc)); })),
      addListener: vi.fn(),
    };
    dom.window.Clerk = clerk;
    const fetchMock = vi.fn();
    const api = initAdminLogin(doc, fetchMock, vi.fn(), timeoutMs);
    return { doc, clerk, fetchMock, api, mount: doc.getElementById('clerk-sign-in') };
  }
  const FAILED = 'Sign-in failed. Please try again.';
  const run = async (fn) => {
    vi.useFakeTimers();
    try { await fn(); } finally { vi.useRealTimers(); }
  };
  const role = (doc) => doc.getElementById('login-status').getAttribute('role');

  it.each([
    ['the hidden attribute on the card', (card) => { card.hidden = true; }],
    ['display: none on the card', (card) => { card.style.display = 'none'; }],
    ['visibility: hidden on the card', (card) => { card.style.visibility = 'hidden'; }],
    ['the hidden attribute on the form', (card) => { card.querySelector('form').hidden = true; }],
    ['display: none on the retained root', (card) => { card.parentElement.style.display = 'none'; }],
    ['the inert attribute on the card', (card) => { card.setAttribute('inert', ''); }],
    ['a class a stylesheet hides', (card) => {
      const style = card.ownerDocument.createElement('style');
      style.textContent = '.cl-gone { display: none; }';
      card.ownerDocument.head.appendChild(style);
      card.classList.add('cl-gone');
    }],
  ])('shows the failure message when the retained card is hidden by %s, after the deadline', (_name, hide) => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe('');
    hide(t.mount.querySelector('.cl-card'));
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe(FAILED);
    expect(role(t.doc)).toBe('alert');
    expect(t.fetchMock).not.toHaveBeenCalled();
  }));

  it('shows the failure message when the card is hidden before the deadline', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(100);
    t.mount.querySelector('.cl-card').hidden = true;
    await vi.advanceTimersByTimeAsync(16000);
    expect(text(t.doc)).toBe(FAILED);
  }));

  it('shows the failure message at the deadline when the box was drawn hidden from the start', () => run(async () => {
    const t = start({
      mountSignIn: (el) => { const box = clerkBox(t.doc); box.style.display = 'none'; el.appendChild(box); },
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(text(t.doc)).toBe('');
    await vi.advanceTimersByTimeAsync(2);
    expect(text(t.doc)).toBe(FAILED);
  }));

  it('shows the failure message when a stylesheet added outside the box hides it', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(1100);
    const style = t.doc.createElement('style');
    style.textContent = '#clerk-sign-in .cl-card { display: none; }';
    t.doc.head.appendChild(style);
    await vi.advanceTimersByTimeAsync(1000);
    expect(text(t.doc)).toBe(FAILED);
  }));

  it('clears the failure message when the hidden card is shown again', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(1100);
    const card = t.mount.querySelector('.cl-card');
    card.hidden = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe(FAILED);
    card.hidden = false;
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe('');
    expect(role(t.doc)).toBe('status');
  }));

  it('shows no failure when a hidden helper input sits beside the visible form', () => run(async () => {
    const t = start({
      mountSignIn: (el) => {
        const box = clerkBox(t.doc);
        box.insertAdjacentHTML('afterbegin', '<input type="password" style="display:none" tabindex="-1"><div hidden><button>Back</button></div>');
        el.appendChild(box);
      },
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(text(t.doc)).toBe('');
  }));

  it('shows no failure when Clerk swaps a hidden card for a visible one in one step', () => run(async () => {
    const t = start();
    await vi.advanceTimersByTimeAsync(1100);
    const root = t.mount.firstElementChild;
    const next = clerkCard(t.doc);
    root.querySelector('.cl-card').hidden = true;
    root.replaceChildren(next);
    await vi.advanceTimersByTimeAsync(5000);
    expect(text(t.doc)).toBe('');
  }));

  // A real browser lays the box out; jsdom does not, so its layout answers are stubbed here.
  it('in a browser that lays out the page, counts a control with no size as unusable', () => run(async () => {
    let collapsed = false;
    const t = start({
      browserApi: (win) => {
        win.Element.prototype.checkVisibility = function () { return true; };
        win.Element.prototype.getBoundingClientRect = function () {
          const size = collapsed && this.closest('.cl-card') ? 0 : 20;
          return { x: 0, y: 0, width: size, height: size, top: 0, left: 0, right: size, bottom: size };
        };
      },
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe('');
    collapsed = true;
    t.mount.querySelector('.cl-card').className = 'cl-card cl-collapsed';
    await vi.advanceTimersByTimeAsync(0);
    expect(text(t.doc)).toBe(FAILED);
  }));

  it('in a browser that lays out the page, follows checkVisibility', () => run(async () => {
    let visible = true;
    const t = start({
      browserApi: (win) => {
        win.Element.prototype.checkVisibility = function () { return visible; };
        win.Element.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 20, height: 20, top: 0, left: 0, right: 20, bottom: 20 });
      },
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(t.doc)).toBe('');
    visible = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(text(t.doc)).toBe(FAILED);
    visible = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(text(t.doc)).toBe('');
  }));
});

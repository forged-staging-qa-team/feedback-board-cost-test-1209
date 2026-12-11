// Browser ES module for the admin sign-in page (src/admin.js renders the
// markup). Clerk owns credential entry; once Clerk reports a signed-in session
// this script POSTs its session token once, to /auth/session on this origin,
// and nowhere else. The token is never logged or stored. Text only ever goes
// in through textContent.

export const SIGNING_IN_MESSAGE = 'Signing you in\u2026';
export const NOT_ADMIN_MESSAGE = 'This Clerk account is not the admin for this board.';
export const TOO_MANY_MESSAGE = 'Too many attempts. Please wait a few minutes and try again.';
export const NOT_SET_UP_MESSAGE = "Admin sign-in isn't set up yet.";
export const FAILED_MESSAGE = 'Sign-in failed. Please try again.';

const LOAD_TIMEOUT_MS = 15000;
const POLL_MS = 50;

// Resolves with window.Clerk once Clerk's script has defined it; rejects when
// the script fails to load or never shows up.
function waitForClerk(win, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const script = win.document.querySelector('script[data-clerk-publishable-key]');
    const fail = () => { clearInterval(timer); reject(new Error('Clerk did not load')); };
    const check = () => {
      if (win.Clerk) { clearInterval(timer); resolve(win.Clerk); return true; }
      if (Date.now() - started >= timeoutMs) { fail(); return true; }
      return false;
    };
    const timer = setInterval(check, POLL_MS);
    if (script) script.addEventListener('error', fail, { once: true });
    check();
  });
}

// `navigate` is how the page moves on after a 200 (location.assign).
export function initAdminLogin(doc, fetchImpl, navigate, timeoutMs = LOAD_TIMEOUT_MS) {
  const mount = doc.getElementById('clerk-sign-in');
  const status = doc.getElementById('login-status');
  if (!mount || !status) return null;
  const win = doc.defaultView;

  const show = (text, isError) => {
    status.textContent = text;
    status.setAttribute('role', isError ? 'alert' : 'status');
    status.setAttribute('aria-live', isError ? 'assertive' : 'polite');
    status.classList.toggle('error', isError);
  };

  const FIXED = {
    403: NOT_ADMIN_MESSAGE,
    429: TOO_MANY_MESSAGE,
    503: NOT_SET_UP_MESSAGE,
  };

  let sent = false;
  async function hand(clerk) {
    if (sent || !clerk.session) return;
    sent = true;
    show(SIGNING_IN_MESSAGE, false);
    try {
      const token = await clerk.session.getToken();
      if (typeof token !== 'string' || token === '') throw new Error('no token');
      const response = await fetchImpl('/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ token }),
      });
      if (response.status === 200) {
        navigate('/admin');
      } else {
        // Only the fixed texts above are ever shown, never the server's words.
        show(FIXED[response.status] || FAILED_MESSAGE, true);
      }
    } catch {
      show(FAILED_MESSAGE, true);
    }
  }

  const ready = (async () => {
    try {
      const clerk = await waitForClerk(win, timeoutMs);
      await clerk.load();
      if (clerk.session) {
        await hand(clerk);
        return;
      }
      clerk.addListener(() => { hand(clerk); });
      clerk.mountSignIn(mount, { forceRedirectUrl: '/auth/login' });
    } catch {
      show(FAILED_MESSAGE, true);
    }
  })();
  return { ready };
}

if (typeof document !== 'undefined' && document.getElementById('clerk-sign-in')) {
  initAdminLogin(document, (...args) => fetch(...args), (url) => window.location.assign(url));
}

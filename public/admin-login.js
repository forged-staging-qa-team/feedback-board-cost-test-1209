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

// How long Clerk gets, from page start, to load and draw its sign-in box (or
// report a session). Past this the page shows the failure message.
const LOAD_TIMEOUT_MS = 15000;
const POLL_MS = 50;

// Resolves with window.Clerk once Clerk's script has defined it; rejects when
// the script fails to load. `stopped()` ends the polling once the page gave up.
function waitForClerk(win, stopped) {
  return new Promise((resolve, reject) => {
    const script = win.document.querySelector('script[data-clerk-publishable-key]');
    const check = () => {
      if (stopped()) { clearInterval(timer); return; }
      if (win.Clerk) { clearInterval(timer); resolve(win.Clerk); }
    };
    const timer = setInterval(check, POLL_MS);
    if (script) {
      script.addEventListener('error', () => { clearInterval(timer); reject(new Error('Clerk did not load')); }, { once: true });
    }
    check();
  });
}

// `navigate` is how the page moves on after a 200 (location.assign).
// `ready` settles once the sign-in box is mounted, the token is on its way, or
// the page has shown the failure message.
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
  let gaveUp = false;
  let finishReady;
  const readySignal = new Promise((resolve) => { finishReady = resolve; });

  // One deadline covers the whole start-up: Clerk's script appearing, its
  // load(), and its sign-in box drawing into the mount element. Clerk loads
  // the box's UI on its own after mountSignIn returns, so a failure there is
  // only visible as a mount element that stays empty.
  const deadline = setTimeout(() => {
    if (sent || mount.childElementCount > 0) return;
    gaveUp = true;
    show(FAILED_MESSAGE, true);
    finishReady();
  }, timeoutMs);

  const fail = () => {
    clearTimeout(deadline);
    gaveUp = true;
    show(FAILED_MESSAGE, true);
  };

  async function hand(clerk) {
    // A box that drew after the deadline still works: signing in there moves
    // the status line on from the failure message.
    if (sent || !clerk.session) return;
    sent = true;
    clearTimeout(deadline);
    show(SIGNING_IN_MESSAGE, false);
    try {
      const token = await clerk.session.getToken();
      if (typeof token !== 'string' || token === '') throw new Error('no token');
      const response = await fetchImpl('/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        // Never follow a redirect: it could carry the token to another origin.
        redirect: 'error',
        body: JSON.stringify({ token }),
      });
      if (response.redirected || response.type === 'opaqueredirect') throw new Error('redirected');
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

  (async () => {
    try {
      const clerk = await waitForClerk(win, () => gaveUp);
      await clerk.load();
      if (gaveUp) return;
      if (clerk.session) {
        await hand(clerk);
        return;
      }
      clerk.addListener(() => { hand(clerk); });
      clerk.mountSignIn(mount, { forceRedirectUrl: '/auth/login' });
    } catch {
      if (!sent) fail();
    }
  })().then(() => finishReady());
  return { ready: readySignal };
}

if (typeof document !== 'undefined' && document.getElementById('clerk-sign-in')) {
  initAdminLogin(document, (...args) => fetch(...args), (url) => window.location.assign(url));
}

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
// report a session) before the page shows the failure message. Clerk can still
// finish after this: a box that draws later clears the message, and a session
// it reports later is still handed over.
const LOAD_TIMEOUT_MS = 15000;
const POLL_MS = 50;

// Resolves with window.Clerk once Clerk's script has defined it, however late;
// rejects when the script fails to load.
function waitForClerk(win) {
  return new Promise((resolve, reject) => {
    const script = win.document.querySelector('script[data-clerk-publishable-key]');
    const check = () => {
      if (win.Clerk) { clearInterval(timer); resolve(win.Clerk); }
    };
    const timer = setInterval(check, POLL_MS);
    if (script) {
      script.addEventListener('error', () => { clearInterval(timer); reject(new Error('Clerk did not load')); }, { once: true });
    }
    check();
  });
}

// The controls Clerk's sign-in box offers at every step: the email or code
// fields, and the Continue and provider buttons. Clerk's root, card, spinner
// or footer alone are not something anyone can sign in with.
const SIGN_IN_CONTROLS = 'input:not([type="hidden"]), button, select, textarea';
function hasSignInControl(mount) {
  return mount.querySelector(SIGN_IN_CONTROLS) !== null;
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

  let sent = false;        // the token has been handed over; its answer owns the status line
  let loadFailed = false;  // Clerk's script or load() failed; nothing will draw the box
  let pastDeadline = false;
  let boxSeen = false;
  let boxMissingShown = false;
  let finishReady;
  const readySignal = new Promise((resolve) => { finishReady = resolve; });

  // The status line follows the sign-in box for as long as the page is open.
  // Clerk draws the box on its own after mountSignIn returns, so what is inside
  // the mount element is the only sign of it. Clerk's outer root can stay while
  // the sign-in content inside it is empty or gone, so the box counts as usable
  // only while it holds a control someone can sign in with. Not usable after
  // the deadline, or no longer usable after it was, shows the failure message;
  // usable (again) clears that message.
  const reflectBox = () => {
    if (sent || loadFailed) return;
    if (hasSignInControl(mount)) {
      boxSeen = true;
      if (boxMissingShown) {
        boxMissingShown = false;
        show('', false);
      }
      finishReady();
    } else if (pastDeadline || boxSeen) {
      if (!boxMissingShown) {
        boxMissingShown = true;
        show(FAILED_MESSAGE, true);
      }
      finishReady();
    }
  };
  if (typeof win.MutationObserver === 'function') {
    new win.MutationObserver(reflectBox).observe(mount, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['type'],
    });
  }

  const deadline = setTimeout(() => {
    pastDeadline = true;
    reflectBox();
  }, timeoutMs);

  const fail = () => {
    clearTimeout(deadline);
    loadFailed = true;
    show(FAILED_MESSAGE, true);
    finishReady();
  };

  async function hand(clerk) {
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
      // A Clerk that finishes after the deadline still carries on here: an
      // existing session is handed over, otherwise the box is mounted.
      const clerk = await waitForClerk(win);
      await clerk.load();
      if (clerk.session) {
        await hand(clerk);
        return;
      }
      clerk.addListener(() => { hand(clerk); });
      clerk.mountSignIn(mount, { forceRedirectUrl: '/auth/login' });
      reflectBox();
    } catch {
      if (!sent) fail();
    }
  })().then(() => finishReady());
  return { ready: readySignal };
}

if (typeof document !== 'undefined' && document.getElementById('clerk-sign-in')) {
  initAdminLogin(document, (...args) => fetch(...args), (url) => window.location.assign(url));
}

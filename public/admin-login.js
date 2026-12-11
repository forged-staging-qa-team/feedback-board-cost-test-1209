// The Admin sign-in page script: mounts Clerk's own sign-in box and hands
// the session token to the server once. No credential fields of our own.
// The token is only ever sent to /auth/session; it is never logged or stored.

const MESSAGES = {
  forbidden: 'This Clerk account is not the admin for this board.',
  limited: 'Too many attempts. Please wait a few minutes and try again.',
  notSetUp: "Admin sign-in isn't set up yet.",
  failed: 'Sign-in failed. Please try again.',
  signingIn: 'Signing you in…',
};
const BY_STATUS = { 403: MESSAGES.forbidden, 429: MESSAGES.limited, 503: MESSAGES.notSetUp };

// doc, win, fetchImpl and getClerk are injectable for tests. Returns
// { fail, recover } so a later check (for a sign-in box that mounts but shows
// nothing) can report a failure and its recovery with the same fixed texts.
export function initAdminLogin({
  doc,
  win,
  fetchImpl,
  getClerk = () => win.Clerk,
  waitMs = 15000,
  pollMs = 50,
} = {}) {
  const mount = doc.getElementById('clerk-sign-in');
  const status = doc.getElementById('clerk-status');
  const alert = doc.getElementById('clerk-error');

  const showStatus = (text) => {
    status.textContent = text;
  };
  const fail = (text = MESSAGES.failed) => {
    status.textContent = '';
    alert.textContent = text;
    alert.hidden = false;
  };
  const recover = () => {
    alert.textContent = '';
    alert.hidden = true;
  };

  // One attempt per Clerk session id: while it is out, and after it ends.
  const attempted = new Set();
  let busy = false;

  async function send(clerk) {
    const session = clerk.session;
    if (!session || busy) return;
    const key = session.id ?? 'session';
    if (attempted.has(key)) return;
    attempted.add(key);
    busy = true;
    recover();
    showStatus(MESSAGES.signingIn);
    try {
      const token = await session.getToken();
      if (!token) throw new Error('no token');
      const res = await fetchImpl('/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
        credentials: 'same-origin',
        redirect: 'manual',
      });
      if (!res || res.type === 'opaqueredirect' || res.type === 'opaque' || res.redirected) {
        fail();
      } else if (res.status === 200) {
        win.location.assign('/admin');
        return;
      } else {
        fail(BY_STATUS[res.status] || MESSAGES.failed);
      }
    } catch {
      fail();
    } finally {
      busy = false;
    }
  }

  const waitForClerk = () =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const check = () => {
        let clerk;
        try {
          clerk = getClerk();
        } catch {
          clerk = undefined;
        }
        if (clerk) resolve(clerk);
        else if (Date.now() - started >= waitMs) reject(new Error('Clerk did not load'));
        else win.setTimeout(check, pollMs);
      };
      check();
    });

  (async () => {
    try {
      const clerk = await waitForClerk();
      await clerk.load();
      clerk.addListener(() => {
        send(clerk);
      });
      clerk.mountSignIn(mount);
      await send(clerk);
    } catch {
      fail();
    }
  })();

  return { fail, recover };
}

if (typeof document !== 'undefined' && document.getElementById('clerk-sign-in')) {
  initAdminLogin({ doc: document, win: window, fetchImpl: (...args) => fetch(...args) });
}

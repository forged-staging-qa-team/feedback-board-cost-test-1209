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
// Every message, failures included, goes in the status line as plain text.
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

  let failing = false;
  const showStatus = (text) => {
    failing = false;
    status.textContent = text;
  };
  const fail = (text = MESSAGES.failed) => {
    status.textContent = text;
    failing = true;
  };
  const recover = () => {
    if (failing) status.textContent = '';
    failing = false;
    if (alert) {
      alert.textContent = '';
      alert.hidden = true;
    }
  };

  // One request per Clerk session id, whether it is queued, out or has
  // ended. Every session Clerk reports (in the listener's payload or as
  // Clerk.session) is kept in a queue, in the order reported, and the queue
  // is sent one request at a time, so no reported session is ever dropped.
  const attempted = new Set();
  const queue = [];
  let busy = false;

  const report = (session) => {
    if (!session || typeof session.getToken !== 'function') return;
    const key = session.id ?? 'session';
    if (attempted.has(key)) return;
    attempted.add(key);
    queue.push(session);
  };

  async function post(session) {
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
      } else {
        fail(BY_STATUS[res.status] || MESSAGES.failed);
      }
    } catch {
      fail();
    }
  }

  async function drain(clerk) {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        // The session Clerk holds now, in case it changed without a report.
        report(clerk.session);
        const next = queue.shift();
        if (!next) break;
        await post(next);
      }
    } finally {
      busy = false;
    }
  }

  // Polls for Clerk's script. After waitMs without it the failure shows, but
  // polling goes on: a script that arrives late clears the failure and the
  // sign-in carries on as normal.
  const waitForClerk = () =>
    new Promise((resolve) => {
      const started = Date.now();
      let timedOut = false;
      const check = () => {
        let clerk;
        try {
          clerk = getClerk();
        } catch {
          clerk = undefined;
        }
        if (clerk) {
          if (timedOut) recover();
          resolve(clerk);
          return;
        }
        if (!timedOut && Date.now() - started >= waitMs) {
          timedOut = true;
          fail();
        }
        win.setTimeout(check, pollMs);
      };
      check();
    });

  (async () => {
    try {
      const clerk = await waitForClerk();
      await clerk.load();
      // Sessions are listened for and sent before and while the box mounts,
      // so one reported during mounting is not missed or delayed.
      clerk.addListener((resources) => {
        report(resources && resources.session);
        drain(clerk);
      });
      drain(clerk);
      await clerk.mountSignIn(mount);
    } catch {
      fail();
    }
  })();

  return { fail, recover };
}

if (typeof document !== 'undefined' && document.getElementById('clerk-sign-in')) {
  initAdminLogin({ doc: document, win: window, fetchImpl: (...args) => fetch(...args) });
}

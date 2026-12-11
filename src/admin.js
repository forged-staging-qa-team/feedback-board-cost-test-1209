import { escapeHtml } from './privacy.js';
import { NOTE_MAX, STATUSES, statusLabel } from '../public/status.js';
import { countChars } from '../public/validate.js';
import { describeChange, historyDateLabel } from '../public/admin-history.js';

export const page = (title, body, script = '') => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main>
    <h1>${title}</h1>${body}
  </main>
  <footer class="site-footer"><a href="/privacy">Privacy</a></footer>${script}
</body>
</html>
`;

// Every user-written value goes through escapeHtml; ids and statuses are
// checked values from the database.
function mergePart(id, others) {
  const choices = others
    .map((o) => `<option value="${Number(o.id)}">${escapeHtml(o.title)}</option>`)
    .join('');
  const off = others.length === 0 ? ' disabled' : '';
  return `
        <div class="admin-merge" data-id="${id}">
          <div class="field">
            <label for="merge-into-${id}">Merge this idea into</label>
            <select id="merge-into-${id}" aria-describedby="merge-error-${id}"${off}>
              <option value="">Choose the idea to keep</option>${choices}
            </select>
            <p id="merge-error-${id}" class="error" hidden></p>
          </div>
          <button type="button" class="secondary merge-open" id="merge-open-${id}"${off}>Merge\u2026</button>
          <div id="merge-confirm-${id}" class="merge-confirm" role="group" aria-labelledby="merge-confirm-text-${id}" tabindex="-1" hidden>
            <p id="merge-confirm-text-${id}"></p>
            <div class="merge-actions">
              <button type="button" class="merge-go">Merge</button>
              <button type="button" class="secondary merge-cancel">Cancel</button>
            </div>
          </div>
          <p id="merge-fail-${id}" class="error" role="alert" hidden></p>
        </div>`;
}

function ideaItem(idea, _index, all) {
  const id = Number(idea.id);
  const others = all.filter((o) => Number(o.id) !== id);
  const options = STATUSES.map(
    (s) => `<option value="${s.value}"${s.value === idea.status ? ' selected' : ''}>${escapeHtml(s.label)}</option>`,
  ).join('');
  return `
      <li data-id="${id}">
        <h3>${escapeHtml(idea.title)}</h3>
        <p class="admin-current">Current status: <span class="status-badge" data-status="${escapeHtml(idea.status)}">${escapeHtml(statusLabel(idea.status))}</span></p>
        <form class="admin-form" data-id="${id}" novalidate>
          <div class="field">
            <label for="status-${id}">Status</label>
            <select id="status-${id}" name="status" aria-describedby="status-error-${id}">${options}</select>
            <p id="status-error-${id}" class="error" hidden></p>
          </div>
          <div class="field">
            <label for="note-${id}">Public note</label>
            <textarea id="note-${id}" name="note" rows="3" autocomplete="off" aria-describedby="note-count-${id}">${escapeHtml(idea.note)}</textarea>
            <p id="note-count-${id}" class="counter">${countChars(idea.note)} / ${NOTE_MAX}</p>
            <p id="note-error-${id}" class="error" hidden></p>
          </div>
          <button type="submit">Save</button>
          <p id="saved-${id}" class="muted admin-saved" role="status"></p>
          <p id="save-error-${id}" class="error" role="alert" hidden></p>
        </form>${mergePart(id, others)}
      </li>`;
}

function historyItem(entry) {
  const lines = describeChange(entry).map((line) => `<span class="history-line">${escapeHtml(line)}</span>`).join('');
  return `
      <li>
        <strong class="history-title">${escapeHtml(entry.idea_title)}</strong>
        <span class="history-change">${lines}</span>${entry.changed_by_email ? `
        <span class="history-by">Changed by ${escapeHtml(entry.changed_by_email)}</span>` : ''}
        <time class="posted" datetime="${escapeHtml(entry.created_at)}">${escapeHtml(historyDateLabel(entry.created_at, { utc: true }))}</time>
      </li>`;
}

// The admin page, served only to the admin. `ideas` is every idea (id, title,
// status, note) and `history` every recorded change, newest first.
export function renderAdminPage({ ideas = [], history = [] } = {}) {
  return page('Admin', `
    <p><a class="back-link" href="/">Back to Ideas</a></p>
    <section aria-labelledby="admin-ideas-heading">
      <h2 id="admin-ideas-heading" tabindex="-1">Ideas</h2>
      <p id="admin-merged" class="muted admin-merged" role="status"></p>
      <p id="admin-ideas-empty" class="muted"${ideas.length > 0 ? ' hidden' : ''}>No ideas yet.</p>
      <ul id="admin-ideas" class="admin-list">${ideas.map(ideaItem).join('')}
      </ul>
    </section>
    <section aria-labelledby="admin-history-heading">
      <h2 id="admin-history-heading">History</h2>
      <p id="history-empty" class="muted"${history.length > 0 ? ' hidden' : ''}>No changes yet.</p>
      <p id="history-error" class="error" role="alert" hidden></p>
      <ol id="history-list" class="admin-list">${history.map(historyItem).join('')}
      </ol>
    </section>`, '\n  <script type="module" src="/admin.js"></script>');
}

// The small result pages of /auth/login and /auth/callback: a heading, one
// fixed message and the way back. Both strings are fixed text from the server.
export function renderAuthPage(title, message) {
  return page(escapeHtml(title), `
    <p>${escapeHtml(message)}</p>
    <p><a href="/">Back to Ideas</a></p>`);
}

// The admin sign-in page at /auth/login: Clerk's own sign-in box mounts in
// #clerk-sign-in and public/admin-login.js (which shows its messages in
// #login-status) hands the session token to the
// server. `frontendApi` is the Clerk frontend API host decoded from the
// publishable key (src/clerk.js); both values are HTML-escaped attribute
// values and nothing from the request goes into the page.
export function renderClerkLoginPage({ publishableKey, frontendApi }) {
  const key = escapeHtml(publishableKey);
  const src = escapeHtml(`https://${frontendApi}/npm/@clerk/clerk-js@5/dist/clerk.browser.js`);
  return page('Admin sign-in', `
    <div id="clerk-sign-in" class="clerk-mount"></div>
    <p id="login-status" class="login-status" role="status" aria-live="polite"></p>
    <p><a class="back-link" href="/">Back to Ideas</a></p>`,
  `
  <script async crossorigin="anonymous" data-clerk-publishable-key="${key}" src="${src}"></script>
  <script type="module" src="/admin-login.js"></script>`);
}

// What anyone else gets: a plain message and no admin content.
export function renderAdminDenied(status) {
  const message = status === 401 ? 'Sign in as the admin to see this page.' : 'Only the admin can see this page.';
  return page('Not available', `
    <p>${message}</p>
    <p><a href="/">Back to Ideas</a></p>`);
}

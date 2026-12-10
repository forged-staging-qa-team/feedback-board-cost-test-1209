import { escapeHtml } from './privacy.js';
import { NOTE_MAX, STATUSES, statusLabel } from '../public/status.js';
import { countChars } from '../public/validate.js';
import { describeChange, historyDateLabel } from '../public/admin-history.js';

const page = (title, body, script = '') => `<!doctype html>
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
function ideaItem(idea) {
  const id = Number(idea.id);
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
        </form>
      </li>`;
}

function historyItem(entry) {
  const lines = describeChange(entry).map((line) => `<span class="history-line">${escapeHtml(line)}</span>`).join('');
  return `
      <li>
        <strong class="history-title">${escapeHtml(entry.idea_title)}</strong>
        <span class="history-change">${lines}</span>
        <time class="posted" datetime="${escapeHtml(entry.created_at)}">${escapeHtml(historyDateLabel(entry.created_at, { utc: true }))}</time>
      </li>`;
}

// The admin page, served only to the admin. `ideas` is every idea (id, title,
// status, note) and `history` every recorded change, newest first.
export function renderAdminPage({ ideas = [], history = [] } = {}) {
  return page('Admin', `
    <p><a class="back-link" href="/">Back to Ideas</a></p>
    <section aria-labelledby="admin-ideas-heading">
      <h2 id="admin-ideas-heading">Ideas</h2>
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

// What anyone else gets: a plain message and no admin content.
export function renderAdminDenied(status) {
  const message = status === 401 ? 'Sign in as the admin to see this page.' : 'Only the admin can see this page.';
  return page('Not available', `
    <p>${message}</p>
    <p><a href="/">Back to Ideas</a></p>`);
}

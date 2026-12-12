import { escapeHtml } from './privacy.js';

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// "Done Dec 10" in the current year, "Done Dec 10, 2025" otherwise. UTC only,
// so the label never depends on the server's time zone.
export function doneLabel(date, now = new Date()) {
  const base = `Done ${SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
  return date.getUTCFullYear() === now.getUTCFullYear() ? base : `${base}, ${date.getUTCFullYear()}`;
}

const monthHeading = (date) => `${LONG_MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;

// Full HTML of the public changelog. `ideas` are rows { id, title, note,
// done_at } already ordered newest done first. Rows are grouped by the UTC
// month of done_at, in the order they come. A row whose done_at is not a real
// date cannot be placed in a month, so it is left out. Every value is
// HTML-escaped.
export function renderChangelogPage(ideas = [], now = new Date()) {
  const months = [];
  for (const idea of ideas) {
    const date = new Date(idea.done_at);
    if (idea.done_at == null || idea.done_at === '' || Number.isNaN(date.getTime())) continue;
    const heading = monthHeading(date);
    let month = months.at(-1);
    if (!month || month.heading !== heading) {
      month = { heading, items: [] };
      months.push(month);
    }
    const note = typeof idea.note === 'string' && idea.note.trim() !== '' ? `
          <p class="changelog-note">${escapeHtml(idea.note)}</p>` : '';
    month.items.push(`
        <li>
          <h3>${escapeHtml(idea.title)}</h3>${note}
          <p class="changelog-date"><time datetime="${escapeHtml(date.toISOString())}">${escapeHtml(doneLabel(date, now))}</time></p>
        </li>`);
  }

  const body = months.length
    ? months.map((m) => `
    <section class="changelog-month">
      <h2>${escapeHtml(m.heading)}</h2>
      <ul class="changelog-list">${m.items.join('')}
      </ul>
    </section>`).join('')
    : `
    <p class="changelog-empty">Nothing is done yet. Check back soon.</p>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Changelog</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main>
    <h1>Changelog</h1>${body}
  </main>
  <footer class="site-footer"><a href="/">Ideas</a> <a href="/privacy">Privacy</a><span class="site-footer-text">Feedback Board, built with Forged</span></footer>
</body>
</html>
`;
}

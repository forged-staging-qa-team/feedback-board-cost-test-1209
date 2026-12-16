import defaultSettings from './site-settings.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The address as a mailto URL: percent-encoded so characters such as # ? % &
// stay part of the recipient instead of starting a fragment or a query. Only
// the last @ separates the local part from the domain (a domain has no @), so
// it alone stays literal; any @ before it, as in "privacy@team"@example.com,
// belongs to the local part and is encoded as %40. HTML-escape the result
// before putting it in an attribute.
export function mailtoHref(email) {
  const address = email.toWellFormed();
  const at = address.lastIndexOf('@');
  if (at === -1) return `mailto:${encodeURIComponent(address)}`;
  return `mailto:${encodeURIComponent(address.slice(0, at))}@${encodeURIComponent(address.slice(at + 1))}`;
}

const clean = (value) => (typeof value === 'string' ? value.trim() : '');

// "2026-12-09" -> "Dec 9, 2026", or '' when it is not a real date.
export function lastUpdatedLabel(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean(value));
  if (!m) return '';
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return '';
  return `${MONTHS[month - 1]} ${day}, ${year}`;
}

// Full HTML of the privacy page. `settings` is { companyName, contactEmail,
// lastUpdated }; every value is HTML-escaped. The text describes only what the
// code does: keep it in step with src/auth.js, src/attempt-limit.js and src/db.js.
export function renderPrivacyPage(settings = defaultSettings, { weather = false } = {}) {
  const name = clean(settings?.companyName);
  const email = clean(settings?.contactEmail);
  const updated = lastUpdatedLabel(settings?.lastUpdated);
  const mail = email ? `<a href="${escapeHtml(mailtoHref(email))}" class="contact-email">${escapeHtml(email)}</a>` : '';

  const sections = [];
  sections.push(`
    <p>This page describes what this app collects about you and what it does with it.</p>`);

  sections.push(`
    <h2>What we collect</h2>
    <ul>
      <li><strong>Your email address</strong>, when you create an account.</li>
      <li><strong>Your password</strong>, when you create an account. We keep it only in scrambled, hashed form, never as you typed it.</li>
      <li><strong>When your account was created.</strong></li>
      <li><strong>A sign-in cookie</strong>, when you sign in. It holds a random token; we keep only a hash of the token, with the time your sign-in started and when it expires.</li>
      <li><strong>Your network address</strong>, when you sign up or sign in. The app records sign-up and sign-in attempts per address, in its memory only, to limit repeated attempts. It is never written to disk.</li>
      <li><strong>The ideas people post</strong>: the title, the description and the time posted. Posting an idea asks for no name or email, and the app does not link an idea to an account. Whatever you write in the title or description is shown to everyone, so leave out anything that identifies you.</li>
      <li><strong>Each idea's status and optional note</strong>: Each idea has a status and may have a note written by the admin. Both are public, like the idea itself: the app sends them with each idea to anyone who loads the list of ideas. The app also keeps a private record of each change to an idea's status or note (the idea, the status and note before and after, and the time). The record also notes which admin account made each status or note change, and has no separate field for a network address. Changes recorded before this was added show no account. The record is private, and only the admin can see it. A note is free text the admin writes, so it can name or describe a person, and the record keeps each wording it had.</li>
      <li><strong>Merged ideas</strong>: The admin can merge a duplicate idea into another one. The duplicate is then no longer shown to anyone, but it is kept. The private record that only the admin can see also notes each merge: which idea was merged into which, and when. A vote on a merged idea counts on the kept idea.</li>
    </ul>`);

  sections.push(`
    <h2>Why we collect it</h2>
    <ul>
      <li>Your email address and password let you sign in. Your email address is also shown to you in the account bar while you are signed in.</li>
      <li>The time your account was created is stored as part of your account record. The app makes no other use of it today.</li>
      <li>The sign-in cookie keeps you signed in as you move around the page.</li>
      <li>Your network address is used only to limit repeated sign-up and sign-in attempts.</li>
      <li>The status and note let the admin say where each idea stands. The private record of changes lets the admin see what changed and when.</li>
      <li>Ideas are collected to show them on the page for everyone to read.</li>
    </ul>`);

  sections.push(`
    <h2>Who else receives it</h2>
    <p>The app sends none of this to outside services. It has no analytics, no outside sign-in and does not send email.</p>${weather ? `
    <p>To show today's weather on the Ideas page, the server looks up the weather for one fixed place, chosen by the site owner, at OpenWeatherMap. Nothing about you (no network address, account, email or idea) is sent to OpenWeatherMap.</p>` : ''}`);

  sections.push(`
    <h2>How long we keep it</h2>
    <ul>
      <li>Your sign-in ends when you sign out, or after 30 days.</li>
      <li>Each sign-up or sign-in attempt the limit records, with your network address, is forgotten 15 minutes after it was made. Your network address is forgotten with its last recorded attempt. Attempts the limit itself refuses, and attempts from a new address while the limit is already tracking as many addresses as it can, are not recorded at all. Once an attempt is recorded, it stays recorded even if the app then turns it down, for example for a wrong password. Recorded attempts are kept only in memory and are lost when the app restarts.</li>
      <li>Accounts (email address, hashed password and creation time) and ideas are kept until you ask us to delete them. The private record of status and note changes is kept as long as the ideas are; the app never deletes ideas.</li>
    </ul>`);

  sections.push(`
    <h2>Your choices</h2>
    <p>The app has no way for you to change or delete your account or an idea yourself. You can ask us to change or delete them${email ? ` by emailing ${mail}` : ''}.</p>
    <p>You can sign out at any time, which ends your sign-in on that browser. You can also block or delete the sign-in cookie in your browser settings; you will then need to sign in again.</p>`);

  if (email) {
    sections.push(`
    <h2>Contact us</h2>
    <p>${name ? `${escapeHtml(name)}: ` : 'Email us at '}${mail}</p>`);
  }

  if (updated) {
    sections.push(`
    <h2>Last updated</h2>
    <p>Last updated ${escapeHtml(updated)}</p>`);
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Privacy</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main>
    <h1>Your privacy</h1>${sections.join('')}
  </main>
  <footer class="site-footer"><a href="/privacy">Privacy</a></footer>
</body>
</html>
`;
}

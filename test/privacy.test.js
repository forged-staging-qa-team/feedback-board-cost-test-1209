import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { lastUpdatedLabel, mailtoHref, renderPrivacyPage } from '../src/privacy.js';
import realSettings from '../src/site-settings.js';

const get = (siteSettings) => request(createApp({ db: openDatabase(':memory:'), siteSettings })).get('/privacy');
const withEmail = { companyName: 'Acme Co', contactEmail: 'privacy@acme.example', lastUpdated: '2026-12-09' };
const noEmail = { companyName: '', contactEmail: '', lastUpdated: '2026-12-09' };

describe('GET /privacy', () => {
  it('is a full HTML page titled Privacy with the Ideas page stylesheet and layout', async () => {
    const res = await get(withEmail);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toMatch(/<title>Privacy<\/title>/);
    expect(res.text).toMatch(/<h1>Your privacy<\/h1>/);
    expect(res.text).toContain('<link rel="stylesheet" href="/styles.css">');
    expect(res.text).toMatch(/<main>[\s\S]*<h1>Your privacy<\/h1>/);
  });

  it('has a footer link to /privacy', async () => {
    const res = await get(withEmail);
    expect(res.text).toMatch(/<footer[^>]*>\s*<a href="\/privacy">Privacy<\/a>\s*<\/footer>/);
  });

  it('is served before the static files and is not an API route', async () => {
    const res = await get(withEmail);
    expect(res.text).not.toMatch(/Share an idea/);
  });

  it('lists each piece of data the code collects', async () => {
    const { text } = await get(withEmail);
    expect(text).toContain('<h2>What we collect</h2>');
    const section = text.split('<h2>What we collect</h2>')[1].split('<h2>')[0];
    expect(section).toMatch(/email address/);
    expect(section).toMatch(/password[\s\S]*scrambled, hashed form/);
    expect(section).toMatch(/When your account was created/);
    expect(section).toMatch(/sign-in cookie[\s\S]*random token[\s\S]*hash of the token/);
    expect(section).toMatch(/network address[\s\S]*memory only[\s\S]*never written to disk/);
    expect(section).toMatch(/ideas people post[\s\S]*title[\s\S]*description[\s\S]*time posted/);
    expect(section).toMatch(/asks for no name or email, and the app does not link an idea to an account/);
    expect(section).toMatch(/title or description is shown to everyone/);
    expect(section).not.toMatch(/not linked to anyone|anonymous/i);
  });

  it('says why, who else receives it, how long, and what choices exist', async () => {
    const { text } = await get(withEmail);
    for (const h of ['Why we collect it', 'Who else receives it', 'How long we keep it', 'Your choices']) {
      expect(text).toContain(`<h2>${h}</h2>`);
    }
    expect(text).toMatch(/sends none of this to outside services/);
    expect(text).toMatch(/sign out, or after 30 days/);
    const keep = text.split('<h2>How long we keep it</h2>')[1].split('<h2>')[0];
    // Retention is stated only for the attempts the limit records: refused
    // attempts, and attempts from a new address while the limit is full, are
    // never recorded, so no line may say every attempt is counted or kept.
    expect(keep).toMatch(/Each sign-up or sign-in attempt the limit records, with your network address, is forgotten 15 minutes after it was made\./);
    expect(keep).toMatch(/Your network address is forgotten with its last recorded attempt\./);
    // Only the limiter's own refusals go unrecorded: a same-origin attempt is
    // recorded before its body or password is checked, so a page saying
    // refused attempts in general are not recorded would be false.
    expect(keep).toMatch(/Attempts the limit itself refuses, and attempts from a new address while the limit is already tracking as many addresses as it can, are not recorded at all\./);
    // An attempt the limit lets through is not always recorded: a new address
    // while the limit is full goes through untracked. So the page only says a
    // recorded attempt stays recorded when the app then turns it down.
    expect(keep).toMatch(/Once an attempt is recorded, it stays recorded even if the app then turns it down, for example for a wrong password\./);
    expect(keep).not.toMatch(/lets through is recorded/);
    expect(keep).not.toMatch(/Refused attempts/);
    expect(keep).toMatch(/Recorded attempts are kept only in memory and are lost when the app restarts\./);
    expect(keep).not.toMatch(/Each sign-up or sign-in attempt is counted/);
    expect(keep).not.toMatch(/after your last sign-up or sign-in attempt/);
    expect(keep).not.toMatch(/\b(every|all) (sign-up or sign-in )?attempts?\b/i);
    const collect = text.split('<h2>What we collect</h2>')[1].split('<h2>')[0];
    expect(collect).toMatch(/network address[\s\S]*records? sign-up and sign-in attempts/);
    expect(collect).not.toMatch(/count attempts per address/);
    expect(text).not.toMatch(/at most 15 minutes/);
    expect(text).toMatch(/kept until you ask us to delete them/);
    expect(text).toMatch(/no way for you to change or delete your account or an idea yourself/);
  });

  it('says the account creation time is only stored with the account, with no other use', async () => {
    const { text } = await get(withEmail);
    const why = text.split('<h2>Why we collect it</h2>')[1].split('<h2>')[0];
    expect(why).toMatch(/The time your account was created is stored as part of your account record\. The app makes no other use of it today\./);
  });

  it('lets long contact addresses wrap instead of widening the page', async () => {
    const css = (await request(createApp({ db: openDatabase(':memory:') })).get('/styles.css')).text;
    expect(css).toMatch(/\.contact-email\s*\{[^}]*overflow-wrap:\s*anywhere/);
    for (const email of ['privacyrequestanddataprotectionofficer@internationalcompany.example', 'a@b.example', '"x@y"@[192.0.2.1]']) {
      const { text } = await get({ ...withEmail, contactEmail: email });
      const links = [...text.matchAll(/<a [^>]*href="mailto:[^"]*"[^>]*>/g)].map((m) => m[0]);
      expect(links.length).toBe(2);
      for (const a of links) expect(a).toMatch(/class="contact-email"/);
    }
  });

  it('with the email set, shows Contact us with the name and a mailto link', async () => {
    const { text } = await get(withEmail);
    const contact = text.split('<h2>Contact us</h2>')[1].split('<h2>')[0];
    expect(contact).toContain('Acme Co');
    expect(contact).toContain('<a href="mailto:privacy@acme.example" class="contact-email">privacy@acme.example</a>');
    expect(text).toMatch(/You can ask us to change or delete them by emailing <a href="mailto:privacy@acme.example" class="contact-email">/);
  });

  it('with the email empty, leaves out Contact us and every email wording', async () => {
    const { text } = await get(noEmail);
    expect(text).not.toContain('Contact us');
    expect(text.split("<footer")[0]).not.toMatch(/mailto|email us|Email us|undefined|null|\[object|{{|<a /);
    expect(text).not.toMatch(/emailing|by email/);
    expect(text).toContain('<h2>Your choices</h2>');
    // People can still ask for changes or deletion, without email wording.
    expect(text).toMatch(/kept until you ask us to delete them/);
    expect(text).toMatch(/You can ask us to change or delete them\./);
  });

  it('treats missing or whitespace settings as empty', async () => {
    for (const s of [undefined, {}, { companyName: '  ', contactEmail: '  ' }]) {
      const { text } = await get(s ?? {});
      expect(text).not.toContain('Contact us');
      expect(text).not.toMatch(/undefined|null/);
    }
  });

  it('escapes settings values', async () => {
    const { text } = await get({ companyName: '<script>alert(1)</script>', contactEmail: '"><img src=x onerror=1>@a.example', lastUpdated: '2026-12-09' });
    expect(text).not.toContain('<script>alert');
    expect(text).not.toContain('<img');
    expect(text).toContain('&lt;script&gt;');
  });

  it('percent-encodes the mailto address so reserved characters stay in the recipient', async () => {
    const cases = [
      ['privacy#team@example.com', 'mailto:privacy%23team@example.com'],
      ['a?cc=x@example.com', 'mailto:a%3Fcc%3Dx@example.com'],
      ['100%real@example.com', 'mailto:100%25real@example.com'],
      ['a&b@example.com', 'mailto:a%26b@example.com'],
      ['a/b@example.com', 'mailto:a%2Fb@example.com'],
      ['"a b"@example.com', 'mailto:%22a%20b%22@example.com'],
      ['jos\u00e9@example.com', 'mailto:jos%C3%A9@example.com'],
      ['privacy@acme.example', 'mailto:privacy@acme.example'],
      ['first.last+tag@sub.example.com', 'mailto:first.last%2Btag@sub.example.com'],
      // Only the last @ separates the domain; any @ before it is part of a
      // quoted local part and is percent-encoded.
      ['"privacy@team"@example.com', 'mailto:%22privacy%40team%22@example.com'],
      ['"a@b@c"@example.com', 'mailto:%22a%40b%40c%22@example.com'],
      ['"@"@example.com', 'mailto:%22%40%22@example.com'],
      ['"x@y"@[192.0.2.1]', 'mailto:%22x%40y%22@%5B192.0.2.1%5D'],
    ];
    for (const [email, href] of cases) {
      const { text } = await get({ ...noEmail, contactEmail: email });
      const hrefs = [...text.matchAll(/href="(mailto:[^"]*)"/g)].map((m) => m[1].replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
      expect(hrefs.length).toBeGreaterThan(0);
      for (const h of hrefs) {
        expect(h).toBe(href);
        const url = new URL(h);
        expect(url.hash).toBe('');
        expect(url.search).toBe('');
        expect(decodeURIComponent(url.pathname)).toBe(email);
      }
      // The visible text is the address as written, HTML-escaped.
      expect(text).toContain(`>${email.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}</a>`);
    }
    expect(mailtoHref('privacy#team@example.com')).toBe('mailto:privacy%23team@example.com');
    // With no @ at all there is no separator to keep literal.
    expect(mailtoHref('privacy')).toBe('mailto:privacy');
    expect(mailtoHref('"privacy@team"@example.com').match(/@/g)).toHaveLength(1);
  });

  it('shows Last updated month first', async () => {
    const { text } = await get(withEmail);
    expect(text).toContain('Last updated Dec 9, 2026');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}|\d+\/\d+\/\d+/);
  });

  it('describes statuses, public notes and the admin-only change record', async () => {
    const { text } = await get(noEmail);
    const collect = text.split('<h2>What we collect</h2>')[1].split('<h2>')[0];
    expect(collect).toContain('Each idea has a status and may have a note written by the admin.');
    expect(collect).toContain('Both are public, like the idea itself: the app sends them with each idea to anyone who loads the list of ideas.');
    const why = text.split('<h2>Why we collect it</h2>')[1].split('<h2>')[0];
    expect(why).toContain('The status and note let the admin say where each idea stands.');
    expect(collect).toContain("a private record of each change to an idea's status or note (the idea, the status and note before and after, and the time)");
    expect(collect).toContain('The record also notes which admin account made each status or note change, and has no separate field for a network address. Changes recorded before this was added show no account. The record is private, and only the admin can see it.');
    // A note is free text, so the page must not claim the note or the record
    // can never identify someone.
    expect(collect).toContain('A note is free text the admin writes, so it can name or describe a person, and the record keeps each wording it had.');
    const keep = text.split('<h2>How long we keep it</h2>')[1].split('<h2>')[0];
    expect(keep).toContain('The private record of status and note changes is kept as long as the ideas are; the app never deletes ideas.');
    expect(text).not.toMatch(/changelog/i);
    expect(text).toMatch(/admin can merge a duplicate idea into another one/);
    expect(text).toMatch(/no longer shown to anyone, but it is kept/);
    expect(text).toMatch(/notes each merge: which idea was merged into which, and when/);
  });

  it('claims no display, field or subject the code does not have for statuses and notes', async () => {
    for (const settings of [noEmail, withEmail]) {
      const { text } = await get(settings);
      // The Ideas page does not draw statuses or notes yet (public/app.js).
      expect(text).not.toMatch(/shows? (a|its|the) status|may show a (public )?note|badge/i);
      // The record names the admin account and its note text can
      // still identify someone, so no blanket claim about its contents.
      expect(text).not.toMatch(/holds no account|holds no email|not about you|None of this is collected from you/i);
      expect(text).not.toMatch(/cannot identify|does not identify/i);
      // The text that must stay true still does.
      expect(text).toMatch(/only the admin can see it/);
      expect(text).toMatch(/kept as long as the ideas are/);
    }
  });

  it('shows the build date in the real settings', () => {
    expect(realSettings.lastUpdated).toBe('2026-12-10');
  });

  it('leaves out Last updated when the date is not valid', async () => {
    const { text } = await get({ ...noEmail, lastUpdated: '2026-13-40' });
    expect(text).not.toContain('Last updated');
  });

  it('makes no compliance claims, legal bases, banners or promises', async () => {
    const { text } = await get(withEmail);
    expect(text).not.toMatch(/GDPR|CCPA|HIPAA|complian|legal basis|legitimate interest|consent|banner|terms of service|never sell|encrypted|at rest/i);
  });

  it('works with the real settings file, which names no company or email yet', async () => {
    const res = await request(createApp({ db: openDatabase(':memory:') })).get('/privacy');
    expect(res.status).toBe(200);
    const choices = res.text.split('<h2>Your choices</h2>')[1].split('<h2>')[0];
    expect(choices).toMatch(/You can ask us to change or delete them\./);
    expect(res.text).toMatch(/kept until you ask us to delete them/);
    expect(res.text).not.toContain('Contact us');
    expect(res.text).not.toMatch(/mailto|emailing/);
    expect(res.text).toContain(`Last updated ${lastUpdatedLabel(realSettings.lastUpdated)}`);
    expect(res.text).not.toMatch(/undefined|null/);
  });
});

describe('lastUpdatedLabel', () => {
  it('formats month first', () => {
    expect(lastUpdatedLabel('2026-12-09')).toBe('Dec 9, 2026');
    expect(lastUpdatedLabel('2027-01-31')).toBe('Jan 31, 2027');
  });
  it('rejects invalid dates', () => {
    for (const v of ['', 'Dec 9', '2026-02-30', 5, null]) expect(lastUpdatedLabel(v)).toBe('');
  });
});

describe('GET /privacy weather sentence', () => {
  const page = (extra) => request(createApp({ db: openDatabase(':memory:'), siteSettings: withEmail, ...extra })).get('/privacy');
  const section = (t) => t.split('<h2>Who else receives it</h2>')[1].split('<h2>')[0];

  it('adds the OpenWeatherMap sentence inside Who else receives it when weather is on', async () => {
    const res = await page({ weather: { get: async () => null } });
    const s = section(res.text);
    expect(s).toContain('The app sends none of this to outside services. It has no analytics, no outside sign-in and does not send email.');
    expect(s).toMatch(/looks up the weather for one fixed place[^<]*at OpenWeatherMap/);
    expect(s).toMatch(/Nothing about you \(no network address, account, email or idea\) is sent to OpenWeatherMap/);
  });

  it('is exactly the flagless page, with no weather mention, when weather is off', async () => {
    const res = await page({});
    expect(res.text).toBe(renderPrivacyPage(withEmail));
    expect(res.text).not.toMatch(/OpenWeatherMap|weather/i);
  });
});

import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { lastUpdatedLabel } from '../src/privacy.js';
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
    expect(res.text).toMatch(/<h1>Privacy<\/h1>/);
    expect(res.text).toContain('<link rel="stylesheet" href="/styles.css">');
    expect(res.text).toMatch(/<main>[\s\S]*<h1>Privacy<\/h1>/);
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
    expect(section).toMatch(/without a name, email or account/);
  });

  it('says why, who else receives it, how long, and what choices exist', async () => {
    const { text } = await get(withEmail);
    for (const h of ['Why we collect it', 'Who else receives it', 'How long we keep it', 'Your choices']) {
      expect(text).toContain(`<h2>${h}</h2>`);
    }
    expect(text).toMatch(/sends none of this to outside services/);
    expect(text).toMatch(/sign out, or after 30 days/);
    expect(text).toMatch(/at most 15 minutes, only in memory/);
    expect(text).toMatch(/kept until you ask us to delete them/);
    expect(text).toMatch(/no way for you to change or delete your account or an idea yourself/);
  });

  it('with the email set, shows Contact us with the name and a mailto link', async () => {
    const { text } = await get(withEmail);
    const contact = text.split('<h2>Contact us</h2>')[1].split('<h2>')[0];
    expect(contact).toContain('Acme Co');
    expect(contact).toContain('<a href="mailto:privacy@acme.example">privacy@acme.example</a>');
    expect(text).toMatch(/To ask us to change or delete something, email <a href="mailto:privacy@acme.example">/);
  });

  it('with the email empty, leaves out Contact us and every email wording', async () => {
    const { text } = await get(noEmail);
    expect(text).not.toContain('Contact us');
    expect(text).not.toMatch(/mailto|email us|Email us|undefined|null|\[object|{{|<a /);
    expect(text).not.toMatch(/ask us to/);
    expect(text).toContain('<h2>Your choices</h2>');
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

  it('shows Last updated month first', async () => {
    const { text } = await get(withEmail);
    expect(text).toContain('Last updated Dec 9, 2026');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}|\d+\/\d+\/\d+/);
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

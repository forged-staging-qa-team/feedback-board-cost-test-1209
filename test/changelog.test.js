import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { renderChangelogPage, doneLabel } from '../src/changelog.js';

let db, app;
beforeEach(() => {
  db = openDatabase(':memory:');
  app = createApp({ db });
});

const add = (title, { status = 'done', note = '', doneAt = null } = {}) =>
  Number(
    db
      .prepare('INSERT INTO ideas (title, description, created_at, status, note, done_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(title, 'desc', '2020-01-01T00:00:00.000Z', status, note, doneAt).lastInsertRowid,
  );
const page = async () => (await request(app).get('/changelog')).text;
const headings = (html) => [...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]);
const titles = (html) => [...html.matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1]);
const NOW = new Date('2026-12-15T12:00:00Z');

describe('GET /changelog', () => {
  it('is public and titled Changelog', async () => {
    const res = await request(app).get('/changelog');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.text).toContain('<title>Changelog</title>');
    expect(res.text).toContain('<h1>Changelog</h1>');
    expect(res.text).toContain('href="/styles.css"');
    expect(res.text).toContain('<a href="/privacy">Privacy</a>');
    expect(res.text).toContain('<a href="/">Ideas</a>');
    expect(res.text).toContain('Feedback Board, built with Forged</span></footer>');
  });

  it('shows the empty message and no month headings without Done ideas', async () => {
    add('Planned one', { status: 'planned' });
    const html = await page();
    expect(html).toContain('Nothing is done yet. Check back soon.');
    expect(headings(html)).toEqual([]);
    expect(titles(html)).toEqual([]);
  });

  it('lists only Done ideas, newest month first and newest done first within a month', async () => {
    add('Old', { doneAt: '2025-03-05T10:00:00.000Z' });
    add('Dec early', { doneAt: '2026-12-02T10:00:00.000Z' });
    add('Dec late', { doneAt: '2026-12-10T10:00:00.000Z' });
    add('Nov', { doneAt: '2026-11-20T10:00:00.000Z' });
    add('Planned', { status: 'planned' });
    add('Under review', { status: 'under_review' });
    add('Left Done', { status: 'planned', doneAt: null });
    const html = await page();
    expect(headings(html)).toEqual(['December 2026', 'November 2026', 'March 2025']);
    expect(titles(html)).toEqual(['Dec late', 'Dec early', 'Nov', 'Old']);
  });

  it('breaks ties in done time by newest id first', async () => {
    add('First', { doneAt: '2026-12-10T10:00:00.000Z' });
    add('Second', { doneAt: '2026-12-10T10:00:00.000Z' });
    expect(titles(await page())).toEqual(['Second', 'First']);
  });

  it('groups by UTC month at a month boundary', async () => {
    add('Last minute', { doneAt: '2026-11-30T23:30:00.000Z' });
    add('First minute', { doneAt: '2026-12-01T00:00:00.000Z' });
    const html = await page();
    expect(headings(html)).toEqual(['December 2026', 'November 2026']);
    expect(titles(html)).toEqual(['First minute', 'Last minute']);
    expect(html).toContain('Nov 30');
  });

  it('drops an idea that leaves Done', async () => {
    const id = add('Goes away', { doneAt: '2026-12-10T10:00:00.000Z' });
    expect(titles(await page())).toEqual(['Goes away']);
    db.prepare("UPDATE ideas SET status = 'planned', done_at = NULL WHERE id = ?").run(id);
    expect(titles(await page())).toEqual([]);
  });

  it('escapes HTML in titles and notes', async () => {
    add('<script>alert(1)</script>', { note: '<img src=x onerror=1> & "q"', doneAt: '2026-12-10T10:00:00.000Z' });
    const html = await page();
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=1&gt; &amp; &quot;q&quot;');
  });

  it('does not expose votes, users or history', async () => {
    add('Done', { doneAt: '2026-12-10T10:00:00.000Z' });
    const html = await page();
    expect(html).not.toMatch(/vote|history|admin@/i);
  });
});

describe('renderChangelogPage', () => {
  it('shows the note only when not empty and keeps it as plain text', () => {
    const html = renderChangelogPage(
      [
        { id: 2, title: 'With note', note: 'line one\nline two', done_at: '2026-12-10T10:00:00.000Z' },
        { id: 1, title: 'No note', note: '  ', done_at: '2026-12-09T10:00:00.000Z' },
      ],
      NOW,
    );
    expect(html).toContain('<p class="changelog-note">line one\nline two</p>');
    expect(html.match(/changelog-note/g)).toHaveLength(1);
  });

  it('writes the done date month first in UTC with a datetime, and the year only when not current', () => {
    const html = renderChangelogPage(
      [
        { id: 2, title: 'A', note: '', done_at: '2026-12-10T23:59:00.000Z' },
        { id: 1, title: 'B', note: '', done_at: '2025-04-15T00:30:00.000Z' },
      ],
      NOW,
    );
    expect(html).toContain('<time datetime="2026-12-10T23:59:00.000Z">Done Dec 10</time>');
    expect(html).toContain('<time datetime="2025-04-15T00:30:00.000Z">Done Apr 15, 2025</time>');
    expect(doneLabel(new Date('2026-01-01T00:00:00Z'), NOW)).toBe('Done Jan 1');
  });

  it('never shows Invalid Date for an unreadable done date', () => {
    const html = renderChangelogPage(
      [
        { id: 2, title: 'Bad', note: '', done_at: 'not a date' },
        { id: 1, title: 'Good', note: '', done_at: '2026-12-10T10:00:00.000Z' },
      ],
      NOW,
    );
    expect(html).not.toContain('Invalid');
    expect(html).not.toContain('NaN');
    expect(html).toContain('Good');
  });

  it('shows the empty message for no rows', () => {
    const html = renderChangelogPage([], NOW);
    expect(html).toContain('Nothing is done yet. Check back soon.');
    expect(html).not.toContain('<h2>');
  });
});

describe('time zone', () => {
  it('groups by UTC whatever the process time zone', async () => {
    const before = process.env.TZ;
    process.env.TZ = 'Pacific/Auckland';
    try {
      add('Edge', { doneAt: '2026-11-30T23:30:00.000Z' });
      expect(headings(await page())).toEqual(['November 2026']);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

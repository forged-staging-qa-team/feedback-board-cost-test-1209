import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { gzipSync, deflateSync } from 'node:zlib';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { TITLE_MAX, DESCRIPTION_MAX, validateIdea } from '../public/validate.js';

let db, app;
beforeEach(() => {
  db = openDatabase(':memory:');
  app = createApp({ db });
});
const rows = () => db.prepare('SELECT * FROM ideas ORDER BY id').all();
const post = (body) => request(app).post('/api/ideas').send(body);
// Columns POST /api/ideas does not name; the schema defaults fill them in.
const NEW_IDEA_DEFAULTS = { status: 'under_review', note: '', done_at: null, merged_into: null, summary: null };

describe('validateIdea', () => {
  it('exports the caps', () => {
    expect(TITLE_MAX).toBe(100);
    expect(DESCRIPTION_MAX).toBe(500);
  });
  it('counts code points, so an emoji counts once', () => {
    expect(validateIdea({ title: '😀'.repeat(100), description: 'd' }).errors).toEqual({});
    expect(validateIdea({ title: '😀'.repeat(101), description: 'd' }).errors.title).toBeDefined();
  });
  it('treats non-string and missing values as blank', () => {
    expect(validateIdea({ title: 5, description: null }).errors).toEqual({
      title: 'Add a title.',
      description: 'Add a description.',
    });
    expect(Object.keys(validateIdea(undefined).errors)).toEqual(['title', 'description']);
  });
});

describe('POST /api/ideas', () => {
  it('creates an idea with trimmed values and a server-set time', async () => {
    const before = Date.now();
    const res = await post({ title: '  Dark mode ', description: '  Please add it.  ', created_at: '2000-01-01T00:00:00.000Z' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ title: 'Dark mode', description: 'Please add it.' });
    expect(Object.keys(res.body).sort()).toEqual(['created_at', 'description', 'id', 'note', 'status', 'summary', 'title', 'voted', 'votes']);
    expect(res.body.summary).toBeNull();
    const t = Date.parse(res.body.created_at);
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(Date.now());
    expect(rows()).toEqual([{ id: res.body.id, title: 'Dark mode', description: 'Please add it.', created_at: res.body.created_at, ...NEW_IDEA_DEFAULTS }]);
  });

  it('accepts exactly 100 and 500 characters', async () => {
    const res = await post({ title: 'a'.repeat(100), description: 'b'.repeat(500) });
    expect(res.status).toBe(201);
    expect(rows()).toHaveLength(1);
  });

  it('refuses 101 title and 501 description characters with a message each', async () => {
    const res = await post({ title: 'a'.repeat(101), description: 'b'.repeat(501) });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      errors: {
        title: 'Keep the title to 100 characters or fewer.',
        description: 'Keep the description to 500 characters or fewer.',
      },
    });
    expect(rows()).toHaveLength(0);
  });

  it('refuses blank and whitespace-only values, naming only failing fields', async () => {
    const res = await post({ title: '   \n\t ', description: 'ok' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ errors: { title: 'Add a title.' } });
    const res2 = await post({ title: 'ok' });
    expect(res2.body).toEqual({ errors: { description: 'Add a description.' } });
    const res3 = await post({});
    expect(res3.body).toEqual({ errors: { title: 'Add a title.', description: 'Add a description.' } });
    expect(rows()).toHaveLength(0);
  });

  it('trims before counting', async () => {
    const res = await post({ title: ` ${'a'.repeat(100)} `, description: `  ${'b'.repeat(500)}  ` });
    expect(res.status).toBe(201);
    expect(res.body.title).toHaveLength(100);
    expect(res.body.description).toHaveLength(500);
  });

  it('counts an emoji once', async () => {
    expect((await post({ title: '😀'.repeat(100), description: 'x' })).status).toBe(201);
    expect((await post({ title: '😀'.repeat(101), description: 'x' })).status).toBe(400);
  });

  it('ignores extra fields', async () => {
    const res = await post({ title: 't', description: 'd', name: 'Ann', email: 'a@b.c', id: 99 });
    expect(res.status).toBe(201);
    expect(res.body.name).toBeUndefined();
    expect(res.body.id).not.toBe(99);
    expect(Object.keys(rows()[0]).sort()).toEqual(['created_at', 'description', 'done_at', 'id', 'merged_into', 'note', 'status', 'summary', 'title']);
    expect(rows()[0]).toMatchObject(NEW_IDEA_DEFAULTS);
    expect(JSON.stringify(rows())).not.toContain('Ann');
  });

  // SQLite stores text as UTF-8, which cannot hold an unpaired surrogate, so
  // the stored row must still match the created idea the response returns.
  it.each([
    ['a lone high surrogate', 'a\ud800b', 'a\ufffdb'],
    ['a lone low surrogate', 'x\udc00', 'x\ufffd'],
    ['only a high surrogate', '\ud83d', '\ufffd'],
    ['a stray low surrogate after an emoji', 'a\ud83d\ude00\udc00', 'a\ud83d\ude00\ufffd'],
    ['reversed surrogates', '\ude00\ud83d', '\ufffd\ufffd'],
    ['an emoji', '\ud83d\ude00', '\ud83d\ude00'],
    ['a NUL character', 'a\u0000b', 'a\u0000b'],
    ['accented text', 'Caf\u00e9 \u4e2d\u6587', 'Caf\u00e9 \u4e2d\u6587'],
  ])('stores %s exactly as it returns it', async (_name, input, expected) => {
    const res = await post({ title: input, description: `d ${input}` });
    expect(res.status).toBe(201);
    expect(res.body.title).toBe(expected);
    expect(res.body.description).toBe(`d ${expected}`);
    const stored = db.prepare('SELECT title, description FROM ideas WHERE id = ?').get(res.body.id);
    expect(stored).toEqual({ title: res.body.title, description: res.body.description });
  });

  it('counts an unpaired surrogate as one character, like the page', async () => {
    expect((await post({ title: '\ud800'.repeat(100), description: 'x' })).status).toBe(201);
    expect((await post({ title: '\ud800'.repeat(101), description: 'x' })).status).toBe(400);
  });

  it('stores SQL-looking text literally', async () => {
    const title = "x'); DROP TABLE ideas; --";
    expect((await post({ title, description: 'd' })).status).toBe(201);
    expect(rows()[0].title).toBe(title);
  });

  it('refuses bodies over 10 kb with a JSON 413', async () => {
    const res = await request(app).post('/api/ideas').set('Content-Type', 'application/json')
      .send(JSON.stringify({ title: 't', description: 'd', pad: 'x'.repeat(11 * 1024) }));
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(typeof res.body.error).toBe('string');
    expect(rows()).toHaveLength(0);
  });

  it.each([
    'application/json',
    'application/json; charset=utf-8',
    'text/plain',
    'application/octet-stream',
    'application/x-www-form-urlencoded',
    'application/merge-patch+json',
    'multipart/form-data; boundary=x',
  ])('refuses an over 10 kb %s body with a JSON 413', async (type) => {
    const res = await request(app).post('/api/ideas').set('Content-Type', type)
      .send(JSON.stringify({ title: 't', description: 'd', pad: 'x'.repeat(11 * 1024) }));
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(typeof res.body.error).toBe('string');
    expect(rows()).toHaveLength(0);
  });

  it('refuses an over 10 kb body with no Content-Type', async () => {
    const res = await request(app).post('/api/ideas').unset('Content-Type')
      .send(Buffer.from('x'.repeat(11 * 1024)));
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(rows()).toHaveLength(0);
  });

  // The cap counts bytes as they arrive, before any charset check or decompression.
  const big = Buffer.from('x'.repeat(11000));
  const padded = (n) => JSON.stringify({ title: 't', description: 'd', pad: 'x'.repeat(n) });
  it.each([
    ['an unsupported JSON charset', big, { 'Content-Type': 'application/json; charset=iso-8859-1' }],
    ['an unknown JSON charset', big, { 'Content-Type': 'application/json; charset=klingon' }],
    ['an unsupported content encoding', big, { 'Content-Type': 'text/plain', 'Content-Encoding': 'br' }],
    ['an unsupported JSON content encoding', big, { 'Content-Type': 'application/json', 'Content-Encoding': 'compress' }],
    ['a gzip body over 10 kb on the wire', gzipSync(padded(10180), { level: 0 }), { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }],
    ['a deflate body over 10 kb on the wire', deflateSync(padded(10230), { level: 0 }), { 'Content-Type': 'application/json', 'Content-Encoding': 'deflate' }],
    ['a small gzip body that expands past 10 kb', gzipSync(padded(20000)), { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }],
  ])('refuses %s with a JSON 413', async (_name, body, headers) => {
    if (_name.includes('expands')) expect(body.length).toBeLessThanOrEqual(10240);
    else expect(body.length).toBeGreaterThan(10240);
    const res = await request(app).post('/api/ideas').set(headers).serialize((b) => b).send(body);
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(typeof res.body.error).toBe('string');
    expect(rows()).toHaveLength(0);
  });

  it('still accepts a small gzip JSON body', async () => {
    const res = await request(app).post('/api/ideas')
      .set({ 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }).serialize((b) => b)
      .send(gzipSync(JSON.stringify({ title: ' Zipped ', description: 'd' })));
    expect(res.status).toBe(201);
    expect(res.body.title).toBe('Zipped');
    expect(rows()).toHaveLength(1);
  });

  it('accepts UTF-8 JSON that starts with a byte order mark', async () => {
    const json = Buffer.from(JSON.stringify({ title: ' With BOM ', description: 'd' }));
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const res = await request(app).post('/api/ideas')
      .set('Content-Type', 'application/json; charset=utf-8').serialize((b) => b)
      .send(Buffer.concat([bom, json]));
    expect(res.status).toBe(201);
    expect(res.body.title).toBe('With BOM');
    const zipped = await request(app).post('/api/ideas')
      .set({ 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }).serialize((b) => b)
      .send(gzipSync(Buffer.concat([bom, json])));
    expect(zipped.status).toBe(201);
    expect(rows().map((r) => r.title)).toEqual(['With BOM', 'With BOM']);
  });

  it('answers a small body with an unsupported charset or encoding with a JSON 415', async () => {
    for (const headers of [
      { 'Content-Type': 'application/json; charset=iso-8859-1' },
      { 'Content-Type': 'application/json', 'Content-Encoding': 'br' },
    ]) {
      const res = await request(app).post('/api/ideas').set(headers).serialize((b) => b).send(Buffer.from('{"title":"t","description":"d"}'));
      expect(res.status).toBe(415);
      expect(res.headers['content-type']).toMatch(/json/);
    }
    expect(rows()).toHaveLength(0);
  });

  it('accepts a body of exactly 10 kb on the wire', async () => {
    const body = padded(0);
    const exact = padded(10240 - Buffer.byteLength(body));
    expect(Buffer.byteLength(exact)).toBe(10240);
    const res = await request(app).post('/api/ideas').set('Content-Type', 'application/json').send(exact);
    expect(res.status).toBe(201);
    const over = await request(app).post('/api/ideas').set('Content-Type', 'application/json')
      .send(padded(10241 - Buffer.byteLength(body)));
    expect(over.status).toBe(413);
    expect(rows()).toHaveLength(1);
  });

  it('accepts a JSON body just under 10 kb', async () => {
    const res = await request(app).post('/api/ideas').set('Content-Type', 'application/json')
      .send(JSON.stringify({ title: 't', description: 'd', pad: 'x'.repeat(9 * 1024) }));
    expect(res.status).toBe(201);
    expect(rows()).toHaveLength(1);
  });

  it('treats a small non-JSON body as blank, storing nothing', async () => {
    const res = await request(app).post('/api/ideas').set('Content-Type', 'text/plain')
      .send(JSON.stringify({ title: 't', description: 'd' }));
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.errors)).toEqual(['title', 'description']);
    expect(rows()).toHaveLength(0);
  });

  it('answers malformed JSON with a JSON 400', async () => {
    const res = await request(app).post('/api/ideas').set('Content-Type', 'application/json').send('{"title": ');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(typeof res.body.error).toBe('string');
    expect(res.text).not.toContain('<');
  });

  it('refuses a non-object JSON body', async () => {
    const res = await request(app).post('/api/ideas').set('Content-Type', 'application/json').send('[1]');
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.errors)).toEqual(['title', 'description']);
  });
});

describe('edit and delete', () => {
  it.each(['put', 'patch', 'delete'])('%s leaves the idea unchanged', async (method) => {
    const { body: idea } = await post({ title: 'Keep', description: 'Me' });
    for (const url of ['/api/ideas', `/api/ideas/${idea.id}`]) {
      const res = await request(app)[method](url).send({ title: 'Changed', description: 'Changed' });
      expect([404, 405]).toContain(res.status);
    }
    const { votes, voted, ...stored } = idea;
    expect(rows()).toEqual([{ ...stored, ...NEW_IDEA_DEFAULTS }]);
  });
});

describe('GET /api/ideas', () => {
  const ins = (t, c) => db.prepare('INSERT INTO ideas (title, description, created_at) VALUES (?, ?, ?)').run(t, 'd', c);
  it('returns [] when empty', async () => {
    const res = await request(app).get('/api/ideas');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
  it('orders newest first, ties by higher id', async () => {
    ins('old', '2024-01-01T00:00:00.000Z');
    ins('new', '2024-03-01T00:00:00.000Z');
    ins('tie1', '2024-02-01T00:00:00.000Z');
    ins('tie2', '2024-02-01T00:00:00.000Z');
    const res = await request(app).get('/api/ideas?sort=new');
    expect(res.body.map((i) => i.title)).toEqual(['new', 'tie2', 'tie1', 'old']);
    expect(Object.keys(res.body[0])).toEqual(['id', 'title', 'description', 'created_at', 'status', 'note', 'summary', 'votes', 'voted']);
  });
  it('defaults to most votes, ties newest then higher id', async () => {
    ins('old', '2024-01-01T00:00:00.000Z');
    ins('new', '2024-03-01T00:00:00.000Z');
    ins('tie1', '2024-02-01T00:00:00.000Z');
    ins('tie2', '2024-02-01T00:00:00.000Z');
    db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES ('u@x.com', 'h', 'c')").run();
    db.prepare("INSERT INTO votes (user_id, idea_id, created_at) VALUES (1, 1, 'c')").run();
    for (const q of ['', '?sort=votes']) {
      const res = await request(app).get(`/api/ideas${q}`);
      expect(res.body.map((i) => i.title)).toEqual(['old', 'new', 'tie2', 'tie1']);
    }
  });
  it.each(['?sort=top', '?sort=', '?sort=votes&sort=new', '?sort[a]=votes', '?sort=VOTES'])('refuses %s with 400', async (q) => {
    ins('a', '2024-01-01T00:00:00.000Z');
    const res = await request(app).get(`/api/ideas${q}`);
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(Array.isArray(res.body)).toBe(false);
  });
  it.each(['', '?sort=votes', '?sort=new'])('returns all 150 for %s', async (q) => {
    for (let i = 0; i < 150; i++) ins(`t${i}`, `2024-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`);
    const res = await request(app).get(`/api/ideas${q}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(150);
    expect(new Set(res.body.map((i) => i.id)).size).toBe(150);
  });
  it.each(['', '?sort=votes', '?sort=new'])('returns each idea\'s stored summary text, or null when it has none, for %s', async (q) => {
    ins('none', '2024-01-01T00:00:00.000Z');
    ins('plain', '2024-01-02T00:00:00.000Z');
    ins('unicode', '2024-01-03T00:00:00.000Z');
    ins('empty', '2024-01-04T00:00:00.000Z');
    ins('markup', '2024-01-05T00:00:00.000Z');
    const setSummary = db.prepare('UPDATE ideas SET summary = ? WHERE title = ?');
    setSummary.run('Adds a dark theme. It eases night reading.', 'plain');
    setSummary.run('Ajoute un thème sombre 🌙. Deux lignes.', 'unicode');
    setSummary.run('', 'empty');
    setSummary.run('<b>Bold</b> & "quoted". Second sentence.', 'markup');
    const posted = await post({ title: 'posted', description: 'x' });
    expect(posted.body.summary).toBeNull();
    const res = await request(app).get(`/api/ideas${q}`);
    expect(res.status).toBe(200);
    const byTitle = Object.fromEntries(res.body.map((i) => [i.title, i.summary]));
    expect(byTitle).toStrictEqual({
      none: null,
      plain: 'Adds a dark theme. It eases night reading.',
      unicode: 'Ajoute un thème sombre 🌙. Deux lignes.',
      empty: '',
      markup: '<b>Bold</b> & "quoted". Second sentence.',
      posted: null,
    });
  });
  it('shows a posted idea at the top', async () => {
    ins('seed', '2020-01-01T00:00:00.000Z');
    await post({ title: 'fresh', description: 'x' });
    expect((await request(app).get('/api/ideas')).body[0].title).toBe('fresh');
  });
  it('turns a database failure into a JSON 500', async () => {
    db.exec('DROP TABLE ideas');
    const res = await request(app).get('/api/ideas');
    expect(res.status).toBe(500);
    expect(res.body.error).toBeDefined();
  });
});

describe('merged ideas', () => {
  it('are never listed, in any sort order', async () => {
    const a = (await post({ title: 'A', description: 'd' })).body.id;
    const b = (await post({ title: 'B', description: 'd' })).body.id;
    db.prepare('UPDATE ideas SET merged_into = ? WHERE id = ?').run(b, a);
    for (const q of ['', '?sort=votes', '?sort=new']) {
      const res = await request(app).get(`/api/ideas${q}`);
      expect(res.body.map((i) => i.id)).toEqual([b]);
    }
    expect(rows().find((r) => r.id === a).merged_into).toBe(b);
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';

const IDEA = { title: 'Dark mode', description: 'Secret description text.' };
const KEY = 'sk-ant-secret-key';

let db, calls, logs;
const makeApp = (summarize, extra = {}) => {
  const client = { summarize: (idea) => (calls.push(idea), summarize(idea)) };
  return createApp({ db, ideaSummary: { client, log: (...a) => logs.push(a.join(' ')), ...extra } });
};
const post = (app, body = IDEA) => request(app).post('/api/ideas').send(body);
const tick = () => new Promise((r) => setTimeout(r, 20));
const stored = (id) => db.prepare('SELECT summary FROM ideas WHERE id = ?').get(id).summary;
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};

beforeEach(() => {
  db = openDatabase(':memory:');
  calls = [];
  logs = [];
});

describe('idea summary job', () => {
  it('answers 201 at once with a client that never resolves, summary null', async () => {
    const app = makeApp(() => new Promise(() => {}));
    const res = await post(app);
    expect(res.status).toBe(201);
    expect(res.body.summary).toBeNull();
    await tick();
    const list = await request(app).get('/api/ideas');
    expect(list.body.find((i) => i.id === res.body.id).summary).toBeNull();
    expect(logs).toEqual([]);
  });

  it('saves the exact summary, returned by a later GET', async () => {
    const text = '  Odd <b>text</b>.\nTwo sentences. ';
    const app = makeApp(async () => ({ ok: true, summary: text }));
    const res = await post(app);
    await tick();
    const list = await request(app).get('/api/ideas');
    expect(list.body.find((i) => i.id === res.body.id).summary).toBe(text);
    expect(logs).toEqual([]);
  });

  it('gives the client only the title and description', async () => {
    const app = makeApp(async () => ({ ok: true, summary: 'S' }));
    await post(app);
    await tick();
    expect(calls).toEqual([IDEA]);
    expect(Object.keys(calls[0]).sort()).toEqual(['description', 'title']);
  });

  const failures = {
    'a failure result': [() => Promise.resolve({ ok: false, kind: 'timeout' }), 'kind timeout'],
    'a failure with a status': [() => Promise.resolve({ ok: false, kind: 'http', status: 429 }), 'kind http, status 429'],
    'an unknown kind': [() => Promise.resolve({ ok: false, kind: `leak ${KEY} Dark mode` }), 'kind unknown'],
    'an unusable result': [() => Promise.resolve(undefined), 'kind unknown'],
    'a client that throws': [() => { throw new Error(`${KEY} Dark mode Secret description text.`); }, 'kind threw'],
    'a client that rejects': [() => Promise.reject(new Error(`${KEY} Dark mode`)), 'kind rejected'],
  };
  for (const [name, [summarize, expected]] of Object.entries(failures)) {
    it(`logs one safe line and keeps summary null for ${name}`, async () => {
      const app = makeApp(summarize);
      const res = await post(app);
      expect(res.status).toBe(201);
      await tick();
      expect(stored(res.body.id)).toBeNull();
      expect(logs).toEqual([`Idea summary failed: idea ${res.body.id}, ${expected}`]);
      for (const secret of [KEY, 'Dark mode', 'Secret description']) expect(logs[0]).not.toContain(secret);
    });
  }

  it('skips a fourth concurrent idea, then summarizes again once a slot is free', async () => {
    const pending = [];
    const app = makeApp(() => {
      const d = deferred();
      pending.push(d);
      return d.promise;
    });
    for (let i = 0; i < 3; i++) expect((await post(app)).status).toBe(201);
    const fourth = await post(app);
    expect(fourth.status).toBe(201);
    await tick();
    expect(calls).toHaveLength(3);
    expect(logs).toEqual([`Idea summary failed: idea ${fourth.body.id}, kind busy`]);
    pending[0].resolve({ ok: true, summary: 'one' });
    await tick();
    const fifth = await post(app);
    await tick();
    expect(calls).toHaveLength(4);
    pending[3].resolve({ ok: true, summary: 'five' });
    await tick();
    expect(stored(fifth.body.id)).toBe('five');
    expect(stored(fourth.body.id)).toBeNull();
  });

  it('frees the slot whatever the outcome', async () => {
    const outcomes = [() => { throw new Error('x'); }, () => Promise.reject(new Error('y')), () => Promise.resolve({ ok: false, kind: 'empty' })];
    let n = 0;
    const app = makeApp(() => outcomes[n++ % 3]());
    for (let i = 0; i < 9; i++) {
      await post(app);
      await tick();
    }
    expect(calls).toHaveLength(9);
    expect(logs.every((l) => !l.includes('busy'))).toBe(true);
  });

  it('never overwrites an existing summary', async () => {
    const d = deferred();
    const app = makeApp(() => d.promise);
    const res = await post(app);
    db.prepare('UPDATE ideas SET summary = ? WHERE id = ?').run('Already here', res.body.id);
    d.resolve({ ok: true, summary: 'Late' });
    await tick();
    expect(stored(res.body.id)).toBe('Already here');
  });

  it('logs a database error and the post still succeeds', async () => {
    const app = makeApp(async () => {
      db.exec('DROP TABLE ideas');
      return { ok: true, summary: 'S' };
    });
    const res = await post(app);
    expect(res.status).toBe(201);
    await tick();
    expect(logs).toEqual([`Idea summary failed: idea ${res.body.id}, kind database`]);
  });

  it('ignores a log function that throws', async () => {
    const app = makeApp(async () => ({ ok: false, kind: 'timeout' }), {
      log: () => { throw new Error('log down'); },
    });
    expect((await post(app)).status).toBe(201);
    await tick();
  });

  it('asks nothing and logs nothing without the option', async () => {
    const res = await post(createApp({ db }));
    expect(res.status).toBe(201);
    await tick();
    expect(logs).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('asks nothing for a rejected post', async () => {
    const app = makeApp(async () => ({ ok: true, summary: 'S' }));
    expect((await post(app, { title: '', description: '' })).status).toBe(400);
    await tick();
    expect(calls).toEqual([]);
  });

  it('still sends the new-idea email when the summary client throws', async () => {
    db.prepare('INSERT INTO users (email, password_hash, created_at, is_admin) VALUES (?, ?, ?, 1)').run('a@example.com', 'x', 'now');
    const sends = [];
    const app = createApp({
      db,
      ideaSummary: { client: { summarize: () => { throw new Error('boom'); } }, log: () => {} },
      newIdeaEmail: { mailer: { send: (m) => (sends.push(m), Promise.resolve({ ok: true })) }, baseUrl: 'https://b.example.com', log: () => {} },
    });
    expect((await post(app)).status).toBe(201);
    await tick();
    expect(sends).toHaveLength(1);
  });
});

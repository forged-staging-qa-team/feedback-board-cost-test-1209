import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';

const BASE = 'https://board.example.com';
const TOKEN = 'secret-token-123';
const ADMIN = 'admin@example.com';
const IDEA = { title: 'Dark mode', description: 'Secret description text.' };

let db, sends, logs;
const addUser = (email, isAdmin) =>
  Number(db.prepare('INSERT INTO users (email, password_hash, created_at, is_admin) VALUES (?, ?, ?, ?)').run(email, 'x', 'now', isAdmin ? 1 : 0).lastInsertRowid);
const makeApp = (send) => {
  const mailer = { send: (m) => (sends.push(m), send ? send(m) : Promise.resolve({ ok: true })) };
  return createApp({ db, newIdeaEmail: { mailer, baseUrl: BASE, log: (...a) => logs.push(a.join(' ')) } });
};
const post = (app, body = IDEA) => request(app).post('/api/ideas').send(body);
const tick = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  db = openDatabase(':memory:');
  sends = [];
  logs = [];
});

describe('new-idea email', () => {
  it('sends one email to the admin with the title and Admin link only', async () => {
    addUser('voter@example.com', false);
    addUser(ADMIN, true);
    const res = await post(makeApp());
    expect(res.status).toBe(201);
    await tick();
    expect(sends).toHaveLength(1);
    expect(sends[0].to).toBe(ADMIN);
    expect(sends[0].subject).toBe('New idea posted');
    expect(sends[0].textBody).toContain('Dark mode');
    expect(sends[0].textBody).toContain(`${BASE}/admin#idea-${res.body.id}`);
    expect(sends[0].textBody).not.toContain('Secret description');
    expect(sends[0].textBody).not.toMatch(/vote/i);
    expect(logs).toEqual([]);
  });

  it('sends one email per saved idea, each with its own link', async () => {
    addUser(ADMIN, true);
    const app = makeApp();
    const a = await post(app);
    const b = await post(app);
    await tick();
    expect(sends).toHaveLength(2);
    expect(sends[0].textBody).toContain(`/admin#idea-${a.body.id}`);
    expect(sends[1].textBody).toContain(`/admin#idea-${b.body.id}`);
  });

  it('sends nothing without an admin, and logs nothing', async () => {
    addUser('voter@example.com', false);
    const res = await post(makeApp());
    expect(res.status).toBe(201);
    await tick();
    expect(sends).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('sends nothing for a rejected post', async () => {
    addUser(ADMIN, true);
    const app = makeApp();
    expect((await post(app, { title: '', description: '' })).status).toBe(400);
    expect((await post(app, { title: 'x'.repeat(5000), description: 'y'.repeat(9000) })).status).toBe(413);
    await tick();
    expect(sends).toEqual([]);
  });

  it('sends nothing when no email option is given', async () => {
    addUser(ADMIN, true);
    const res = await post(createApp({ db }));
    expect(res.status).toBe(201);
  });

  it('keeps the reply identical whatever the mailer does', async () => {
    addUser(ADMIN, true);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const strip = ({ id, created_at, ...rest }) => rest;
    const baseline = await post(createApp({ db }));
    const mailers = {
      ok: undefined,
      throws: () => {
        throw new Error(`boom ${ADMIN} ${TOKEN}`);
      },
      rejects: () => Promise.reject(new Error(`boom ${ADMIN}`)),
      never: () => new Promise(() => {}),
      failure: () => Promise.resolve({ ok: false, kind: 'http', status: 500 }),
    };
    for (const send of Object.values(mailers)) {
      const res = await post(makeApp(send));
      expect(res.status).toBe(201);
      expect(strip(res.body)).toEqual(strip(baseline.body));
    }
    await tick();
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('logs a failure once with only safe facts', async () => {
    addUser(ADMIN, true);
    const res = await post(
      makeApp(() => Promise.resolve({ ok: false, kind: 'http', status: 422, errorCode: 300, message: `${TOKEN} ${ADMIN}` })),
    );
    await tick();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toBe(`New-idea email failed: idea ${res.body.id}, kind http, status 422, error code 300`);
  });

  it('logs a throw and a rejection without the error text, token, address or idea text', async () => {
    addUser(ADMIN, true);
    for (const send of [
      () => {
        throw new Error(`${TOKEN} ${ADMIN} Dark mode Secret description text.`);
      },
      () => Promise.reject(new Error(`${TOKEN} ${ADMIN} Dark mode Secret description text.`)),
    ]) {
      logs = [];
      await post(makeApp(send));
      await tick();
      expect(logs).toHaveLength(1);
      for (const secret of [TOKEN, ADMIN, 'example.com', 'Dark mode', 'Secret description']) {
        expect(logs[0]).not.toContain(secret);
      }
    }
  });

  it('emails the new admin after admin moves, without restarting', async () => {
    const first = addUser(ADMIN, true);
    const second = addUser('new-admin@example.com', false);
    const app = makeApp();
    await post(app);
    db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(first);
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(second);
    await post(app);
    await tick();
    expect(sends.map((s) => s.to)).toEqual([ADMIN, 'new-admin@example.com']);
  });
});

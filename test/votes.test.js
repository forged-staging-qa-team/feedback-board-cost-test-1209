import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';

let db, app;
beforeEach(() => {
  db = openDatabase(':memory:');
  app = createApp({ db });
});

const own = (req) => req.set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1');
const cookieOf = (res) => res.headers['set-cookie'].find((c) => c.startsWith('session=')).split(';')[0];
const signUp = async (email) => cookieOf(await own(request(app).post('/api/signup')).send({ email, password: 'correct horse' }));
const postIdea = (title = 'Idea') => request(app).post('/api/ideas').send({ title, description: 'desc' });
const vote = (id, cookie, method = 'post') => {
  const req = own(request(app)[method](`/api/ideas/${id}/vote`)).set('Content-Type', 'application/json');
  return (cookie ? req.set('Cookie', cookie) : req).send({});
};
const voteRows = () => db.prepare('SELECT user_id, idea_id FROM votes').all();

describe('vote and unvote', () => {
  it('votes once, keeps one vote on repeat, and takes it back idempotently', async () => {
    const cookie = await signUp('a@example.com');
    const { id } = (await postIdea()).body;
    for (let i = 0; i < 2; i++) {
      const res = await vote(id, cookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ votes: 1, voted: true });
      expect(voteRows()).toHaveLength(1);
    }
    for (let i = 0; i < 2; i++) {
      const res = await vote(id, cookie, 'delete');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ votes: 0, voted: false });
      expect(voteRows()).toHaveLength(0);
    }
  });

  it('counts votes per person and only removes the requester\'s own vote', async () => {
    const a = await signUp('a@example.com');
    const b = await signUp('b@example.com');
    const { id } = (await postIdea()).body;
    await vote(id, a);
    expect((await vote(id, b)).body).toEqual({ votes: 2, voted: true });
    expect((await vote(id, a, 'delete')).body).toEqual({ votes: 1, voted: false });
    expect(voteRows()).toHaveLength(1);
  });

  it('ignores a user id in the body or query and uses the session', async () => {
    const a = await signUp('a@example.com');
    await signUp('b@example.com');
    const { id } = (await postIdea()).body;
    await own(request(app).post(`/api/ideas/${id}/vote?user_id=2`)).set('Cookie', a).send({ user_id: 2, userId: 2 });
    expect(voteRows()).toEqual([{ user_id: 1, idea_id: id }]);
  });

  it('refuses a signed-out request with 401 and changes nothing', async () => {
    const cookie = await signUp('a@example.com');
    const { id } = (await postIdea()).body;
    await vote(id, cookie);
    for (const method of ['post', 'delete']) {
      const res = await vote(id, undefined, method);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'Sign in to vote.' });
    }
    expect(voteRows()).toHaveLength(1);
  });

  it('treats an expired session as signed out', async () => {
    const cookie = await signUp('a@example.com');
    const { id } = (await postIdea()).body;
    db.prepare('UPDATE sessions SET expires_at = ?').run('2000-01-01T00:00:00.000Z');
    const res = await vote(id, cookie);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Sign in to vote.' });
    expect(voteRows()).toHaveLength(0);
  });

  it('refuses a cross-origin request with 403 and a non-JSON one with 415', async () => {
    const cookie = await signUp('a@example.com');
    const { id } = (await postIdea()).body;
    await vote(id, cookie);
    for (const method of ['post', 'delete']) {
      const cross = await request(app)[method](`/api/ideas/${id}/vote`)
        .set('Origin', 'http://evil.example').set('Host', '127.0.0.1').set('Cookie', cookie)
        .set('Content-Type', 'application/json').send({});
      expect(cross.status).toBe(403);
      const text = await own(request(app)[method](`/api/ideas/${id}/vote`)).set('Cookie', cookie)
        .set('Content-Type', 'text/plain').send('{}');
      expect(text.status).toBe(415);
    }
    expect(voteRows()).toHaveLength(1);
    // and a vote is not added by a refused POST
    const other = (await postIdea('Other')).body.id;
    await own(request(app).post(`/api/ideas/${other}/vote`)).set('Cookie', cookie).set('Content-Type', 'text/plain').send('{}');
    expect(voteRows()).toHaveLength(1);
  });

  it('answers 404 for unknown or non-numeric ideas and stores nothing', async () => {
    const cookie = await signUp('a@example.com');
    await postIdea();
    for (const id of ['999', '0', '-1', 'abc', '1.5', '1e1', '99999999999999999999']) {
      for (const method of ['post', 'delete']) {
        const res = await vote(id, cookie, method);
        expect(res.status, `${method} ${id}`).toBe(404);
        expect(res.body.error).toBeTypeOf('string');
      }
    }
    expect(voteRows()).toHaveLength(0);
  });

  it('is never counted by the sign-up and sign-in attempt limit', async () => {
    const cookie = await signUp('a@example.com');
    const { id } = (await postIdea()).body;
    for (let i = 0; i < 30; i++) expect((await vote(id, cookie, i % 2 ? 'delete' : 'post')).status).toBe(200);
    const res = await own(request(app).post('/api/signin')).send({ email: 'a@example.com', password: 'correct horse' });
    expect(res.status).toBe(200);
  });
});

describe('ideas carry vote totals', () => {
  it('lists votes and the requester\'s own voted flag in most-votes order', async () => {
    const a = await signUp('a@example.com');
    const b = await signUp('b@example.com');
    const first = (await postIdea('first')).body.id;
    const second = (await postIdea('second')).body.id;
    await vote(first, a);
    await vote(first, b);
    await vote(second, b);

    const forA = await request(app).get('/api/ideas').set('Cookie', a);
    expect(forA.headers['cache-control']).toBe('no-store');
    expect(forA.body.map((i) => [i.id, i.votes, i.voted])).toEqual([[first, 2, true], [second, 1, false]]);
    const forB = await request(app).get('/api/ideas').set('Cookie', b);
    expect(forB.body.map((i) => [i.id, i.votes, i.voted])).toEqual([[first, 2, true], [second, 1, true]]);
    const out = await request(app).get('/api/ideas?sort=new');
    expect(out.body.map((i) => [i.id, i.votes, i.voted])).toEqual([[second, 1, false], [first, 2, false]]);
  });

  it('returns votes 0 and voted false from a cookie-less post', async () => {
    const res = await postIdea();
    expect(res.status).toBe(201);
    expect(res.body.votes).toBe(0);
    expect(res.body.voted).toBe(false);
  });

  it('never reveals who voted', async () => {
    const a = await signUp('voter@example.com');
    const { id } = (await postIdea()).body;
    const responses = [await vote(id, a), await request(app).get('/api/ideas').set('Cookie', a), await request(app).get('/api/ideas')];
    for (const res of responses) {
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('voter@example.com');
      expect(text).not.toMatch(/user/i);
    }
    expect(Object.keys(responses[0].body).sort()).toEqual(['voted', 'votes']);
    expect(Object.keys(responses[1].body[0]).sort()).toEqual(['created_at', 'description', 'id', 'note', 'status', 'summary', 'title', 'voted', 'votes']);
  });
});

describe('ideas stay as posted', () => {
  it('still refuses PUT, PATCH and DELETE on an idea with 405', async () => {
    const cookie = await signUp('a@example.com');
    const { id } = (await postIdea()).body;
    for (const method of ['put', 'patch', 'delete']) {
      const res = await own(request(app)[method](`/api/ideas/${id}`)).set('Cookie', cookie).send({ title: 'x', description: 'y' });
      expect(res.status).toBe(405);
    }
    const stored = db.prepare('SELECT title, description FROM ideas').all();
    expect(stored).toEqual([{ title: 'Idea', description: 'desc' }]);
  });
});

describe('merged ideas', () => {
  it('answer 404 to vote and unvote and change no vote row', async () => {
    const cookie = await signUp('m@example.com');
    const a = (await postIdea('A')).body.id;
    const b = (await postIdea('B')).body.id;
    await vote(a, cookie);
    db.prepare('UPDATE ideas SET merged_into = ? WHERE id = ?').run(b, a);
    const before = voteRows();
    for (const method of ['post', 'delete']) {
      const res = await vote(a, cookie, method);
      expect(res.status).toBe(404);
      expect(res.body.error).toBeDefined();
    }
    expect(voteRows()).toEqual(before);
  });
});

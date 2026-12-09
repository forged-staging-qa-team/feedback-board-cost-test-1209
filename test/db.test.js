import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';

const cols = (db) => db.prepare('PRAGMA table_info(ideas)').all().map((c) => c.name);

describe('db', () => {
  it('creates ideas table with anonymous columns', () => {
    expect(cols(openDatabase(':memory:'))).toEqual(['id', 'title', 'description', 'created_at']);
  });
  it('uses DATABASE_PATH, creating parent folder', () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'fb-')), 'sub', 'x.db');
    process.env.DATABASE_PATH = f;
    const db = openDatabase();
    delete process.env.DATABASE_PATH;
    expect(existsSync(f)).toBe(true);
    expect(cols(db)).toContain('title');
  });
  it('defaults to data/ideas.db', () => {
    delete process.env.DATABASE_PATH;
    const db = openDatabase(undefined);
    expect(existsSync('data/ideas.db')).toBe(true);
    expect(cols(db)).toContain('title');
  });
  it('has newest-first index', () => {
    const db = openDatabase(':memory:');
    expect(db.prepare('PRAGMA index_info(ideas_newest_first)').all().map((c) => c.name)).toEqual(['created_at', 'id']);
  });
});

describe('app', () => {
  it('serves public/', async () => {
    const res = await request(createApp({ db: openDatabase(':memory:') })).get('/');
    expect(res.status).toBe(200);
  });
});

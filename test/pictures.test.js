import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';

const store = { put: async () => {}, get: async () => {}, delete: async () => {} };

describe('GET /api/pictures', () => {
  it('says on with a store', async () => {
    const res = await request(createApp({ pictureStore: store })).get('/api/pictures');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, maxBytes: 5242880 });
    expect(res.headers['cache-control']).toBe('no-store');
  });
  it('says off without a store', async () => {
    const res = await request(createApp({})).get('/api/pictures');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false, maxBytes: 5242880 });
    expect(res.headers['cache-control']).toBe('no-store');
  });
  it('leaks no setting values', async () => {
    const secret = { ...store, bucket: 'my-bucket', region: 'eu-west-1', accessKeyId: 'AKIAEXAMPLE12345', secretAccessKey: 'sekret-value' };
    const res = await request(createApp({ pictureStore: secret })).get('/api/pictures');
    const all = JSON.stringify(res.body) + JSON.stringify(res.headers);
    for (const v of ['my-bucket', 'eu-west-1', 'AKIAEXAMPLE12345', 'sekret-value']) expect(all).not.toContain(v);
  });
});

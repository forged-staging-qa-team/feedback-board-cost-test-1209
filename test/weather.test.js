import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createWeatherCache } from '../src/weather-cache.js';

const reading = { city: 'Oslo', temperature: 3, description: 'light rain', icon: 'rain' };

describe('GET /api/weather', () => {
  it('returns the reading with no-store', async () => {
    const res = await request(createApp({ weather: { get: async () => ({ ...reading, extra: 1 }) } })).get('/api/weather');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(reading);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  const off = {
    'no option': undefined,
    null: { get: async () => null },
    rejects: { get: async () => { throw new Error('x'); } },
    throws: { get: () => { throw new Error('x'); } },
  };
  for (const [name, weather] of Object.entries(off)) {
    it(`204 when ${name}`, async () => {
      const res = await request(createApp({ weather })).get('/api/weather');
      expect(res.status).toBe(204);
      expect(res.text).toBe('');
      expect(res.headers['cache-control']).toBe('no-store');
    });
  }

  it('serves many requests from one upstream call', async () => {
    let calls = 0;
    const client = { fetchCurrent: async () => { calls++; return { ok: true, reading }; } };
    const app = createApp({ weather: createWeatherCache({ client }) });
    for (let i = 0; i < 5; i++) expect((await request(app).get('/api/weather')).status).toBe(200);
    expect(calls).toBe(1);
  });
});

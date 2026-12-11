import { describe, it, expect, vi } from 'vitest';
import { createWeatherCache } from '../src/weather-cache.js';

// Shapes match src/openweathermap.js fetchCurrent():
// { ok: true, reading } on success, { ok: false, kind, status? } on failure.
const R = { city: 'Oslo', temperature: 3, description: 'Light rain', icon: '10d' };
const R2 = { city: 'Oslo', temperature: 4, description: 'Clear sky', icon: '01d' };
const OK = { ok: true, reading: R };
const OK2 = { ok: true, reading: R2 };
const MIN = 60 * 1000;

function setup(impl) {
  let now = 1000;
  const client = { fetchCurrent: vi.fn(impl) };
  const cache = createWeatherCache({ client, clock: () => now });
  return { client, cache, advance: (ms) => (now += ms) };
}

describe('weather cache', () => {
  it('keeps a good reading 10 minutes and returns the reading itself', async () => {
    const { client, cache, advance } = setup(async () => OK);
    expect(await cache.get()).toEqual(R);
    advance(10 * MIN - 1);
    expect(await cache.get()).toEqual(R);
    expect(client.fetchCurrent).toHaveBeenCalledTimes(1);
    advance(1);
    expect(await cache.get()).toEqual(R);
    expect(client.fetchCurrent).toHaveBeenCalledTimes(2);
  });

  it('serves the new reading after a refresh', async () => {
    let n = 0;
    const { cache, advance } = setup(async () => (n++ ? OK2 : OK));
    expect(await cache.get()).toEqual(R);
    advance(10 * MIN);
    expect(await cache.get()).toEqual(R2);
  });

  it.each([
    ['timeout', async () => ({ ok: false, kind: 'timeout' })],
    ['network', async () => ({ ok: false, kind: 'network' })],
    ['http', async () => ({ ok: false, kind: 'http', status: 401 })],
    ['bad_json', async () => ({ ok: false, kind: 'bad_json' })],
    ['bad_data', async () => ({ ok: false, kind: 'bad_data' })],
    ['ok without a reading', async () => ({ ok: true })],
    ['ok with a null reading', async () => ({ ok: true, reading: null })],
    ['reading without ok', async () => ({ reading: R })],
    ['null', async () => null],
    ['undefined', async () => undefined],
    ['throw', async () => { throw new Error('boom'); }],
    ['sync throw', () => { throw new Error('boom'); }],
  ])('remembers a failure (%s) 1 minute as null', async (_n, impl) => {
    const { client, cache, advance } = setup(impl);
    expect(await cache.get()).toBeNull();
    advance(MIN - 1);
    expect(await cache.get()).toBeNull();
    expect(client.fetchCurrent).toHaveBeenCalledTimes(1);
    advance(1);
    expect(await cache.get()).toBeNull();
    expect(client.fetchCurrent).toHaveBeenCalledTimes(2);
  });

  it('recovers with a good reading one minute after a failure', async () => {
    let n = 0;
    const { client, cache, advance } = setup(async () =>
      n++ ? OK : { ok: false, kind: 'network' },
    );
    expect(await cache.get()).toBeNull();
    advance(MIN);
    expect(await cache.get()).toEqual(R);
    advance(10 * MIN - 1);
    expect(await cache.get()).toEqual(R);
    expect(client.fetchCurrent).toHaveBeenCalledTimes(2);
  });

  it('does not serve stale readings after expiry', async () => {
    let n = 0;
    const { cache, advance } = setup(async () =>
      n++ ? { ok: false, kind: 'timeout' } : OK,
    );
    expect(await cache.get()).toEqual(R);
    advance(10 * MIN);
    expect(await cache.get()).toBeNull();
  });

  it('shares one in-flight call', async () => {
    let resolve;
    const { client, cache } = setup(() => new Promise((r) => (resolve = r)));
    const all = [cache.get(), cache.get(), cache.get()];
    resolve(OK);
    expect(await Promise.all(all)).toEqual([R, R, R]);
    expect(client.fetchCurrent).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight failure as null', async () => {
    let resolve;
    const { client, cache } = setup(() => new Promise((r) => (resolve = r)));
    const all = [cache.get(), cache.get(), cache.get()];
    resolve({ ok: false, kind: 'http', status: 500 });
    expect(await Promise.all(all)).toEqual([null, null, null]);
    expect(client.fetchCurrent).toHaveBeenCalledTimes(1);
  });
});

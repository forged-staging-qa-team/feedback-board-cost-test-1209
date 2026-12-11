import { describe, it, expect, vi } from 'vitest';
import { createWeatherCache } from '../src/weather-cache.js';

const R = { city: 'Oslo', temp: 3 };
const MIN = 60 * 1000;

function setup(impl) {
  let now = 1000;
  const client = { fetchCurrent: vi.fn(impl) };
  const cache = createWeatherCache({ client, clock: () => now });
  return { client, cache, advance: (ms) => (now += ms) };
}

describe('weather cache', () => {
  it('keeps a good reading 10 minutes', async () => {
    const { client, cache, advance } = setup(async () => R);
    expect(await cache.get()).toEqual(R);
    advance(10 * MIN - 1);
    expect(await cache.get()).toEqual(R);
    expect(client.fetchCurrent).toHaveBeenCalledTimes(1);
    advance(1);
    await cache.get();
    expect(client.fetchCurrent).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['null', async () => null],
    ['throw', async () => { throw new Error('boom'); }],
  ])('remembers a failure (%s) 1 minute', async (_n, impl) => {
    const { client, cache, advance } = setup(impl);
    expect(await cache.get()).toBeNull();
    advance(MIN - 1);
    expect(await cache.get()).toBeNull();
    expect(client.fetchCurrent).toHaveBeenCalledTimes(1);
    advance(1);
    expect(await cache.get()).toBeNull();
    expect(client.fetchCurrent).toHaveBeenCalledTimes(2);
  });

  it('does not serve stale readings after expiry', async () => {
    let n = 0;
    const { cache, advance } = setup(async () => (n++ ? null : R));
    expect(await cache.get()).toEqual(R);
    advance(10 * MIN);
    expect(await cache.get()).toBeNull();
  });

  it('shares one in-flight call', async () => {
    let resolve;
    const { client, cache } = setup(() => new Promise((r) => (resolve = r)));
    const all = [cache.get(), cache.get(), cache.get()];
    resolve(R);
    expect(await Promise.all(all)).toEqual([R, R, R]);
    expect(client.fetchCurrent).toHaveBeenCalledTimes(1);
  });
});

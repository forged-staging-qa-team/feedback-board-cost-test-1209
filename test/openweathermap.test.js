import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createWeatherClient,
  OPENWEATHERMAP_URL,
  FAILURE_KINDS,
  MAX_CITY_LENGTH,
  MAX_DESCRIPTION_LENGTH,
} from '../src/openweathermap.js';

const KEY = 'owm-SECRET-key-1234';
const LAT = 51.5072;
const LON = -0.1276;

const reply = (status, body) =>
  Promise.resolve({
    status,
    ok: status >= 200 && status < 300,
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  });

const goodBody = (over = {}) => ({
  name: 'London',
  main: { temp: 12.6, humidity: 80 },
  weather: [{ id: 500, main: 'Rain', description: 'light rain', icon: '10d' }],
  ...over,
});

const clientWith = (fetch, opts = {}) =>
  createWeatherClient({ apiKey: KEY, lat: LAT, lon: LON, fetch, ...opts });

// A fetch that never answers but rejects when its signal aborts, like real fetch.
const hangingFetch = () =>
  vi.fn(
    (_url, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
  );

// A failure must hold only safe facts: no key, URL or response body.
function expectSafe(failure, bodyMarker = 'unique-body-text') {
  const dump = JSON.stringify(failure);
  for (const secret of [KEY, 'appid', 'api.openweathermap.org', 'https://', '/data/2.5', bodyMarker]) {
    expect(dump).not.toContain(secret);
  }
  for (const key of Object.keys(failure)) {
    expect(['ok', 'kind', 'status']).toContain(key);
  }
}

afterEach(() => vi.useRealTimers());

describe('createWeatherClient request', () => {
  it('makes exactly one GET with lat, lon, units=metric, appid and manual redirects', async () => {
    const fetch = vi.fn(() => reply(200, goodBody()));
    await clientWith(fetch).fetchCurrent();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url.startsWith(`${OPENWEATHERMAP_URL}?`)).toBe(true);
    expect(OPENWEATHERMAP_URL).toBe('https://api.openweathermap.org/data/2.5/weather');
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(OPENWEATHERMAP_URL);
    expect([...parsed.searchParams.keys()].sort()).toEqual(['appid', 'lat', 'lon', 'units']);
    expect(parsed.searchParams.get('lat')).toBe(String(LAT));
    expect(parsed.searchParams.get('lon')).toBe(String(LON));
    expect(parsed.searchParams.get('units')).toBe('metric');
    expect(parsed.searchParams.get('appid')).toBe(KEY);
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('manual');
    expect(init.body).toBeUndefined();
  });

  it('puts the key only in the appid parameter, encoded', async () => {
    const fetch = vi.fn(() => reply(200, goodBody()));
    await clientWith(fetch, { apiKey: 'a&b=c d' }).fetchCurrent();
    const [url, init] = fetch.mock.calls[0];
    expect(new URL(url).searchParams.get('appid')).toBe('a&b=c d');
    expect(JSON.stringify(init)).not.toContain('a&b=c d');
  });

  it('makes one call per fetchCurrent and does not retry a failure', async () => {
    const fetch = vi.fn(() => reply(500, 'nope'));
    const client = clientWith(fetch);
    await client.fetchCurrent();
    expect(fetch).toHaveBeenCalledTimes(1);
    await client.fetchCurrent();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('createWeatherClient reading', () => {
  it('resolves a valid answer to the normalized reading', async () => {
    const result = await clientWith(() => reply(200, goodBody())).fetchCurrent();
    expect(result).toEqual({
      ok: true,
      reading: { city: 'London', temperature: 13, description: 'Light rain', icon: '10d' },
    });
  });

  it.each([
    [12.4, 12],
    [12.5, 13],
    [-3.6, -4],
    [-0.4, 0],
    [0, 0],
  ])('rounds %s to %s and never returns -0', async (temp, expected) => {
    const result = await clientWith(() => reply(200, goodBody({ main: { temp } }))).fetchCurrent();
    expect(result.ok).toBe(true);
    expect(Object.is(result.reading.temperature, expected)).toBe(true);
  });

  it('trims the city and description and capitalizes only the first letter', async () => {
    const body = goodBody({
      name: '  New York  ',
      weather: [{ description: '  overcast clouds  ', icon: '04n' }],
    });
    const result = await clientWith(() => reply(200, body)).fetchCurrent();
    expect(result.reading).toEqual({
      city: 'New York',
      temperature: 13,
      description: 'Overcast clouds',
      icon: '04n',
    });
  });

  it('caps the city and description lengths', async () => {
    const body = goodBody({
      name: 'x'.repeat(MAX_CITY_LENGTH + 50),
      weather: [{ description: 'y'.repeat(MAX_DESCRIPTION_LENGTH + 50), icon: '01d' }],
    });
    const { reading } = await clientWith(() => reply(200, body)).fetchCurrent();
    expect(Array.from(reading.city)).toHaveLength(MAX_CITY_LENGTH);
    expect(Array.from(reading.description)).toHaveLength(MAX_DESCRIPTION_LENGTH);
  });

  // Uppercasing can lengthen the first letter (ß -> SS, ŉ -> ʼN, ﬁ -> FI), so the
  // cap must hold on the final, capitalized description.
  it.each([
    ['ß', 'SS'],
    ['ŉ', 'ʼN'],
    ['ﬁ', 'FI'],
    ['a', 'A'],
  ])('keeps the description within the cap when %s capitalizes to %s', async (first, upper) => {
    const raw = first + 'a'.repeat(MAX_DESCRIPTION_LENGTH + 20);
    const body = goodBody({ weather: [{ description: raw, icon: '01d' }] });
    const { reading } = await clientWith(() => reply(200, body)).fetchCurrent();
    const chars = Array.from(reading.description);
    expect(chars).toHaveLength(MAX_DESCRIPTION_LENGTH);
    expect(reading.description.startsWith(upper)).toBe(true);
  });

  it('keeps an exactly-at-cap description starting with ß within the cap', async () => {
    const raw = 'ß' + 'a'.repeat(MAX_DESCRIPTION_LENGTH - 1);
    const body = goodBody({ weather: [{ description: raw, icon: '01d' }] });
    const { reading } = await clientWith(() => reply(200, body)).fetchCurrent();
    expect(reading.description).toBe('SS' + 'a'.repeat(MAX_DESCRIPTION_LENGTH - 2));
  });

  it('still capitalizes a short description that lengthens', async () => {
    const body = goodBody({ weather: [{ description: 'ßnow', icon: '13d' }] });
    const { reading } = await clientWith(() => reply(200, body)).fetchCurrent();
    expect(reading.description).toBe('SSnow');
  });

  it('does not split a surrogate pair when capping', async () => {
    const body = goodBody({ name: '😀'.repeat(MAX_CITY_LENGTH + 1) });
    const { reading } = await clientWith(() => reply(200, body)).fetchCurrent();
    expect(reading.city).toBe('😀'.repeat(MAX_CITY_LENGTH));
  });

  it('uses only the first weather entry', async () => {
    const body = goodBody({
      weather: [
        { description: 'mist', icon: '50d' },
        { description: 'rain', icon: '10d' },
      ],
    });
    const { reading } = await clientWith(() => reply(200, body)).fetchCurrent();
    expect(reading.description).toBe('Mist');
    expect(reading.icon).toBe('50d');
  });

  const badBodies = {
    'a non-object answer': 'null',
    'an array answer': '[]',
    'a missing name': goodBody({ name: undefined }),
    'a non-string name': goodBody({ name: 42 }),
    'a blank name': goodBody({ name: '   ' }),
    'a missing main': goodBody({ main: undefined }),
    'a missing temp': goodBody({ main: {} }),
    'a string temp': goodBody({ main: { temp: '12' } }),
    'a null temp': goodBody({ main: { temp: null } }),
    'a missing weather': goodBody({ weather: undefined }),
    'an empty weather list': goodBody({ weather: [] }),
    'a non-array weather': goodBody({ weather: { description: 'rain', icon: '10d' } }),
    'a null weather entry': goodBody({ weather: [null] }),
    'a missing description': goodBody({ weather: [{ icon: '10d' }] }),
    'a blank description': goodBody({ weather: [{ description: ' ', icon: '10d' }] }),
    'a non-string description': goodBody({ weather: [{ description: 5, icon: '10d' }] }),
    'a missing icon': goodBody({ weather: [{ description: 'rain' }] }),
    'a non-string icon': goodBody({ weather: [{ description: 'rain', icon: 10 }] }),
    'an icon with a wrong letter': goodBody({ weather: [{ description: 'rain', icon: '10x' }] }),
    'an icon with one digit': goodBody({ weather: [{ description: 'rain', icon: '1d' }] }),
    'an icon with a path': goodBody({ weather: [{ description: 'rain', icon: '10d/../x' }] }),
    'an icon with a trailing newline': goodBody({ weather: [{ description: 'rain', icon: '10d\n' }] }),
  };
  it.each(Object.entries(badBodies))('resolves %s to a bad_data failure', async (_name, body) => {
    const result = await clientWith(() => reply(200, body)).fetchCurrent();
    expect(result).toEqual({ ok: false, kind: FAILURE_KINDS.badData, status: 200 });
  });

  it('resolves NaN-like temperatures (null from JSON) to bad_data', async () => {
    const result = await clientWith(() =>
      reply(200, '{"name":"London","main":{"temp":1e999},"weather":[{"description":"a","icon":"01d"}]}'),
    ).fetchCurrent();
    expect(result.kind).toBe('bad_data');
  });
});

describe('createWeatherClient failures', () => {
  it('uses the documented failure kinds', () => {
    expect(FAILURE_KINDS).toEqual({
      timeout: 'timeout',
      network: 'network',
      http: 'http',
      badJson: 'bad_json',
      badData: 'bad_data',
    });
  });

  it('resolves a network error to a network failure without its message', async () => {
    const fetch = vi.fn(() => Promise.reject(new TypeError(`failed ${KEY} api.openweathermap.org`)));
    const result = await clientWith(fetch).fetchCurrent();
    expect(result).toEqual({ ok: false, kind: 'network' });
    expectSafe(result);
  });

  it.each([401, 404, 429, 500, 503])('resolves status %i to an http failure', async (status) => {
    const result = await clientWith(() => reply(status, { message: 'unique-body-text' })).fetchCurrent();
    expect(result).toEqual({ ok: false, kind: 'http', status });
    expectSafe(result);
  });

  it('resolves a non-JSON body to a bad_json failure without the body', async () => {
    const result = await clientWith(() => reply(200, '<html>unique-body-text</html>')).fetchCurrent();
    expect(result).toEqual({ ok: false, kind: 'bad_json', status: 200 });
    expectSafe(result);
  });

  it('does not leak a bad_data answer body', async () => {
    const result = await clientWith(() =>
      reply(200, { name: 'unique-body-text', main: {}, weather: [] }),
    ).fetchCurrent();
    expect(result.kind).toBe('bad_data');
    expectSafe(result);
  });

  it('resolves a body that cannot be read to a network failure', async () => {
    const fetch = () =>
      Promise.resolve({ status: 200, text: () => Promise.reject(new Error(`boom ${KEY}`)) });
    const result = await clientWith(fetch).fetchCurrent();
    expect(result).toEqual({ ok: false, kind: 'network', status: 200 });
    expectSafe(result);
  });

  describe('releasing an answer that is not read', () => {
    // A response whose body never ends unless canceled, recording what the client does.
    const openBodyFetch = (status, type = 'basic') => {
      const seen = { signal: undefined, cancel: vi.fn(() => Promise.resolve()), text: vi.fn() };
      const fetch = vi.fn((_url, init) => {
        seen.signal = init.signal;
        seen.text.mockImplementation(() => Promise.resolve(JSON.stringify(goodBody())));
        return Promise.resolve({ status, type, body: { cancel: seen.cancel }, text: seen.text });
      });
      return { fetch, seen };
    };

    it.each([503, 500, 401, 429, 302, 307])(
      'cancels the body and aborts the request for status %i',
      async (status) => {
        vi.useFakeTimers();
        const { fetch, seen } = openBodyFetch(status);
        const result = await clientWith(fetch).fetchCurrent();
        expect(result).toEqual({ ok: false, kind: 'http', status });
        expect(seen.cancel).toHaveBeenCalledTimes(1);
        expect(seen.signal.aborted).toBe(true);
        expect(seen.text).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('still fails safely when canceling the body throws or rejects', async () => {
      const throwing = () =>
        Promise.resolve({ status: 503, body: { cancel: () => { throw new Error(KEY); } } });
      const rejecting = () =>
        Promise.resolve({ status: 503, body: { cancel: () => Promise.reject(new Error(KEY)) } });
      const getterThrows = () =>
        Promise.resolve({ status: 503, get body() { throw new Error(KEY); } });
      for (const fetch of [throwing, rejecting, getterThrows]) {
        const result = await clientWith(fetch).fetchCurrent();
        expect(result).toEqual({ ok: false, kind: 'http', status: 503 });
        expectSafe(result);
      }
    });

    it('reads a 200 answer normally without canceling it', async () => {
      const { fetch, seen } = openBodyFetch(200);
      const result = await clientWith(fetch).fetchCurrent();
      expect(result.ok).toBe(true);
      expect(seen.text).toHaveBeenCalledTimes(1);
      expect(seen.cancel).not.toHaveBeenCalled();
    });
  });

  describe('redirects', () => {
    // Follows redirects the way real fetch does unless told not to.
    const redirectingFetch = (status) =>
      vi.fn((_url, init) => {
        const redirect = init.redirect ?? 'follow';
        if (redirect === 'manual') return reply(status, 'unique-body-text');
        return reply(200, goodBody()); // followed: would look like a success
      });

    it.each([301, 302, 303, 307, 308])('reports a %i redirect as an http failure', async (status) => {
      const fetch = redirectingFetch(status);
      const result = await clientWith(fetch).fetchCurrent();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ ok: false, kind: 'http', status });
      expectSafe(result);
    });

    it('reports an opaque redirect answer (status 0) as an http failure', async () => {
      const fetch = () => Promise.resolve({ type: 'opaqueredirect', status: 0, text: () => Promise.resolve('') });
      const result = await clientWith(fetch).fetchCurrent();
      expect(result).toEqual({ ok: false, kind: 'http', status: 0 });
    });
  });

  describe('timeout', () => {
    it('defaults to 5 seconds', async () => {
      vi.useFakeTimers();
      const fetch = hangingFetch();
      let result;
      const pending = clientWith(fetch).fetchCurrent().then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(4999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(result).toEqual({ ok: false, kind: 'timeout' });
      expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
      expectSafe(result);
    });

    it('times out a fetch that ignores the abort signal', async () => {
      vi.useFakeTimers();
      const fetch = vi.fn(() => new Promise(() => {}));
      const pending = clientWith(fetch).fetchCurrent();
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    });

    it('times out a body that never finishes', async () => {
      vi.useFakeTimers();
      const fetch = () => Promise.resolve({ status: 200, text: () => new Promise(() => {}) });
      const pending = clientWith(fetch).fetchCurrent();
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    });

    it('honors a custom timeoutMs', async () => {
      vi.useFakeTimers();
      const pending = clientWith(hangingFetch(), { timeoutMs: 100 }).fetchCurrent();
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    });

    it('clears its timer after success, failure and timeout', async () => {
      vi.useFakeTimers();
      await clientWith(() => reply(200, goodBody())).fetchCurrent();
      expect(vi.getTimerCount()).toBe(0);
      await clientWith(() => reply(500, '')).fetchCurrent();
      expect(vi.getTimerCount()).toBe(0);
      await clientWith(() => Promise.reject(new Error('x'))).fetchCurrent();
      expect(vi.getTimerCount()).toBe(0);
      const pending = clientWith(hangingFetch()).fetchCurrent();
      await vi.advanceTimersByTimeAsync(5000);
      await pending;
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('never rejects, even when fetch throws synchronously', async () => {
    const fetch = () => {
      throw new Error(`sync ${KEY}`);
    };
    const result = await clientWith(fetch).fetchCurrent();
    expect(result).toEqual({ ok: false, kind: 'network' });
    expectSafe(result);
  });
});

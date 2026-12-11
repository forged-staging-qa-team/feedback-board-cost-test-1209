// OpenWeatherMap current weather client: one reading per call, one attempt, no
// retries, no cache and no stored state.
//
// fetchCurrent() never rejects. It resolves to either
//   { ok: true, reading: { city, temperature, description, icon } }
// or
//   { ok: false, kind, status? }
// where kind is one of FAILURE_KINDS. A failure holds only those safe facts
// (never the key, the URL, the response body or any error message), so a caller
// can log it as is. Redirects are never followed: the key is in the URL, and a
// redirect could send it elsewhere, so a 3xx answer is an http failure.

export const OPENWEATHERMAP_URL = 'https://api.openweathermap.org/data/2.5/weather';

export const FAILURE_KINDS = Object.freeze({
  timeout: 'timeout', // no complete answer within timeoutMs; the call was aborted
  network: 'network', // fetch failed before an answer arrived
  http: 'http', // the HTTP status was not 2xx (includes redirects)
  badJson: 'bad_json', // the answer body was not JSON
  badData: 'bad_data', // JSON, but a needed field was missing or wrongly shaped
});

export const MAX_CITY_LENGTH = 100;
export const MAX_DESCRIPTION_LENGTH = 100;
const ICON_PATTERN = /^\d{2}[dn]$/;

const fail = (kind, extra = {}) => ({ ok: false, kind, ...extra });

// A trimmed, non-empty string cut to at most max characters (by code point), or
// undefined. The cap is applied last, after any other change to the text, so
// it holds for exactly what is returned.
function cleanText(value, max, transform = (text) => text) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const text = Array.from(transform(trimmed)).slice(0, max).join('').trim();
  return text === '' ? undefined : text;
}

// Uppercasing can lengthen a letter (ß becomes SS), so cap after this, not before.
function capitalizeFirst(text) {
  const [first, ...rest] = Array.from(text);
  return first.toUpperCase() + rest.join('');
}

// Lets go of an answer that will not be read, so a server that keeps its body
// open cannot hold the connection: cancels the body stream and aborts the
// request. Never throws.
function release(response, controller) {
  try {
    const canceled = response && response.body && typeof response.body.cancel === 'function'
      ? response.body.cancel()
      : undefined;
    if (canceled && typeof canceled.catch === 'function') canceled.catch(() => {});
  } catch {
    // ignore: aborting below still closes the request
  }
  controller.abort();
}

// Turns a parsed answer into a reading, or undefined when anything is off.
function toReading(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const city = cleanText(data.name, MAX_CITY_LENGTH);
  const temp = data.main && typeof data.main === 'object' ? data.main.temp : undefined;
  const weather = Array.isArray(data.weather) ? data.weather[0] : undefined;
  if (!city || typeof temp !== 'number' || !Number.isFinite(temp)) return undefined;
  if (weather === null || typeof weather !== 'object') return undefined;
  const description = cleanText(weather.description, MAX_DESCRIPTION_LENGTH, capitalizeFirst);
  const icon = weather.icon;
  if (!description || typeof icon !== 'string' || !ICON_PATTERN.test(icon)) return undefined;
  const rounded = Math.round(temp);
  return {
    city,
    temperature: rounded === 0 ? 0 : rounded, // never -0
    description,
    icon,
  };
}

export function createWeatherClient({
  apiKey,
  lat,
  lon,
  fetch = globalThis.fetch,
  timeoutMs = 5000,
} = {}) {
  async function fetchCurrent() {
    const controller = new AbortController();
    let timedOut = false;
    let timer;
    // The timer also rejects, so a fetch that ignores the abort signal still times out.
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    timeout.catch(() => {});

    const attempt = async () => {
      const query = new URLSearchParams({
        lat: String(lat),
        lon: String(lon),
        units: 'metric',
        appid: String(apiKey),
      });
      let response;
      try {
        response = await fetch(`${OPENWEATHERMAP_URL}?${query}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
          // Never follow a redirect: the key is in the URL. A 3xx answer is
          // reported as an http failure.
          redirect: 'manual',
        });
      } catch {
        return fail(timedOut ? FAILURE_KINDS.timeout : FAILURE_KINDS.network);
      }

      const status = response.status;
      // An answer that arrives after the timeout won the race is never read.
      if (timedOut) {
        release(response, controller);
        return fail(FAILURE_KINDS.timeout);
      }
      if (!(status >= 200 && status < 300)) {
        release(response, controller);
        return fail(FAILURE_KINDS.http, { status });
      }

      let text;
      try {
        text = await response.text();
      } catch {
        controller.abort();
        return fail(timedOut ? FAILURE_KINDS.timeout : FAILURE_KINDS.network, { status });
      }

      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return fail(FAILURE_KINDS.badJson, { status });
      }

      const reading = toReading(data);
      if (!reading) return fail(FAILURE_KINDS.badData, { status });
      return { ok: true, reading };
    };

    try {
      return await Promise.race([attempt(), timeout]);
    } catch {
      return fail(FAILURE_KINDS.timeout);
    } finally {
      clearTimeout(timer);
    }
  }

  return { fetchCurrent };
}

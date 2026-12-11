// In-memory cache so all visitors share one weather reading.
// get() resolves to the reading ({ city, temperature, description, icon }) or null.
export function createWeatherCache({
  client,
  clock = () => Date.now(),
  okMs = 10 * 60 * 1000,
  failMs = 60 * 1000,
}) {
  let entry = null; // { value, expiresAt }
  let inflight = null;

  async function load() {
    let value = null;
    try {
      // fetchCurrent() resolves to { ok: true, reading } or { ok: false, kind }.
      // Only a successful result with a reading counts; anything else is a failure.
      const result = await client.fetchCurrent();
      if (result && result.ok === true && result.reading) value = result.reading;
    } catch {
      value = null;
    }
    entry = { value, expiresAt: clock() + (value === null ? failMs : okMs) };
    return value;
  }

  return {
    get() {
      if (entry && clock() < entry.expiresAt) return Promise.resolve(entry.value);
      if (!inflight) {
        inflight = load().finally(() => {
          inflight = null;
        });
      }
      return inflight;
    },
  };
}

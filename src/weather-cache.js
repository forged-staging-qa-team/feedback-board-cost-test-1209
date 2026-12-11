// In-memory cache so all visitors share one weather reading.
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
      value = (await client.fetchCurrent()) ?? null;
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

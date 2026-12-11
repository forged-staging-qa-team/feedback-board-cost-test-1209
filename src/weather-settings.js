// Plain decimal only: optional sign, digits, optional fraction. No hex,
// exponent, Infinity, NaN or trailing junk.
const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;
// Printable ASCII without whitespace or control characters, so it is safe in a query string.
const KEY = /^[\x21-\x7e]{8,128}$/;

function coord(raw, limit) {
  if (!DECIMAL.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

// Returns { on: true, settings: { apiKey, lat, lon }, warning: null }
// or { on: false, settings: null, warning } (warning is null when nothing is set).
export function readWeatherSettings(env = process.env) {
  const apiKey = env.OPENWEATHERMAP_API_KEY?.trim() || '';
  const rawLat = env.WEATHER_LAT?.trim() || '';
  const rawLon = env.WEATHER_LON?.trim() || '';
  if (!apiKey && !rawLat && !rawLon) return { on: false, settings: null, warning: null };

  const missing = [];
  const invalid = [];
  if (!apiKey) missing.push('OPENWEATHERMAP_API_KEY');
  else if (!KEY.test(apiKey) || /[&=?#%+]/.test(apiKey)) invalid.push('OPENWEATHERMAP_API_KEY');
  const lat = rawLat ? coord(rawLat, 90) : null;
  const lon = rawLon ? coord(rawLon, 180) : null;
  if (!rawLat) missing.push('WEATHER_LAT');
  else if (lat === null) invalid.push('WEATHER_LAT');
  if (!rawLon) missing.push('WEATHER_LON');
  else if (lon === null) invalid.push('WEATHER_LON');
  if (missing.length || invalid.length) {
    const parts = [];
    if (missing.length) parts.push(`missing: ${missing.join(', ')}`);
    if (invalid.length) parts.push(`invalid: ${invalid.join(', ')}`);
    return { on: false, settings: null, warning: `Weather is off (${parts.join('; ')}).` };
  }
  return { on: true, settings: { apiKey, lat, lon }, warning: null };
}

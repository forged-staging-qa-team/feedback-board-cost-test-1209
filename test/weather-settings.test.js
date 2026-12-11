import { describe, it, expect } from 'vitest';
import { readWeatherSettings } from '../src/weather-settings.js';

const ok = { OPENWEATHERMAP_API_KEY: ' abcdef1234567890 ', WEATHER_LAT: ' 51.5 ', WEATHER_LON: '-0.12' };

describe('readWeatherSettings', () => {
  it('is on with trimmed key and numeric coordinates', () => {
    expect(readWeatherSettings(ok)).toEqual({
      on: true, settings: { apiKey: 'abcdef1234567890', lat: 51.5, lon: -0.12 }, warning: null,
    });
  });
  it('is silent when none are set', () => {
    expect(readWeatherSettings({})).toEqual({ on: false, settings: null, warning: null });
  });
  it('names missing settings', () => {
    const r = readWeatherSettings({ ...ok, WEATHER_LON: '' });
    expect(r.on).toBe(false);
    expect(r.warning).toBe('Weather is off (missing: WEATHER_LON).');
  });
  it.each([
    ['WEATHER_LAT', '90.5'], ['WEATHER_LAT', '-91'], ['WEATHER_LON', '180.1'], ['WEATHER_LON', '-181'],
    ['WEATHER_LAT', 'abc'], ['WEATHER_LAT', '0x10'], ['WEATHER_LON', 'Infinity'], ['WEATHER_LON', 'NaN'],
    ['WEATHER_LAT', '12abc'], ['WEATHER_LAT', '1e1'],
    ['OPENWEATHERMAP_API_KEY', 'abc def 12345'], ['OPENWEATHERMAP_API_KEY', 'abc\u0007def12345'],
    ['OPENWEATHERMAP_API_KEY', 'abcdef&x=1234'], ['OPENWEATHERMAP_API_KEY', 'short'],
  ])('rejects invalid %s=%j without leaking values', (name, value) => {
    const env = { ...ok, [name]: value };
    const r = readWeatherSettings(env);
    expect(r.on).toBe(false);
    expect(r.settings).toBeNull();
    expect(r.warning).toBe(`Weather is off (invalid: ${name}).`);
    for (const v of Object.values(env)) expect(r.warning).not.toContain(v.trim());
  });
  it('accepts boundary coordinates', () => {
    const r = readWeatherSettings({ ...ok, WEATHER_LAT: '-90', WEATHER_LON: '180' });
    expect(r.settings).toMatchObject({ lat: -90, lon: 180 });
  });
});

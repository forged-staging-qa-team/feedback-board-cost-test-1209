import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { checkReading, weatherText, weatherIcon, iconGroup, initWeather } from '../public/weather.js';

const good = { city: 'Berlin', temperature: 12, description: 'Light rain', icon: '10d' };

function page() {
  const dom = new JSDOM('<!doctype html><body><p id="weather" hidden></p></body>');
  return { doc: dom.window.document, line: dom.window.document.getElementById('weather') };
}
const reply = (status, body) => vi.fn(async () => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => {
    if (body instanceof Error) throw body;
    return body;
  },
}));
const stayedHidden = (line) => {
  expect(line.hidden).toBe(true);
  expect(line.textContent).toBe('');
  expect(line.children.length).toBe(0);
};

describe('checkReading', () => {
  it('accepts a good reading', () => {
    expect(checkReading(good)).toEqual(good);
  });
  it('refuses odd data', () => {
    const bad = [
      null, undefined, 'x', 5, [], [good],
      { ...good, city: undefined }, { ...good, city: '   ' }, { ...good, city: 7 },
      { ...good, description: undefined }, { ...good, description: ' ' },
      { ...good, temperature: '12' }, { ...good, temperature: null }, { ...good, temperature: NaN },
      { ...good, temperature: Infinity }, { ...good, temperature: undefined },
      { ...good, icon: undefined }, { ...good, icon: '10' }, { ...good, icon: '10x' }, { ...good, icon: '1d' },
      { ...good, icon: '../x.png' }, { ...good, icon: '10d ' }, { ...good, icon: 'http://evil/10d' },
    ];
    for (const b of bad) expect(checkReading(b), JSON.stringify(b)).toBeNull();
  });
});

describe('weatherText', () => {
  it('reads "City, 12°C, Light rain"', () => {
    expect(weatherText(good)).toBe('Berlin, 12°C, Light rain');
  });
  it('rounds to whole degrees and never shows -0', () => {
    expect(weatherText({ ...good, temperature: 12.6 })).toBe('Berlin, 13°C, Light rain');
    expect(weatherText({ ...good, temperature: -0.4 })).toBe('Berlin, 0°C, Light rain');
    expect(weatherText({ ...good, temperature: -0 })).toBe('Berlin, 0°C, Light rain');
    expect(weatherText({ ...good, temperature: -3.2 })).toBe('Berlin, -3°C, Light rain');
  });
  it('capitalizes the first letter of the description', () => {
    expect(weatherText({ ...good, description: 'light rain' })).toBe('Berlin, 12°C, Light rain');
  });
});

describe('weatherIcon', () => {
  const groups = { '01d': 'clear', '01n': 'clear', '02d': 'few-clouds', '02n': 'few-clouds', '03d': 'clouds', '04n': 'clouds', '09d': 'rain', '10d': 'rain', '11d': 'thunderstorm', '13n': 'snow', '50d': 'mist' };
  it('maps codes to groups, with a fallback for unknown codes', () => {
    for (const [code, group] of Object.entries(groups)) expect(iconGroup(code), code).toBe(group);
    expect(iconGroup('99d')).toBe('clouds');
  });
  it('draws each group locally, hidden from screen readers, with no outside URL', () => {
    const { doc } = page();
    for (const code of [...Object.keys(groups), '99d', '99n']) {
      const svg = weatherIcon(doc, code);
      expect(svg.namespaceURI).toBe('http://www.w3.org/2000/svg');
      expect(svg.getAttribute('aria-hidden')).toBe('true');
      expect(svg.querySelectorAll('*').length, code).toBeGreaterThan(0);
      const all = [svg, ...svg.querySelectorAll('*')];
      for (const node of all) {
        expect(['svg', 'path', 'circle', 'line']).toContain(node.localName);
        for (const attr of node.attributes) expect(attr.value, `${code} ${attr.name}`).not.toMatch(/https?:|\/\/|url\(|href/i);
      }
    }
  });
});

describe('initWeather', () => {
  it('shows icon and text for a good reading', async () => {
    const { doc, line } = page();
    const fetchImpl = reply(200, good);
    await initWeather(doc, fetchImpl);
    expect(line.hidden).toBe(false);
    expect(line.textContent).toBe('Berlin, 12°C, Light rain');
    const svg = line.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(line.firstElementChild).toBe(svg);
  });

  it('fetches /api/weather exactly once and sets no timer', async () => {
    const { doc } = page();
    const fetchImpl = reply(200, good);
    const setT = vi.spyOn(globalThis, 'setTimeout');
    const setI = vi.spyOn(globalThis, 'setInterval');
    await initWeather(doc, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe('/api/weather');
    expect(setT).not.toHaveBeenCalled();
    expect(setI).not.toHaveBeenCalled();
    setT.mockRestore();
    setI.mockRestore();
  });

  it('stays hidden and empty on failures, and never rejects', async () => {
    const cases = {
      204: reply(204, undefined),
      500: reply(500, { error: 'x' }),
      201: reply(201, good),
      rejected: vi.fn(async () => { throw new TypeError('offline'); }),
      throwsSync: vi.fn(() => { throw new Error('boom'); }),
      notJson: reply(200, new SyntaxError('Unexpected token <')),
      nullBody: reply(200, null),
      noCity: reply(200, { ...good, city: '' }),
      blankCity: reply(200, { ...good, city: '  ' }),
      textTemp: reply(200, { ...good, temperature: '12' }),
      nanTemp: reply(200, { ...good, temperature: NaN }),
      noDescription: reply(200, { ...good, description: undefined }),
      badIcon: reply(200, { ...good, icon: 'rain' }),
    };
    for (const [name, fetchImpl] of Object.entries(cases)) {
      const { doc, line } = page();
      await expect(initWeather(doc, fetchImpl), name).resolves.toBeUndefined();
      stayedHidden(line);
    }
  });

  it('shows a city that looks like HTML as literal text', async () => {
    const { doc, line } = page();
    const city = '<img src=x onerror=alert(1)>';
    await initWeather(doc, reply(200, { ...good, city }));
    expect(line.hidden).toBe(false);
    expect(line.textContent).toBe(`${city}, 12°C, Light rain`);
    expect(line.querySelector('img')).toBeNull();
    expect([...line.querySelectorAll('*')].map((n) => n.localName).sort()).not.toContain('img');
  });

  it('does nothing when the paragraph is missing', async () => {
    const dom = new JSDOM('<!doctype html><body></body>');
    const fetchImpl = reply(200, good);
    await expect(initWeather(dom.window.document, fetchImpl)).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

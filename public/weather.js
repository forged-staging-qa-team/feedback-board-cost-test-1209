// Browser ES module. No Node-only imports.
// The weather line on the Ideas page: "<icon> Berlin, 12°C, Light rain".
// Everything is drawn locally; nothing loads from OpenWeatherMap or any other
// host, and reading data is only ever set with textContent / DOM attributes.
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_CODE = /^\d{2}[dn]$/;
const CLOUD = 'M7 18h10a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7 9.5a4.25 4.25 0 0 0 0 8.5z';

// Returns { city, temperature, description, icon } for a good body of
// GET /api/weather, or null for anything odd.
export function checkReading(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const { city, temperature, description, icon } = body;
  if (typeof city !== 'string' || city.trim() === '') return null;
  if (typeof description !== 'string' || description.trim() === '') return null;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature)) return null;
  if (typeof icon !== 'string' || !ICON_CODE.test(icon)) return null;
  return { city: city.trim(), temperature, description: description.trim(), icon };
}

// "Berlin, 12°C, Light rain": whole degrees, never "-0", first letter capitalized.
export function weatherText(reading) {
  const degrees = Math.round(reading.temperature) || 0;
  const description = reading.description.charAt(0).toUpperCase() + reading.description.slice(1);
  return `${reading.city}, ${degrees}°C, ${description}`;
}

// The icon's group, from the two digits of the code (01 clear, 02 few clouds,
// 03/04 clouds, 09/10 rain, 11 thunderstorm, 13 snow, 50 mist).
export function iconGroup(code) {
  const kind = { '01': 'clear', '02': 'few-clouds', '03': 'clouds', '04': 'clouds', '09': 'rain', '10': 'rain', '11': 'thunderstorm', '13': 'snow', '50': 'mist' }[String(code).slice(0, 2)];
  return kind || 'clouds';
}

// A small decorative inline SVG for an icon code such as "10d".
export function weatherIcon(doc, code) {
  const night = String(code).endsWith('n');
  const group = iconGroup(code);
  const svg = doc.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', width: '1.25em', height: '1.25em', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true', focusable: 'false', class: `weather-icon weather-icon-${group}`,
  })) svg.setAttribute(k, v);
  const add = (name, attrs) => {
    const node = doc.createElementNS(SVG_NS, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  };
  const sun = (cx, cy, r, rays) => {
    if (night) return add('path', { d: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z' });
    add('circle', { cx, cy, r });
    if (rays) {
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        const f = (n) => (n).toFixed(2);
        add('line', { x1: f(cx + (r + 2) * Math.cos(a)), y1: f(cy + (r + 2) * Math.sin(a)), x2: f(cx + (r + 4) * Math.cos(a)), y2: f(cy + (r + 4) * Math.sin(a)) });
      }
    }
  };
  switch (group) {
    case 'clear':
      sun(12, 12, 4, true);
      break;
    case 'few-clouds':
      if (night) add('path', { d: 'M10 11.5A5.5 5.5 0 1 1 5.5 3a4.5 4.5 0 0 0 4.5 8.5z', transform: 'translate(2 0)' });
      else sun(7, 7, 3, false);
      add('path', { d: CLOUD, transform: 'translate(3 2)' });
      break;
    case 'rain':
      add('path', { d: CLOUD, transform: 'translate(0 -3)' });
      add('line', { x1: 8, y1: 17, x2: 7, y2: 20 });
      add('line', { x1: 12, y1: 17, x2: 11, y2: 20 });
      add('line', { x1: 16, y1: 17, x2: 15, y2: 20 });
      break;
    case 'thunderstorm':
      add('path', { d: CLOUD, transform: 'translate(0 -3)' });
      add('path', { d: 'M12.5 14l-2.5 4h3l-1.5 3.5' });
      break;
    case 'snow':
      add('path', { d: CLOUD, transform: 'translate(0 -3)' });
      for (const x of [8, 12, 16]) add('circle', { cx: x, cy: 19, r: 0.6 });
      break;
    case 'mist':
      add('line', { x1: 4, y1: 8, x2: 20, y2: 8 });
      add('line', { x1: 6, y1: 12, x2: 22, y2: 12 });
      add('line', { x1: 4, y1: 16, x2: 20, y2: 16 });
      break;
    default:
      add('path', { d: CLOUD });
  }
  return svg;
}

// Fetches /api/weather once and, only for a good reading, fills the paragraph
// with id "weather" and unhides it. Always resolves; shows nothing on failure.
export async function initWeather(doc, fetchImpl = globalThis.fetch) {
  try {
    const line = doc.getElementById('weather');
    if (!line) return;
    const res = await fetchImpl('/api/weather');
    if (!res || res.status !== 200) return;
    const reading = checkReading(await res.json());
    if (!reading) return;
    const text = doc.createElement('span');
    text.className = 'weather-text';
    text.textContent = weatherText(reading);
    const icon = weatherIcon(doc, reading.icon);
    line.replaceChildren(icon, text);
    line.hidden = false;
  } catch {
    // Weather is optional: any trouble leaves the line hidden and empty.
  }
}

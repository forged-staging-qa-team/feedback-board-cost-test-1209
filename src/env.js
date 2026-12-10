import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

// Loads a local `.env` file (copied from .env.example) into `target`, once per
// target. A variable already set in the real environment always wins over the
// file. A missing file is normal (hosts set the variables themselves); any other
// read problem is logged and the app starts without the file.
const loaded = new WeakSet();

export function loadLocalEnv({ file = path.join(process.cwd(), '.env'), target = process.env, warn = console.warn } = {}) {
  if (loaded.has(target)) return target;
  loaded.add(target);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') warn(`Could not read ${file}; using the environment only.`);
    return target;
  }
  for (const [name, value] of Object.entries(parseEnv(text))) {
    if (target[name] === undefined) target[name] = value;
  }
  return target;
}

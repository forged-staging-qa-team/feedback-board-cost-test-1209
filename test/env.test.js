import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadLocalEnv } from '../src/env.js';

const AUTH0_NAMES = ['AUTH0_DOMAIN', 'AUTH0_CLIENT_ID', 'AUTH0_CLIENT_SECRET', 'AUTH0_CALLBACK_URL'];
const SETTINGS = 'AUTH0_DOMAIN=tenant.us.auth0.com\nAUTH0_CLIENT_ID=client\nAUTH0_CLIENT_SECRET=secret\nAUTH0_CALLBACK_URL=http://localhost:3000/auth/callback\n';

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'env-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('loadLocalEnv', () => {
  it('fills in settings from the file, including quoted values and comments', () => {
    const file = path.join(dir, '.env');
    writeFileSync(file, `# Auth0 (secret): https://manage.auth0.com/dashboard/\n${SETTINGS}PORT="4000"\nEMPTY=\n`);
    const target = {};
    loadLocalEnv({ file, target });
    expect(target).toEqual({
      AUTH0_DOMAIN: 'tenant.us.auth0.com',
      AUTH0_CLIENT_ID: 'client',
      AUTH0_CLIENT_SECRET: 'secret',
      AUTH0_CALLBACK_URL: 'http://localhost:3000/auth/callback',
      PORT: '4000',
      EMPTY: '',
    });
  });

  it('never overrides a variable already set in the environment, even an empty one', () => {
    const file = path.join(dir, '.env');
    writeFileSync(file, 'AUTH0_DOMAIN=from-file.auth0.com\nAUTH0_CLIENT_ID=file-client\n');
    const target = { AUTH0_DOMAIN: 'real.auth0.com', AUTH0_CLIENT_ID: '' };
    loadLocalEnv({ file, target });
    expect(target).toEqual({ AUTH0_DOMAIN: 'real.auth0.com', AUTH0_CLIENT_ID: '' });
  });

  it('leaves the environment as it is when there is no file, silently', () => {
    const warnings = [];
    const target = { PORT: '3000' };
    loadLocalEnv({ file: path.join(dir, '.env'), target, warn: (m) => warnings.push(m) });
    expect(target).toEqual({ PORT: '3000' });
    expect(warnings).toEqual([]);
  });

  it('warns and carries on when the file cannot be read', () => {
    const file = path.join(dir, '.env');
    mkdirSync(file); // a folder, not a file
    const warnings = [];
    const target = {};
    loadLocalEnv({ file, target, warn: (m) => warnings.push(m) });
    expect(target).toEqual({});
    expect(warnings).toHaveLength(1);
  });
});

// A real start: a copied .env in the working folder sets Auth0 up for
// createAuth0() with no arguments, as `npm start` uses it.
describe('a .env file in the working folder', () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  function configuredIn(cwd, extraEnv = {}) {
    const env = { ...process.env, ...extraEnv };
    for (const name of AUTH0_NAMES) if (!(name in extraEnv)) delete env[name];
    const code = `import { createAuth0 } from ${JSON.stringify(path.join(src, 'auth0.js'))}; console.log(createAuth0().isConfigured);`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd, env, encoding: 'utf8' });
    expect(result.status).toBe(0);
    return result.stdout.trim();
  }

  it('sets up Auth0 from the copied file', () => {
    writeFileSync(path.join(dir, '.env'), SETTINGS);
    expect(configuredIn(dir)).toBe('true');
  });

  it('is not set up with no file and no variables', () => {
    expect(configuredIn(dir)).toBe('false');
  });

  it('lets the real environment win: an empty variable keeps admin sign-in off', () => {
    writeFileSync(path.join(dir, '.env'), SETTINGS);
    expect(configuredIn(dir, { AUTH0_CLIENT_SECRET: '' })).toBe('false');
  });
});

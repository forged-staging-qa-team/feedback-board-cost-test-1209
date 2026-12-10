import { describe, it, expect } from 'vitest';
import { readEmailSettings } from '../src/email-settings.js';

const ok = { POSTMARK_SERVER_TOKEN: 'sekret-tok', POSTMARK_FROM_EMAIL: 'a@b.com', PUBLIC_BASE_URL: 'https://x.com' };

describe('readEmailSettings', () => {
  it('is off without warning when none set', () => {
    expect(readEmailSettings({})).toEqual({ on: false, settings: null, warning: null });
  });
  it('is on when all valid, trimmed', () => {
    const r = readEmailSettings({ POSTMARK_SERVER_TOKEN: ' t ', POSTMARK_FROM_EMAIL: ' a@b.com ', PUBLIC_BASE_URL: ' https://x.com ' });
    expect(r.settings).toEqual({ token: 't', from: 'a@b.com', baseUrl: 'https://x.com' });
    expect(r.on).toBe(true);
  });
  it('normalizes trailing slashes', () => {
    expect(readEmailSettings({ ...ok, PUBLIC_BASE_URL: 'https://x.com/' }).settings.baseUrl).toBe('https://x.com');
    expect(readEmailSettings({ ...ok, PUBLIC_BASE_URL: 'https://x.com/app//' }).settings.baseUrl).toBe('https://x.com/app');
  });
  it('names missing settings without the token', () => {
    const r = readEmailSettings({ POSTMARK_SERVER_TOKEN: 'sekret-tok' });
    expect(r.on).toBe(false);
    expect(r.warning).toContain('POSTMARK_FROM_EMAIL');
    expect(r.warning).toContain('PUBLIC_BASE_URL');
    expect(r.warning).not.toContain('sekret-tok');
    expect(r.warning).not.toContain('missing: POSTMARK_SERVER_TOKEN');
  });
  it('names invalid settings', () => {
    for (const base of ['x.com', 'ftp://x.com', 'nope']) {
      const r = readEmailSettings({ ...ok, PUBLIC_BASE_URL: base });
      expect(r.on).toBe(false);
      expect(r.warning).toContain('invalid: PUBLIC_BASE_URL');
    }
    const r = readEmailSettings({ ...ok, POSTMARK_FROM_EMAIL: 'bad' });
    expect(r.warning).toContain('invalid: POSTMARK_FROM_EMAIL');
    expect(r.warning).not.toContain('sekret-tok');
  });
});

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
  it('rejects a token with an embedded CR, LF or NUL and names it without values', () => {
    for (const token of ['abc\ndef', 'abc\rdef', 'abc\0def', 'abc\r\ndef']) {
      const r = readEmailSettings({ ...ok, POSTMARK_SERVER_TOKEN: token });
      expect(r.on).toBe(false);
      expect(r.settings).toBe(null);
      expect(r.warning).toContain('invalid: POSTMARK_SERVER_TOKEN');
      expect(r.warning).not.toContain('missing');
      expect(r.warning).not.toContain('abc');
      expect(r.warning).not.toContain('def');
    }
  });
  it('rejects a token Node cannot send as an HTTP header value, naming it without the value', () => {
    for (const token of [
      '\u201ccopied-token\u201d', // smart quotes from a document
      'abc\u2013def', // en dash
      'abc\u{1F600}def', // emoji
      'abc\u0100def', // just above Latin-1
      'abc\x01def',
      'abc\x1fdef',
      'abc\x7fdef',
      'abc\vdef',
      'abc\fdef',
    ]) {
      const r = readEmailSettings({ ...ok, POSTMARK_SERVER_TOKEN: token });
      expect(r.on, JSON.stringify(token)).toBe(false);
      expect(r.settings, JSON.stringify(token)).toBe(null);
      expect(r.warning, JSON.stringify(token)).toBe('New-idea emails are off (invalid: POSTMARK_SERVER_TOKEN).');
    }
  });
  it('accepts every token Node can send as an HTTP header value', () => {
    for (const token of ['normal-token', '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', 'abc def', 'abc\tdef', '~!@#$%^&*()', 'abc\u00e9def', 'abc\u00ffdef']) {
      const r = readEmailSettings({ ...ok, POSTMARK_SERVER_TOKEN: token });
      expect(r.on, JSON.stringify(token)).toBe(true);
      expect(r.warning, JSON.stringify(token)).toBe(null);
      expect(r.settings.token).toBe(token);
      expect(() => new Headers({ 'X-Postmark-Server-Token': token })).not.toThrow();
    }
  });
  it('still names other missing or invalid settings next to a malformed token', () => {
    const r = readEmailSettings({ POSTMARK_SERVER_TOKEN: 'abc\ndef', POSTMARK_FROM_EMAIL: 'bad' });
    expect(r.on).toBe(false);
    expect(r.warning).toContain('missing: PUBLIC_BASE_URL');
    expect(r.warning).toContain('invalid: POSTMARK_SERVER_TOKEN, POSTMARK_FROM_EMAIL');
    expect(r.warning).not.toContain('abc');
    expect(r.warning).not.toContain('bad');
    const q = readEmailSettings({ POSTMARK_SERVER_TOKEN: '\u201ccopied-token\u201d', PUBLIC_BASE_URL: 'nope' });
    expect(q.on).toBe(false);
    expect(q.settings).toBe(null);
    expect(q.warning).toBe('New-idea emails are off (missing: POSTMARK_FROM_EMAIL; invalid: POSTMARK_SERVER_TOKEN, PUBLIC_BASE_URL).');
  });
  it('trims surrounding newlines on a token and accepts it', () => {
    const r = readEmailSettings({ ...ok, POSTMARK_SERVER_TOKEN: '\ntok\r\n' });
    expect(r.on).toBe(true);
    expect(r.settings.token).toBe('tok');
  });
  it('rejects a base URL whose query or fragment would stop the Admin link working', () => {
    for (const base of [
      'https://x.com/?tenant=1',
      'https://x.com/#section',
      'https://x.com?tenant=1',
      'https://x.com#section',
      'https://x.com/app?x=1#y',
      'https://x.com/?',
      'https://x.com/#',
      'https://x.com?',
      'https://x.com#',
    ]) {
      const r = readEmailSettings({ ...ok, PUBLIC_BASE_URL: base });
      expect(r.on, base).toBe(false);
      expect(r.settings, base).toBe(null);
      expect(r.warning, base).toContain('invalid: PUBLIC_BASE_URL');
      expect(r.warning, base).not.toContain('tenant');
    }
  });
  it('builds a link base that reaches /admin for valid base URLs', () => {
    const cases = {
      'https://x.com': 'https://x.com',
      'https://x.com/': 'https://x.com',
      'https://x.com//': 'https://x.com',
      'http://x.com:8080/': 'http://x.com:8080',
      'https://x.com/app': 'https://x.com/app',
      'https://x.com/app/': 'https://x.com/app',
      'HTTPS://X.COM/app/': 'https://x.com/app',
      'https://x.com\\app\\': 'https://x.com/app',
    };
    for (const [base, expected] of Object.entries(cases)) {
      const r = readEmailSettings({ ...ok, PUBLIC_BASE_URL: base });
      expect(r.on, base).toBe(true);
      expect(r.settings.baseUrl, base).toBe(expected);
      const link = new URL(`${r.settings.baseUrl}/admin#idea-7`);
      expect(link.pathname, base).toBe(expected.replace(/^https?:\/\/[^/]+/i, '') + '/admin');
      expect(link.search, base).toBe('');
      expect(link.hash, base).toBe('#idea-7');
    }
  });
});

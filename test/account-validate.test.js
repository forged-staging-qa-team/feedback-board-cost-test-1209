import { describe, it, expect } from 'vitest';
import { validateAccount } from '../public/account-validate.js';

const ok = 'a@b.co';
describe('validateAccount', () => {
  it('checks password length in code points', () => {
    const v = (p) => validateAccount({ email: ok, password: p }).errors.password;
    expect(v('a'.repeat(7))).toBeTruthy();
    expect(v('a'.repeat(129))).toBeTruthy();
    expect(v('a'.repeat(8))).toBeUndefined();
    expect(v('a'.repeat(128))).toBeUndefined();
    expect(v('😀'.repeat(8))).toBeUndefined();
    expect(v('😀'.repeat(128))).toBeUndefined();
    expect(v('😀'.repeat(129))).toBeTruthy();
    expect(v('😀'.repeat(7))).toBeTruthy();
  });
  it('never trims the password', () => {
    expect(validateAccount({ email: ok, password: ' abcdef ' }).errors.password).toBeUndefined();
    expect(validateAccount({ email: ok, password: '  abcdef' }).errors.password).toBeUndefined();
    expect(validateAccount({ email: ok, password: '      ' }).errors.password).toBeTruthy();
  });
  it('returns the password exactly as typed', () => {
    for (const p of [' abcdefgh ', '  abcdefgh', 'abcdefgh\t', '\nabcdefgh', '        ', 'Abc😀defgh', ' ab'])
      expect(validateAccount({ email: ok, password: p }).password).toBe(p);
    expect(validateAccount({ email: ok, password: '        ' }).errors.password).toBeUndefined();
    expect(validateAccount({ email: ok, password: 42 }).password).toBe('');
    expect(validateAccount({ email: ok }).password).toBe('');
  });
  it('validates and normalizes email', () => {
    const p = 'password1';
    expect(validateAccount({ email: '  Me@Example.COM ', password: p })).toEqual({ email: 'me@example.com', password: p, errors: {} });
    for (const e of ['', '   ', 'a', 'a@b', 'a b@c.de', 'a@b..c', 'a@.c', `${'a'.repeat(250)}@b.co`, 5, null])
      expect(validateAccount({ email: e, password: p }).errors.email).toBeTruthy();
    expect(validateAccount({ email: `${'a'.repeat(248)}@b.co`, password: p }).errors.email).toBeUndefined();
  });
  it('refuses emails with lone surrogates or control characters', () => {
    const p = 'password1';
    const msg = 'Enter an email like name@example.com.';
    for (const e of ['a\ud800@example.com', 'a\udc00@example.com', 'a\u0000x@example.com', 'a\tx@example.com', 'a\u007fx@example.com', 'a\u0085x@example.com', 'a\u001fx@example.com', 'ax@exam\u0000ple.com'])
      expect(validateAccount({ email: e, password: p }).errors.email).toBe(msg);
  });
  it('refuses control characters at either end, which trimming would otherwise remove', () => {
    const p = 'password1';
    const msg = 'Enter an email like name@example.com.';
    for (const e of ['\ta@example.com', 'a@example.com\n', '\ra@example.com', 'a@example.com\r\n', '\va@example.com', 'a@example.com\f', '\u0000a@example.com', 'a@example.com\u0085', ' \ta@example.com ', '\ud800a@example.com', 'a@example.com\udfff'])
      expect(validateAccount({ email: e, password: p }).errors.email).toBe(msg);
  });
  it('still trims plain spaces around an email', () => {
    const r = validateAccount({ email: '  Zoë@Example.com \u00a0', password: 'password1' });
    expect(r.errors.email).toBeUndefined();
    expect(r.email).toBe('zoë@example.com');
  });
  it('accepts non-ASCII and emoji emails that are well-formed', () => {
    const p = 'password1';
    for (const e of ['zoë@example.com', 'a😀@example.com', '用户@example.com'])
      expect(validateAccount({ email: e, password: p }).errors.email).toBeUndefined();
  });
  it('treats missing input as blank', () => {
    const r = validateAccount(undefined);
    expect(r.errors.email).toBeTruthy();
    expect(r.errors.password).toBeTruthy();
  });
});

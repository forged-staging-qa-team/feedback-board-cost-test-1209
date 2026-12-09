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
  it('swaps broken characters in the email for the replacement mark, not in the password', () => {
    const p = 'pass\ud800word';
    expect(validateAccount({ email: 'a\ud800@example.com', password: p })).toEqual({ email: 'a\ufffd@example.com', password: p, errors: {} });
    expect(validateAccount({ email: 'a@ex\udc00ample.com', password: p }).email).toBe('a@ex\ufffdample.com');
    expect(validateAccount({ email: 'a😀@example.com', password: p }).email).toBe('a😀@example.com');
  });
  it('treats missing input as blank', () => {
    const r = validateAccount(undefined);
    expect(r.errors.email).toBeTruthy();
    expect(r.errors.password).toBeTruthy();
  });
});

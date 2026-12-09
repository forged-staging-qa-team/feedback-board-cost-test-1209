import { describe, it, expect } from 'vitest';
import { postedLabel, countLabel, votesLabel } from '../public/format.js';

// Local-time dates, so results do not depend on the machine's time zone.
const iso = (y, m, d) => new Date(y, m - 1, d, 12).toISOString();
const now = new Date(2026, 5, 10, 12);

describe('postedLabel', () => {
  it('omits the year in the current year', () => {
    expect(postedLabel(iso(2026, 4, 15), now)).toBe('Posted Apr 15');
  });
  it('adds the year for another year', () => {
    expect(postedLabel(iso(2025, 4, 15), now)).toBe('Posted Apr 15, 2025');
  });
  it('has no leading zero on the day', () => {
    expect(postedLabel(iso(2026, 3, 5), now)).toBe('Posted Mar 5');
  });
  it('handles January and December', () => {
    expect(postedLabel(iso(2026, 1, 1), now)).toBe('Posted Jan 1');
    expect(postedLabel(iso(2025, 12, 31), now)).toBe('Posted Dec 31, 2025');
  });
  it('returns empty for unparseable input', () => {
    expect(postedLabel('nope', now)).toBe('');
    expect(postedLabel(undefined, now)).toBe('');
    expect(postedLabel('', now)).toBe('');
  });
});

describe('countLabel', () => {
  it('pluralizes', () => {
    expect(countLabel(0)).toBe('0 ideas');
    expect(countLabel(1)).toBe('1 idea');
    expect(countLabel(2)).toBe('2 ideas');
  });
});

describe('votesLabel', () => {
  it('pluralizes whole numbers', () => {
    expect(votesLabel(0)).toBe('0 votes');
    expect(votesLabel(1)).toBe('1 vote');
    expect(votesLabel(2)).toBe('2 votes');
    expect(votesLabel(12345)).toBe('12345 votes');
  });
  it('reads 0 votes for invalid values', () => {
    for (const v of [undefined, null, NaN, '5', -3, 1.5, Infinity]) {
      expect(votesLabel(v)).toBe('0 votes');
    }
  });
});

// Browser ES module. No Node-only imports.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "Posted Apr 15" in the current year, "Posted Apr 15, 2025" otherwise.
// Uses the visitor's local time zone for both the date and the year check.
export function postedLabel(createdAt, now = new Date()) {
  const d = new Date(createdAt);
  if (createdAt == null || createdAt === '' || Number.isNaN(d.getTime())) return '';
  const base = `Posted ${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? base : `${base}, ${d.getFullYear()}`;
}

export function countLabel(n) {
  return n === 1 ? '1 idea' : `${n} ideas`;
}

// "0 votes", "1 vote", "N votes" for any nonnegative whole number (number or
// bigint, any size). Missing, negative, fractional or non-numeric values read
// "0 votes". Large numbers are written out in full, never in exponent form.
export function votesLabel(n) {
  let digits = '0';
  if (typeof n === 'bigint') {
    if (n > 0n) digits = n.toString();
  } else if (typeof n === 'number' && Number.isInteger(n) && n > 0) {
    digits = BigInt(n).toString();
  }
  return digits === '1' ? '1 vote' : `${digits} votes`;
}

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

export function votesLabel(n) {
  const v = Number.isSafeInteger(n) && n > 0 ? n : 0;
  return v === 1 ? '1 vote' : `${v} votes`;
}

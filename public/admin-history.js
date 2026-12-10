// Shared by the server-rendered Admin page (src/admin.js) and its script
// (public/admin.js). No Node-only imports.
import { statusLabel } from './status.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "Dec 10, 2:15 PM", month first, with the year added when it is not the
// current one. The server renders in UTC (utc = true); the browser script
// rewrites each label in the admin's own time zone. '' for a bad date.
export function historyDateLabel(createdAt, { utc = false, now = new Date() } = {}) {
  const d = new Date(createdAt);
  if (createdAt == null || createdAt === '' || Number.isNaN(d.getTime())) return '';
  const part = (local, universal) => (utc ? d[universal]() : d[local]());
  const nowYear = utc ? now.getUTCFullYear() : now.getFullYear();
  const hours = part('getHours', 'getUTCHours');
  const minutes = String(part('getMinutes', 'getUTCMinutes')).padStart(2, '0');
  const year = part('getFullYear', 'getUTCFullYear');
  const date = `${MONTHS[part('getMonth', 'getUTCMonth')]} ${part('getDate', 'getUTCDate')}${year === nowYear ? '' : `, ${year}`}`;
  return `${date}, ${hours % 12 === 0 ? 12 : hours % 12}:${minutes} ${hours < 12 ? 'AM' : 'PM'}`;
}

const shownNote = (note) => (note ? `\u201C${note}\u201D` : 'no note');

// The change in plain words, one line per thing that changed.
// "Under review to Planned", "Note changed from no note to “Shipped”",
// "Merged into “Dark mode”" (the kept idea's current title).
export function describeChange(entry) {
  if (entry.kind === 'merge') {
    return [entry.into_idea_title == null ? 'Merged into another idea' : `Merged into \u201C${entry.into_idea_title}\u201D`];
  }
  if (entry.kind !== 'status') return ['Changed'];
  const lines = [];
  if (entry.from_status !== entry.to_status) lines.push(`${statusLabel(entry.from_status)} to ${statusLabel(entry.to_status)}`);
  if ((entry.from_note ?? '') !== (entry.to_note ?? '')) {
    lines.push(`Note changed from ${shownNote(entry.from_note)} to ${shownNote(entry.to_note)}`);
  }
  return lines.length > 0 ? lines : ['Changed'];
}

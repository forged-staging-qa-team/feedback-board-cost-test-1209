// Shared by the server (src/app.js), the Ideas page and the admin page. No Node-only imports.
import { countChars, tooLongMessage, wellFormed } from './validate.js';

export const NOTE_MAX = 200;

// Stored value and the label people see, in the order the admin picks them.
export const STATUSES = [
  { value: 'under_review', label: 'Under review' },
  { value: 'planned', label: 'Planned' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'done', label: 'Done' },
];

export const STATUS_VALUES = STATUSES.map((s) => s.value);

export function statusLabel(value) {
  return STATUSES.find((s) => s.value === value)?.label ?? value;
}

// Returns { status, note, errors }. The note is optional: missing or null is
// empty. Otherwise it is made well-formed, trimmed and counted in code points
// like idea text. errors holds a plain message for each failing field only.
export function validateStatus(input) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const errors = {};

  const status = typeof source.status === 'string' && STATUS_VALUES.includes(source.status) ? source.status : undefined;
  if (status === undefined) errors.status = 'Pick Under review, Planned, In progress or Done.';

  let note = '';
  if (source.note !== undefined && source.note !== null) {
    if (typeof source.note !== 'string') errors.note = 'The note must be text.';
    else {
      note = wellFormed(source.note).trim();
      if (countChars(note) > NOTE_MAX) errors.note = tooLongMessage('note', NOTE_MAX);
    }
  }
  return { status, note, errors };
}

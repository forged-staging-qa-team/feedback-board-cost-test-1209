// Shared by the server and the page. No Node-only imports.
import { countChars } from './validate.js';

export const EMAIL_MAX = 254;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

// Control characters, and text that is not well-formed UTF-16 (a lone
// surrogate), which the database would store as U+FFFD, changing the email.
// Checked on the email as typed, before trimming, since trim() would quietly
// remove a leading or trailing tab, newline or other control character.
const CONTROL = /\p{Cc}/u;

const EMAIL_SHAPE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

// Returns { email, password, errors }: email trimmed and lowercased, password
// returned exactly as typed (non-strings become ''). errors holds a plain message for each failing field only.
export function validateAccount(input) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const typed = typeof source.email === 'string' ? source.email : '';
  const email = typed.trim().toLowerCase();
  const password = typeof source.password === 'string' ? source.password : '';
  const errors = {};
  if (email === '') errors.email = 'Add your email.';
  else if (countChars(email) > EMAIL_MAX) errors.email = `Keep the email to ${EMAIL_MAX} characters or fewer.`;
  else if (!typed.isWellFormed() || CONTROL.test(typed) || !EMAIL_SHAPE.test(email)) errors.email = 'Enter an email like name@example.com.';
  if (password === '') errors.password = 'Add a password.';
  else if (countChars(password) < PASSWORD_MIN) errors.password = `Use at least ${PASSWORD_MIN} characters.`;
  else if (countChars(password) > PASSWORD_MAX) errors.password = `Keep the password to ${PASSWORD_MAX} characters or fewer.`;
  return { email, password, errors };
}

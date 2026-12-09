// Shared by the server and the page. No Node-only imports.
import { countChars, wellFormed } from './validate.js';

export const EMAIL_MAX = 254;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

const EMAIL_SHAPE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

// Returns { email, password, errors }: email trimmed and lowercased, with each
// broken character (lone surrogate) swapped for U+FFFD as stored text must be,
// so the email echoed back matches the stored one; password
// returned exactly as typed (non-strings become ''). errors holds a plain message for each failing field only.
export function validateAccount(input) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const email = typeof source.email === 'string' ? wellFormed(source.email.trim().toLowerCase()) : '';
  const password = typeof source.password === 'string' ? source.password : '';
  const errors = {};
  if (email === '') errors.email = 'Add your email.';
  else if (countChars(email) > EMAIL_MAX) errors.email = `Keep the email to ${EMAIL_MAX} characters or fewer.`;
  else if (!EMAIL_SHAPE.test(email)) errors.email = 'Enter an email like name@example.com.';
  if (password === '') errors.password = 'Add a password.';
  else if (countChars(password) < PASSWORD_MIN) errors.password = `Use at least ${PASSWORD_MIN} characters.`;
  else if (countChars(password) > PASSWORD_MAX) errors.password = `Keep the password to ${PASSWORD_MAX} characters or fewer.`;
  return { email, password, errors };
}

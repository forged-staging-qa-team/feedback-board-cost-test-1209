// Shared by the server (src/app.js) and the page. No Node-only imports.
export const TITLE_MAX = 100;
export const DESCRIPTION_MAX = 500;

// Length in code points, so an emoji counts once on both sides.
export function countChars(value) {
  return Array.from(value).length;
}

function check(value, label, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return { text, error: `Add a ${label}.` };
  if (countChars(text) > max) return { text, error: `Keep the ${label} to ${max} characters or fewer.` };
  return { text, error: undefined };
}

// Trims both values and returns { title, description, errors } where errors
// holds a plain message for each failing field only.
export function validateIdea(input) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const title = check(source.title, 'title', TITLE_MAX);
  const description = check(source.description, 'description', DESCRIPTION_MAX);
  const errors = {};
  if (title.error) errors.title = title.error;
  if (description.error) errors.description = description.error;
  return { title: title.text, description: description.text, errors };
}

// Shared by the server (src/app.js) and the page. No Node-only imports.
export const TITLE_MAX = 100;
export const DESCRIPTION_MAX = 500;

// Length in code points, so an emoji counts once on both sides.
export function countChars(value) {
  return Array.from(value).length;
}

// Replaces each unpaired UTF-16 surrogate with U+FFFD, as String#toWellFormed
// does. Stored text is UTF-8, which cannot hold a lone surrogate, so this keeps
// the stored idea identical to the one the server returns and the page counts.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export function wellFormed(value) {
  return value.replace(LONE_SURROGATE, '\uFFFD');
}

export function tooLongMessage(label, max) {
  return `Keep the ${label} to ${max} characters or fewer.`;
}

function check(value, label, max) {
  const text = typeof value === 'string' ? wellFormed(value).trim() : '';
  if (text === '') return { text, error: `Add a ${label}.` };
  if (countChars(text) > max) return { text, error: tooLongMessage(label, max) };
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

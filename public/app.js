import { TITLE_MAX, DESCRIPTION_MAX, countChars, validateIdea } from './validate.js';

const FIELDS = [
  { name: 'title', max: TITLE_MAX },
  { name: 'description', max: DESCRIPTION_MAX },
];
const GENERIC_ERROR = "Couldn't post your idea. Please try again.";

export function initIdeaForm(doc, fetchImpl) {
  const form = doc.getElementById('idea-form');
  const button = doc.getElementById('submit');
  const status = doc.getElementById('form-status');
  const list = doc.getElementById('ideas-list');
  const parts = FIELDS.map(({ name, max }) => ({
    name,
    max,
    input: doc.getElementById(name),
    counter: doc.getElementById(`${name}-count`),
    error: doc.getElementById(`${name}-error`),
  }));

  function updateCounter(part) {
    const count = countChars(part.input.value);
    part.counter.textContent = `${count} / ${part.max}`;
    part.counter.classList.toggle('over', count > part.max);
  }

  function setError(part, message) {
    const describedBy = [part.counter.id];
    if (message) {
      part.error.textContent = message;
      part.error.hidden = false;
      part.input.setAttribute('aria-invalid', 'true');
      describedBy.push(part.error.id);
    } else {
      part.error.textContent = '';
      part.error.hidden = true;
      part.input.removeAttribute('aria-invalid');
    }
    part.input.setAttribute('aria-describedby', describedBy.join(' '));
  }

  function showErrors(errors) {
    let first = null;
    for (const part of parts) {
      const message = errors[part.name];
      setError(part, message);
      if (message && !first) first = part;
    }
    if (first) first.input.focus();
  }

  function setStatus(message) {
    status.textContent = message;
    status.hidden = !message;
  }

  function addIdea(idea) {
    const item = doc.createElement('li');
    const title = doc.createElement('h3');
    const description = doc.createElement('p');
    title.textContent = idea.title;
    description.textContent = idea.description;
    item.append(title, description);
    list.prepend(item);
  }

  for (const part of parts) {
    part.input.addEventListener('input', () => {
      updateCounter(part);
      if (!part.error.hidden) setError(part, undefined);
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    setStatus('');
    const values = Object.fromEntries(parts.map((p) => [p.name, p.input.value]));
    const { errors } = validateIdea(values);
    showErrors(errors);
    if (Object.keys(errors).length > 0) return;

    button.disabled = true;
    button.textContent = 'Posting…';
    try {
      const response = await fetchImpl('/api/ideas', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values),
      });
      if (response.status === 201) {
        const idea = await response.json();
        for (const part of parts) {
          part.input.value = '';
          updateCounter(part);
          setError(part, undefined);
        }
        addIdea(idea);
      } else if (response.status === 400) {
        const body = await response.json().catch(() => ({}));
        const serverErrors = body && typeof body.errors === 'object' && body.errors ? body.errors : {};
        if (Object.keys(serverErrors).length > 0) showErrors(serverErrors);
        else setStatus(GENERIC_ERROR);
      } else {
        setStatus(GENERIC_ERROR);
      }
    } catch {
      setStatus(GENERIC_ERROR);
    } finally {
      button.disabled = false;
      button.textContent = 'Post idea';
    }
  });
}

if (typeof document !== 'undefined' && document.getElementById('idea-form')) {
  initIdeaForm(document, (...args) => fetch(...args));
}

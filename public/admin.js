// Browser ES module for the Admin page (src/admin.js renders the markup).
// User text only ever goes in through textContent or .value, never as HTML.
import { NOTE_MAX, statusLabel, validateStatus } from './status.js';
import { countChars, tooLongMessage } from './validate.js';
import { describeChange, historyDateLabel } from './admin-history.js';

export const SAVING_LABEL = 'Saving\u2026';
export const SAVED_MESSAGE = 'Saved.';
export const SESSION_ENDED_MESSAGE = 'Your admin session ended. Sign in again, then save.';
export const SAVE_FAILED_MESSAGE = "Couldn't save. Please try again.";
export const HISTORY_FAILED_MESSAGE = "Couldn't refresh the history. Reload the page to see it.";

export function initAdminPage(doc, fetchImpl) {
  const list = doc.getElementById('admin-ideas');
  const historyList = doc.getElementById('history-list');
  const historyEmpty = doc.getElementById('history-empty');
  const historyError = doc.getElementById('history-error');
  if (!list || !historyList) return null;

  const parts = (form) => {
    const id = form.dataset.id;
    const get = (name) => doc.getElementById(`${name}-${id}`);
    return {
      id,
      button: form.querySelector('button[type=submit]'),
      select: get('status'),
      note: get('note'),
      counter: get('note-count'),
      statusError: get('status-error'),
      noteError: get('note-error'),
      saved: get('saved'),
      saveError: get('save-error'),
      badge: form.closest('li').querySelector('.status-badge'),
    };
  };

  function setText(el, message) {
    el.textContent = message;
    el.hidden = !message;
  }

  function setFieldError(field, error, message) {
    setText(error, message);
    const base = field.getAttribute('aria-describedby').split(' ').filter((id) => id !== error.id);
    if (message) {
      field.setAttribute('aria-invalid', 'true');
      base.push(error.id);
    } else {
      field.removeAttribute('aria-invalid');
    }
    field.setAttribute('aria-describedby', base.join(' '));
  }

  function updateCounter(p) {
    const count = countChars(p.note.value);
    p.counter.textContent = `${count} / ${NOTE_MAX}`;
    p.counter.classList.toggle('over', count > NOTE_MAX);
  }

  function clearMessages(p) {
    setFieldError(p.select, p.statusError, '');
    setFieldError(p.note, p.noteError, '');
    setText(p.saveError, '');
    p.saved.textContent = '';
  }

  function paintBadge(p, status) {
    p.badge.dataset.status = status;
    p.badge.textContent = statusLabel(status);
  }

  // The History section: one item per recorded change, newest first (the
  // server's order), dates in the admin's own time zone.
  function renderHistory(entries) {
    historyList.replaceChildren(
      ...entries.map((entry) => {
        const item = doc.createElement('li');
        const title = doc.createElement('strong');
        title.className = 'history-title';
        title.textContent = entry.idea_title;
        const change = doc.createElement('span');
        change.className = 'history-change';
        for (const line of describeChange(entry)) {
          const part = doc.createElement('span');
          part.className = 'history-line';
          part.textContent = line;
          change.append(part);
        }
        const time = doc.createElement('time');
        time.className = 'posted';
        time.dateTime = entry.created_at;
        time.textContent = historyDateLabel(entry.created_at);
        item.append(title, change, time);
        return item;
      }),
    );
    historyEmpty.hidden = entries.length > 0;
  }

  async function refreshHistory() {
    try {
      const response = await fetchImpl('/api/admin/history');
      if (response.status !== 200) throw new Error('history');
      const entries = await response.json();
      if (!Array.isArray(entries)) throw new Error('history');
      renderHistory(entries);
      setText(historyError, '');
    } catch {
      setText(historyError, HISTORY_FAILED_MESSAGE);
    }
  }

  async function save(form) {
    const p = parts(form);
    if (p.button.disabled) return;
    clearMessages(p);

    const status = p.select.value;
    const note = p.note.value;
    // Refuse what the counter shows as over the limit, even when the server
    // would trim the extra whitespace away.
    const { errors } = validateStatus({ status, note });
    if (!errors.note && countChars(note) > NOTE_MAX) errors.note = tooLongMessage('note', NOTE_MAX);
    if (errors.status || errors.note) {
      setFieldError(p.select, p.statusError, errors.status ?? '');
      setFieldError(p.note, p.noteError, errors.note ?? '');
      (errors.status ? p.select : p.note).focus();
      return;
    }

    p.button.disabled = true;
    p.button.textContent = SAVING_LABEL;
    try {
      let response;
      try {
        response = await fetchImpl(`/api/admin/ideas/${encodeURIComponent(p.id)}/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status, note }),
        });
      } catch {
        setText(p.saveError, SAVE_FAILED_MESSAGE);
        return;
      }
      let body = null;
      try {
        body = await response.json();
      } catch {
        // Not JSON: handled by the status below.
      }
      if (response.status === 200 && body && typeof body.status === 'string') {
        paintBadge(p, body.status);
        // Show the saved (trimmed) note unless the admin has typed on since.
        if (p.note.value === note && typeof body.note === 'string') {
          p.note.value = body.note;
          updateCounter(p);
        }
        p.saved.textContent = SAVED_MESSAGE;
        await refreshHistory();
      } else if (response.status === 400 && body?.errors && (body.errors.status || body.errors.note)) {
        setFieldError(p.select, p.statusError, body.errors.status ?? '');
        setFieldError(p.note, p.noteError, body.errors.note ?? '');
        (body.errors.status ? p.select : p.note).focus();
      } else if (response.status === 401 || response.status === 403) {
        setText(p.saveError, SESSION_ENDED_MESSAGE);
      } else {
        setText(p.saveError, SAVE_FAILED_MESSAGE);
      }
    } finally {
      p.button.disabled = false;
      p.button.textContent = 'Save';
    }
  }

  list.addEventListener('submit', (event) => {
    event.preventDefault();
    save(event.target);
  });
  list.addEventListener('input', (event) => {
    const form = event.target.closest?.('form');
    if (!form) return;
    const p = parts(form);
    p.saved.textContent = '';
    if (event.target === p.note) {
      updateCounter(p);
      if (!p.noteError.hidden) setFieldError(p.note, p.noteError, '');
    } else if (event.target === p.select && !p.statusError.hidden) {
      setFieldError(p.select, p.statusError, '');
    }
  });

  // The server wrote its dates in UTC; show them in this browser's time zone.
  for (const time of historyList.querySelectorAll('time[datetime]')) {
    const label = historyDateLabel(time.getAttribute('datetime'));
    if (label) time.textContent = label;
  }

  return { refreshHistory };
}

if (typeof document !== 'undefined' && document.getElementById('admin-ideas')) {
  initAdminPage(document, (...args) => fetch(...args));
}

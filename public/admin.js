// Browser ES module for the Admin page (src/admin.js renders the markup).
// User text only ever goes in through textContent or .value, never as HTML.
import { NOTE_MAX, statusLabel, validateStatus } from './status.js';
import { countChars, tooLongMessage } from './validate.js';
import { describeChange, historyDateLabel } from './admin-history.js';

export const SAVING_LABEL = 'Saving\u2026';
export const SAVED_MESSAGE = 'Saved.';
export const SAVED_EARLIER_MESSAGE = 'Saved what you sent. Your newer changes are not saved yet.';
export const SESSION_ENDED_MESSAGE = 'Your admin session ended. Sign in again, then save.';
export const SAVE_FAILED_MESSAGE = "Couldn't save. Please try again.";
export const MERGING_LABEL = 'Merging\u2026';
export const MERGED_MESSAGE = 'Merged.';
export const MERGE_FAILED_MESSAGE = "Couldn't merge. Please try again.";
export const MERGE_CHOOSE_MESSAGE = 'Choose the idea to keep.';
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
        item.append(title, change);
        if (entry.changed_by_email) {
          const by = doc.createElement('span');
          by.className = 'history-by';
          by.textContent = `Changed by ${entry.changed_by_email}`;
          item.append(by);
        }
        item.append(time);
        return item;
      }),
    );
    historyEmpty.hidden = entries.length > 0;
  }

  // Refreshes can overlap (saves on two ideas). Each is numbered when sent,
  // and only an answer newer than the snapshot on screen is shown, so a late
  // older answer never replaces a newer one. The error shows while the newest
  // failed refresh is newer than the snapshot on screen.
  let historySent = 0;
  let historyShown = 0;
  let historyFailed = 0;
  const showHistoryError = () => setText(historyError, historyFailed > historyShown ? HISTORY_FAILED_MESSAGE : '');

  async function refreshHistory() {
    const seq = ++historySent;
    try {
      const response = await fetchImpl('/api/admin/history');
      if (response.status !== 200) throw new Error('history');
      const entries = await response.json();
      if (!Array.isArray(entries)) throw new Error('history');
      if (seq > historyShown) {
        renderHistory(entries);
        historyShown = seq;
      }
    } catch {
      historyFailed = Math.max(historyFailed, seq);
    }
    showHistoryError();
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
    let saved = false;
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
        // Only confirm without a caveat when the fields still hold exactly
        // what was sent; edits made while the save was out are kept as typed
        // and called out as not saved yet.
        const unchanged = p.select.value === status && p.note.value === note;
        if (unchanged && typeof body.note === 'string') {
          p.note.value = body.note;
          updateCounter(p);
        }
        p.saved.textContent = unchanged ? SAVED_MESSAGE : SAVED_EARLIER_MESSAGE;
        saved = true;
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
    // The save is done; the history reload runs with the button back to Save.
    if (saved) await refreshHistory();
  }

  // Merge part of each idea: choose, confirm inline, send. Titles come from
  // the page's own text nodes and go back in through textContent only.
  const mergeParts = (box) => {
    const id = box.dataset.id;
    const get = (name) => doc.getElementById(`${name}-${id}`);
    return {
      id,
      item: box.closest('li'),
      select: get('merge-into'),
      error: get('merge-error'),
      open: get('merge-open'),
      confirm: get('merge-confirm'),
      text: get('merge-confirm-text'),
      go: box.querySelector('.merge-go'),
      cancel: box.querySelector('.merge-cancel'),
      fail: get('merge-fail'),
    };
  };
  const titleOf = (item) => item.querySelector('h3').textContent;
  const itemById = (id) => [...list.children].find((li) => li.dataset.id === String(id));

  function hideConfirm(m) {
    m.confirm.hidden = true;
    delete m.confirm.dataset.into;
  }

  function clearMergeMessages(m) {
    setFieldError(m.select, m.error, '');
    setText(m.fail, '');
  }

  function openConfirm(m) {
    clearMergeMessages(m);
    const into = m.select.value;
    const kept = into ? itemById(into) : null;
    if (!kept) {
      hideConfirm(m);
      setFieldError(m.select, m.error, MERGE_CHOOSE_MESSAGE);
      m.select.focus();
      return;
    }
    const dup = titleOf(m.item);
    const keptTitle = titleOf(kept);
    m.text.textContent = `Merge \u201C${dup}\u201D into \u201C${keptTitle}\u201D? Its votes move to \u201C${keptTitle}\u201D (each person counted once) and it disappears from the Ideas page. This cannot be undone.`;
    m.confirm.dataset.into = into;
    m.confirm.hidden = false;
    m.confirm.focus();
  }

  // While an idea's merge is out, its choice, Merge…, Merge and Cancel are all
  // locked, so the confirmation on screen always names the target that was sent.
  const isPending = (m) => m.confirm.dataset.pending === 'true';
  function lockChoice(m, locked) {
    const none = m.select.options.length <= 1;
    m.select.disabled = locked || none;
    m.open.disabled = locked || none;
    m.go.disabled = locked;
    m.cancel.disabled = locked;
  }

  // A merged idea leaves the list and every merge choice; a choice that
  // pointed at it is dropped, along with any confirmation that named it.
  function removeMerged(dupId) {
    itemById(dupId)?.remove();
    for (const li of list.children) {
      const m = mergeParts(li.querySelector('.admin-merge'));
      for (const option of [...m.select.options]) if (option.value === String(dupId)) option.remove();
      // An idea with its own merge out keeps its locked controls and its
      // confirmation; they are settled when that request answers.
      if (isPending(m)) continue;
      if (m.select.value === '' && !m.confirm.hidden) hideConfirm(m);
      lockChoice(m, false);
    }
    doc.getElementById('admin-ideas-empty').hidden = list.children.length > 0;
  }

  async function confirmMerge(m) {
    if (isPending(m) || m.go.disabled) return;
    const into = Number(m.confirm.dataset.into);
    if (!into) return;
    setText(m.fail, '');
    m.confirm.dataset.pending = 'true';
    lockChoice(m, true);
    m.go.textContent = MERGING_LABEL;
    let merged = false;
    try {
      let response;
      try {
        response = await fetchImpl(`/api/admin/ideas/${encodeURIComponent(m.id)}/merge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ into }),
        });
      } catch {
        setText(m.fail, MERGE_FAILED_MESSAGE);
        return;
      }
      let body = null;
      try {
        body = await response.json();
      } catch {
        // Not JSON: handled by the status below.
      }
      if (response.status === 200) {
        merged = true;
        removeMerged(m.id);
        doc.getElementById('admin-merged').textContent = MERGED_MESSAGE;
        doc.getElementById('admin-ideas-heading').focus();
      } else if ([400, 404, 409].includes(response.status) && typeof body?.error === 'string' && body.error) {
        setText(m.fail, body.error);
      } else if (response.status === 401 || response.status === 403) {
        setText(m.fail, SESSION_ENDED_MESSAGE);
      } else {
        setText(m.fail, MERGE_FAILED_MESSAGE);
      }
    } finally {
      delete m.confirm.dataset.pending;
      lockChoice(m, false);
      m.go.textContent = 'Merge';
      // The kept idea may have been merged away while this request was out.
      if (!merged && !itemById(into)) hideConfirm(m);
    }
    if (merged) await refreshHistory();
  }

  list.addEventListener('click', (event) => {
    const button = event.target.closest?.('button');
    const box = button?.closest('.admin-merge');
    if (!box) return;
    const m = mergeParts(box);
    if (isPending(m)) return;
    if (button === m.open) {
      doc.getElementById('admin-merged').textContent = '';
      openConfirm(m);
    } else if (button === m.cancel) {
      hideConfirm(m);
      m.open.focus();
    } else if (button === m.go) {
      confirmMerge(m);
    }
  });

  list.addEventListener('submit', (event) => {
    event.preventDefault();
    save(event.target);
  });
  const onEdit = (event) => {
    if (event.target.closest?.('.admin-merge')) {
      // Changing the choice withdraws a confirmation and clears old messages.
      const m = mergeParts(event.target.closest('.admin-merge'));
      if (event.target === m.select && !isPending(m)) {
        hideConfirm(m);
        clearMergeMessages(m);
      }
      return;
    }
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
  };
  // A select fires change (and input in current browsers); listen to both.
  // A textarea's change only fires on blur, after its input events.
  list.addEventListener('input', onEdit);
  list.addEventListener('change', (event) => {
    if (event.target.tagName === 'SELECT') onEdit(event);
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

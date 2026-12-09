import { TITLE_MAX, DESCRIPTION_MAX, countChars, tooLongMessage, validateIdea } from './validate.js';
import { validateAccount } from './account-validate.js';
import { postedLabel, countLabel, votesLabel } from './format.js';

const FIELDS = [
  { name: 'title', max: TITLE_MAX },
  { name: 'description', max: DESCRIPTION_MAX },
];
const GENERIC_ERROR = "Couldn't post your idea. Please try again.";
const LOAD_ERROR = "Couldn't load ideas. Refresh to try again.";
const EMPTY_MESSAGE = 'No ideas yet. Be the first to post one.';
const SIGN_IN_TO_VOTE = 'Sign in to vote.';
const VOTE_ERROR = "Couldn't save your vote. Please try again.";

// The list section keeps its load state in data-state on #ideas-list
// ("loading" until the first response, then "ready" or "failed"), so the form
// and the list logic, which only share the page, always agree on what to show.
function ideaSection(doc) {
  return {
    list: doc.getElementById('ideas-list'),
    count: doc.getElementById('ideas-count'),
    loading: doc.getElementById('ideas-loading'),
    error: doc.getElementById('ideas-error'),
    empty: doc.getElementById('ideas-empty'),
  };
}

// Vote state lives here, once per page, keyed by idea id: { votes, voted,
// pending, touched, error }. Cards only show it. Every update looks the card
// up by id at the moment it applies, so an answer never reaches a card that
// was removed or replaced. `pending` is { generation, before } for a request
// that is out: the sign-in generation it was sent under and the count and
// state from before the click.
const voteStates = new WeakMap();
const votingStarted = new WeakSet();

function statesFor(doc) {
  if (!voteStates.has(doc)) voteStates.set(doc, new Map());
  return voteStates.get(doc);
}

function cardFor(doc, id) {
  return [...ideaSection(doc).list.children].find((li) => li.dataset.id === id) ?? null;
}

function paintVote(card, state) {
  const votes = card.querySelector('.votes');
  const button = card.querySelector('.vote-button');
  const alert = card.querySelector('.vote-error');
  votes.textContent = votesLabel(state.votes);
  const voted = state.voted === true;
  button.setAttribute('aria-pressed', String(voted));
  button.textContent = voted ? 'Voted' : 'Vote';
  // The name starts with the visible text and says which idea it is for.
  button.setAttribute('aria-label', `${button.textContent} for ${card.querySelector('h3')?.textContent ?? 'this idea'}`);
  button.disabled = Boolean(state.pending);
  alert.textContent = state.error ? VOTE_ERROR : '';
  alert.hidden = !state.error;
}

// Takes an idea's vote fields from the server for a card about to be shown.
// A vote that is out or has already been answered on this page stands over
// the fields of a list response, which may be older than it.
function adoptVotes(doc, idea) {
  const fresh = { votes: idea.votes, voted: idea.voted === true, pending: null, touched: false, error: false };
  if (idea.id == null) return fresh;
  const states = statesFor(doc);
  const key = String(idea.id);
  const known = states.get(key);
  if (!known) {
    states.set(key, fresh);
    return fresh;
  }
  if (!known.pending && !known.touched) {
    known.votes = fresh.votes;
    known.voted = fresh.voted;
  }
  return known;
}

function renderIdea(doc, idea) {
  const item = doc.createElement('li');
  const title = doc.createElement('h3');
  const description = doc.createElement('p');
  title.textContent = idea.title;
  description.textContent = idea.description;
  item.append(title, description);
  if (idea.id != null) item.dataset.id = String(idea.id);
  if (typeof idea.created_at === 'string') item.dataset.createdAt = idea.created_at;
  const label = postedLabel(idea.created_at);
  if (label) {
    const time = doc.createElement('time');
    time.className = 'posted';
    time.dateTime = idea.created_at;
    time.textContent = label;
    item.append(time);
  }
  const row = doc.createElement('div');
  const votes = doc.createElement('span');
  const button = doc.createElement('button');
  const alert = doc.createElement('p');
  row.className = 'vote-row';
  votes.className = 'votes';
  button.type = 'button';
  button.className = 'vote-button secondary';
  alert.className = 'error vote-error';
  alert.setAttribute('role', 'alert');
  alert.hidden = true;
  row.append(votes, button);
  item.append(row, alert);
  paintVote(item, adoptVotes(doc, idea));
  return item;
}

async function sendVote(doc, fetchImpl, id) {
  const states = statesFor(doc);
  const state = states.get(id);
  if (!state || state.pending) return;
  state.error = false;
  if (!isSignedIn(doc)) {
    paintVote(cardFor(doc, id), state);
    openSignInForm(doc, SIGN_IN_TO_VOTE);
    return;
  }
  const mine = { generation: signInGeneration(doc), before: { votes: state.votes, voted: state.voted } };
  state.pending = mine;
  const paint = () => {
    const card = cardFor(doc, id);
    if (card) paintVote(card, state);
  };
  paint();
  let outcome = 'failed';
  let body = null;
  try {
    const response = await fetchImpl(`/api/ideas/${encodeURIComponent(id)}/vote`, {
      method: mine.before.voted === true ? 'DELETE' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (response.status === 401) {
      outcome = 'signed-out';
    } else if (response.status === 200) {
      body = await response.json();
      if (body && typeof body === 'object' && typeof body.voted === 'boolean') outcome = 'saved';
    }
  } catch {
    outcome = 'failed';
  }
  state.pending = null;
  if (outcome === 'saved') {
    state.votes = body.votes;
    state.voted = body.voted;
    state.touched = true;
  } else {
    state.votes = mine.before.votes;
    state.voted = mine.before.voted;
    state.error = outcome === 'failed';
  }
  paint();
  if (outcome === 'signed-out') sessionEnded(doc, mine.generation, SIGN_IN_TO_VOTE);
}

// One click listener on the list serves every card, loaded or just posted.
function startVoting(doc, fetchImpl) {
  if (votingStarted.has(doc)) return;
  votingStarted.add(doc);
  const { list } = ideaSection(doc);
  list.addEventListener('click', (event) => {
    const button = event.target?.closest?.('button.vote-button');
    const card = button?.closest('li');
    if (!card || !list.contains(card) || card.dataset.id === undefined) return;
    sendVote(doc, fetchImpl, card.dataset.id);
  });
}

// Newest first, ties by higher id first: the same order GET /api/ideas uses.
function sortKey(item) {
  const time = Date.parse(item.dataset.createdAt ?? '');
  const id = Number(item.dataset.id);
  return { time, id: Number.isFinite(id) ? id : -Infinity };
}

function isNewer(a, b) {
  if (a.time !== b.time) return a.time > b.time;
  return a.id > b.id;
}

// Places an item before the first item it is newer than, so the list stays
// newest first whichever order posts and the list response arrive in. An
// item without a readable date goes to the top, as a fresh post would.
function insertInOrder(list, item) {
  const key = sortKey(item);
  if (Number.isNaN(key.time)) return list.prepend(item);
  const next = [...list.children].find((other) => {
    const otherKey = sortKey(other);
    return !Number.isNaN(otherKey.time) && isNewer(key, otherKey);
  });
  list.insertBefore(item, next ?? null);
}

function refreshIdeaSection(doc) {
  const { list, count, loading, error, empty } = ideaSection(doc);
  const state = list.dataset.state ?? 'loading';
  const total = list.children.length;
  loading.hidden = state !== 'loading';
  error.hidden = state !== 'failed';
  count.hidden = state !== 'ready';
  count.textContent = state === 'ready' ? countLabel(total) : '';
  empty.hidden = !(state === 'ready' && total === 0);
  empty.textContent = empty.hidden ? '' : EMPTY_MESSAGE;
  if (state === 'failed') error.textContent = LOAD_ERROR;
}

export function initIdeaList(doc, fetchImpl) {
  const { list } = ideaSection(doc);
  startVoting(doc, fetchImpl);
  const finish = (state) => {
    list.dataset.state = state;
    refreshIdeaSection(doc);
  };
  list.dataset.state = 'loading';
  refreshIdeaSection(doc);
  return (async () => {
    let ideas;
    try {
      const response = await fetchImpl('/api/ideas');
      if (response.status !== 200) throw new Error('bad status');
      ideas = await response.json();
      if (!Array.isArray(ideas) || ideas.some((i) => !i || typeof i !== 'object')) throw new Error('bad body');
    } catch {
      return finish('failed');
    }
    // The server's order stands. Ideas posted while loading are already on
    // the page: one the response includes is shown once, where the server
    // put it, and one it misses is placed by its date among the rest.
    // A card already on the page keeps its element, moved to the server's
    // position, so a vote in flight on it still finds it.
    const posted = [...list.children];
    const kept = new Set();
    const shown = ideas.map((idea) => {
      const existing = idea.id == null ? null : posted.find((li) => li.dataset.id === String(idea.id) && !kept.has(li));
      if (!existing) return renderIdea(doc, idea);
      kept.add(existing);
      paintVote(existing, adoptVotes(doc, idea));
      return existing;
    });
    list.replaceChildren(...shown);
    for (const item of posted) {
      if (!kept.has(item)) insertInOrder(list, item);
    }
    finish('ready');
  })();
}

export function initIdeaForm(doc, fetchImpl) {
  startVoting(doc, fetchImpl);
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
    if (idea.id != null && [...list.children].some((li) => li.dataset.id === String(idea.id))) return;
    insertInOrder(list, renderIdea(doc, idea));
    refreshIdeaSection(doc);
  }

  // The page refuses whatever its counter shows as over the limit, even when
  // the server would trim the extra whitespace away, so what the visitor sees
  // and what can be sent always agree.
  function validate(values) {
    const { errors } = validateIdea(values);
    for (const part of parts) {
      if (!errors[part.name] && countChars(values[part.name]) > part.max) {
        errors[part.name] = tooLongMessage(part.name, part.max);
      }
    }
    return errors;
  }

  for (const part of parts) {
    updateCounter(part);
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
    const errors = validate(values);
    showErrors(errors);
    if (Object.keys(errors).length > 0) return;

    // Fields the visitor changed while the request was pending hold a new
    // draft: the response must neither clear them nor mark them invalid.
    const unchanged = () => parts.filter((p) => p.input.value === values[p.name]);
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
        for (const part of unchanged()) {
          part.input.value = '';
          updateCounter(part);
          setError(part, undefined);
        }
        addIdea(idea);
      } else if (response.status === 400) {
        const body = await response.json().catch(() => ({}));
        const serverErrors = body && typeof body.errors === 'object' && body.errors ? body.errors : {};
        const current = unchanged();
        const relevant = Object.fromEntries(current
          .filter((p) => typeof serverErrors[p.name] === 'string' && serverErrors[p.name])
          .map((p) => [p.name, serverErrors[p.name]]));
        // A rejected post is never silent: when no returned message still
        // applies to a field as it stands now, say so near the button.
        if (Object.keys(relevant).length > 0) {
          for (const part of current) setError(part, relevant[part.name]);
          const first = current.find((p) => relevant[p.name]);
          if (first) first.input.focus();
        } else {
          setStatus(GENERIC_ERROR);
        }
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

const ACCOUNT_GENERIC_ERROR = "Couldn't reach the server. Please try again.";
const SIGN_OUT_ERROR = "Couldn't sign you out. Please try again.";
const ACCOUNT_MODES = {
  signin: { title: 'Sign in', endpoint: '/api/signin', autocomplete: 'current-password' },
  signup: { title: 'Create account', endpoint: '/api/signup', autocomplete: 'new-password' },
};
const accountBars = new WeakMap();

// Opens the sign-in form on a page whose account bar is set up, optionally
// with a message above the fields (the voting feature uses this).
export function openSignInForm(doc, message) {
  accountBars.get(doc)?.openSignIn(message);
}

// The server answered 401 to a request sent under sign-in generation
// `generation`: the session is gone. If the bar has not changed since, it
// signs out; then the sign-in form opens with the message. A newer sign-in
// (a different generation) is left alone.
export function sessionEnded(doc, generation, message) {
  accountBars.get(doc)?.sessionEnded(generation, message);
}

// The bar under the heading: signed-out buttons, an inline sign-in / sign-up
// form, and the signed-in email with Sign out. It never reads or changes the
// idea form. Returns { ready, openSignIn, openCreateAccount, cancel }.
export function isSignedIn(doc) {
  return accountBars.get(doc)?.isSignedIn() ?? false;
}

// Subscribes to sign-in changes on a page whose account bar is set up.
// Returns an unsubscribe function (a no-op without a bar).
export function onUserChange(doc, listener) {
  return accountBars.get(doc)?.onUserChange(listener) ?? (() => {});
}

// The bar's sign-in generation: it goes up each time the signed-in state is
// set. A vote request remembers the one it was sent under. 0 without a bar.
export function signInGeneration(doc) {
  return accountBars.get(doc)?.generation() ?? 0;
}

export function initAccountBar(doc, fetchImpl) {
  const el = (id) => doc.getElementById(id);
  const signedOut = el('account-signed-out');
  const signedIn = el('account-signed-in');
  const emailText = el('account-email');
  const barStatus = el('account-bar-status');
  const form = el('account-form');
  const formTitle = el('account-form-title');
  const message = el('account-message');
  const hint = el('account-hint');
  const submitButton = el('account-submit');
  const formStatus = el('account-form-status');
  const signInButton = el('sign-in-button');
  const createButton = el('create-account-button');
  const signOutButton = el('sign-out-button');
  const fields = ['email', 'password'].map((name) => ({
    name,
    input: el(name === 'email' ? 'account-email-input' : 'account-password'),
    error: el(`account-${name}-error`),
  }));
  const [emailField, passwordField] = fields;
  let mode = 'signin';
  let opener = null;
  // Bumped whenever the form opens or closes, so a request answered after the
  // visitor switched mode or canceled leaves the newer form alone.
  let formGeneration = 0;
  // Bumped whenever the bar's signed-in state is set, so a slow /api/me answer
  // never undoes a sign-in, sign-up or sign-out that finished first.
  let userGeneration = 0;
  let pending = false;
  let currentEmail = null;
  let applied = false;
  const listeners = new Set();

  function show(node, text) {
    node.textContent = text ?? '';
    node.hidden = !text;
  }

  function setFieldError(field, text) {
    show(field.error, text);
    if (text) {
      field.input.setAttribute('aria-invalid', 'true');
      field.input.setAttribute('aria-describedby', field.error.id);
    } else {
      field.input.removeAttribute('aria-invalid');
      field.input.removeAttribute('aria-describedby');
    }
  }

  function clearErrors() {
    for (const field of fields) setFieldError(field, undefined);
    show(formStatus, '');
  }

  function setUser(email) {
    const known = typeof email === 'string' && email !== '';
    userGeneration += 1;
    const next = known ? email : null;
    const changed = !applied || next !== currentEmail;
    applied = true;
    currentEmail = next;
    emailText.textContent = known ? email : '';
    signedIn.hidden = !known;
    signedOut.hidden = known;
    if (known) closeForm();
    show(barStatus, '');
    if (!changed) return;
    for (const listener of [...listeners]) {
      try {
        listener(known, userGeneration);
      } catch {
        // A broken listener never breaks the bar.
      }
    }
  }

  function resetSubmit() {
    submitButton.disabled = pending;
    if (!pending) submitButton.textContent = ACCOUNT_MODES[mode].title;
  }

  function closeForm() {
    formGeneration += 1;
    form.hidden = true;
    clearErrors();
    show(message, '');
    emailField.input.value = '';
    passwordField.input.value = '';
  }

  function open(nextMode, text, trigger) {
    if (!signedIn.hidden) return;
    const config = ACCOUNT_MODES[nextMode];
    formGeneration += 1;
    mode = nextMode;
    opener = trigger;
    formTitle.textContent = config.title;
    // A request from the previous form may still be pending: the button stays
    // disabled until it settles, but already names this form's action.
    submitButton.textContent = config.title;
    submitButton.disabled = pending;
    passwordField.input.setAttribute('autocomplete', config.autocomplete);
    hint.hidden = nextMode !== 'signin';
    show(message, text);
    clearErrors();
    show(barStatus, '');
    form.hidden = false;
    emailField.input.focus();
  }

  function cancel() {
    const hadFocus = form.contains(doc.activeElement);
    closeForm();
    if (hadFocus) (opener && !opener.hidden ? opener : signInButton).focus();
  }

  signInButton.addEventListener('click', () => open('signin', '', signInButton));
  createButton.addEventListener('click', () => open('signup', '', createButton));
  el('account-cancel').addEventListener('click', cancel);
  for (const field of fields) {
    field.input.addEventListener('input', () => setFieldError(field, undefined));
  }

  // The typed email stays after any failure; the password is cleared once the
  // server has refused it.
  function fail(errors, text) {
    passwordField.input.value = '';
    for (const field of fields) setFieldError(field, errors[field.name]);
    show(formStatus, text);
    const first = fields.find((f) => errors[f.name]);
    (first ?? passwordField).input.focus();
  }

  async function readBody(response) {
    const body = await response.json().catch(() => null);
    return body && typeof body === 'object' ? body : {};
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (pending) return;
    clearErrors();
    const typed = { email: emailField.input.value, password: passwordField.input.value };
    const { errors } = validateAccount(typed);
    if (Object.keys(errors).length > 0) {
      for (const field of fields) setFieldError(field, errors[field.name]);
      fields.find((f) => errors[f.name]).input.focus();
      return;
    }
    const generation = formGeneration;
    pending = true;
    submitButton.disabled = true;
    submitButton.textContent = mode === 'signin' ? 'Signing in…' : 'Creating account…';
    try {
      const response = await fetchImpl(ACCOUNT_MODES[mode].endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(typed),
      });
      const body = await readBody(response);
      if (response.status === 200 || response.status === 201) {
        if (typeof body.email !== 'string' || body.email === '') throw new Error('bad body');
        // The server has started a session whatever the form shows now, so the
        // bar always follows it; focus moves only if the visitor stayed put.
        const current = generation === formGeneration;
        pending = false;
        closeForm();
        setUser(body.email);
        if (current) signOutButton.focus();
        return;
      }
      if (generation !== formGeneration) return;
      const serverErrors = {};
      if (body.errors && typeof body.errors === 'object') {
        for (const field of fields) {
          if (typeof body.errors[field.name] === 'string' && body.errors[field.name]) {
            serverErrors[field.name] = body.errors[field.name];
          }
        }
      }
      const text = typeof body.error === 'string' && body.error ? body.error : undefined;
      if (response.status === 400 && Object.keys(serverErrors).length > 0) fail(serverErrors);
      else if (response.status === 409 && serverErrors.email) fail(serverErrors);
      else if ([401, 429].includes(response.status) && text) fail({}, text);
      else fail(serverErrors, text ?? ACCOUNT_GENERIC_ERROR);
    } catch {
      if (generation === formGeneration) fail({}, ACCOUNT_GENERIC_ERROR);
    } finally {
      pending = false;
      resetSubmit();
    }
  });

  signOutButton.addEventListener('click', async () => {
    if (signOutButton.disabled) return;
    signOutButton.disabled = true;
    show(barStatus, '');
    try {
      const response = await fetchImpl('/api/signout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (response.status !== 204 && response.status !== 200) throw new Error('bad status');
      setUser(null);
      signInButton.focus();
    } catch {
      show(barStatus, SIGN_OUT_ERROR);
    } finally {
      signOutButton.disabled = false;
    }
  });

  const controller = {
    openSignIn: (text) => open('signin', text, signInButton),
    openCreateAccount: (text) => open('signup', text, createButton),
    cancel,
    sessionEnded(generation, text) {
      if (generation === userGeneration && currentEmail !== null) setUser(null);
      open('signin', text, signInButton);
    },
    isSignedIn: () => currentEmail !== null,
    generation: () => userGeneration,
    onUserChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ready: null,
  };
  accountBars.set(doc, controller);
  controller.ready = (async () => {
    const generation = userGeneration;
    let email = null;
    try {
      const response = await fetchImpl('/api/me');
      if (response.status === 200) {
        const body = await response.json();
        if (body && typeof body.email === 'string') email = body.email;
      }
    } catch {
      // Treated as signed out: the buttons still work.
    }
    if (generation === userGeneration) setUser(email);
  })();
  return controller;
}

if (typeof document !== 'undefined' && document.getElementById('idea-form')) {
  const fetchImpl = (...args) => fetch(...args);
  initIdeaForm(document, fetchImpl);
  initIdeaList(document, fetchImpl);
  if (document.getElementById('account-bar')) initAccountBar(document, fetchImpl);
}

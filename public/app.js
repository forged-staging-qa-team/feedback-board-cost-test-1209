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
const VOTE_ERROR = "Couldn't save your vote. Please try again.";
const SIGN_IN_TO_VOTE = 'Sign in to vote.';
// Fired on the document by the account bar whenever someone signs in, signs
// up or signs out (not for the first /api/me answer).
const ACCOUNT_CHANGE = 'accountchange';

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
  item.append(renderVoteRow(doc, idea));
  return item;
}

// A missing or invalid total shows as 0 votes.
function voteCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function renderVoteRow(doc, idea) {
  const row = doc.createElement('div');
  const total = doc.createElement('span');
  const button = doc.createElement('button');
  row.className = 'vote-row';
  total.className = 'votes';
  button.type = 'button';
  button.className = 'vote';
  // The name stays the same whether or not the vote is on; aria-pressed says which.
  button.setAttribute('aria-label', `Vote for ${idea.title}`);
  const alert = doc.createElement('p');
  alert.className = 'error vote-error';
  alert.setAttribute('role', 'alert');
  alert.hidden = true;
  row.append(total, button, alert);
  setVoteState(row, voteCount(idea.votes), idea.voted === true);
  return row;
}

// Updates the total and the pressed look of one card in place.
function setVoteState(scope, votes, voted) {
  scope.querySelector('.votes').textContent = votesLabel(votes);
  setPressed(scope.querySelector('button.vote'), voted);
}

function setPressed(button, voted) {
  button.setAttribute('aria-pressed', voted ? 'true' : 'false');
  button.textContent = voted ? 'Voted' : 'Vote';
}

const votingByDoc = new WeakMap();

// One voting controller per page, shared by the list and the idea form (which
// both render cards). It listens for clicks on the list and for the account
// bar's sign-in changes, and holds no copy of the sign-in state: it asks the
// account bar each time.
function votingFor(doc, fetchImpl) {
  let voting = votingByDoc.get(doc);
  if (!voting) {
    voting = createVoting(doc, fetchImpl);
    votingByDoc.set(doc, voting);
  }
  return voting;
}

function createVoting(doc, fetchImpl) {
  const { list } = ideaSection(doc);
  const signedIn = () => accountBars.get(doc)?.isSignedIn() === true;
  // Counts sign-in changes: a vote or refresh that started before a change
  // is out of date once it arrives.
  let epoch = 0;
  // Orders card updates: a refresh never overwrites a card a vote answered
  // after the refresh was sent, and only the newest refresh is applied.
  let clock = 0;
  let refreshGeneration = 0;
  const stamps = new WeakMap();
  // Whether the cards show the current account's votes. False from a sign-in
  // change until a refresh for that account succeeds: a vote sent in between
  // could add a vote the person already has (or remove one they do not).
  let loaded = true;
  // Cards a list answer could not be applied to because a vote on them was
  // out or had just failed: their state is unconfirmed until a vote answers
  // or a later list is applied, so the next click reloads first.
  const skipped = new Set();
  const isKnown = () => loaded && skipped.size === 0;
  let refreshing = false;
  // Cards whose last vote failed: their stamp is newer than any list sent
  // before the failure, so such a list leaves the card as it was.
  const failed = new WeakSet();
  // Cards with a vote request out.
  const busy = new WeakSet();
  // Cards whose vote answered 401: the refresh that follows the sign-out
  // leaves their total as it was, for the epoch stored here.
  const keepCount = new WeakMap();

  const buttonOf = (item) => item.querySelector('button.vote');
  // A signed-in page waiting for its votes keeps every button off.
  const locked = () => refreshing && signedIn();
  function syncButton(item) {
    const button = buttonOf(item);
    if (button) button.disabled = busy.has(item) || locked();
  }
  function syncButtons() {
    for (const item of list.children) syncButton(item);
  }

  // `flags` false applies only the total: the answer's voted flag may belong
  // to another account.
  function applyIdea(item, idea, flags = true) {
    const button = buttonOf(item);
    const pressed = flags ? idea.voted === true : button.getAttribute('aria-pressed') === 'true';
    if (keepCount.get(item) === epoch) setPressed(button, pressed);
    else setVoteState(item, voteCount(idea.votes), pressed);
  }

  // Whether a list answer sent at `started` must leave this card alone: a
  // vote on it is out (if it fails, the card must show what it showed before
  // the request), or a vote on it answered after the list was sent.
  function holdsNewer(item, started) {
    const newer = (stamps.get(item) ?? 0) > started;
    if (busy.has(item) || (newer && failed.has(item))) {
      skipped.add(item);
      return true;
    }
    return newer;
  }

  // Reloads every card's total and pressed state in place. Resolves true when
  // the answer was applied and still belongs to the current account.
  async function refresh() {
    const generation = ++refreshGeneration;
    const started = ++clock;
    loaded = false;
    skipped.clear();
    refreshing = true;
    syncButtons();
    let ideas = null;
    try {
      const response = await fetchImpl('/api/ideas');
      if (response.status !== 200) throw new Error('bad status');
      ideas = await response.json();
      if (!Array.isArray(ideas)) throw new Error('bad body');
    } catch {
      ideas = null;
    }
    if (generation !== refreshGeneration) return false;
    refreshing = false;
    if (ideas) {
      const byId = new Map(ideas.filter((i) => i && typeof i === 'object' && i.id != null).map((i) => [String(i.id), i]));
      for (const item of list.children) {
        const idea = byId.get(item.dataset.id);
        if (!idea || holdsNewer(item, started)) continue;
        applyIdea(item, idea);
        stamps.set(item, started);
        failed.delete(item);
      }
      loaded = true;
    } else if (!signedIn()) {
      // Counts stay as they are, but a signed-out page never shows a vote as on.
      for (const item of list.children) setPressed(buttonOf(item), false);
    }
    syncButtons();
    return loaded;
  }

  doc.addEventListener(ACCOUNT_CHANGE, () => {
    epoch += 1;
    // Votes belong to the account that made them: once signed out, none show
    // as on, even before the refresh answers.
    if (!signedIn()) for (const item of list.children) setPressed(buttonOf(item), false);
    refresh();
  });

  function showError(item, text) {
    const alert = item.querySelector('.vote-error');
    alert.textContent = text;
    alert.hidden = !text;
  }

  async function vote(item, button) {
    const bar = accountBars.get(doc);
    if (!bar?.isSignedIn()) return openSignInForm(doc, SIGN_IN_TO_VOTE);
    if (!item.dataset.id) return;
    const sentIn = epoch;
    const voted = button.getAttribute('aria-pressed') === 'true';
    showError(item, '');
    if (!isKnown()) {
      // The last refresh for this account failed, or skipped a card whose vote
      // failed: load its votes first (every button is off meanwhile), and send
      // the vote only if the card still shows what was clicked.
      const reloaded = await refresh();
      if (sentIn !== epoch) return;
      if (!reloaded) return showError(item, VOTE_ERROR);
      if ((button.getAttribute('aria-pressed') === 'true') !== voted) return;
    }
    busy.add(item);
    syncButton(item);
    try {
      const response = await fetchImpl(`/api/ideas/${encodeURIComponent(item.dataset.id)}/vote`, {
        method: voted ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (sentIn !== epoch) return;
      if (response.status === 401) {
        bar.expireSession(SIGN_IN_TO_VOTE);
        keepCount.set(item, epoch);
        return;
      }
      if (response.status !== 200) throw new Error('bad status');
      const body = await response.json();
      // Reading the body takes time too: a sign-in change in between wins.
      if (sentIn !== epoch) return;
      if (!body || typeof body !== 'object' || !Number.isInteger(body.votes) || body.votes < 0 || typeof body.voted !== 'boolean') {
        throw new Error('bad body');
      }
      stamps.set(item, ++clock);
      failed.delete(item);
      skipped.delete(item);
      setVoteState(item, body.votes, body.voted);
    } catch {
      if (sentIn !== epoch) return;
      stamps.set(item, ++clock);
      failed.add(item);
      showError(item, VOTE_ERROR);
    } finally {
      busy.delete(item);
      syncButton(item);
    }
  }

  list.addEventListener('click', (event) => {
    const button = event.target.closest?.('button.vote');
    const item = button?.closest('li');
    if (!button || !item || !list.contains(item) || button.disabled) return;
    vote(item, button);
  });

  // Called for each card newly put on the page, so it follows the current
  // account state like the cards already there.
  function adopt(item) {
    if (epoch > 0 && !signedIn()) setPressed(buttonOf(item), false);
    syncButton(item);
  }

  // Marks the moment a list request is sent, for applySnapshot.
  const mark = () => ++clock;

  // Applies a list answer requested at `started` to a card already on the
  // page, unless a vote or refresh answered for that card after the request
  // went out: that answer is newer than the snapshot.
  // A card with a vote still out is left alone: if the vote fails, the card
  // must show what it showed before the request.
  // `flags` false (the list belongs to an earlier account) applies the total only.
  function applySnapshot(item, idea, started, flags = true) {
    if (holdsNewer(item, started)) return;
    applyIdea(item, idea, flags);
    stamps.set(item, started);
    failed.delete(item);
  }

  return { refresh, adopt, mark, applySnapshot, epoch: () => epoch };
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
  const voting = votingFor(doc, fetchImpl);
  const finish = (state) => {
    list.dataset.state = state;
    refreshIdeaSection(doc);
  };
  list.dataset.state = 'loading';
  refreshIdeaSection(doc);
  return (async () => {
    const sentIn = voting.epoch();
    const started = voting.mark();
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
    // A posted card the response includes keeps its element, so a vote out
    // on it still updates the card on screen. The snapshot's total and
    // pressed state apply to it (they were read after the post), unless a
    // vote on that card answered after this request was sent.
    const current = voting.epoch() === sentIn;
    const posted = [...list.children];
    const postedById = new Map(posted.filter((item) => item.dataset.id).map((item) => [item.dataset.id, item]));
    const kept = new Set();
    const fresh = [];
    list.replaceChildren(...ideas.map((idea) => {
      const existing = idea.id != null ? postedById.get(String(idea.id)) : undefined;
      if (existing && !kept.has(existing)) {
        kept.add(existing);
        voting.applySnapshot(existing, idea, started, current);
        return existing;
      }
      // A list from an earlier account shows no pressed votes: its flags are not this person's.
      const item = renderIdea(doc, current ? idea : { ...idea, voted: false });
      fresh.push(item);
      return item;
    }));
    for (const item of posted) {
      if (!kept.has(item)) insertInOrder(list, item);
    }
    for (const item of [...fresh, ...kept]) voting.adopt(item);
    finish('ready');
    // Someone signed in or out while the list was loading: its voted flags
    // may belong to the old session.
    if (!current) voting.refresh();
  })();
}

export function initIdeaForm(doc, fetchImpl) {
  const form = doc.getElementById('idea-form');
  const button = doc.getElementById('submit');
  const status = doc.getElementById('form-status');
  const list = doc.getElementById('ideas-list');
  const voting = votingFor(doc, fetchImpl);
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
    const item = renderIdea(doc, idea);
    insertInOrder(list, item);
    voting.adopt(item);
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

// The bar under the heading: signed-out buttons, an inline sign-in / sign-up
// form, and the signed-in email with Sign out. It never reads or changes the
// idea form. Returns { ready, openSignIn, openCreateAccount, cancel, isSignedIn,
// expireSession }.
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

  // announce tells the page (the vote buttons) that someone signed in or out;
  // the first /api/me answer is not announced, since the list already came
  // with the same cookie.
  function setUser(email, announce = true) {
    const known = typeof email === 'string' && email !== '';
    userGeneration += 1;
    currentEmail = known ? email : null;
    emailText.textContent = known ? email : '';
    signedIn.hidden = !known;
    signedOut.hidden = known;
    if (known) closeForm();
    show(barStatus, '');
    if (announce) doc.dispatchEvent(new doc.defaultView.CustomEvent(ACCOUNT_CHANGE, { detail: { signedIn: known } }));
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
    isSignedIn: () => currentEmail !== null,
    // A vote answered 401: the session is gone, so the bar signs out and opens
    // the sign-in form with the message.
    expireSession(text) {
      if (currentEmail !== null) setUser(null);
      open('signin', text, signInButton);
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
    if (generation === userGeneration) setUser(email, false);
  })();
  return controller;
}

if (typeof document !== 'undefined' && document.getElementById('idea-form')) {
  const fetchImpl = (...args) => fetch(...args);
  initIdeaForm(document, fetchImpl);
  initIdeaList(document, fetchImpl);
  if (document.getElementById('account-bar')) initAccountBar(document, fetchImpl);
}

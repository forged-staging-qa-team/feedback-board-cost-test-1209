import { TITLE_MAX, DESCRIPTION_MAX, countChars, tooLongMessage, validateIdea } from './validate.js';
import { validateAccount } from './account-validate.js';
import { postedLabel, countLabel, votesLabel } from './format.js';
import { STATUSES, statusLabel } from './status.js';
import { initWeather } from './weather.js';

const FIELDS = [
  { name: 'title', max: TITLE_MAX },
  { name: 'description', max: DESCRIPTION_MAX },
];
const GENERIC_ERROR = "Couldn't post your idea. Please try again.";
const LOAD_ERROR = "Couldn't load ideas. Refresh to try again.";
const EMPTY_MESSAGE = 'No ideas yet. Be the first to post one.';
const POSTED_MESSAGE = 'Idea posted.';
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
// pending, error, appliedSeq }. Cards only show it. Every update looks the
// card up by id at the moment it applies, so an answer never reaches a card
// that was removed or replaced.
//
// Each page also keeps an account epoch, bumped on every sign-in, sign-up,
// sign-out and the first /api/me answer, and a send order (seq) shared by
// list snapshots and vote requests. Every snapshot and vote remembers the
// epoch and seq it was sent under:
// - an answer from an older epoch never changes a card (the first list load
//   still builds its cards and counts, never its pressed flags);
// - a snapshot updates a card only when it was sent after the last thing
//   applied to that card (appliedSeq) and that card has no vote out under the
//   current epoch, decided card by card;
// - a vote out under an older epoch does not count as out.
// `pending` is { epoch, seq, generation, before } for a vote request that is
// out: `generation` is the account bar's, for sessionEnded, and `before` the
// count and state from before the click.
const votingByDoc = new WeakMap();

function votingFor(doc) {
  if (!votingByDoc.has(doc)) {
    votingByDoc.set(doc, { states: new Map(), statuses: new Map(), epoch: 0, seq: 0, loadToken: 0, sort: 'votes', fetchImpl: null, started: false, listStarted: false });
  }
  return votingByDoc.get(doc);
}

function nextSnapshot(doc) {
  const voting = votingFor(doc);
  voting.seq += 1;
  return { epoch: voting.epoch, seq: voting.seq };
}

// A vote request out under the current account: its card waits for it.
function voteOut(doc, state) {
  return Boolean(state.pending) && state.pending.epoch === votingFor(doc).epoch;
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
  button.disabled = voteOut(card.ownerDocument, state);
  alert.textContent = state.error ? VOTE_ERROR : '';
  alert.hidden = !state.error;
}

// Draws an idea's status badge and public note into its card, from text only.
// A missing or unknown status shows Under review; an empty or missing note
// shows no note element. renderIdea and every reused card go through here.
function paintStatus(card, idea) {
  const doc = card.ownerDocument;
  const known = STATUSES.some((s) => s.value === idea.status);
  const status = known ? idea.status : 'under_review';
  const note = typeof idea.note === 'string' ? idea.note.trim() : '';
  const holder = card.querySelector('.status-info');
  let badge = holder.querySelector('.status-badge');
  if (!badge) {
    badge = doc.createElement('span');
    badge.className = 'status-badge';
    holder.prepend(badge);
  }
  badge.dataset.status = status;
  badge.textContent = statusLabel(status);
  let noteEl = holder.querySelector('.status-note');
  if (!note) {
    noteEl?.remove();
    return;
  }
  if (!noteEl) {
    noteEl = doc.createElement('p');
    noteEl.className = 'status-note';
    holder.append(noteEl);
  }
  noteEl.textContent = note;
}

// Status and note follow the send order of the answers that carry them (list
// loads, sign-in refreshes, a post's answer at send order 0), by idea id and
// apart from vote state: whichever answer was sent last wins, whatever order
// the answers arrive in, and a vote out on a card never holds them back.
// Returns what the card should show.
function statusFor(doc, idea, seq) {
  const { statuses } = votingFor(doc);
  const shown = { status: idea.status, note: idea.note, seq };
  if (idea.id == null) return shown;
  const key = String(idea.id);
  const known = statuses.get(key);
  if (known && known.seq >= seq) return known;
  statuses.set(key, shown);
  return shown;
}

function repaint(doc, id) {
  const card = cardFor(doc, id);
  const state = votingFor(doc).states.get(id);
  if (card && state) paintVote(card, state);
}

// Applies one idea from a snapshot (a list load, a refresh, or a post's
// answer) to its vote state and returns that state. A snapshot from an older
// account epoch only ever sets counts: its pressed flags are never used.
function applySnapshot(doc, idea, snapshot) {
  const voting = votingFor(doc);
  const current = snapshot.epoch === voting.epoch;
  // A signed-out page never shows a pressed button.
  const fresh = { votes: idea.votes, voted: current && isSignedIn(doc) && idea.voted === true, pending: null, error: false, appliedSeq: snapshot.seq };
  if (idea.id == null) return fresh;
  const key = String(idea.id);
  const known = voting.states.get(key);
  if (!known) {
    voting.states.set(key, fresh);
    return fresh;
  }
  if (voteOut(doc, known) || snapshot.seq <= known.appliedSeq) return known;
  known.votes = fresh.votes;
  if (current) known.voted = fresh.voted;
  known.appliedSeq = snapshot.seq;
  return known;
}

// The account changed: every card shows unpressed at once (counts stay), and
// when someone is signed in one GET /api/ideas brings their pressed states.
function accountChanged(doc, signedIn) {
  const voting = votingFor(doc);
  voting.epoch += 1;
  for (const state of voting.states.values()) {
    state.voted = false;
    state.error = false;
  }
  for (const card of ideaSection(doc).list.children) {
    const state = card.dataset.id === undefined ? null : voting.states.get(card.dataset.id);
    if (state) paintVote(card, state);
  }
  if (signedIn && voting.listStarted) refreshVotes(doc);
}

// Updates counts and pressed states in place, by id. It never adds, removes,
// reorders or re-renders cards, and a failure leaves the cards as they are,
// with no message and no retry. Its order does not matter, so it always asks
// for the default one.
async function refreshVotes(doc) {
  const voting = votingFor(doc);
  const snapshot = nextSnapshot(doc);
  let ideas;
  try {
    const response = await voting.fetchImpl(listUrl('votes'));
    if (response.status !== 200) return;
    ideas = await response.json();
  } catch {
    return;
  }
  if (!Array.isArray(ideas) || snapshot.epoch !== voting.epoch) return;
  for (const idea of ideas) {
    if (!idea || typeof idea !== 'object' || idea.id == null) continue;
    const state = applySnapshot(doc, idea, snapshot);
    const card = cardFor(doc, String(idea.id));
    const shown = statusFor(doc, idea, snapshot.seq);
    if (card) {
      paintStatus(card, shown);
      paintVote(card, state);
    }
  }
}

// A card for a just posted idea comes from the post's answer, which counts
// as older than any list snapshot (send order 0).
function renderIdea(doc, idea, snapshot = { epoch: votingFor(doc).epoch, seq: 0 }) {
  const item = doc.createElement('li');
  const title = doc.createElement('h3');
  const description = doc.createElement('p');
  title.textContent = idea.title;
  description.textContent = idea.description;
  const info = doc.createElement('div');
  info.className = 'status-info';
  item.append(title, info, description);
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
  paintStatus(item, statusFor(doc, idea, snapshot.seq));
  paintVote(item, applySnapshot(doc, idea, snapshot));
  return item;
}

async function sendVote(doc, fetchImpl, id) {
  const voting = votingFor(doc);
  const state = voting.states.get(id);
  if (!state || voteOut(doc, state)) return;
  state.error = false;
  if (!isSignedIn(doc)) {
    repaint(doc, id);
    openSignInForm(doc, SIGN_IN_TO_VOTE);
    return;
  }
  voting.seq += 1;
  const mine = {
    epoch: voting.epoch,
    seq: voting.seq,
    generation: signInGeneration(doc),
    before: { votes: state.votes, voted: state.voted },
  };
  state.pending = mine;
  repaint(doc, id);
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
  if (state.pending === mine) state.pending = null;
  // Sent under an earlier account: the card already follows the new one.
  if (mine.epoch === voting.epoch) {
    if (outcome === 'saved') {
      if (mine.seq > state.appliedSeq) {
        state.votes = body.votes;
        state.voted = body.voted;
      }
    } else {
      // Snapshots that arrived meanwhile were held back, so this is exactly
      // the count and state from before the click.
      state.votes = mine.before.votes;
      state.voted = mine.before.voted;
      state.error = outcome === 'failed';
    }
    state.appliedSeq = Math.max(state.appliedSeq, mine.seq);
    repaint(doc, id);
    // Only a 401 for the account still shown ends the session. One sent under
    // an earlier account is dropped whole: it never opens or switches a form.
    if (outcome === 'signed-out') {
      sessionEnded(doc, mine.generation, SIGN_IN_TO_VOTE);
      // Ending the session unpressed every card, but this vote failed: the
      // card keeps its exact pre-click state while sign-in opens.
      state.voted = mine.before.voted;
      repaint(doc, id);
    }
  }
}

// One click listener on the list serves every card, loaded or just posted.
function startVoting(doc, fetchImpl) {
  const voting = votingFor(doc);
  if (voting.started) return;
  voting.started = true;
  voting.fetchImpl = fetchImpl;
  const { list } = ideaSection(doc);
  list.addEventListener('click', (event) => {
    const button = event.target?.closest?.('button.vote-button');
    const card = button?.closest('li');
    if (!card || !list.contains(card) || card.dataset.id === undefined) return;
    sendVote(doc, fetchImpl, card.dataset.id);
  });
}

// The order GET /api/ideas uses: "new" is newest first; "votes" is most votes
// first, then newest. Ties go to the higher id either way.
function sortKey(doc, item) {
  const time = Date.parse(item.dataset.createdAt ?? '');
  const id = Number(item.dataset.id);
  const state = item.dataset.id === undefined ? null : votingFor(doc).states.get(item.dataset.id);
  // A card without a readable date counts as the oldest.
  return { time: Number.isNaN(time) ? -Infinity : time, id: Number.isFinite(id) ? id : -Infinity, votes: Number.isFinite(state?.votes) ? state.votes : 0 };
}

function isBefore(sort, a, b) {
  if (sort === 'votes' && a.votes !== b.votes) return a.votes > b.votes;
  if (a.time !== b.time) return a.time > b.time;
  return a.id > b.id;
}

// Places an item right after the last card that sorts ahead of it, so a new
// card lands next to the cards the visitor sees and no other card moves.
// Votes count as each card currently shows them. Votes never reorder the
// list, so the cards may no longer be in vote order: searching from the end
// keeps the item behind every card that sorts ahead of it, wherever it is.
function insertInOrder(doc, list, item, sort) {
  const key = sortKey(doc, item);
  // An item without a readable date goes to the top, as a fresh post would.
  if (key.time === -Infinity) return list.prepend(item);
  const others = [...list.children].filter((other) => other !== item);
  const ahead = others.findLastIndex((other) => isBefore(sort, sortKey(doc, other), key));
  list.insertBefore(item, ahead === -1 ? (others[0] ?? null) : others[ahead].nextSibling);
}

// How the page scrolls to a card: smoothly unless the visitor asked for
// reduced motion. Until that scroll ends (scrollend), or the visitor starts
// scrolling by wheel or touch, the card counts as being scrolled to
// (voting.scrollingTo), so a list answer that moves it before it reaches the
// screen follows it to its new place.
function scrollToCard(doc, card) {
  const voting = votingFor(doc);
  if (!voting.watchingScroll) {
    voting.watchingScroll = true;
    const done = () => { voting.scrollingTo = null; };
    for (const type of ['scrollend', 'wheel', 'touchstart']) {
      doc.addEventListener(type, done, { capture: true, passive: true });
    }
  }
  const reduced = doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  // A card already fully on screen does not scroll (and fires no scrollend),
  // so it never counts as being scrolled to.
  voting.scrollingTo = onScreen(doc, card, true) ? null : card;
  card.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'nearest' });
}

// Stops a smooth scroll the page started (scrollToCard) where it is now. A
// scroll to the same spot cancels a running one in browsers; the page does
// not move. Used when cards move while that scroll is still running, so it
// cannot carry the card's new place off screen.
function stopScroll(doc) {
  const voting = votingFor(doc);
  if (!voting.scrollingTo) return;
  voting.scrollingTo = null;
  const view = doc.defaultView;
  view?.scrollTo?.({ left: view.scrollX ?? 0, top: view.scrollY ?? 0, behavior: 'instant' });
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

// The list request for a sort order: "votes" (most votes first) or "new".
function listUrl(sort) {
  return `/api/ideas?sort=${sort}`;
}

// Loads the list in `sort` order. Every load (the first one and each switch)
// takes the next load token; only the answer for the latest token may touch
// the list or its messages, so a late answer from an earlier switch, success
// or failure, is dropped whole. This token is separate from the vote epoch
// and send order, which still decide what each answer does to a card.
// Whether an element shows in the window: at least partly, or (`whole`)
// entirely. An element with no box (not drawn) is never on screen.
function onScreen(doc, element, whole) {
  const view = doc.defaultView;
  const height = view?.innerHeight || doc.documentElement?.clientHeight || 0;
  const rect = element.getBoundingClientRect?.();
  if (!rect || !height || rect.height <= 0) return false;
  return whole ? rect.top >= 0 && rect.bottom <= height : rect.bottom > 0 && rect.top < height;
}

function loadList(doc, sort) {
  const voting = votingFor(doc);
  const { list } = ideaSection(doc);
  voting.loadToken += 1;
  voting.sort = sort;
  const token = voting.loadToken;
  const snapshot = nextSnapshot(doc);
  // Cards on the page when this load starts; any other card was posted while
  // it was out and must survive whatever the answer lists.
  const before = new Set(list.children);
  const finish = (state) => {
    list.dataset.state = state;
    refreshIdeaSection(doc);
  };
  list.dataset.state = 'loading';
  refreshIdeaSection(doc);
  return (async () => {
    let ideas;
    try {
      const response = await voting.fetchImpl(listUrl(sort));
      if (response.status !== 200) throw new Error('bad status');
      ideas = await response.json();
      if (!Array.isArray(ideas) || ideas.some((i) => !i || typeof i !== 'object')) throw new Error('bad body');
    } catch {
      if (token === voting.loadToken) finish('failed');
      return;
    }
    if (token !== voting.loadToken) return;
    // The server's order stands. A card already on the page keeps its
    // element, moved to the server's position, so a vote in flight on it
    // still finds it. Ideas posted while loading are already on the page: one
    // the response includes is shown once, where the server put it, and one
    // it misses is placed by its date among the rest. A card from before this
    // load that the answer no longer lists is removed.
    const current = [...list.children];
    // Moving a card detaches it, which drops keyboard focus from a control
    // inside it. The control focused when the answer arrives gets focus back
    // if its card is still listed; focus anywhere else is left alone.
    // A control that was on screen is kept on screen after its card moves;
    // one that was already scrolled away does not pull the page to it.
    const focused = list.contains(doc.activeElement) ? doc.activeElement : null;
    const wasOnScreen = focused ? onScreen(doc, focused, false) : false;
    // A post still being scrolled to (posted before or during this load) is
    // kept in view wherever the answer puts it, and so is the latest idea
    // posted while this load was out if it is on screen. One the visitor
    // scrolled away from is left alone.
    const scrolling = voting.scrollingTo && current.includes(voting.scrollingTo) ? voting.scrollingTo : null;
    const posted = scrolling
      ?? (voting.lastPosted && current.includes(voting.lastPosted) && !before.has(voting.lastPosted) ? voting.lastPosted : null);
    const postedOnScreen = posted ? posted === scrolling || onScreen(doc, posted, false) : false;
    const kept = new Set();
    const shown = ideas.map((idea) => {
      const existing = idea.id == null ? null : current.find((li) => li.dataset.id === String(idea.id) && !kept.has(li));
      if (!existing) return renderIdea(doc, idea, snapshot);
      kept.add(existing);
      paintStatus(existing, statusFor(doc, idea, snapshot.seq));
      paintVote(existing, applySnapshot(doc, idea, snapshot));
      return existing;
    });
    list.replaceChildren(...shown);
    for (const item of current) {
      if (!kept.has(item) && !before.has(item)) insertInOrder(doc, list, item, sort);
    }
    // The count and messages above the list settle before any scroll is
    // aimed, so the change from "Loading ideas…" cannot move its target.
    finish('ready');
    // The running scroll heads for where the post was, not where it is now:
    // stop it, even when the post is on screen at its new place.
    if (scrolling) stopScroll(doc);
    if (focused && list.contains(focused)) {
      if (doc.activeElement !== focused) focused.focus({ preventScroll: true });
      if (doc.activeElement === focused && wasOnScreen && !onScreen(doc, focused, true)) {
        focused.scrollIntoView?.({ block: 'nearest' });
      }
    } else if (posted && postedOnScreen && list.contains(posted) && !onScreen(doc, posted, true)) {
      scrollToCard(doc, posted);
    }
  })();
}

// The Most votes / Newest switch: pressing the option that is not pressed
// presses it and reloads the list in that order; the pressed one does nothing.
function startSortSwitch(doc) {
  const group = doc.getElementById('sort-switch');
  if (!group) return;
  const options = [...group.querySelectorAll('button[data-sort]')];
  for (const option of options) option.setAttribute('aria-pressed', String(option.dataset.sort === 'votes'));
  group.addEventListener('click', (event) => {
    const option = event.target?.closest?.('button[data-sort]');
    if (!option || !group.contains(option) || option.getAttribute('aria-pressed') === 'true') return;
    for (const other of options) other.setAttribute('aria-pressed', String(other === option));
    loadList(doc, option.dataset.sort);
  });
}

export function initIdeaList(doc, fetchImpl) {
  startVoting(doc, fetchImpl);
  const voting = votingFor(doc);
  voting.listStarted = true;
  startSortSwitch(doc);
  return loadList(doc, 'votes');
}

export function initIdeaForm(doc, fetchImpl) {
  startVoting(doc, fetchImpl);
  const form = doc.getElementById('idea-form');
  const button = doc.getElementById('submit');
  const status = doc.getElementById('form-status');
  const announce = doc.getElementById('form-announce');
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

  // Places the new card by the pressed sort and says so. Focus stays put.
  // Returns the card; the caller scrolls to it once the form has settled.
  function addIdea(idea) {
    let card = idea.id == null ? null : [...list.children].find((li) => li.dataset.id === String(idea.id));
    if (!card) {
      card = renderIdea(doc, idea);
      insertInOrder(doc, list, card, votingFor(doc).sort);
      refreshIdeaSection(doc);
    }
    votingFor(doc).lastPosted = card;
    announce.textContent = POSTED_MESSAGE;
    return card;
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
    announce.textContent = '';
    const values = Object.fromEntries(parts.map((p) => [p.name, p.input.value]));
    const errors = validate(values);
    showErrors(errors);
    if (Object.keys(errors).length > 0) return;

    // Fields the visitor changed while the request was pending hold a new
    // draft: the response must neither clear them nor mark them invalid.
    const unchanged = () => parts.filter((p) => p.input.value === values[p.name]);
    // Disabling the focused button makes browsers drop focus to the page.
    // So focus moves to the form itself first and waits there while the post
    // is out; once it settles, focus still on the form goes back to the
    // button. Focus the visitor moved anywhere else is left there.
    const holdFocus = doc.activeElement === button;
    if (holdFocus) {
      form.setAttribute('tabindex', '-1');
      form.focus({ preventScroll: true });
    }
    button.disabled = true;
    button.textContent = 'Posting…';
    let posted = null;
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
        posted = addIdea(idea);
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
      if (holdFocus) {
        if (doc.activeElement === form) button.focus({ preventScroll: true });
        form.removeAttribute('tabindex');
      }
    }
    // The scroll is aimed only now, after the live message and the button
    // label above the list have changed: a change there after the scroll is
    // aimed would push the card off its target (smoothly unless the visitor
    // asked for reduced motion).
    if (posted) scrollToCard(doc, posted);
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
  const privacyLine = el('account-privacy');
  const submitButton = el('account-submit');
  const formStatus = el('account-form-status');
  const signInButton = el('sign-in-button');
  const createButton = el('create-account-button');
  const signOutButton = el('sign-out-button');
  const adminLink = el('admin-link');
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

  // `initial` marks the first /api/me answer: only a signed-in answer counts
  // as an account change for the cards' vote state. Returns whether the
  // account shown changed.
  // `admin` counts only when it is the boolean true; the link is a convenience,
  // the server checks every admin request.
  function setUser(email, initial = false, admin = false) {
    const known = typeof email === 'string' && email !== '';
    userGeneration += 1;
    const next = known ? email : null;
    const changed = !applied || next !== currentEmail;
    applied = true;
    currentEmail = next;
    emailText.textContent = known ? email : '';
    signedIn.hidden = !known;
    adminLink.hidden = !(known && admin === true);
    signedOut.hidden = known;
    if (known) closeForm();
    show(barStatus, '');
    if (!changed) return false;
    if (!initial || known) accountChanged(doc, known);
    for (const listener of [...listeners]) {
      try {
        listener(known, userGeneration);
      } catch {
        // A broken listener never breaks the bar.
      }
    }
    return true;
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
    privacyLine.hidden = nextMode !== 'signup';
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
        setUser(body.email, false, body.admin === true);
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
      // A vote 401 may have signed the bar out while this was pending and kept
      // its card pressed: a completed sign-out still unpresses every card.
      if (!setUser(null)) accountChanged(doc, false);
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
      // The account changed since the request was sent: nothing to end.
      if (generation !== userGeneration) return;
      if (currentEmail !== null) setUser(null);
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
    let admin = false;
    try {
      const response = await fetchImpl('/api/me');
      if (response.status === 200) {
        const body = await response.json();
        if (body && typeof body.email === 'string') {
          email = body.email;
          admin = body.admin === true;
        }
      }
    } catch {
      // Treated as signed out: the buttons still work.
    }
    if (generation === userGeneration) setUser(email, true, admin);
  })();
  return controller;
}

// Page start. The weather line loads on its own: it is not awaited, and
// initWeather never throws, so the form, list and account bar never wait on it.
export function startPage(doc, fetchImpl) {
  initIdeaForm(doc, fetchImpl);
  initIdeaList(doc, fetchImpl);
  if (doc.getElementById('account-bar')) initAccountBar(doc, fetchImpl);
  initWeather(doc, fetchImpl);
}

if (typeof document !== 'undefined' && document.getElementById('idea-form')) {
  startPage(document, (...args) => fetch(...args));
}

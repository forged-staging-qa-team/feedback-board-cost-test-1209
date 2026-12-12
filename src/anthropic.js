// Claude summary client: one summary per call, one attempt, no retries, no
// queue and no stored state.
//
// summarize({ title, description }) never rejects. It resolves to either
//   { ok: true, summary }
// or
//   { ok: false, kind, status? }
// where kind is one of FAILURE_KINDS. A failure holds only those safe facts
// (never the key, the idea text, Claude's text or any error message), so a
// caller can log it as is. The summary is the text Claude returned, trimmed of
// surrounding whitespace only; anything unusable is discarded, never reworded.
// Redirects are never followed: the key is sent in a header, and a redirect
// could send it elsewhere, so a 3xx answer is an http failure. The time limit
// covers the whole call, including reading the answer body.

export const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';
export const CLAUDE_MODEL = 'claude-haiku-4-5-20251001';
export const MAX_TOKENS = 200;
export const MAX_SUMMARY_LENGTH = 400;

export const FAILURE_KINDS = Object.freeze({
  timeout: 'timeout', // no complete answer within timeoutMs; the call was aborted
  network: 'network', // fetch failed before an answer arrived
  http: 'http', // the HTTP status was not 2xx (includes redirects)
  badJson: 'bad_json', // the answer body was not the expected JSON shape
  empty: 'empty', // no text left after trimming
  cutOff: 'cut_off', // stop_reason was not end_turn (for example max_tokens)
  tooLong: 'too_long', // more than MAX_SUMMARY_LENGTH characters
  invalidInput: 'invalid_input', // title or description missing, blank or not text; nothing was sent
});

const fail = (kind, extra = {}) => ({ ok: false, kind, ...extra });

const isText = (value) => typeof value === 'string' && value.trim() !== '';

// Every content block must be an object with a non-empty string type, and
// every text block must carry string text. One malformed block makes the
// whole answer bad_json, so a partial summary is never returned as whole.
const isValidBlock = (block) =>
  block !== null && typeof block === 'object' && !Array.isArray(block)
  && typeof block.type === 'string' && block.type !== ''
  && (block.type !== 'text' || typeof block.text === 'string');

// Built only from the idea's title and description.
export function buildPrompt({ title, description }) {
  return [
    'Summarize the following product idea in exactly two plain sentences.',
    'Reply with only those two sentences: no markdown, no lists, no quotes and no preamble.',
    'Use only the title and description below.',
    '',
    `Title: ${title}`,
    `Description: ${description}`,
  ].join('\n');
}

// Lets go of an answer that will not be read, so a server that keeps its body
// open cannot hold the connection: cancels the body stream and aborts the
// request. Never throws.
function release(response, controller) {
  try {
    const canceled = response && response.body && typeof response.body.cancel === 'function'
      ? response.body.cancel()
      : undefined;
    if (canceled && typeof canceled.catch === 'function') canceled.catch(() => {});
  } catch {
    // ignore: aborting below still closes the request
  }
  controller.abort();
}

export function createClaudeClient({
  apiKey,
  fetch = globalThis.fetch,
  timeoutMs = 10000,
} = {}) {
  // Takes its argument whole, not destructured in the signature, so a null or
  // non-object argument resolves to a failure instead of rejecting.
  async function summarize(idea) {
    const source = idea !== null && typeof idea === 'object' ? idea : {};
    const { title, description } = source;
    if (!isText(title) || !isText(description)) return fail(FAILURE_KINDS.invalidInput);

    const controller = new AbortController();
    let timedOut = false;
    let timer;
    // The answer, once its headers arrive, so the timer can release a body
    // that is still being read as well as aborting the request.
    let response;
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release(response, controller);
    };
    // The timer also rejects, so a fetch that ignores the abort signal still times out.
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (response) releaseOnce();
        else controller.abort();
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    timeout.catch(() => {});

    const attempt = async () => {
      try {
        response = await fetch(ANTHROPIC_URL, {
          method: 'POST',
          headers: {
            'x-api-key': String(apiKey),
            'anthropic-version': ANTHROPIC_VERSION,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: CLAUDE_MODEL,
            max_tokens: MAX_TOKENS,
            messages: [{ role: 'user', content: buildPrompt({ title, description }) }],
          }),
          signal: controller.signal,
          // Never follow a redirect: the key is in a header. A 3xx answer is
          // reported as an http failure.
          redirect: 'manual',
        });
      } catch {
        return fail(timedOut ? FAILURE_KINDS.timeout : FAILURE_KINDS.network);
      }

      const status = response.status;
      // An answer that arrives after the timeout won the race is never read.
      if (timedOut) {
        releaseOnce();
        return fail(FAILURE_KINDS.timeout);
      }
      if (!(status >= 200 && status < 300)) {
        releaseOnce();
        return fail(FAILURE_KINDS.http, { status });
      }

      let text;
      try {
        text = await response.text();
      } catch {
        releaseOnce();
        return fail(timedOut ? FAILURE_KINDS.timeout : FAILURE_KINDS.network, { status });
      }

      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return fail(FAILURE_KINDS.badJson, { status });
      }

      if (data === null || typeof data !== 'object' || Array.isArray(data)
        || !Array.isArray(data.content)
        || !data.content.every(isValidBlock)) {
        return fail(FAILURE_KINDS.badJson, { status });
      }
      if (data.stop_reason !== 'end_turn') return fail(FAILURE_KINDS.cutOff, { status });

      const blocks = data.content.filter((block) => block.type === 'text');
      const summary = blocks.map((block) => block.text).join('').trim();
      if (summary === '') return fail(FAILURE_KINDS.empty, { status });
      if (Array.from(summary).length > MAX_SUMMARY_LENGTH) {
        return fail(FAILURE_KINDS.tooLong, { status });
      }
      return { ok: true, summary };
    };

    try {
      return await Promise.race([attempt(), timeout]);
    } catch {
      return fail(FAILURE_KINDS.timeout);
    } finally {
      clearTimeout(timer);
    }
  }

  return { summarize };
}

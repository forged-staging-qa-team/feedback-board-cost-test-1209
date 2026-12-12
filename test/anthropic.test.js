import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createClaudeClient,
  ANTHROPIC_URL,
  CLAUDE_MODEL,
  FAILURE_KINDS,
  MAX_SUMMARY_LENGTH,
} from '../src/anthropic.js';

const KEY = 'sk-ant-SECRET-key-1234';
const IDEA = { title: 'Dark mode please', description: 'Let me switch the board to a dark theme at night.' };

const reply = (status, body) =>
  Promise.resolve({
    status,
    ok: status >= 200 && status < 300,
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  });

const goodBody = (text = 'It asks for a dark theme. It would help at night.', over = {}) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn',
  ...over,
});

const clientWith = (fetch, opts = {}) => createClaudeClient({ apiKey: KEY, fetch, ...opts });

const hangingFetch = () =>
  vi.fn(
    (_url, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
  );

function expectSafe(failure, marker = 'unique-body-text') {
  const dump = JSON.stringify(failure);
  for (const secret of [KEY, IDEA.title, IDEA.description, 'api.anthropic.com', marker]) {
    expect(dump).not.toContain(secret);
  }
  for (const key of Object.keys(failure)) expect(['ok', 'kind', 'status']).toContain(key);
}

afterEach(() => vi.useRealTimers());

describe('createClaudeClient request', () => {
  it('makes exactly one POST with the pinned model, manual redirects and the key only in x-api-key', async () => {
    const fetch = vi.fn(() => reply(200, goodBody()));
    await clientWith(fetch).summarize(IDEA);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(url).toBe(ANTHROPIC_URL);
    expect(CLAUDE_MODEL).toBe('claude-haiku-4-5-20251001');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.headers['x-api-key']).toBe(KEY);
    expect(init.headers['anthropic-version']).toBe('2023-06-01');
    expect(init.headers['content-type']).toBe('application/json');
    expect(url).not.toContain(KEY);
    expect(init.body).not.toContain(KEY);
    const body = JSON.parse(init.body);
    expect(body.model).toBe(CLAUDE_MODEL);
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(body.max_tokens).toBeLessThanOrEqual(300);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe('user');
    const content = body.messages[0].content;
    expect(content).toContain(IDEA.title);
    expect(content).toContain(IDEA.description);
    expect(content).toMatch(/exactly two plain sentences/i);
    expect(content).toMatch(/no markdown/i);
  });

  it('sends nothing about the poster: only the title and description', async () => {
    const fetch = vi.fn(() => reply(200, goodBody()));
    await clientWith(fetch).summarize({ ...IDEA, id: 42, email: 'a@b.test', ip: '203.0.113.9', accountId: 7 });
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(Object.keys(body).sort()).toEqual(['max_tokens', 'messages', 'model']);
    const dump = fetch.mock.calls[0][1].body;
    for (const leak of ['a@b.test', '203.0.113.9', '"id"', '42', 'email', 'account']) {
      expect(dump.toLowerCase()).not.toContain(leak.toLowerCase());
    }
  });
});

describe('createClaudeClient answers', () => {
  it('returns the text trimmed of surrounding whitespace only, otherwise exactly as written', async () => {
    const text = 'It wants **dark** mode.\n- It helps at night.';
    const result = await clientWith(() => reply(200, goodBody(`  \n${text}\n\t `))).summarize(IDEA);
    expect(result).toEqual({ ok: true, summary: text });
  });

  it('accepts exactly 400 characters', async () => {
    const text = 'a'.repeat(MAX_SUMMARY_LENGTH);
    const result = await clientWith(() => reply(200, goodBody(text))).summarize(IDEA);
    expect(result).toEqual({ ok: true, summary: text });
  });

  it('fails with too_long over 400 characters', async () => {
    const result = await clientWith(() => reply(200, goodBody('a'.repeat(MAX_SUMMARY_LENGTH + 1)))).summarize(IDEA);
    expect(result).toEqual({ ok: false, kind: 'too_long', status: 200 });
  });

  it('fails with empty when the text is blank after trimming or missing', async () => {
    expect(await clientWith(() => reply(200, goodBody(' \n '))).summarize(IDEA)).toEqual({
      ok: false, kind: 'empty', status: 200,
    });
    expect(await clientWith(() => reply(200, goodBody('x', { content: [] }))).summarize(IDEA)).toEqual({
      ok: false, kind: 'empty', status: 200,
    });
  });

  it.each(['max_tokens', 'refusal', 'stop_sequence', null, undefined])(
    'fails with cut_off when stop_reason is %s',
    async (stop_reason) => {
      const result = await clientWith(() => reply(200, goodBody('Fine text.', { stop_reason }))).summarize(IDEA);
      expect(result).toEqual({ ok: false, kind: 'cut_off', status: 200 });
    },
  );

  it.each([
    ['not an object', '[1]'],
    ['no content array', JSON.stringify({ stop_reason: 'end_turn' })],
    ['text block without text', JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text' }] })],
    ['null block', JSON.stringify({ stop_reason: 'end_turn', content: [null] })],
    ['a valid text block plus a block without type', JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'First sentence.' }, { text: ' Second sentence.' }],
    })],
    ['a block without type before a valid text block', JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ text: 'First sentence.' }, { type: 'text', text: ' Second sentence.' }],
    })],
    ['a block whose type is not a string', JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'First sentence.' }, { type: 5, text: ' Second sentence.' }],
    })],
    ['a block whose type is empty', JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'First sentence.' }, { type: '', text: ' Second sentence.' }],
    })],
    ['a block that is an array', JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'First sentence.' }, ['text', ' Second sentence.']],
    })],
    ['a block that is a string', JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'First sentence.' }, ' Second sentence.'],
    })],
    ['a text block whose text is not a string', JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'First sentence.' }, { type: 'text', text: 7 }],
    })],
    ...[
      ['whitespace-only', '   '],
      ['a tab', '\t'],
      ['a newline', '\n'],
      ['padded text', ' text'],
      ['text with a trailing space', 'text '],
      ['a padded name with a space inside', 'tool use'],
      ['zero-width space', '\u200b'],
    ].map(([label, type]) => [`a valid text block followed by a block whose type is ${label}`, JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'First sentence.' }, { type, text: ' Second sentence.' }],
    })]),
    ['a block whose type is whitespace-only before a valid text block', JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: '   ', text: 'First sentence.' }, { type: 'text', text: ' Second sentence.' }],
    })],
  ])('fails with bad_json when the body is %s', async (_name, body) => {
    const result = await clientWith(() => reply(200, body)).summarize(IDEA);
    expect(result).toEqual({ ok: false, kind: 'bad_json', status: 200 });
  });

  it('joins several well-formed text blocks and skips well-formed non-text blocks', async () => {
    const body = goodBody('x', {
      content: [
        { type: 'text', text: ' First sentence.' },
        { type: 'thinking', thinking: 'ignored' },
        { type: 'text', text: ' Second sentence. ' },
      ],
    });
    const result = await clientWith(() => reply(200, body)).summarize(IDEA);
    expect(result).toEqual({ ok: true, summary: 'First sentence. Second sentence.' });
  });

  it('skips other well-formed block types such as redacted_thinking and tool_use', async () => {
    const body = goodBody('x', {
      content: [
        { type: 'redacted_thinking', data: 'x' },
        { type: 'text', text: 'First sentence.' },
        { type: 'server_tool_use', id: 'a' },
        { type: 'text', text: ' Second sentence.' },
      ],
    });
    const result = await clientWith(() => reply(200, body)).summarize(IDEA);
    expect(result).toEqual({ ok: true, summary: 'First sentence. Second sentence.' });
  });
});

describe('createClaudeClient failures', () => {
  it('never rejects and fails with network when fetch throws', async () => {
    const fetch = vi.fn(() => Promise.reject(new Error(`boom ${KEY} ${IDEA.title}`)));
    const result = await clientWith(fetch).summarize(IDEA);
    expect(result).toEqual({ ok: false, kind: 'network' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expectSafe(result);
  });

  it('fails with network when fetch throws synchronously', async () => {
    const result = await clientWith(() => { throw new Error(KEY); }).summarize(IDEA);
    expect(result).toEqual({ ok: false, kind: 'network' });
  });

  it.each([301, 302, 307, 400, 401, 429, 500, 529, 199])('fails with http and the status for %i', async (status) => {
    const fetch = vi.fn(() => reply(status, 'unique-body-text'));
    const result = await clientWith(fetch).summarize(IDEA);
    expect(result).toEqual({ ok: false, kind: 'http', status });
    expect(fetch).toHaveBeenCalledTimes(1);
    expectSafe(result);
  });

  it('fails with bad_json for a non-JSON body', async () => {
    const result = await clientWith(() => reply(200, 'unique-body-text <html>')).summarize(IDEA);
    expect(result).toEqual({ ok: false, kind: 'bad_json', status: 200 });
    expectSafe(result);
  });

  it('fails with network when reading the body throws', async () => {
    const fetch = () => Promise.resolve({ status: 200, text: () => Promise.reject(new Error(KEY)) });
    const result = await clientWith(fetch).summarize(IDEA);
    expect(result).toEqual({ ok: false, kind: 'network', status: 200 });
    expectSafe(result);
  });

  it.each([
    ['nothing', []],
    ['null', [null]],
    ['a string', ['Dark mode please']],
    ['a number', [42]],
    ['an empty object', [{}]],
    ['a missing description', [{ title: 'Dark mode please' }]],
    ['a blank title', [{ title: '  ', description: 'Night theme.' }]],
    ['a non-string title', [{ title: { toString() { throw new Error(KEY); } }, description: 'Night theme.' }]],
  ])('never rejects and sends nothing when called with %s', async (_name, args) => {
    const fetch = vi.fn(() => reply(200, goodBody()));
    const result = await clientWith(fetch).summarize(...args);
    expect(result).toEqual({ ok: false, kind: 'invalid_input' });
    expect(fetch).not.toHaveBeenCalled();
  });

  const throwing = () => { throw new Error(`${KEY} private`); };
  it.each([
    ['a throwing title getter', () => ({ get title() { return throwing(); }, description: 'Night theme.' })],
    ['a throwing description getter', () => ({ title: 'Dark mode please', get description() { return throwing(); } })],
    ['a proxy whose get trap throws', () => new Proxy({}, { get: throwing })],
    ['a proxy whose has and get traps throw', () => new Proxy({}, { get: throwing, has: throwing, ownKeys: throwing })],
    ['a revoked proxy', () => { const p = Proxy.revocable({}, {}); p.revoke(); return p.proxy; }],
  ])('never rejects and sends nothing when the idea has %s', async (_name, make) => {
    const fetch = vi.fn(() => reply(200, goodBody()));
    const result = await clientWith(fetch).summarize(make());
    expect(result).toEqual({ ok: false, kind: 'invalid_input' });
    expect(fetch).not.toHaveBeenCalled();
    expectSafe(result, 'private');
  });

  it('summarizes an idea whose fields are plain getters that do not throw', async () => {
    const fetch = vi.fn(() => reply(200, goodBody()));
    const idea = { get title() { return 'Dark mode please'; }, get description() { return 'Night theme.'; } };
    expect(await clientWith(fetch).summarize(idea)).toEqual({
      ok: true, summary: 'It asks for a dark theme. It would help at night.',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a status getter that throws', () => ({ get status() { return throwing(); } })],
    ['a body getter that throws', () => ({ status: 200, get body() { return throwing(); } })],
    ['a text() that throws synchronously', () => ({ status: 200, text: throwing })],
    ['no text() at all', () => ({ status: 200 })],
    ['null', () => null],
  ])('never rejects when the answer has %s', async (_name, make) => {
    const fetch = vi.fn(() => Promise.resolve(make()));
    const result = await clientWith(fetch).summarize(IDEA);
    expect(result.ok).toBe(false);
    expect(['network', 'http']).toContain(result.kind);
    expect(fetch).toHaveBeenCalledTimes(1);
    expectSafe(result, 'private');
  });

  it('still summarizes a valid idea passed as a plain object', async () => {
    const fetch = vi.fn(() => reply(200, goodBody()));
    const result = await clientWith(fetch).summarize({ title: 'Dark mode please', description: 'Night theme.' });
    expect(result).toEqual({ ok: true, summary: 'It asks for a dark theme. It would help at night.' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('exports frozen failure kinds', () => {
    expect(Object.isFrozen(FAILURE_KINDS)).toBe(true);
    expect(Object.values(FAILURE_KINDS).sort()).toEqual(
      ['bad_json', 'cut_off', 'empty', 'http', 'invalid_input', 'network', 'timeout', 'too_long'],
    );
  });
});

describe('createClaudeClient time limit', () => {
  it('times out a fetch that never answers (real signal) after timeoutMs', async () => {
    const fetch = hangingFetch();
    const result = await clientWith(fetch, { timeoutMs: 30 }).summarize(IDEA);
    expect(result).toEqual({ ok: false, kind: 'timeout' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('times out a fetch that ignores the abort signal, at 10 seconds by default', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(() => new Promise(() => {}));
    const pending = clientWith(fetch).summarize(IDEA);
    let settled = false;
    pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(9999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('times out when the headers arrive but the body never finishes', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(() => Promise.resolve({ status: 200, text: () => new Promise(() => {}) }));
    const pending = clientWith(fetch).summarize(IDEA);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('releases a stalled body on timeout: cancels it and aborts the request', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => Promise.resolve());
    let signal;
    const fetch = vi.fn((_url, init) => {
      signal = init.signal;
      return Promise.resolve({ status: 200, body: { cancel }, text: () => new Promise(() => {}) });
    });
    const pending = clientWith(fetch, { timeoutMs: 20 }).summarize(IDEA);
    await vi.advanceTimersByTimeAsync(19);
    expect(cancel).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('releases a stalled body on timeout even when canceling it throws or rejects', async () => {
    vi.useFakeTimers();
    for (const cancel of [() => { throw new Error(KEY); }, () => Promise.reject(new Error(KEY))]) {
      let signal;
      const fetch = vi.fn((_url, init) => {
        signal = init.signal;
        return Promise.resolve({ status: 200, body: { cancel }, text: () => new Promise(() => {}) });
      });
      const pending = clientWith(fetch, { timeoutMs: 20 }).summarize(IDEA);
      await vi.advanceTimersByTimeAsync(20);
      expect(await pending).toEqual({ ok: false, kind: 'timeout' });
      expect(signal.aborted).toBe(true);
    }
  });

  it('only aborts on timeout while the headers have not arrived (nothing to cancel yet)', async () => {
    vi.useFakeTimers();
    let signal;
    const fetch = vi.fn((_url, init) => { signal = init.signal; return new Promise(() => {}); });
    const pending = clientWith(fetch, { timeoutMs: 20 }).summarize(IDEA);
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(signal.aborted).toBe(true);
  });

  // Real Response objects: reading one locks its body, so the timer must cancel
  // through the reader it reads with, not through response.body.cancel().
  const stalledResponse = (firstChunk) => {
    const seen = { canceled: 0, signal: undefined };
    const body = new ReadableStream({
      start(controller) {
        if (firstChunk !== undefined) controller.enqueue(new TextEncoder().encode(firstChunk));
      },
      pull() { return new Promise(() => {}); },
      cancel() { seen.canceled++; },
    });
    const response = new Response(body, { status: 200 });
    // Ignores the abort signal, so only canceling the body can release it.
    const fetch = vi.fn((_url, init) => { seen.signal = init.signal; return Promise.resolve(response); });
    return { seen, fetch, response };
  };

  it.each([
    ['a body that never sends anything', undefined],
    ['a body that sends part of the answer and then stalls', '{"stop_reason":"end_turn","content":[{"type":"text",'],
  ])('cancels a real stalled Response body on timeout: %s', async (_name, firstChunk) => {
    vi.useFakeTimers();
    const { seen, fetch } = stalledResponse(firstChunk);
    const pending = clientWith(fetch, { timeoutMs: 20 }).summarize(IDEA);
    await vi.advanceTimersByTimeAsync(19);
    expect(seen.canceled).toBe(0);
    expect(seen.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(seen.canceled).toBe(1);
    expect(seen.signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('cancels a real Response body that arrives after the timeout', async () => {
    vi.useFakeTimers();
    let canceled = 0;
    const body = new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { canceled++; } });
    const fetch = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(new Response(body, { status: 200 })), 50)));
    const pending = clientWith(fetch, { timeoutMs: 20 }).summarize(IDEA);
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(canceled).toBe(1);
  });

  it('reads a real Response body that finishes in time, split over several chunks', async () => {
    vi.useFakeTimers();
    const json = JSON.stringify(goodBody('Ça marche très bien. Deux phrases.'));
    const bytes = new TextEncoder().encode(json);
    let canceled = 0;
    const body = new ReadableStream({
      start(controller) {
        // Split inside the two-byte ç so decoding across chunks is exercised.
        const cut = json.indexOf('Ç') + 1;
        controller.enqueue(bytes.slice(0, cut));
        setTimeout(() => { controller.enqueue(bytes.slice(cut)); controller.close(); }, 10);
      },
      cancel() { canceled++; },
    });
    const fetch = vi.fn(() => Promise.resolve(new Response(body, { status: 200 })));
    const pending = clientWith(fetch, { timeoutMs: 20 }).summarize(IDEA);
    await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toEqual({ ok: true, summary: 'Ça marche très bien. Deux phrases.' });
    expect(canceled).toBe(0);
  });

  it('times out when the body read rejects because the signal aborted', async () => {
    const fetch = vi.fn((_url, { signal }) =>
      Promise.resolve({
        status: 200,
        text: () => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
      }));
    const result = await clientWith(fetch, { timeoutMs: 30 }).summarize(IDEA);
    expect(result).toEqual({ ok: false, kind: 'timeout' });
  });

  it('does not read an answer that arrives after the timeout, and releases it', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => Promise.resolve());
    const text = vi.fn();
    let signal;
    const fetch = vi.fn((_url, init) => {
      signal = init.signal;
      return new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: { cancel }, text }), 50));
    });
    const pending = clientWith(fetch, { timeoutMs: 20 }).summarize(IDEA);
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(text).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(signal.aborted).toBe(true);
  });
});

describe('createClaudeClient releases unread answers', () => {
  const unread = (status, type) => {
    const seen = { signal: undefined, cancel: vi.fn(() => Promise.resolve()), text: vi.fn() };
    const fetch = vi.fn((_url, init) => {
      seen.signal = init.signal;
      return Promise.resolve({ status, type, body: { cancel: seen.cancel }, text: seen.text });
    });
    return { seen, fetch };
  };

  it.each([302, 429, 500])('cancels the body and aborts for status %i', async (status) => {
    const { seen, fetch } = unread(status);
    expect(await clientWith(fetch).summarize(IDEA)).toEqual({ ok: false, kind: 'http', status });
    expect(seen.cancel).toHaveBeenCalledTimes(1);
    expect(seen.signal.aborted).toBe(true);
    expect(seen.text).not.toHaveBeenCalled();
  });

  it('still fails safely when canceling the body throws or rejects', async () => {
    const throwing = () => Promise.resolve({ status: 503, body: { cancel: () => { throw new Error(KEY); } } });
    const rejecting = () => Promise.resolve({ status: 503, body: { cancel: () => Promise.reject(new Error(KEY)) } });
    expect(await clientWith(throwing).summarize(IDEA)).toEqual({ ok: false, kind: 'http', status: 503 });
    expect(await clientWith(rejecting).summarize(IDEA)).toEqual({ ok: false, kind: 'http', status: 503 });
  });

  it('does not cancel a 200 answer it reads', async () => {
    const cancel = vi.fn();
    const fetch = () => Promise.resolve({
      status: 200,
      body: { cancel },
      text: () => Promise.resolve(JSON.stringify(goodBody())),
    });
    expect((await clientWith(fetch).summarize(IDEA)).ok).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
  });
});

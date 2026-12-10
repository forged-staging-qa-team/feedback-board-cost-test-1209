import { describe, it, expect, vi, afterEach } from 'vitest';
import { createPostmarkMailer, POSTMARK_URL, FAILURE_KINDS } from '../src/postmark.js';

const TOKEN = 'tok-SECRET-1234';
const FROM = 'board-sender@example.com';
const TO = 'admin-person@example.org';
const SUBJECT = 'New idea: Dark mode';
const TEXT_BODY = 'Someone wrote: please add dark mode, unique-body-text';
const mail = { to: TO, subject: SUBJECT, textBody: TEXT_BODY };

const reply = (status, body) =>
  Promise.resolve({
    status,
    ok: status >= 200 && status < 300,
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  });
const okBody = { ErrorCode: 0, Message: 'OK', To: TO };

function mailerWith(fetch, opts = {}) {
  return createPostmarkMailer({ token: TOKEN, from: FROM, fetch, ...opts });
}

// A fetch that never answers but rejects when its signal aborts, like real fetch.
const hangingFetch = () =>
  vi.fn(
    (_url, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
  );

// Every secret and personal value a failure must not leak.
function expectSafe(failure) {
  const dump = JSON.stringify(failure);
  for (const secret of [TOKEN, FROM, TO, 'admin-person', 'board-sender', SUBJECT, 'unique-body-text']) {
    expect(dump).not.toContain(secret);
  }
  for (const key of Object.keys(failure)) {
    expect(['ok', 'kind', 'status', 'errorCode']).toContain(key);
  }
}

afterEach(() => vi.useRealTimers());

describe('createPostmarkMailer request', () => {
  it('makes exactly one POST with the headers and a plain-text JSON body', async () => {
    const fetch = vi.fn(() => reply(200, okBody));
    await mailerWith(fetch).send(mail);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://api.postmarkapp.com/email');
    expect(url).toBe(POSTMARK_URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': TOKEN,
    });
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      From: FROM,
      To: TO,
      Subject: SUBJECT,
      TextBody: TEXT_BODY,
      MessageStream: 'outbound',
    });
    expect(body).not.toHaveProperty('HtmlBody');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('resolves { ok: true } on a 2xx answer with ErrorCode 0', async () => {
    const result = await mailerWith(() => reply(200, okBody)).send(mail);
    expect(result).toEqual({ ok: true });
  });
});

describe('createPostmarkMailer failures', () => {
  // A fake fetch that follows redirects the way real fetch does unless told not to:
  // with the default 'follow' it resends to the Location and returns that 2xx answer.
  const redirectingFetch = (status) =>
    vi.fn((_url, init) => {
      const redirect = init.redirect ?? 'follow';
      if (redirect === 'error') return Promise.reject(new TypeError(`redirect to ${TO}`));
      if (redirect === 'manual') {
        return reply(status, `<a href="https://elsewhere.example/${TOKEN}">moved</a>`);
      }
      return reply(200, okBody);
    });

  it('asks fetch not to follow redirects and still succeeds on a direct 2xx answer', async () => {
    const fetch = vi.fn(() => reply(200, okBody));
    const result = await mailerWith(fetch).send(mail);
    expect(fetch.mock.calls[0][1].redirect).toBe('manual');
    expect(result).toEqual({ ok: true });
  });

  it.each([301, 302, 303, 307, 308])(
    'reports a %i redirect as an http failure instead of following it',
    async (status) => {
      const fetch = redirectingFetch(status);
      const result = await mailerWith(fetch).send(mail);
      expect(result).toEqual({ ok: false, kind: 'http', status });
      expectSafe(result);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('reports an opaque redirect answer (status 0) as an http failure', async () => {
    const fetch = vi.fn(() =>
      Promise.resolve({ type: 'opaqueredirect', status: 0, ok: false, text: () => Promise.resolve('') }),
    );
    const result = await mailerWith(fetch).send(mail);
    expect(result).toEqual({ ok: false, kind: 'http', status: 0 });
    expectSafe(result);
  });

  it('reports a non-2xx status with the status and Postmark ErrorCode', async () => {
    const fetch = vi.fn(() => reply(422, { ErrorCode: 300, Message: `bad address ${TO}` }));
    const result = await mailerWith(fetch).send(mail);
    expect(result).toEqual({ ok: false, kind: 'http', status: 422, errorCode: 300 });
    expectSafe(result);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports a non-2xx status whose body is not JSON', async () => {
    const result = await mailerWith(() => reply(500, `<html>${TOKEN} ${TO}</html>`)).send(mail);
    expect(result).toEqual({ ok: false, kind: 'http', status: 500 });
    expectSafe(result);
  });

  it('reports a 2xx answer with a non-zero ErrorCode', async () => {
    const result = await mailerWith(() =>
      reply(200, { ErrorCode: 406, Message: `inactive ${TO}` }),
    ).send(mail);
    expect(result).toEqual({ ok: false, kind: 'postmark', status: 200, errorCode: 406 });
    expectSafe(result);
  });

  it('reports a 2xx answer without a numeric ErrorCode as a failure', async () => {
    const result = await mailerWith(() => reply(200, { Message: 'OK' })).send(mail);
    expect(result).toEqual({ ok: false, kind: 'postmark', status: 200 });
  });

  it.each(['<html>oops</html>', '', 'null', '[1]'])('reports a 2xx body that is not JSON: %j', async (body) => {
    const result = await mailerWith(() => reply(200, body)).send(mail);
    expect(result).toEqual({ ok: false, kind: 'bad_json', status: 200 });
    expectSafe(result);
  });

  it('reports a network error without its message', async () => {
    const fetch = vi.fn(() => Promise.reject(new TypeError(`fetch failed for ${TO} with ${TOKEN}`)));
    const result = await mailerWith(fetch).send(mail);
    expect(result).toEqual({ ok: false, kind: 'network' });
    expectSafe(result);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports a body that fails while being read as a network failure', async () => {
    const fetch = () =>
      Promise.resolve({ status: 200, text: () => Promise.reject(new Error(TOKEN)) });
    const result = await mailerWith(fetch).send(mail);
    expect(result).toEqual({ ok: false, kind: 'network', status: 200 });
    expectSafe(result);
  });

  it('aborts and reports a timeout when Postmark has not answered', async () => {
    const fetch = hangingFetch();
    const result = await mailerWith(fetch, { timeoutMs: 20 }).send(mail);
    expect(result).toEqual({ ok: false, kind: 'timeout' });
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expectSafe(result);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('times out after 5 seconds by default and never retries', async () => {
    vi.useFakeTimers();
    const fetch = hangingFetch();
    const pending = mailerWith(fetch).send(mail);
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('times out even when fetch ignores the abort signal', async () => {
    const fetch = vi.fn(() => new Promise(() => {}));
    const result = await mailerWith(fetch, { timeoutMs: 20 }).send(mail);
    expect(result).toEqual({ ok: false, kind: 'timeout' });
  });

  it('times out when the body never finishes arriving', async () => {
    const fetch = () => Promise.resolve({ status: 200, text: () => new Promise(() => {}) });
    const result = await mailerWith(fetch, { timeoutMs: 20 }).send(mail);
    expect(result).toEqual({ ok: false, kind: 'timeout' });
  });

  it('only uses the documented failure kinds', () => {
    expect(Object.values(FAILURE_KINDS).sort()).toEqual(
      ['bad_json', 'http', 'network', 'postmark', 'timeout'],
    );
  });
});

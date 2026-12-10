// Postmark mailer: sends one plain-text email per call, one attempt, no retries,
// no queue and no stored state.
//
// send() never rejects. It resolves to either
//   { ok: true }
// or
//   { ok: false, kind, status?, errorCode? }
// Redirects are never followed: a 3xx answer is an http failure.
// where kind is one of FAILURE_KINDS. The failure holds only those safe facts
// (never the token, the addresses, the email text or any error message), so a
// caller can log it as is.

export const POSTMARK_URL = 'https://api.postmarkapp.com/email';

export const FAILURE_KINDS = Object.freeze({
  timeout: 'timeout', // no complete answer within timeoutMs; the call was aborted
  network: 'network', // fetch failed before an answer arrived
  http: 'http', // the HTTP status was not 2xx
  badJson: 'bad_json', // the answer body was not a JSON object
  postmark: 'postmark', // 2xx, but Postmark's ErrorCode was not 0
});

const fail = (kind, extra = {}) => ({ ok: false, kind, ...extra });

export function createPostmarkMailer({
  token,
  from,
  fetch = globalThis.fetch,
  timeoutMs = 5000,
} = {}) {
  async function send({ to, subject, textBody }) {
    const controller = new AbortController();
    let timedOut = false;
    let timer;
    // The timer also rejects, so a fetch that ignores the abort signal still times out.
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    timeout.catch(() => {});

    const attempt = async () => {
      let response;
      try {
        response = await fetch(POSTMARK_URL, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'X-Postmark-Server-Token': token,
          },
          body: JSON.stringify({
            From: from,
            To: to,
            Subject: subject,
            TextBody: textBody,
            MessageStream: 'outbound',
          }),
          signal: controller.signal,
          // Never follow a redirect: following would resend the token and the
          // email to another address. A 3xx answer is reported as an http failure.
          redirect: 'manual',
        });
      } catch {
        return fail(timedOut ? FAILURE_KINDS.timeout : FAILURE_KINDS.network);
      }

      let text;
      try {
        text = await response.text();
      } catch {
        return fail(timedOut ? FAILURE_KINDS.timeout : FAILURE_KINDS.network, {
          status: response.status,
        });
      }

      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
      const isObject = data !== null && typeof data === 'object' && !Array.isArray(data);
      const errorCode = isObject && Number.isInteger(data.ErrorCode) ? data.ErrorCode : undefined;

      if (!(response.status >= 200 && response.status < 300)) {
        return fail(FAILURE_KINDS.http, {
          status: response.status,
          ...(errorCode !== undefined && { errorCode }),
        });
      }
      if (!isObject) return fail(FAILURE_KINDS.badJson, { status: response.status });
      if (errorCode !== 0) {
        // A missing or non-numeric ErrorCode is not a confirmed send either.
        return fail(FAILURE_KINDS.postmark, {
          status: response.status,
          ...(errorCode !== undefined && { errorCode }),
        });
      }
      return { ok: true };
    };

    try {
      return await Promise.race([attempt(), timeout]);
    } catch {
      return fail(FAILURE_KINDS.timeout);
    } finally {
      clearTimeout(timer);
    }
  }

  return { send };
}

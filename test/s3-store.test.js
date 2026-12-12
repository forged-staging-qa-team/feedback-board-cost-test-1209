import { describe, it, expect, vi, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { createS3Store, FAILURE_KINDS } from '../src/s3-store.js';
import { MAX_PICTURE_BYTES } from '../src/picture-settings.js';

// Records what the store passes to the SDK's S3Client; the real class still runs.
const clientConfigs = vi.hoisted(() => []);
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal();
  class RecordingS3Client extends actual.S3Client {
    constructor(config) {
      super(config);
      clientConfigs.push(config);
    }
  }
  return { ...actual, S3Client: RecordingS3Client };
});

const BUCKET = 'secret-bucket-name';
const KEY = 'pictures/private-object-key';
const ACCESS = 'AKIASECRETACCESSKEY1';
const SECRET = 'wJalrSECRETsecretKEYvalue/abc';
const ERROR_MESSAGE = 'boom-sdk-error-message';

function fakeClient(impl) {
  const calls = [];
  return {
    calls,
    send: vi.fn((command, options) => {
      calls.push({ command, options });
      return impl(command, options);
    }),
  };
}

function storeWith(client, extra = {}) {
  return createS3Store({
    bucket: BUCKET,
    region: 'eu-west-1',
    accessKeyId: ACCESS,
    secretAccessKey: SECRET,
    client,
    ...extra,
  });
}

function expectSafe(result) {
  const text = JSON.stringify(result);
  for (const secret of [ACCESS, SECRET, BUCKET, KEY, ERROR_MESSAGE]) {
    expect(text).not.toContain(secret);
  }
  expect(Object.keys(result).every((k) => ['ok', 'kind', 'status'].includes(k))).toBe(true);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('FAILURE_KINDS', () => {
  it('is frozen and has the documented kinds', () => {
    expect(Object.isFrozen(FAILURE_KINDS)).toBe(true);
    expect(Object.values(FAILURE_KINDS)).toEqual(
      expect.arrayContaining(['timeout', 'not_found', 'too_large', 'http', 'network']),
    );
  });
});

describe('put', () => {
  it('sends one PutObject with bucket, key, bytes, content type and no ACL', async () => {
    const client = fakeClient(async () => ({}));
    const body = Buffer.from([1, 2, 3]);
    const result = await storeWith(client).put({ key: KEY, body, contentType: 'image/png' });
    expect(result).toEqual({ ok: true });
    expect(client.calls).toHaveLength(1);
    const { command, options } = client.calls[0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toEqual({
      Bucket: BUCKET,
      Key: KEY,
      Body: body,
      ContentType: 'image/png',
    });
    expect(command.input).not.toHaveProperty('ACL');
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('resolves a failure with only the status when S3 answers with an error', async () => {
    const client = fakeClient(async () => {
      throw Object.assign(new Error(ERROR_MESSAGE), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    });
    const result = await storeWith(client).put({ key: KEY, body: Buffer.from('x'), contentType: 'image/png' });
    expect(result).toEqual({ ok: false, kind: 'http', status: 403 });
    expectSafe(result);
    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it('resolves a network failure when the client throws', async () => {
    const client = fakeClient(async () => { throw new Error(`${ERROR_MESSAGE} ${KEY} ${SECRET}`); });
    const result = await storeWith(client).put({ key: KEY, body: Buffer.from('x'), contentType: 'image/png' });
    expect(result).toEqual({ ok: false, kind: 'network' });
    expectSafe(result);
  });

  it('resolves a network failure when the client throws a non-error', async () => {
    const client = fakeClient(() => { throw SECRET; });
    const result = await storeWith(client).put({ key: KEY });
    expect(result).toEqual({ ok: false, kind: 'network' });
  });

  it('times out after 20 seconds even when the client ignores the abort', async () => {
    vi.useFakeTimers();
    const client = fakeClient(() => new Promise(() => {}));
    const pending = storeWith(client).put({ key: KEY, body: Buffer.from('x'), contentType: 'image/png' });
    await vi.advanceTimersByTimeAsync(19999);
    let settled = false;
    pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toEqual({ ok: false, kind: 'timeout' });
    expectSafe(result);
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(client.calls[0].options.abortSignal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer running after success or failure', async () => {
    vi.useFakeTimers();
    await storeWith(fakeClient(async () => ({}))).put({ key: KEY });
    expect(vi.getTimerCount()).toBe(0);
    await storeWith(fakeClient(async () => { throw new Error('x'); })).put({ key: KEY });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('get', () => {
  it('sends one GetObject and resolves the bytes with the content type', async () => {
    const bytes = Buffer.from([9, 8, 7, 6]);
    const client = fakeClient(async () => ({
      Body: Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]),
      ContentType: 'image/jpeg',
      ContentLength: 4,
    }));
    const result = await storeWith(client).get({ key: KEY });
    expect(result.ok).toBe(true);
    expect(Buffer.isBuffer(result.body)).toBe(true);
    expect([...result.body]).toEqual([9, 8, 7, 6]);
    expect(result.contentType).toBe('image/jpeg');
    expect(client.calls).toHaveLength(1);
    const { command, options } = client.calls[0];
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('reads an SDK-style body with transformToByteArray', async () => {
    const client = fakeClient(async () => ({
      Body: { transformToByteArray: async () => new Uint8Array([1, 2]) },
      ContentType: 'image/png',
    }));
    const result = await storeWith(client).get({ key: KEY });
    expect(result.ok).toBe(true);
    expect([...result.body]).toEqual([1, 2]);
  });

  it('resolves not_found for NoSuchKey', async () => {
    const client = fakeClient(async () => {
      throw Object.assign(new Error(ERROR_MESSAGE), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
    });
    const result = await storeWith(client).get({ key: KEY });
    expect(result).toEqual({ ok: false, kind: 'not_found' });
    expectSafe(result);
  });

  it('resolves not_found for a bare 404', async () => {
    const client = fakeClient(async () => {
      throw Object.assign(new Error(ERROR_MESSAGE), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    });
    expect(await storeWith(client).get({ key: KEY })).toEqual({ ok: false, kind: 'not_found' });
  });

  it('refuses a body over the picture limit while streaming and releases it', async () => {
    const big = Readable.from([Buffer.alloc(MAX_PICTURE_BYTES), Buffer.alloc(1)]);
    const client = fakeClient(async () => ({ Body: big, ContentType: 'image/png' }));
    const result = await storeWith(client).get({ key: KEY });
    expect(result).toEqual({ ok: false, kind: 'too_large' });
    expect(big.destroyed).toBe(true);
  });

  it('refuses a declared length over the limit without reading the body', async () => {
    const body = Readable.from([Buffer.from('x')]);
    const client = fakeClient(async () => ({
      Body: body,
      ContentType: 'image/png',
      ContentLength: MAX_PICTURE_BYTES + 1,
    }));
    const result = await storeWith(client).get({ key: KEY });
    expect(result).toEqual({ ok: false, kind: 'too_large' });
    expect(body.destroyed).toBe(true);
  });

  it('accepts a body of exactly the limit', async () => {
    const client = fakeClient(async () => ({
      Body: Readable.from([Buffer.alloc(MAX_PICTURE_BYTES)]),
      ContentType: 'image/png',
    }));
    const result = await storeWith(client).get({ key: KEY });
    expect(result.ok).toBe(true);
    expect(result.body.length).toBe(MAX_PICTURE_BYTES);
  });

  it('resolves a failure when the body stream errors', async () => {
    const body = new Readable({ read() { this.destroy(new Error(ERROR_MESSAGE)); } });
    const client = fakeClient(async () => ({ Body: body, ContentType: 'image/png' }));
    const result = await storeWith(client).get({ key: KEY });
    expect(result).toEqual({ ok: false, kind: 'network' });
    expectSafe(result);
  });

  it('resolves a failure when the client throws', async () => {
    const client = fakeClient(async () => { throw new Error(`${ERROR_MESSAGE} ${BUCKET}`); });
    const result = await storeWith(client).get({ key: KEY });
    expect(result).toEqual({ ok: false, kind: 'network' });
    expectSafe(result);
  });

  it('times out after 10 seconds when the client never answers and ignores the abort', async () => {
    vi.useFakeTimers();
    const client = fakeClient(() => new Promise(() => {}));
    const pending = storeWith(client).get({ key: KEY });
    await vi.advanceTimersByTimeAsync(10000);
    const result = await pending;
    expect(result).toEqual({ ok: false, kind: 'timeout' });
    expectSafe(result);
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(client.calls[0].options.abortSignal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out when the body stalls and releases the stream', async () => {
    vi.useFakeTimers();
    const body = new Readable({ read() { /* never delivers */ } });
    const client = fakeClient(async () => ({ Body: body, ContentType: 'image/png' }));
    const pending = storeWith(client).get({ key: KEY });
    await vi.advanceTimersByTimeAsync(9999);
    expect(body.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toEqual({ ok: false, kind: 'timeout' });
    expect(body.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out when the body ignores a destroy and never ends', async () => {
    vi.useFakeTimers();
    const body = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
    const client = fakeClient(async () => ({ Body: body }));
    const pending = storeWith(client).get({ key: KEY });
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honors shortened timeouts', async () => {
    const client = fakeClient(() => new Promise(() => {}));
    const store = storeWith(client, { getTimeoutMs: 20, putTimeoutMs: 20 });
    expect(await store.get({ key: KEY })).toEqual({ ok: false, kind: 'timeout' });
    expect(await store.put({ key: KEY })).toEqual({ ok: false, kind: 'timeout' });
    expect(await store.delete({ key: KEY })).toEqual({ ok: false, kind: 'timeout' });
  });
});

describe('delete', () => {
  it('sends one DeleteObject', async () => {
    const client = fakeClient(async () => ({}));
    const result = await storeWith(client).delete({ key: KEY });
    expect(result).toEqual({ ok: true });
    expect(client.calls).toHaveLength(1);
    const { command, options } = client.calls[0];
    expect(command).toBeInstanceOf(DeleteObjectCommand);
    expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('resolves a failure when the client throws', async () => {
    const client = fakeClient(async () => { throw new Error(`${ERROR_MESSAGE} ${KEY}`); });
    const result = await storeWith(client).delete({ key: KEY });
    expect(result).toEqual({ ok: false, kind: 'network' });
    expectSafe(result);
  });

  it('times out after 10 seconds', async () => {
    vi.useFakeTimers();
    const client = fakeClient(() => new Promise(() => {}));
    const pending = storeWith(client).delete({ key: KEY });
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('default client', () => {
  it('uses only the four settings: static credentials, the region and one attempt', () => {
    clientConfigs.length = 0;
    createS3Store({
      bucket: BUCKET,
      region: 'eu-west-1',
      accessKeyId: ACCESS,
      secretAccessKey: SECRET,
    });
    expect(clientConfigs).toEqual([
      {
        region: 'eu-west-1',
        credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET },
        maxAttempts: 1,
      },
    ]);
  });

  it('builds no SDK client when one is injected', () => {
    clientConfigs.length = 0;
    storeWith(fakeClient(async () => ({})));
    expect(clientConfigs).toEqual([]);
  });
});

// Finding 1: a Web ReadableStream body (what the SDK returns outside Node) is
// read through a locked reader, so on timeout the reader itself must be
// canceled and released, not the locked stream.
describe('get with a Web ReadableStream body', () => {
  function webStream({ chunks = [], stall = true } = {}) {
    const state = { cancelled: false };
    const queue = [...chunks];
    const stream = new ReadableStream({
      pull(controller) {
        if (queue.length) {
          controller.enqueue(queue.shift());
          return undefined;
        }
        if (stall) return new Promise(() => {});
        controller.close();
        return undefined;
      },
      cancel() { state.cancelled = true; },
    });
    return { stream, state };
  }

  it('cancels and unlocks a stalled stream on timeout', async () => {
    vi.useFakeTimers();
    const { stream, state } = webStream();
    const client = fakeClient(async () => ({ Body: stream, ContentType: 'image/png' }));
    const pending = storeWith(client).get({ key: KEY });
    await vi.advanceTimersByTimeAsync(9999);
    expect(state.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.cancelled).toBe(true);
    expect(stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a stream that stalls after its first chunk on timeout', async () => {
    vi.useFakeTimers();
    const { stream, state } = webStream({ chunks: [new Uint8Array([1, 2, 3])] });
    const client = fakeClient(async () => ({ Body: stream, ContentType: 'image/png' }));
    const pending = storeWith(client).get({ key: KEY });
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });

  it('cancels and unlocks a stream that passes the picture limit', async () => {
    const { stream, state } = webStream({
      chunks: [new Uint8Array(MAX_PICTURE_BYTES), new Uint8Array(1)],
    });
    const client = fakeClient(async () => ({ Body: stream, ContentType: 'image/png' }));
    expect(await storeWith(client).get({ key: KEY })).toEqual({ ok: false, kind: 'too_large' });
    expect(state.cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });

  it('still reads a complete stream into bytes', async () => {
    const { stream } = webStream({
      chunks: [new Uint8Array([4, 5]), new Uint8Array([6])],
      stall: false,
    });
    const client = fakeClient(async () => ({ Body: stream, ContentType: 'image/webp' }));
    const result = await storeWith(client).get({ key: KEY });
    expect(result.ok).toBe(true);
    expect([...result.body]).toEqual([4, 5, 6]);
    expect(result.contentType).toBe('image/webp');
    expect(stream.locked).toBe(false);
  });

  it('closes a plain async iterator body that stalls, on timeout', async () => {
    vi.useFakeTimers();
    const closed = vi.fn(async () => ({ done: true }));
    const body = {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: closed }),
    };
    const client = fakeClient(async () => ({ Body: body }));
    const pending = storeWith(client).get({ key: KEY });
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

// Finding 3: an async generator that awaits a stalled operation cannot be
// closed with return(), which waits behind the pending next(). On timeout the
// body that feeds it must be released too (cancel or destroy), whatever the
// iterator offers.
describe('get with an async-iterable body that has its own release', () => {
  function stalledGenerator() {
    const state = { closed: false };
    let unblock;
    const blocked = new Promise((resolve) => { unblock = resolve; });
    async function* source() {
      try {
        await blocked;
        yield new Uint8Array([1]);
      } finally {
        state.closed = true;
      }
    }
    return { iterator: source(), unblock, state };
  }

  async function timeOut(body) {
    vi.useFakeTimers();
    const client = fakeClient(async () => ({ Body: body }));
    const pending = storeWith(client).get({ key: KEY });
    await vi.advanceTimersByTimeAsync(9999);
    const early = await Promise.race([pending, Promise.resolve('pending')]);
    expect(early).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  }

  it('cancels the body of a stalled generator on timeout', async () => {
    const { iterator, unblock, state } = stalledGenerator();
    const cancel = vi.fn(() => unblock());
    await timeOut({ [Symbol.asyncIterator]: () => iterator, cancel });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(state.closed).toBe(true);
  });

  it('destroys the body of a stalled generator on timeout', async () => {
    const { iterator, unblock, state } = stalledGenerator();
    const destroy = vi.fn(() => unblock());
    await timeOut({ [Symbol.asyncIterator]: () => iterator, destroy });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(state.closed).toBe(true);
  });

  it('cancels a cancellable body whose iterator has no return()', async () => {
    const cancel = vi.fn();
    await timeOut({
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
      cancel,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels a cancellable body read through transformToByteArray on timeout', async () => {
    const cancel = vi.fn();
    await timeOut({ transformToByteArray: () => new Promise(() => {}), cancel });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('still reads a complete generator body and does not cancel it', async () => {
    async function* source() {
      yield new Uint8Array([7, 8]);
      yield new Uint8Array([9]);
    }
    const cancel = vi.fn();
    const client = fakeClient(async () => ({
      Body: { [Symbol.asyncIterator]: () => source(), cancel },
      ContentType: 'image/gif',
    }));
    const result = await storeWith(client).get({ key: KEY });
    expect(result.ok).toBe(true);
    expect([...result.body]).toEqual([7, 8, 9]);
    expect(result.contentType).toBe('image/gif');
    expect(cancel).not.toHaveBeenCalled();
  });
});

// Finding 2: every method resolves a safe failure, whatever it is given or
// whatever the client throws.
describe('never rejects', () => {
  it.each(['put', 'get', 'delete'])('%s resolves a failure for a null argument without sending', async (method) => {
    vi.useFakeTimers();
    const client = fakeClient(async () => ({}));
    const result = await storeWith(client)[method](null);
    expect(result).toEqual({ ok: false, kind: 'network' });
    expect(client.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['put', 'get', 'delete'])('%s resolves a failure when reading the argument throws', async (method) => {
    const client = fakeClient(async () => ({}));
    const arg = { get key() { throw new Error(`${ERROR_MESSAGE} ${SECRET}`); } };
    const result = await storeWith(client)[method](arg);
    expect(result).toEqual({ ok: false, kind: 'network' });
    expectSafe(result);
  });

  it.each(['put', 'get', 'delete'])('%s resolves network when the thrown error cannot be inspected', async (method) => {
    vi.useFakeTimers();
    const client = fakeClient(() => {
      throw { get $metadata() { throw new Error(ERROR_MESSAGE); }, get name() { throw new Error(ERROR_MESSAGE); } };
    });
    const result = await storeWith(client, { getTimeoutMs: 100, putTimeoutMs: 100 })[method]({ key: KEY });
    expect(result).toEqual({ ok: false, kind: 'network' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['put', 'get', 'delete'])('%s still succeeds with a normal argument', async (method) => {
    const client = fakeClient(async () => ({ Body: Buffer.from([1]), ContentType: 'image/png' }));
    const result = await storeWith(client)[method]({ key: KEY, body: Buffer.from([1]), contentType: 'image/png' });
    expect(result.ok).toBe(true);
  });

  it('the factory accepts a null options object', () => {
    expect(() => createS3Store(null)).not.toThrow();
  });
});

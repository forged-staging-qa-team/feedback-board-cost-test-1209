// Private S3 picture store: put, get and delete one object per call. One attempt
// per call, no retries, no stored state. The bucket stays private: no ACL and no
// public-read setting is ever sent.
//
// put, get and delete never reject. Each resolves to { ok: true, ... } or
//   { ok: false, kind, status? }
// where kind is one of FAILURE_KINDS. A failure holds only those safe facts
// (never a key, the bucket, the object key, the body or an SDK error message),
// so a caller can log it as is.
//
// Keys are chosen by the caller; this module does no picture checking and no key
// generation.
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { MAX_PICTURE_BYTES } from './picture-settings.js';

export const FAILURE_KINDS = Object.freeze({
  timeout: 'timeout', // no complete answer within the time limit; the call was aborted
  notFound: 'not_found', // the object does not exist
  tooLarge: 'too_large', // the stored object is larger than the picture size limit
  http: 'http', // S3 answered with an error status
  network: 'network', // the call failed before a usable answer arrived
});

const fail = (kind, extra = {}) => ({ ok: false, kind, ...extra });

// Never throws, and swallows a rejected promise the call returns.
function safely(fn) {
  try {
    const result = fn();
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    // ignore: the abort signal closes the request anyway
  }
}

// Starts reading a response body. Returns { read(maxBytes), release() }:
// read() resolves the bytes as a Buffer, or null when the body passes maxBytes
// (the body is then released); release() lets go of a body that will not be
// read to the end. release() never throws, and it releases whatever holds the
// body at that moment: a Node stream is destroyed, a Web ReadableStream's
// reader is canceled and its lock released (canceling the locked stream itself
// would fail), and a plain async iterator is closed with return() after the
// body behind it is released too: an async generator awaiting a stalled
// operation only runs return() after that pending step, so the body's own
// cancel() or destroy() is what ends the operation. Before read() starts,
// release() lets go of the body itself.
function startReading(body) {
  const releaseBody = () => {
    if (!body) return;
    if (typeof body.destroy === 'function') safely(() => body.destroy());
    else if (typeof body.cancel === 'function' && !body.locked) safely(() => body.cancel());
  };
  let release = releaseBody;
  let finish = () => {};

  async function read(maxBytes) {
    if (body === undefined || body === null) return Buffer.alloc(0);
    if (body instanceof Uint8Array) {
      return body.byteLength > maxBytes ? null : Buffer.from(body);
    }

    let next;
    if (typeof body.destroy === 'function' && typeof body[Symbol.asyncIterator] === 'function') {
      // Node stream: destroying it also ends a pending iteration.
      const iterator = body[Symbol.asyncIterator]();
      release = () => safely(() => body.destroy());
      next = () => iterator.next();
    } else if (typeof body.getReader === 'function') {
      // Web ReadableStream: hold the reader so release can cancel it.
      const reader = body.getReader();
      release = () => {
        safely(() => reader.cancel());
        safely(() => reader.releaseLock());
      };
      finish = () => safely(() => reader.releaseLock());
      next = () => reader.read();
    } else if (typeof body[Symbol.asyncIterator] === 'function') {
      const iterator = body[Symbol.asyncIterator]();
      release = () => {
        releaseBody();
        safely(() => typeof iterator.return === 'function' && iterator.return());
      };
      next = () => iterator.next();
    } else if (typeof body.transformToByteArray === 'function') {
      const bytes = await body.transformToByteArray();
      return bytes.byteLength > maxBytes ? null : Buffer.from(bytes);
    } else {
      throw new Error('unreadable body');
    }

    try {
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await next();
        if (done) break;
        const bytes = Buffer.from(value);
        total += bytes.byteLength;
        if (total > maxBytes) {
          release();
          return null;
        }
        chunks.push(bytes);
      }
      finish();
      return Buffer.concat(chunks);
    } catch (error) {
      release();
      throw error;
    }
  }

  return { read, release: () => release() };
}

function isNotFound(error) {
  const status = error.$metadata && error.$metadata.httpStatusCode;
  return error.name === 'NoSuchKey' || error.Code === 'NoSuchKey' || status === 404;
}

function errorStatus(error) {
  const status = error.$metadata ? error.$metadata.httpStatusCode : undefined;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

// Turns anything a client throws into safe failure facts. Never throws, even
// for a thrown value whose properties throw when read.
function classify(error) {
  try {
    if (!error || typeof error !== 'object') return fail(FAILURE_KINDS.network);
    if (isNotFound(error)) return fail(FAILURE_KINDS.notFound);
    const status = errorStatus(error);
    return status === undefined
      ? fail(FAILURE_KINDS.network)
      : fail(FAILURE_KINDS.http, { status });
  } catch {
    return fail(FAILURE_KINDS.network);
  }
}

export function createS3Store(options) {
  const {
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    client,
    putTimeoutMs = 20000,
    getTimeoutMs = 10000,
  } = options || {};
  // Static credentials from the settings only: never the default AWS credential
  // chain, files or instance metadata. The SDK's own retries are off.
  const s3 = client || new S3Client({
    region,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 1,
  });

  // Runs work({ signal, track, timedOut }) once under one time limit. Every
  // failure, including a bad argument read inside work, resolves to safe facts.
  // track(reading) registers the body being read so it is released when the
  // call times out. Never rejects.
  async function run(timeoutMs, work) {
    const controller = new AbortController();
    let timedOut = false;
    let timer;
    let reading = null;
    // The timer resolves the race on its own, so a client that ignores the
    // abort signal still times out.
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        safely(() => controller.abort());
        if (reading) reading.release();
        resolve(fail(FAILURE_KINDS.timeout));
      }, timeoutMs);
    });

    const attempt = async () => {
      try {
        return await work({
          signal: controller.signal,
          track: (r) => { reading = r; },
          timedOut: () => timedOut,
        });
      } catch (error) {
        if (timedOut) return fail(FAILURE_KINDS.timeout);
        return classify(error);
      }
    };

    try {
      return await Promise.race([attempt(), timeout]);
    } catch {
      return fail(FAILURE_KINDS.network);
    } finally {
      clearTimeout(timer);
    }
  }

  const send = (command, signal) => s3.send(command, { abortSignal: signal });

  // Arguments are read inside run, so a null or throwing argument is a failure.
  function put(args) {
    return run(putTimeoutMs, async ({ signal }) => {
      const { key, body, contentType } = args;
      await send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }), signal);
      return { ok: true };
    });
  }

  function get(args) {
    return run(getTimeoutMs, async ({ signal, track, timedOut }) => {
      const { key } = args;
      const response = await send(new GetObjectCommand({ Bucket: bucket, Key: key }), signal);
      const reading = startReading(response && response.Body);
      track(reading);
      // An answer that arrives after the timeout won the race is never read.
      if (timedOut()) {
        reading.release();
        return fail(FAILURE_KINDS.timeout);
      }
      if (Number.isFinite(response.ContentLength) && response.ContentLength > MAX_PICTURE_BYTES) {
        reading.release();
        return fail(FAILURE_KINDS.tooLarge);
      }
      const bytes = await reading.read(MAX_PICTURE_BYTES);
      if (bytes === null) return fail(FAILURE_KINDS.tooLarge);
      const contentType = typeof response.ContentType === 'string' && response.ContentType
        ? response.ContentType
        : 'application/octet-stream';
      return { ok: true, body: bytes, contentType };
    });
  }

  function del(args) {
    return run(getTimeoutMs, async ({ signal }) => {
      const { key } = args;
      await send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), signal);
      return { ok: true };
    });
  }

  return { put, get, delete: del };
}

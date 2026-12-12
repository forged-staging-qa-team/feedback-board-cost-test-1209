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

// Lets go of a body stream that will not be read to the end. Never throws.
function releaseBody(body) {
  try {
    let result;
    if (body && typeof body.destroy === 'function') body.destroy();
    else if (body && typeof body.cancel === 'function') result = body.cancel();
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    // ignore: the abort signal closes the request anyway
  }
}

// Reads a response body into a Buffer, stopping as soon as it passes maxBytes.
// Returns the Buffer, or null when the body is too large (the stream is released).
async function readBody(body, maxBytes) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (body instanceof Uint8Array) {
    return body.byteLength > maxBytes ? null : Buffer.from(body);
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of body) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += bytes.byteLength;
      if (total > maxBytes) {
        releaseBody(body);
        return null;
      }
      chunks.push(Buffer.from(bytes));
    }
    return Buffer.concat(chunks);
  }
  if (typeof body.transformToByteArray === 'function') {
    const bytes = await body.transformToByteArray();
    return bytes.byteLength > maxBytes ? null : Buffer.from(bytes);
  }
  throw new Error('unreadable body');
}

function isNotFound(error) {
  if (!error || typeof error !== 'object') return false;
  const status = error.$metadata && error.$metadata.httpStatusCode;
  return error.name === 'NoSuchKey' || error.Code === 'NoSuchKey' || status === 404;
}

function errorStatus(error) {
  const status = error && typeof error === 'object' && error.$metadata
    ? error.$metadata.httpStatusCode
    : undefined;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

export function createS3Store({
  bucket,
  region,
  accessKeyId,
  secretAccessKey,
  client,
  putTimeoutMs = 20000,
  getTimeoutMs = 10000,
} = {}) {
  // Static credentials from the settings only: never the default AWS credential
  // chain, files or instance metadata. The SDK's own retries are off.
  const s3 = client || new S3Client({
    region,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 1,
  });

  // Runs work({ signal, track }) once under one time limit. track(body) registers
  // a body stream so it is released when the call times out. Never rejects.
  async function run(timeoutMs, work) {
    const controller = new AbortController();
    let timedOut = false;
    let timer;
    let body;
    // The timer also rejects, so a client that ignores the abort signal still times out.
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    timeout.catch(() => {});

    const attempt = async () => {
      try {
        return await work({
          signal: controller.signal,
          track: (b) => { body = b; },
          timedOut: () => timedOut,
        });
      } catch (error) {
        if (timedOut) return fail(FAILURE_KINDS.timeout);
        if (isNotFound(error)) return fail(FAILURE_KINDS.notFound);
        const status = errorStatus(error);
        return status === undefined
          ? fail(FAILURE_KINDS.network)
          : fail(FAILURE_KINDS.http, { status });
      }
    };

    try {
      return await Promise.race([attempt(), timeout]);
    } catch {
      releaseBody(body);
      return fail(FAILURE_KINDS.timeout);
    } finally {
      clearTimeout(timer);
    }
  }

  const send = (command, signal) => s3.send(command, { abortSignal: signal });

  async function put({ key, body, contentType } = {}) {
    return run(putTimeoutMs, async ({ signal }) => {
      await send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }), signal);
      return { ok: true };
    });
  }

  async function get({ key } = {}) {
    return run(getTimeoutMs, async ({ signal, track, timedOut }) => {
      const response = await send(new GetObjectCommand({ Bucket: bucket, Key: key }), signal);
      const stream = response && response.Body;
      track(stream);
      // An answer that arrives after the timeout won the race is never read.
      if (timedOut()) {
        releaseBody(stream);
        return fail(FAILURE_KINDS.timeout);
      }
      if (Number.isFinite(response.ContentLength) && response.ContentLength > MAX_PICTURE_BYTES) {
        releaseBody(stream);
        return fail(FAILURE_KINDS.tooLarge);
      }
      let bytes;
      try {
        bytes = await readBody(stream, MAX_PICTURE_BYTES);
      } catch (error) {
        releaseBody(stream);
        throw error;
      }
      if (bytes === null) return fail(FAILURE_KINDS.tooLarge);
      const contentType = typeof response.ContentType === 'string' && response.ContentType
        ? response.ContentType
        : 'application/octet-stream';
      return { ok: true, body: bytes, contentType };
    });
  }

  async function del({ key } = {}) {
    return run(getTimeoutMs, async ({ signal }) => {
      await send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), signal);
      return { ok: true };
    });
  }

  return { put, get, delete: del };
}

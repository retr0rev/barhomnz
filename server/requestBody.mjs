/**
 * Bounded request-body reader for the local HTTP server.
 *
 * Buffers at most `maxBytes` and rejects as soon as either the declared
 * Content-Length or the accumulated streamed bytes exceed the budget. The
 * response can therefore be sent with 413 before an oversized body is
 * retained in memory or reaches authentication/routing.
 */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

export class RequestBodyTooLargeError extends Error {
  constructor(limit, declared) {
    super(`Request body exceeds the ${limit}-byte limit`);
    this.name = 'RequestBodyTooLargeError';
    this.code = 'REQUEST_BODY_TOO_LARGE';
    this.status = 413;
    this.limit = limit;
    this.declared = declared;
  }
}

export function readBodyLimited(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const limit =
      Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_REQUEST_BODY_BYTES;
    const declaredHeader = req.headers?.['content-length'];
    const declaredText = Array.isArray(declaredHeader)
      ? declaredHeader[0]
      : typeof declaredHeader === 'string'
        ? declaredHeader
        : '';
    const hasDeclared = /^\d+$/.test(declaredText);
    const declared = hasDeclared ? Number(declaredText) : null;
    if (declared !== null && Number.isFinite(declared) && declared > limit) {
      req.pause?.();
      // The caller sends a response with Connection: close; keep late stream
      // errors from becoming uncaught while that response is being flushed.
      req.on?.('error', () => {});
      reject(new RequestBodyTooLargeError(limit, declared));
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener?.('data', onData);
      req.removeListener?.('end', onEnd);
      req.removeListener?.('error', onError);
      req.removeListener?.('aborted', onAborted);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > limit || !Number.isSafeInteger(total)) {
        req.pause?.();
        req.on?.('error', () => {});
        fail(new RequestBodyTooLargeError(limit, null));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };
    const onError = (error) => fail(error instanceof Error ? error : new Error(String(error)));
    const onAborted = () => {
      const error = new Error('Request was aborted while reading its body');
      error.code = 'REQUEST_ABORTED';
      fail(error);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

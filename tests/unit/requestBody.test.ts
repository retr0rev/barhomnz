import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { MAX_REQUEST_BODY_BYTES as SHARED_MAX } from '../../shared/validation';
// @ts-expect-error -- server/requestBody.mjs is plain JavaScript with no declaration file
import { MAX_REQUEST_BODY_BYTES, RequestBodyTooLargeError, readBodyLimited } from '../../server/requestBody.mjs';

function mockRequest(chunks: Array<string | Buffer>, headers: Record<string, string> = {}) {
  const req = Readable.from(chunks) as Readable & {
    headers: Record<string, string>;
    pause(): void;
  };
  req.headers = headers;
  return req;
}

describe('readBodyLimited', () => {
  it('uses the same 1 MiB limit as shared validation', () => {
    expect(MAX_REQUEST_BODY_BYTES).toBe(1024 * 1024);
    expect(MAX_REQUEST_BODY_BYTES).toBe(SHARED_MAX);
  });

  it('joins streamed chunks within the limit', async () => {
    const req = mockRequest(['hel', Buffer.from('lo')]);
    await expect(readBodyLimited(req, 5)).resolves.toEqual(Buffer.from('hello'));
  });

  it('rejects a declared oversized Content-Length before reading the stream', async () => {
    let read = false;
    const req = mockRequest([Buffer.from('x')], {
      'content-length': String(MAX_REQUEST_BODY_BYTES + 1),
    });
    req.on('data', () => {
      read = true;
    });
    await expect(readBodyLimited(req)).rejects.toMatchObject({
      code: 'REQUEST_BODY_TOO_LARGE',
      status: 413,
      limit: MAX_REQUEST_BODY_BYTES,
    });
    expect(read).toBe(false);
  });

  it('rejects during streaming when an undeclared body crosses the limit', async () => {
    const req = mockRequest([Buffer.alloc(6, 1), Buffer.alloc(5, 2)]);
    const error = await readBodyLimited(req, 10).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RequestBodyTooLargeError);
    expect(error).toMatchObject({ code: 'REQUEST_BODY_TOO_LARGE', status: 413, limit: 10 });
  });

  it('accepts a body exactly at the limit', async () => {
    const req = mockRequest([Buffer.alloc(4), Buffer.alloc(6)], { 'content-length': '10' });
    await expect(readBodyLimited(req, 10)).resolves.toHaveLength(10);
  });
});

// @vitest-environment node
/**
 * Same-origin mutation guard (I1): pure tests for
 * `checkMutationOrigin` exported from the `/api/*` middleware.
 */
import { describe, expect, it } from 'vitest';
import { checkMutationOrigin, onRequest } from '../../functions/api/_middleware';

const ORIGIN = 'https://shop.example.com';

function post(headers: Record<string, string> = {}, url = `${ORIGIN}/api/products`): Request {
  return new Request(url, { method: 'POST', headers, body: '{}' });
}

describe('checkMutationOrigin', () => {
  it('passes a same-origin JSON POST', () => {
    const request = post({
      origin: ORIGIN,
      'content-type': 'application/json',
    });
    expect(checkMutationOrigin(request)).toBeNull();
  });

  it('rejects a cross-origin Origin header with 403 CSRF_ORIGIN', async () => {
    const response = checkMutationOrigin(
      post({ origin: 'https://evil.example.com', 'content-type': 'application/json' }),
    );
    expect(response?.status).toBe(403);
    await expect(response?.json()).resolves.toEqual({
      error: { code: 'CSRF_ORIGIN', message: 'Cross-origin mutations are not allowed' },
    });
  });

  it('rejects a text/plain mutation with 403 CSRF_CONTENT_TYPE', async () => {
    const response = checkMutationOrigin(post({ 'content-type': 'text/plain' }));
    expect(response?.status).toBe(403);
    await expect(response?.json()).resolves.toEqual({
      error: {
        code: 'CSRF_CONTENT_TYPE',
        message: 'Mutations must be sent as application/json',
      },
    });
  });

  it('rejects a cross-site Sec-Fetch-Site header with 403 CSRF_ORIGIN', async () => {
    const response = checkMutationOrigin(
      post({ 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }),
    );
    expect(response?.status).toBe(403);
    await expect(response?.json()).resolves.toMatchObject({
      error: { code: 'CSRF_ORIGIN' },
    });
  });

  it('allows a Sec-Fetch-Site of none with same-origin JSON', () => {
    const request = post({
      'sec-fetch-site': 'none',
      'content-type': 'application/json; charset=utf-8',
    });
    expect(checkMutationOrigin(request)).toBeNull();
  });

  it('passes GET requests without an Origin header', () => {
    const request = new Request(`${ORIGIN}/api/products`, { method: 'GET' });
    expect(checkMutationOrigin(request)).toBeNull();
  });

  it('passes a no-Origin JSON POST from a non-browser client', () => {
    const request = post({ 'content-type': 'application/json' });
    expect(checkMutationOrigin(request)).toBeNull();
  });

  it('still enforces JSON content-type without Origin/Sec-Fetch-Site', async () => {
    const response = checkMutationOrigin(post({ 'content-type': 'application/x-www-form-urlencoded' }));
    expect(response?.status).toBe(403);
    await expect(response?.json()).resolves.toMatchObject({
      error: { code: 'CSRF_CONTENT_TYPE' },
    });
  });

  it('allows a body-less same-origin POST (e.g. POST /api/backup)', () => {
    const request = new Request(`${ORIGIN}/api/backup`, {
      method: 'POST',
      headers: { origin: ORIGIN },
    });
    expect(checkMutationOrigin(request)).toBeNull();
  });

  it('still rejects a body-less cross-origin POST', async () => {
    const request = new Request(`${ORIGIN}/api/backup`, {
      method: 'POST',
      headers: { origin: 'https://evil.example.com' },
    });
    const response = checkMutationOrigin(request);
    expect(response?.status).toBe(403);
    await expect(response?.json()).resolves.toMatchObject({
      error: { code: 'CSRF_ORIGIN' },
    });
  });
});

describe('middleware auth-before-origin ordering', () => {
  it('returns 401 (not a CSRF 403) when both auth and origin would fail', async () => {
    let nextCalled = false;
    const context = {
      request: post(
        { origin: 'https://evil.example.com', 'content-type': 'text/plain' },
        'https://shop.example.com/api/products',
      ),
      env: { ENVIRONMENT: 'production' },
      data: {},
      next: async () => {
        nextCalled = true;
        return new Response('{}');
      },
    };
    const response = await onRequest(context);
    expect(response.status).toBe(401);
    expect(nextCalled).toBe(false);
  });
});

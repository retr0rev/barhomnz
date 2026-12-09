// @vitest-environment node
/**
 * Task 3 auth tests: a real RSA keypair is generated with WebCrypto
 * in-test, a fake Access JWT is signed with the private key, and the
 * public JWK is injected as the JWKS — `verifyAccessJwt` is exercised
 * end-to-end (RS256 signature included) with zero network access.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  getActor,
  verifyAccessJwt,
  type AccessJwk,
  type AccessJwks,
  type Actor,
  type Env,
} from '../../functions/api/_lib/auth';
import { ApiError } from '../../functions/api/_lib/errors';
import { onRequest } from '../../functions/api/_middleware';

const OWNER_EMAIL = 'owner@example.com';
const KID = 'test-access-key-1';

let privateKey: CryptoKey;
let jwks: AccessJwks;
let nowSeconds: number;

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlEncodeText(text: string): string {
  return base64UrlEncode(new TextEncoder().encode(text));
}

interface TestClaims {
  email?: string;
  exp?: number;
  aud?: string;
  [key: string]: unknown;
}

async function signToken(claims: TestClaims): Promise<string> {
  const header = { alg: 'RS256', typ: 'JWT', kid: KID };
  const signingInput =
    `${base64UrlEncodeText(JSON.stringify(header))}` +
    `.${base64UrlEncodeText(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

function validClaims(overrides: TestClaims = {}): TestClaims {
  return {
    email: OWNER_EMAIL,
    exp: nowSeconds + 3600,
    aud: 'test-app-aud',
    iat: nowSeconds,
    ...overrides,
  };
}

describe('verifyAccessJwt (injected JWKS)', () => {
  beforeAll(async () => {
    nowSeconds = Math.floor(Date.now() / 1000);
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    );
    privateKey = keyPair.privateKey;
    const exported = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
    const publicJwk: AccessJwk = { ...exported, kid: KID, alg: 'RS256', use: 'sig' };
    jwks = { keys: [publicJwk] };
  });

  it('passes a valid token with the matching owner email', async () => {
    const token = await signToken(validClaims());
    await expect(
      verifyAccessJwt(token, { jwks, ownerEmail: OWNER_EMAIL, nowSeconds }),
    ).resolves.toEqual({ email: OWNER_EMAIL });
  });

  it('passes when ACCESS_AUD is set and matches the aud claim', async () => {
    const token = await signToken(validClaims());
    await expect(
      verifyAccessJwt(token, {
        jwks,
        ownerEmail: OWNER_EMAIL,
        audience: 'test-app-aud',
        nowSeconds,
      }),
    ).resolves.toEqual({ email: OWNER_EMAIL });
  });

  it('fails a validly signed token whose email is not the owner (403)', async () => {
    const token = await signToken(validClaims({ email: 'not-the-owner@example.com' }));
    const err = await verifyAccessJwt(token, {
      jwks,
      ownerEmail: OWNER_EMAIL,
      nowSeconds,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
    expect((err as ApiError).code).toBe('FORBIDDEN');
  });

  it('fails a validly signed token with the wrong audience (403)', async () => {
    const token = await signToken(validClaims());
    const err = await verifyAccessJwt(token, {
      jwks,
      ownerEmail: OWNER_EMAIL,
      audience: 'some-other-app',
      nowSeconds,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
    expect((err as ApiError).code).toBe('FORBIDDEN');
  });

  it('fails an expired token (401)', async () => {
    const token = await signToken(validClaims({ exp: nowSeconds - 10 }));
    const err = await verifyAccessJwt(token, {
      jwks,
      ownerEmail: OWNER_EMAIL,
      nowSeconds,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).code).toBe('UNAUTHORIZED');
  });

  it('fails garbage tokens (401)', async () => {
    for (const garbage of ['not-a-jwt', 'a.b', '!!!.@@@.###', '']) {
      const err = await verifyAccessJwt(garbage, {
        jwks,
        ownerEmail: OWNER_EMAIL,
        nowSeconds,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(401);
      expect((err as ApiError).code).toBe('UNAUTHORIZED');
    }
  });

  it('fails a token with a tampered signature (401)', async () => {
    const token = await signToken(validClaims());
    const [head, payload] = token.split('.');
    const tampered = `${head}.${payload}.${base64UrlEncode(new Uint8Array(64))}`;
    const err = await verifyAccessJwt(tampered, {
      jwks,
      ownerEmail: OWNER_EMAIL,
      nowSeconds,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
  });
});

describe('getActor local mode', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns owner@local without any Access header', async () => {
    const request = new Request('http://localhost/api/health');
    await expect(getActor({ request, env: {} })).resolves.toEqual({
      email: 'owner@local',
      source: 'local',
    });
  });

  it('treats http://127.0.0.1:8788 as local with no env', async () => {
    const request = new Request('http://127.0.0.1:8788/api/health');
    await expect(getActor({ request, env: {} })).resolves.toEqual({
      email: 'owner@local',
      source: 'local',
    });
  });

  it('honours LOCAL_OWNER_EMAIL and any non-production ENVIRONMENT', async () => {
    const request = new Request('http://localhost/api/health');
    const env: Env = { ENVIRONMENT: 'development', LOCAL_OWNER_EMAIL: 'me@local.test' };
    await expect(getActor({ request, env })).resolves.toEqual({
      email: 'me@local.test',
      source: 'local',
    });
  });

  it('rejects an unset-env public hostname (401 fail-closed, no local identity)', async () => {
    const err = await getActor({
      request: new Request('https://shop.example.com/api/health'),
      env: {},
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).code).toBe('UNAUTHORIZED');
  });

  it('never uses local identity in production, even on localhost (401)', async () => {
    const err = await getActor({
      request: new Request('http://localhost/api/health'),
      env: {
        ENVIRONMENT: 'production',
        OWNER_EMAIL,
        ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
        ACCESS_AUD: 'test-app-aud',
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).code).toBe('UNAUTHORIZED');
  });

  it('fails closed in production when ACCESS_AUD is missing (valid token, 401)', async () => {
    const token = await signToken(validClaims());
    const err = await getActor({
      request: new Request('https://shop.example.com/api/health', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
      env: {
        ENVIRONMENT: 'production',
        OWNER_EMAIL,
        ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).code).toBe('UNAUTHORIZED');
    expect((err as ApiError).message).toBe('Server authentication is not configured');
  });

  it('verifies the aud claim in production and rejects a wrong one (403)', async () => {
    // Injected JWKS via a stubbed global fetch (getActor caches per team domain).
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify(jwks), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const token = await signToken(validClaims({ aud: 'some-other-app' }));
    const err = await getActor({
      request: new Request('https://shop.example.com/api/health', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
      env: {
        ENVIRONMENT: 'production',
        OWNER_EMAIL,
        ACCESS_TEAM_DOMAIN: 'team-wrong-aud.cloudflareaccess.com',
        ACCESS_AUD: 'test-app-aud',
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
    expect((err as ApiError).code).toBe('FORBIDDEN');
  });

  it('accepts a valid production token with the right aud (access identity)', async () => {
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify(jwks), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const token = await signToken(validClaims());
    await expect(
      getActor({
        request: new Request('https://shop.example.com/api/health', {
          headers: { 'Cf-Access-Jwt-Assertion': token },
        }),
        env: {
          ENVIRONMENT: 'production',
          OWNER_EMAIL,
          ACCESS_TEAM_DOMAIN: 'team-valid-aud.cloudflareaccess.com',
          ACCESS_AUD: 'test-app-aud',
        },
      }),
    ).resolves.toEqual({ email: OWNER_EMAIL, source: 'access' });
  });
});

describe('auth middleware', () => {
  it('passes locally, stores ctx.data.actor, and calls next', async () => {
    let nextCalled = false;
    const context = {
      request: new Request('http://localhost/api/health'),
      env: {} as Env,
      data: {} as { actor?: Actor },
      next: async () => {
        nextCalled = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    };
    const response = await onRequest(context);
    expect(response.status).toBe(200);
    expect(nextCalled).toBe(true);
    expect(context.data.actor).toEqual({ email: 'owner@local', source: 'local' });
  });

  it('fails closed in production without a JWT: 401 and next() is never called', async () => {
    let nextCalled = false;
    const context = {
      request: new Request('https://shop.example.com/api/health'),
      env: {
        ENVIRONMENT: 'production',
        OWNER_EMAIL,
        ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
        ACCESS_AUD: 'test-app-aud',
      } as Env,
      data: {} as { actor?: Actor },
      next: async () => {
        nextCalled = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    };
    const response = await onRequest(context);
    expect(response.status).toBe(401);
    expect(nextCalled).toBe(false);
    expect(context.data.actor).toBeUndefined();
    await expect(response.json()).resolves.toEqual({
      error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
    });
  });
});

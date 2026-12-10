// @vitest-environment node
/**
 * Password + cookie unit tests (no database).
 *
 * Session/DB behaviour lives in `server/verify-auth.mjs`, which runs
 * against real SQLite under plain Node — Vite's resolver rewrites
 * `node:sqlite`, so it cannot be loaded inside the vitest pipeline.
 */
import { describe, expect, it } from 'vitest';
import {
  hashPassword,
  verifyPassword,
  sessionCookieHeader,
  clearSessionCookieHeader,
  SESSION_COOKIE,
  SESSION_TTL_MS,
} from '../../functions/api/_lib/auth';
import { DUMMY_PASSWORD_HASH } from '../../functions/api/_lib/password';

describe('password hashing', () => {
  it('round-trips a correct password', async () => {
    const hash = await hashPassword('Ahmad123##');
    expect(hash.startsWith('pbkdf2-sha256$')).toBe(true);
    // The plaintext must never appear in the stored value.
    expect(hash).not.toContain('Ahmad123##');
    await expect(verifyPassword('Ahmad123##', hash)).resolves.toBe(true);
  });

  it('rejects a wrong password', async () => {
    const hash = await hashPassword('Ahmad123##');
    await expect(verifyPassword('Ahmad123#', hash)).resolves.toBe(false);
    await expect(verifyPassword('ahmad123##', hash)).resolves.toBe(false);
    await expect(verifyPassword('', hash)).resolves.toBe(false);
  });

  it('fails closed on a malformed stored hash', async () => {
    await expect(verifyPassword('anything', 'not-a-hash')).resolves.toBe(false);
    await expect(verifyPassword('anything', '')).resolves.toBe(false);
    await expect(verifyPassword('anything', 'pbkdf2-sha256$0$a$b')).resolves.toBe(false);
    await expect(verifyPassword('anything', 'md5$1$a$b')).resolves.toBe(false);
  });

  it('salts: the same password hashes differently each time', async () => {
    const a = await hashPassword('SamePassword1');
    const b = await hashPassword('SamePassword1');
    expect(a).not.toBe(b);
    await expect(verifyPassword('SamePassword1', a)).resolves.toBe(true);
    await expect(verifyPassword('SamePassword1', b)).resolves.toBe(true);
  });

  it('uses a well-formed dummy hash that never matches a real password', async () => {
    const parts = DUMMY_PASSWORD_HASH.split('$');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe('pbkdf2-sha256');
    await expect(verifyPassword('Ahmad123##', DUMMY_PASSWORD_HASH)).resolves.toBe(false);
  });
});

describe('session cookie', () => {
  it('is HttpOnly, SameSite=Strict and Path=/', () => {
    const header = sessionCookieHeader('token123', new Date(Date.now() + 1000));
    expect(header.startsWith(`${SESSION_COOKIE}=token123`)).toBe(true);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Strict');
    expect(header).toContain('Path=/');
  });

  it('does not set Secure, which would break http://127.0.0.1', () => {
    const header = sessionCookieHeader('token123', new Date(Date.now() + 1000));
    expect(header).not.toContain('Secure');
  });

  it('clears with Max-Age=0 and an epoch expiry', () => {
    const header = clearSessionCookieHeader();
    expect(header).toContain('Max-Age=0');
    expect(header).toContain('1970');
  });

  it('expires the cookie with the server-side session TTL', () => {
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const header = sessionCookieHeader('t', expiresAt);
    expect(header).toContain(expiresAt.toUTCString());
    expect(SESSION_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

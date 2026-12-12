/**
 * Password + session-token primitives for the single-owner login.
 *
 * Passwords never exist in plaintext outside the login request body:
 * the stored value is a self-describing PBKDF2-SHA256 string
 * `pbkdf2-sha256$<iterations>$<base64 salt>$<base64 derived-key>`
 * (16-byte random salt, 100k iterations — the Workers WebCrypto ceiling
 * that still stays snappy; verify re-derives with the stored count so
 * the cost can be raised later without invalidating old hashes).
 *
 * Sessions are opaque random tokens; only `SHA-256(token)` hex is
 * stored (`token_hash`), so a leaked sessions row is not a usable
 * cookie. Verification is constant-time-ish via WebCrypto digests +
 * a byte-wise compare with no early exit on content.
 */

export const PASSWORD_SCHEME = 'pbkdf2-sha256';
export const PASSWORD_ITERATIONS = 100_000;
export const PASSWORD_SALT_BYTES = 16;
export const PASSWORD_KEY_BYTES = 32;

const textEncoder = new TextEncoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Constant-work byte compare (no early exit on a content mismatch). */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function deriveKey(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    PASSWORD_KEY_BYTES * 8,
  );
  return new Uint8Array(bits);
}

/** Hash a plaintext password into the self-describing stored format. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(PASSWORD_SALT_BYTES));
  const derived = await deriveKey(password, salt, PASSWORD_ITERATIONS);
  return [
    PASSWORD_SCHEME,
    String(PASSWORD_ITERATIONS),
    bytesToBase64(new Uint8Array(salt)),
    bytesToBase64(derived),
  ].join('$');
}

/**
 * Verify a plaintext password against a stored hash. Returns false on
 * any malformed stored value (fail closed, never throws).
 */
export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  try {
    const parts = stored.split('$');
    if (parts.length !== 4 || parts[0] !== PASSWORD_SCHEME) return false;
    const iterations = Number(parts[1]);
    if (!Number.isSafeInteger(iterations) || iterations <= 0) return false;
    const salt = base64ToBytes(parts[2] ?? '');
    const expected = base64ToBytes(parts[3] ?? '');
    if (salt.length === 0 || expected.length !== PASSWORD_KEY_BYTES) return false;
    const derived = await deriveKey(password, salt, iterations);
    return timingSafeEqualBytes(derived, expected);
  } catch {
    return false;
  }
}

/** Hex SHA-256 of a session token — the only form ever stored. */
export async function hashSessionToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(token));
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/** New opaque session token (256 bits), URL-safe enough for a cookie. */
export function newSessionToken(): string {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(32)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function newSessionId(): string {
  return crypto.randomUUID();
}

/**
 * A fixed, well-formed dummy hash verified on the "unknown user" path
 * so login timing does not reveal whether a username exists. The salt
 * and key are constant bytes (not a real credential); verification
 * against any real password simply always fails.
 */
export const DUMMY_PASSWORD_HASH = [
  PASSWORD_SCHEME,
  String(PASSWORD_ITERATIONS),
  bytesToBase64(new Uint8Array(PASSWORD_SALT_BYTES)),
  bytesToBase64(new Uint8Array(PASSWORD_KEY_BYTES)),
].join('$');

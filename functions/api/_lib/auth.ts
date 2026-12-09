/**
 * Owner authentication for Pages Functions (Task 3, spec §9).
 *
 * Production is the default: anything that is not an explicit local
 * development request goes through Cloudflare Access.
 *
 * - **Local** (opt-in): a fixed local identity, no header required.
 *   Available only when `ENVIRONMENT !== 'production'` AND one of:
 *   `ENVIRONMENT === 'development'`, `ENVIRONMENT === 'local'`, or the
 *   request hostname is `localhost` / `127.0.0.1` / `::1`. Email is
 *   `env.LOCAL_OWNER_EMAIL` (trimmed) or `'owner@local'` when unset/blank.
 *   A public hostname with `ENVIRONMENT` unset is NOT local (fail-closed:
 *   it takes the Access path).
 * - **Production / everything else** (`ENVIRONMENT === 'production'`, or
 *   any non-local request): fail-closed Cloudflare Access validation.
 *   Requires `OWNER_EMAIL`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` config
 *   and the `Cf-Access-Jwt-Assertion` header, verifies its RS256
 *   signature against the Access JWKS
 *   (`https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`, matched by
 *   `kid`), checks `exp`, requires the `email` claim to equal
 *   `env.OWNER_EMAIL` exactly, and ALWAYS requires the `aud` claim to
 *   match `env.ACCESS_AUD`. `ENVIRONMENT === 'production'` never uses
 *   the local identity — even on localhost.
 *
 * Failure contract (middleware turns these into the error envelope):
 *
 * - `401 UNAUTHORIZED` — missing/unparseable header, malformed token,
 *   unknown `kid`, bad signature, expired/missing `exp`, missing
 *   `email` claim, missing `OWNER_EMAIL`/`ACCESS_TEAM_DOMAIN`/
 *   `ACCESS_AUD` config, or a JWKS fetch/parse failure. Any unexpected
 *   verification error also fails closed as 401.
 * - `403 FORBIDDEN` — the token is authentic and unexpired, but its
 *   `email` does not equal `OWNER_EMAIL`, or its `aud` does not match
 *   `ACCESS_AUD`. (Authenticated, but not the owner / not for this app.)
 *
 * The pure core {@link verifyAccessJwt} takes an injected JWKS so unit
 * tests never touch the network; {@link getActor} fetches (and briefly
 * caches) the real JWKS in production.
 */
import { ApiError } from './errors';

/** Authenticated actor attached to `context.data.actor` by the middleware. */
export interface Actor {
  email: string;
  source: 'access' | 'local';
}

/**
 * Environment variables read by auth. Handlers typically widen this with
 * their bindings (e.g. `DB`) — extra properties are structurally fine.
 */
export interface Env {
  ENVIRONMENT?: string;
  LOCAL_OWNER_EMAIL?: string;
  OWNER_EMAIL?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

/** Minimal Pages Functions context needed to resolve the actor. */
export interface AuthContext {
  request: Request;
  env: Env;
}

/**
 * One Access signing key. Extends the WebCrypto `JsonWebKey` with the
 * `kid` selector (RFC 7517 member the DOM lib types omit).
 */
export interface AccessJwk extends JsonWebKey {
  kid?: string;
}

/** Access JWKS document (`GET /cdn-cgi/access/certs`). */
export interface AccessJwks {
  keys: AccessJwk[];
}

export interface VerifyAccessJwtOptions {
  jwks: AccessJwks;
  ownerEmail: string;
  audience?: string;
  /** Seconds since epoch; defaults to the current time. */
  nowSeconds?: number;
}

const ACCESS_JWT_HEADER = 'Cf-Access-Jwt-Assertion';
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;

/** Loopback hostnames that may use the fixed local identity. */
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * True when the request URL's hostname is loopback. Malformed URLs are
 * treated as non-local so the caller falls back to the Access path.
 */
function isLocalRequest(request: Request): boolean {
  try {
    const hostname = new URL(request.url).hostname.replace(/^\[|\]$/g, '');
    return LOCAL_HOSTNAMES.has(hostname);
  } catch {
    return false;
  }
}

const jwksCache = new Map<string, { expiresAt: number; jwks: AccessJwks }>();

function unauthorized(message = 'Unauthorized'): ApiError {
  return new ApiError('UNAUTHORIZED', 401, message);
}

function forbidden(message: string): ApiError {
  return new ApiError('FORBIDDEN', 403, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Decode one base64url JWT segment to bytes. Throws 401 on malformed input. */
function base64UrlToBytes(segment: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw unauthorized('Malformed access token');
  }
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw unauthorized('Malformed access token');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Decode one base64url JWT segment into a JSON object. Throws 401 if malformed. */
function decodeJsonObjectSegment(segment: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw unauthorized('Malformed access token');
  }
  if (!isRecord(parsed)) {
    throw unauthorized('Malformed access token');
  }
  return parsed;
}

/**
 * Verify an Access JWT against an injected JWKS and return the owner
 * email. Throws {@link ApiError} (401/403, see module doc) on any
 * failure — callers never receive an unverified identity.
 */
export async function verifyAccessJwt(
  token: string,
  options: VerifyAccessJwtOptions,
): Promise<{ email: string }> {
  const { jwks, ownerEmail, audience } = options;
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (!ownerEmail) {
    throw unauthorized('Server authentication is not configured');
  }

  const segments = token.trim().split('.');
  if (segments.length !== 3 || segments.some((segment) => segment.length === 0)) {
    throw unauthorized('Malformed access token');
  }
  const [headerSegment, payloadSegment, signatureSegment] = segments;

  const header = decodeJsonObjectSegment(headerSegment);
  if (header.alg !== 'RS256') {
    throw unauthorized('Unexpected token algorithm');
  }
  const kid = header.kid;
  if (typeof kid !== 'string' || kid.length === 0) {
    throw unauthorized('Malformed access token');
  }

  const jwk = jwks.keys.find((key) => key.kid === kid);
  if (!jwk) {
    throw unauthorized('Unknown signing key');
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  } catch {
    throw unauthorized('Signing key is unusable');
  }

  const signingInput = `${headerSegment}.${payloadSegment}`;
  let signatureValid: boolean;
  try {
    signatureValid = await crypto.subtle.verify(
      { name: 'RSASSA-PKCS1-v1_5' },
      cryptoKey,
      base64UrlToBytes(signatureSegment),
      new TextEncoder().encode(signingInput),
    );
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw unauthorized('Invalid token signature');
  }
  if (!signatureValid) {
    throw unauthorized('Invalid token signature');
  }

  // Claims are only trusted after the signature above verifies.
  const payload = decodeJsonObjectSegment(payloadSegment);

  const exp = payload.exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) {
    throw unauthorized('Token is missing an expiry');
  }
  if (nowSeconds >= exp) {
    throw unauthorized('Token has expired');
  }

  if (audience !== undefined) {
    const aud = payload.aud;
    const matches =
      typeof aud === 'string'
        ? aud === audience
        : Array.isArray(aud) && aud.includes(audience);
    if (!matches) {
      throw forbidden('Token audience does not match this application');
    }
  }

  const email = payload.email;
  if (typeof email !== 'string' || email.length === 0) {
    throw unauthorized('Token is missing an email claim');
  }
  if (email !== ownerEmail) {
    throw forbidden('Token email does not match the owner email');
  }

  return { email };
}

/** Fetch (with a short in-isolate cache) and validate the Access JWKS. */
async function fetchAccessJwks(teamDomain: string): Promise<AccessJwks> {
  const cached = jwksCache.get(teamDomain);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.jwks;
  }

  let response: Response;
  try {
    response = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  } catch {
    throw unauthorized('Could not fetch access signing keys');
  }
  if (!response.ok) {
    throw unauthorized('Could not fetch access signing keys');
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw unauthorized('Could not fetch access signing keys');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.keys)) {
    throw unauthorized('Could not fetch access signing keys');
  }

  const jwks = parsed as unknown as AccessJwks;
  jwksCache.set(teamDomain, { expiresAt: Date.now() + JWKS_CACHE_TTL_MS, jwks });
  return jwks;
}

/**
 * Resolve the actor for a request. Local mode is opt-in (development /
 * local env or a loopback hostname) and always succeeds; everything else
 * — production is the default — throws `ApiError` (401/403) fail-closed.
 * See the module doc for the decision table.
 */
export async function getActor(context: AuthContext): Promise<Actor> {
  const { env } = context;

  const environment = env.ENVIRONMENT?.trim();
  if (environment !== 'production') {
    if (
      environment === 'development' ||
      environment === 'local' ||
      isLocalRequest(context.request)
    ) {
      return {
        email: env.LOCAL_OWNER_EMAIL?.trim() || 'owner@local',
        source: 'local',
      };
    }
  }

  // Access path: production, or a non-production deployment reached on a
  // non-local hostname (unset/unknown ENVIRONMENT ⇒ fail closed).
  const ownerEmail = env.OWNER_EMAIL;
  if (!ownerEmail) {
    throw unauthorized('Server authentication is not configured');
  }

  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  if (!teamDomain) {
    throw unauthorized('Server authentication is not configured');
  }

  // ACCESS_AUD is required: without it any Access JWT for the team would
  // be accepted, so a missing value fails closed before any network call.
  const audience = env.ACCESS_AUD?.trim();
  if (!audience) {
    throw unauthorized('Server authentication is not configured');
  }

  const token = context.request.headers.get(ACCESS_JWT_HEADER);
  if (!token) {
    throw unauthorized();
  }

  const jwks = await fetchAccessJwks(teamDomain);
  const { email } = await verifyAccessJwt(token, { jwks, ownerEmail, audience });
  return { email, source: 'access' };
}

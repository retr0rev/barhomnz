/**
 * App-lock PIN endpoints (v2, API.md Auth / PIN).
 *
 * Secrets live in the `app_security` key/value table (`pin_hash`), hashed
 * with the existing PBKDF2-SHA256 `hashPassword` / `verifyPassword` helpers.
 * Routes sit behind the normal auth middleware (only a signed-in owner can
 * set, verify or remove the lock PIN):
 *
 * - `GET  /api/auth/pin`          → `{ enabled: boolean }`
 * - `POST /api/auth/pin/verify`   `{ pin }` → `200 { ok: boolean }`
 *   (a wrong PIN is a 200 with `ok:false`, never an error)
 * - `POST /api/auth/pin/set`      `{ currentPin?, newPin }` → `{ enabled: true }`
 *   `newPin` must match `/^\d{4,8}$/` else `400 INVALID_PIN`; when a PIN
 *   already exists `currentPin` must verify else `401 INVALID_CURRENT_PIN`.
 * - `POST /api/auth/pin/remove`   `{ currentPin }` → `{ enabled: false }`
 *   (`401 INVALID_CURRENT_PIN` on a wrong/missing current PIN).
 */
import { parseBody } from '../../shared/validation';
import { PIN_PATTERN, pinRemoveBody, pinSetBody, pinVerifyBody } from '../../shared/v2-system';
import { hashPassword, verifyPassword } from './_lib/password';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

interface PinEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

interface PinContext {
  request: Request;
  env: PinEnv;
  data?: { actor?: { email?: string } } & Record<string, unknown>;
}

const PIN_HASH_KEY = 'pin_hash';

interface SecurityRow {
  value: string;
}

async function readPinHash(db: DatabaseHandle): Promise<string | null> {
  const row = await db
    .prepare('SELECT value FROM app_security WHERE key = ?')
    .bind(PIN_HASH_KEY)
    .first<SecurityRow>();
  const value = row?.value?.trim() ?? '';
  return value.length > 0 ? value : null;
}

/** `GET /api/auth/pin` — whether an app-lock PIN is configured. */
export async function onRequestGet(context: PinContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  return json({ enabled: (await readPinHash(db)) !== null });
}

/** `POST /api/auth/pin/verify` — 200 `{ ok }`; a wrong PIN never throws. */
export async function onRequestPostVerify(context: PinContext): Promise<Response> {
  const parsed = await parseBody(pinVerifyBody, context.request);
  if (!parsed.ok) return parsed.response;

  const db = dbFromEnv(context.env);
  const stored = await readPinHash(db);
  if (!stored) return json({ ok: false });

  let ok = false;
  try {
    ok = await verifyPassword(parsed.data.pin, stored);
  } catch {
    ok = false;
  }
  return json({ ok });
}

/** `POST /api/auth/pin/set` — create or change the PIN. */
export async function onRequestPostSet(context: PinContext): Promise<Response> {
  const parsed = await parseBody(pinSetBody, context.request);
  if (!parsed.ok) return parsed.response;

  const { newPin } = parsed.data;
  if (!PIN_PATTERN.test(newPin)) {
    return fail('INVALID_PIN', 400, 'PIN must be 4 to 8 digits');
  }

  const db = dbFromEnv(context.env);
  const stored = await readPinHash(db);
  if (stored) {
    const currentPin = parsed.data.currentPin;
    if (typeof currentPin !== 'string' || currentPin.length === 0) {
      return fail('INVALID_CURRENT_PIN', 401, 'Current PIN is incorrect');
    }
    const currentOk = await verifyPassword(currentPin, stored);
    if (!currentOk) {
      return fail('INVALID_CURRENT_PIN', 401, 'Current PIN is incorrect');
    }
  }

  const hash = await hashPassword(newPin);
  await db
    .prepare(
      `INSERT INTO app_security (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .bind(PIN_HASH_KEY, hash)
    .run();
  return json({ enabled: true });
}

/** `POST /api/auth/pin/remove` — disable the app-lock PIN. */
export async function onRequestPostRemove(context: PinContext): Promise<Response> {
  const parsed = await parseBody(pinRemoveBody, context.request);
  if (!parsed.ok) return parsed.response;

  const db = dbFromEnv(context.env);
  const stored = await readPinHash(db);
  if (!stored) {
    // Already disabled: nothing to verify, nothing to delete.
    return json({ enabled: false });
  }

  const ok = await verifyPassword(parsed.data.currentPin, stored);
  if (!ok) {
    return fail('INVALID_CURRENT_PIN', 401, 'Current PIN is incorrect');
  }

  await db
    .prepare('DELETE FROM app_security WHERE key IN (?, ?)')
    .bind(PIN_HASH_KEY, 'pin_salt')
    .run();
  return json({ enabled: false });
}

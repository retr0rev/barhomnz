/**
 * Zod schemas for the v2 system / app-lock endpoints (API.md).
 *
 * Kept separate from `shared/validation.ts` so each Wave B agent owns its
 * own schema additions without touching the shared core file.
 */
import { z } from 'zod';

/** App-lock PIN format: 4 to 8 ASCII digits. */
export const PIN_PATTERN = /^\d{4,8}$/;

/** `GET /api/auth/pin` has no body. */

/** `POST /api/auth/pin/verify` → `{ ok: boolean }` (never throws for wrong PIN). */
export const pinVerifyBody = z.object({
  pin: z.string().max(64),
});
export type PinVerifyInput = z.infer<typeof pinVerifyBody>;

/** `POST /api/auth/pin/set` — format checked in the handler for INVALID_PIN. */
export const pinSetBody = z.object({
  currentPin: z.string().max(64).nullable().optional(),
  newPin: z.string().max(64),
});
export type PinSetInput = z.infer<typeof pinSetBody>;

/** `POST /api/auth/pin/remove` — needs the current PIN. */
export const pinRemoveBody = z.object({
  currentPin: z.string().max(64),
});
export type PinRemoveInput = z.infer<typeof pinRemoveBody>;

/** `POST /api/system/reset` — password re-check plus reset mode. */
export const systemResetBody = z.object({
  mode: z.enum(['clear', 'demo']),
  password: z.string().min(1).max(200),
});
export type SystemResetInput = z.infer<typeof systemResetBody>;

export type HealthPayload = { ok: true }

/** Placeholder health payload; Task 17 replaces this with a real fetch. */
export function healthPayload(): HealthPayload {
  return { ok: true }
}

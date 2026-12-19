/**
 * Audit-log writer for Barhomnz 3.0 (`audit_log` table, migration 0014).
 *
 * `writeAudit(db, ctxOrActor, entry)` accepts either a handler context /
 * `data` object carrying `.actor`, or an actor directly (`{ email, userId,
 * role }` / `{ username, id, role }`), normalizes it, and inserts one row.
 * `before`/`after`/`metadata` are JSON-stringified (never secrets — callers
 * must keep password/PIN hashes out of these payloads).
 */
export interface AuditActorLike {
  actor?: AuditActorLike | null;
  username?: string | null;
  email?: string | null;
  role?: string | null;
  userId?: number | null;
  id?: number | null;
}

export interface AuditEntry {
  action: string;
  entityType?: string | null;
  entityId?: string | number | null;
  summary?: string | null;
  before?: unknown;
  after?: unknown;
  metadata?: unknown;
}

export interface AuditRecord {
  id: number;
  userId: number | null;
  username: string | null;
  role: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  summary: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ value: String(value) });
  }
}

function unwrapActor(
  ctxOrActor: AuditActorLike | null | undefined,
): AuditActorLike | null {
  if (!ctxOrActor || typeof ctxOrActor !== 'object') return null;
  if ('actor' in ctxOrActor) {
    return ctxOrActor.actor ?? null;
  }
  return ctxOrActor;
}

/** Insert one audit row. Never include passwords or PIN hashes in entries. */
export async function writeAudit(
  db: DatabaseHandle,
  ctxOrActor: AuditActorLike | null | undefined,
  entry: AuditEntry,
): Promise<void> {
  const actor = unwrapActor(ctxOrActor);
  const username = nonEmpty(actor?.username ?? actor?.email);
  const rawUserId = actor?.userId ?? actor?.id;
  const userId =
    typeof rawUserId === 'number' && Number.isFinite(rawUserId)
      ? rawUserId
      : null;
  const role = nonEmpty(actor?.role);
  const entityId =
    entry.entityId === undefined || entry.entityId === null
      ? null
      : String(entry.entityId);
  const summary = entry.summary === undefined ? null : entry.summary;

  await db
    .prepare(
      `INSERT INTO audit_log
         (user_id, username, role, action, entity_type, entity_id, summary,
          before_json, after_json, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      userId,
      username,
      role,
      entry.action,
      nonEmpty(entry.entityType),
      entityId,
      summary,
      toJson(entry.before),
      toJson(entry.after),
      toJson(entry.metadata),
    )
    .run();
}

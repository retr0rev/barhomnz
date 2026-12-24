/**
 * Audit log API (Barhomnz 3.0, docs/v3/CONTRACT.md).
 *
 * Routes (wired by server/routes.mjs; require `audit_view`):
 * - `GET /api/audit?action=&entityType=&username=&from=&to=&q=&limit=`
 *   → `AuditRowDto[]` newest first (default limit 200, max 1000).
 * - `GET /api/audit/export.csv` with the same filters (capped at 10000
 *   rows) → CSV attachment `audit-log.csv`.
 */
import { buildCsv } from '../../shared/csv';
import { dbFromEnv } from './_lib/db';
import { json } from './_lib/errors';

export interface AuditEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface AuditContext {
  request: Request;
  env: AuditEnv;
  params?: Record<string, string>;
  data?: Record<string, unknown>;
}

export interface AuditRowDto {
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

interface AuditLogRow {
  id: number;
  user_id: number | null;
  username: string | null;
  role: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  summary: string | null;
  before_json: string | null;
  after_json: string | null;
  metadata_json: string | null;
  created_at: string;
}

const AUDIT_COLUMNS = `
  id, user_id, username, role, action, entity_type, entity_id, summary,
  before_json, after_json, metadata_json, created_at`;

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const CSV_MAX_ROWS = 10000;

function parseJsonObject(value: string | null): Record<string, unknown> | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed !== null && typeof parsed === 'object') {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function toDto(row: AuditLogRow): AuditRowDto {
  return {
    id: row.id,
    userId: row.user_id,
    username: row.username,
    role: row.role,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    summary: row.summary,
    before: parseJsonObject(row.before_json),
    after: parseJsonObject(row.after_json),
    metadata: parseJsonObject(row.metadata_json),
    createdAt: row.created_at,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function isDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

interface AuditFilter {
  where: string;
  binds: unknown[];
}

function buildFilter(url: URL): AuditFilter {
  const clauses: string[] = [];
  const binds: unknown[] = [];

  const action = url.searchParams.get('action')?.trim() ?? '';
  if (action.length > 0) {
    clauses.push('action = ?');
    binds.push(action);
  }

  const entityType = url.searchParams.get('entityType')?.trim() ?? '';
  if (entityType.length > 0) {
    clauses.push('entity_type = ?');
    binds.push(entityType);
  }

  const username = url.searchParams.get('username')?.trim() ?? '';
  if (username.length > 0) {
    clauses.push('username = ? COLLATE NOCASE');
    binds.push(username);
  }

  const from = url.searchParams.get('from')?.trim() ?? '';
  if (from.length > 0) {
    clauses.push('created_at >= ?');
    binds.push(from);
  }

  const toRaw = url.searchParams.get('to')?.trim() ?? '';
  if (toRaw.length > 0) {
    // Date-only `to` covers the whole day; full timestamps compare as-is.
    const to = isDateOnly(toRaw) ? `${toRaw}T23:59:59Z` : toRaw;
    clauses.push('created_at <= ?');
    binds.push(to);
  }

  const q = url.searchParams.get('q')?.trim() ?? '';
  if (q.length > 0) {
    const pattern = `%${escapeLike(q)}%`;
    clauses.push(
      `(action LIKE ? ESCAPE '\\'
        OR summary LIKE ? ESCAPE '\\'
        OR entity_id LIKE ? ESCAPE '\\'
        OR username LIKE ? ESCAPE '\\')`,
    );
    binds.push(pattern, pattern, pattern, pattern);
  }

  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    binds,
  };
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw.trim() === '') return DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return DEFAULT_LIMIT;
  return Math.min(value, MAX_LIMIT);
}

/** `GET /api/audit` — filtered audit rows, newest first. */
export async function onRequestGet(context: AuditContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const { where, binds } = buildFilter(url);
  const limit = parseLimit(url.searchParams.get('limit'));

  const { results } = await db
    .prepare(
      `SELECT ${AUDIT_COLUMNS} FROM audit_log
       ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(...binds, limit)
    .all<AuditLogRow>();

  return json(results.map(toDto));
}

function detailsJson(row: AuditRowDto): string {
  const details: Record<string, unknown> = {};
  if (row.before !== null) details.before = row.before;
  if (row.after !== null) details.after = row.after;
  if (row.metadata !== null) details.metadata = row.metadata;
  return Object.keys(details).length > 0 ? JSON.stringify(details) : '';
}

const CSV_HEADERS = [
  'createdAt',
  'username',
  'role',
  'action',
  'entityType',
  'entityId',
  'summary',
  'details',
] as const;

/** `GET /api/audit/export.csv` — filtered audit rows as a CSV download. */
export async function onRequestExportCsv(
  context: AuditContext,
): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const { where, binds } = buildFilter(url);

  const { results } = await db
    .prepare(
      `SELECT ${AUDIT_COLUMNS} FROM audit_log
       ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(...binds, CSV_MAX_ROWS)
    .all<AuditLogRow>();

  const rows = results.map(toDto);
  const csv = buildCsv(
    CSV_HEADERS,
    rows.map((row) => [
      row.createdAt,
      row.username,
      row.role,
      row.action,
      row.entityType,
      row.entityId,
      row.summary,
      detailsJson(row),
    ]),
  );

  // UTF-8 BOM so Excel on Windows shows Arabic text correctly.
  return new Response(`\uFEFF${csv}`, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="audit-log.csv"',
      'cache-control': 'no-store',
    },
  });
}

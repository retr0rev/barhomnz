/**
 * Accounting — Chart of accounts API (v4, CONTRACT Part B "Accounts").
 *
 * Routes (wired in server/routes.mjs):
 * - `GET    /api/accounting/accounts?active=all|1|0` → AccountDto[]
 * - `POST   /api/accounting/accounts`               → 201 AccountDto
 * - `PATCH  /api/accounting/accounts/:id`           → AccountDto
 * - `DELETE /api/accounting/accounts/:id`           → { deleted: id }
 *
 * Balances are computed from active journal lines only
 * (`journal_entries.voided_by_entry_id IS NULL AND
 * journal_entries.reverses_entry_id IS NULL`): a reversed entry and its
 * reversal (swapped lines) net to zero and never affect an account balance.
 * The journal list/detail still shows both rows.
 *
 * Error codes:
 * - `422 VALIDATION_ERROR` (details `{field, reason}`) malformed payload
 * - `409 ACCOUNT_CODE_TAKEN` duplicate code (case-insensitive)
 * - `404 ACCOUNT_NOT_FOUND`
 * - `422 SYSTEM_ACCOUNT_PROTECTED` system accounts reject code/type/active/
 *   systemKey changes and cannot be deleted
 * - `422 ACCOUNT_HAS_ENTRIES` non-system code/type change while the account
 *   has journal lines
 * - `409 ACCOUNT_HAS_ENTRIES` delete while the account has journal lines
 * - `422 ACCOUNT_HAS_CHILDREN` delete while child accounts point at it
 * - `422 INVALID_PARENT` parent missing, self, or a descendant (cycle)
 * - `422 VALIDATION_ERROR` create cannot set `isGroup: true`; patch cannot
 *   change `isGroup` (seeded group header accounts are read-only groups)
 */
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface AccountingAccountsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface AccountingAccountsContext {
  request: Request;
  env: AccountingAccountsEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export interface AccountDto {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string;
  type: AccountType;
  parentId: number | null;
  systemKey: string | null;
  isSystem: boolean;
  isGroup: boolean;
  active: boolean;
  note: string | null;
  debitUsdCents: number;
  creditUsdCents: number;
  balanceUsdCents: number;
  createdAt: string;
  updatedAt: string;
}

interface AccountRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  type: string;
  parent_id: number | null;
  system_key: string | null;
  is_system: number;
  is_group: number;
  active: number;
  note: string | null;
  created_at: string;
  updated_at: string;
  debit_total: number;
  credit_total: number;
}

const ACCOUNT_TYPES: readonly AccountType[] = [
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
];

const ACCOUNT_SELECT = `
  SELECT a.id, a.code, a.name_ar, a.name_en, a.type, a.parent_id, a.system_key,
         a.is_system, a.is_group, a.active, a.note, a.created_at, a.updated_at,
         COALESCE((
           SELECT SUM(l.debit_usd_cents)
             FROM journal_lines l
             JOIN journal_entries e ON e.id = l.entry_id
            WHERE l.account_id = a.id AND e.voided_by_entry_id IS NULL
              AND e.reverses_entry_id IS NULL
         ), 0) AS debit_total,
         COALESCE((
           SELECT SUM(l.credit_usd_cents)
             FROM journal_lines l
             JOIN journal_entries e ON e.id = l.entry_id
            WHERE l.account_id = a.id AND e.voided_by_entry_id IS NULL
              AND e.reverses_entry_id IS NULL
         ), 0) AS credit_total
    FROM accounts a`;

function toDto(row: AccountRow): AccountDto {
  const debit = Number(row.debit_total ?? 0);
  const credit = Number(row.credit_total ?? 0);
  return {
    id: row.id,
    code: row.code,
    nameAr: row.name_ar,
    nameEn: row.name_en,
    type: (ACCOUNT_TYPES as readonly string[]).includes(row.type)
      ? (row.type as AccountType)
      : 'asset',
    parentId: row.parent_id ?? null,
    systemKey: row.system_key ?? null,
    isSystem: row.is_system === 1,
    isGroup: row.is_group === 1,
    active: row.active === 1,
    note: row.note ?? null,
    debitUsdCents: debit,
    creditUsdCents: credit,
    balanceUsdCents: debit - credit,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function fetchAccountDto(
  db: DatabaseHandle,
  id: number,
): Promise<AccountDto | null> {
  const row = await db
    .prepare(`${ACCOUNT_SELECT} WHERE a.id = ?`)
    .bind(id)
    .first<AccountRow>();
  return row ? toDto(row) : null;
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseIdFromContext(context: AccountingAccountsContext): number | null {
  const paramId = parsePositiveInt(context.params?.id);
  if (paramId !== null) return paramId;
  let pathname: string;
  try {
    pathname = new URL(context.request.url).pathname;
  } catch {
    return null;
  }
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const index = segments.indexOf('accounts');
  if (index < 0 || index + 1 >= segments.length) return null;
  return parsePositiveInt(segments[index + 1]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function validationError(field: string, reason: string): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason });
}

async function readJsonBody(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON'),
    };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON'),
    };
  }
}

async function countAccountLines(db: DatabaseHandle, accountId: number): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS count FROM journal_lines WHERE account_id = ?')
    .bind(accountId)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function countAccountChildren(
  db: DatabaseHandle,
  accountId: number,
): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS count FROM accounts WHERE parent_id = ?')
    .bind(accountId)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function codeTaken(
  db: DatabaseHandle,
  code: string,
  excludeId?: number,
): Promise<boolean> {
  const row =
    excludeId === undefined
      ? await db
          .prepare('SELECT id FROM accounts WHERE code = ? COLLATE NOCASE')
          .bind(code)
          .first<{ id: number }>()
      : await db
          .prepare('SELECT id FROM accounts WHERE code = ? COLLATE NOCASE AND id <> ?')
          .bind(code, excludeId)
          .first<{ id: number }>();
  return row !== null;
}

async function isValidParent(
  db: DatabaseHandle,
  accountId: number | null,
  parentId: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (accountId !== null && parentId === accountId) {
    return { ok: false, reason: 'parentId cannot reference the account itself' };
  }
  const exists = await db
    .prepare('SELECT id FROM accounts WHERE id = ?')
    .bind(parentId)
    .first<{ id: number }>();
  if (!exists) return { ok: false, reason: 'parentId does not exist' };
  if (accountId === null) return { ok: true };

  // Walk up the parent chain; reaching this account means a cycle.
  const visited = new Set<number>();
  let current: number | null = parentId;
  while (current !== null) {
    if (current === accountId) {
      return { ok: false, reason: 'parentId cannot be a descendant of the account' };
    }
    if (visited.has(current)) break;
    visited.add(current);
    const row: { parent_id: number | null } | null = await db
      .prepare('SELECT parent_id FROM accounts WHERE id = ?')
      .bind(current)
      .first<{ parent_id: number | null }>();
    current = row?.parent_id ?? null;
  }
  return { ok: true };
}

async function isUniqueCodeError(error: unknown): Promise<boolean> {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message) && /accounts\.code/i.test(message);
}

function actorUsername(context: AccountingAccountsContext): string | null {
  const actor = context.data?.actor;
  if (!actor) return null;
  const withUsername = actor as Actor & { username?: string | null };
  const raw = withUsername.username ?? withUsername.email;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/* ------------------------------------------------------------------ */
/* Handlers                                                           */
/* ------------------------------------------------------------------ */

async function handleList(context: AccountingAccountsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const rawActive = (url.searchParams.get('active') ?? '').trim().toLowerCase();
  let where = '';
  if (rawActive === '' || rawActive === 'all') {
    where = '';
  } else if (rawActive === '1' || rawActive === 'true') {
    where = ' WHERE a.active = 1';
  } else if (rawActive === '0' || rawActive === 'false') {
    where = ' WHERE a.active = 0';
  } else {
    return validationError('active', 'active must be one of all, 1, 0');
  }
  const { results } = await db
    .prepare(`${ACCOUNT_SELECT}${where} ORDER BY a.code COLLATE NOCASE ASC, a.id ASC`)
    .bind()
    .all<AccountRow>();
  return json(results.map(toDto));
}

async function handleCreate(context: AccountingAccountsContext): Promise<Response> {
  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object');
  }
  const body = parsed.value;

  if (typeof body.code !== 'string') return validationError('code', 'code is required');
  const code = body.code.trim();
  if (code.length < 1 || code.length > 20) {
    return validationError('code', 'code must be 1 to 20 characters');
  }

  if (typeof body.nameAr !== 'string') return validationError('nameAr', 'nameAr is required');
  const nameAr = body.nameAr.trim();
  if (nameAr.length < 1 || nameAr.length > 120) {
    return validationError('nameAr', 'nameAr must be 1 to 120 characters');
  }

  if (typeof body.nameEn !== 'string') return validationError('nameEn', 'nameEn is required');
  const nameEn = body.nameEn.trim();
  if (nameEn.length < 1 || nameEn.length > 120) {
    return validationError('nameEn', 'nameEn must be 1 to 120 characters');
  }

  if (typeof body.type !== 'string' || !(ACCOUNT_TYPES as readonly string[]).includes(body.type)) {
    return validationError('type', 'type must be asset, liability, equity, revenue or expense');
  }
  const type = body.type as AccountType;

  let parentId: number | null = null;
  if (hasOwn(body, 'parentId') && body.parentId !== null && body.parentId !== undefined) {
    const parsedParent = parsePositiveInt(body.parentId);
    if (parsedParent === null) {
      return validationError('parentId', 'parentId must be a positive integer or null');
    }
    parentId = parsedParent;
  }

  let note: string | null = null;
  if (hasOwn(body, 'note') && body.note !== null && body.note !== undefined) {
    if (typeof body.note !== 'string') {
      return validationError('note', 'note must be a string or null');
    }
    const trimmedNote = body.note.trim();
    if (trimmedNote.length > 300) {
      return validationError('note', 'note must be at most 300 characters');
    }
    note = trimmedNote.length > 0 ? trimmedNote : null;
  }

  let active = true;
  if (hasOwn(body, 'active') && body.active !== undefined) {
    if (typeof body.active !== 'boolean') {
      return validationError('active', 'active must be a boolean');
    }
    active = body.active;
  }

  // Group header accounts are seeded system accounts; custom accounts are
  // always posting (leaf) accounts.
  if (hasOwn(body, 'isGroup') && body.isGroup !== undefined && body.isGroup !== false) {
    return validationError('isGroup', 'isGroup is read-only');
  }

  const db = dbFromEnv(context.env);

  if (parentId !== null) {
    const parent = await isValidParent(db, null, parentId);
    if (!parent.ok) {
      return fail('INVALID_PARENT', 422, 'Invalid parent account', { parentId, reason: parent.reason });
    }
  }

  if (await codeTaken(db, code)) {
    return fail('ACCOUNT_CODE_TAKEN', 409, 'Account code is already in use', { code });
  }

  let insertedId: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO accounts
           (code, name_ar, name_en, type, parent_id, system_key, is_system, active, note)
         VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
      )
      .bind(code, nameAr, nameEn, type, parentId, active ? 1 : 0, note)
      .run();
    insertedId = Number(result.meta.last_row_id);
  } catch (err) {
    if (await isUniqueCodeError(err)) {
      return fail('ACCOUNT_CODE_TAKEN', 409, 'Account code is already in use', { code });
    }
    console.error('account create failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create account');
  }

  const dto = await fetchAccountDto(db, insertedId);
  if (!dto) return fail('INTERNAL_ERROR', 500, 'Failed to load created account');

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'account.create',
    entityType: 'account',
    entityId: String(dto.id),
    summary: `إنشاء حساب ${dto.code}`,
    after: dto,
    metadata: { createdBy: actorUsername(context) },
  });

  return json(dto, 201);
}

async function handlePatch(context: AccountingAccountsContext): Promise<Response> {
  const id = parseIdFromContext(context);
  if (id === null) return fail('ACCOUNT_NOT_FOUND', 404, 'Account not found');

  const db = dbFromEnv(context.env);
  const existing = await fetchAccountDto(db, id);
  if (!existing) return fail('ACCOUNT_NOT_FOUND', 404, 'Account not found', { accountId: id });

  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return fail('VALIDATION_ERROR', 400, 'Request body must be a JSON object');
  }
  const body = parsed.value;

  let nextCode = existing.code;
  let nextNameAr = existing.nameAr;
  let nextNameEn = existing.nameEn;
  let nextType = existing.type;
  let nextParentId = existing.parentId;
  let nextNote = existing.note;
  let nextActive = existing.active;

  const codeChangeRequested = hasOwn(body, 'code');
  if (codeChangeRequested) {
    if (typeof body.code !== 'string') return validationError('code', 'code must be a string');
    const trimmed = body.code.trim();
    if (trimmed.length < 1 || trimmed.length > 20) {
      return validationError('code', 'code must be 1 to 20 characters');
    }
    nextCode = trimmed;
  }

  if (hasOwn(body, 'nameAr')) {
    if (typeof body.nameAr !== 'string') return validationError('nameAr', 'nameAr must be a string');
    const trimmed = body.nameAr.trim();
    if (trimmed.length < 1 || trimmed.length > 120) {
      return validationError('nameAr', 'nameAr must be 1 to 120 characters');
    }
    nextNameAr = trimmed;
  }

  if (hasOwn(body, 'nameEn')) {
    if (typeof body.nameEn !== 'string') return validationError('nameEn', 'nameEn must be a string');
    const trimmed = body.nameEn.trim();
    if (trimmed.length < 1 || trimmed.length > 120) {
      return validationError('nameEn', 'nameEn must be 1 to 120 characters');
    }
    nextNameEn = trimmed;
  }

  const typeChangeRequested = hasOwn(body, 'type');
  if (typeChangeRequested) {
    if (typeof body.type !== 'string' || !(ACCOUNT_TYPES as readonly string[]).includes(body.type)) {
      return validationError('type', 'type must be asset, liability, equity, revenue or expense');
    }
    nextType = body.type as AccountType;
  }

  const parentChangeRequested = hasOwn(body, 'parentId');
  if (parentChangeRequested) {
    if (body.parentId === null || body.parentId === undefined) {
      nextParentId = null;
    } else {
      const parsedParent = parsePositiveInt(body.parentId);
      if (parsedParent === null) {
        return validationError('parentId', 'parentId must be a positive integer or null');
      }
      nextParentId = parsedParent;
    }
  }

  if (hasOwn(body, 'note')) {
    if (body.note === null || body.note === undefined) {
      nextNote = null;
    } else if (typeof body.note !== 'string') {
      return validationError('note', 'note must be a string or null');
    } else {
      const trimmed = body.note.trim();
      if (trimmed.length > 300) {
        return validationError('note', 'note must be at most 300 characters');
      }
      nextNote = trimmed.length > 0 ? trimmed : null;
    }
  }

  const activeRequested = hasOwn(body, 'active');
  if (activeRequested) {
    if (typeof body.active !== 'boolean') {
      return validationError('active', 'active must be a boolean');
    }
    nextActive = body.active;
  }

  if (hasOwn(body, 'isGroup') && body.isGroup !== undefined) {
    if (typeof body.isGroup !== 'boolean') {
      return validationError('isGroup', 'isGroup must be a boolean');
    }
    if (body.isGroup !== existing.isGroup) {
      return fail('VALIDATION_ERROR', 422, 'isGroup cannot be changed', {
        field: 'isGroup',
        reason: 'isGroup is read-only',
      });
    }
  }

  const systemKeyRequested = hasOwn(body, 'systemKey');
  if (systemKeyRequested) {
    const requested = body.systemKey === undefined ? existing.systemKey : body.systemKey;
    if (existing.isSystem) {
      if (requested !== existing.systemKey) {
        return fail('SYSTEM_ACCOUNT_PROTECTED', 422, 'System account cannot be modified this way', {
          field: 'systemKey',
        });
      }
    } else if (requested !== null && requested !== undefined && requested !== existing.systemKey) {
      return validationError('systemKey', 'systemKey is read-only');
    }
  }

  const codeChanged = codeChangeRequested && nextCode !== existing.code;
  const typeChanged = typeChangeRequested && nextType !== existing.type;
  const activeChanged = activeRequested && nextActive !== existing.active;

  if (existing.isSystem) {
    if (codeChanged || typeChanged) {
      return fail(
        'SYSTEM_ACCOUNT_PROTECTED',
        422,
        'System account code and type cannot be changed',
        { field: codeChanged ? 'code' : 'type' },
      );
    }
    if (activeRequested && nextActive !== true) {
      return fail(
        'SYSTEM_ACCOUNT_PROTECTED',
        422,
        'System account cannot be deactivated',
        { field: 'active' },
      );
    }
    if (existing.systemKey !== null && systemKeyRequested) {
      const requested = body.systemKey;
      if (requested !== undefined && requested !== existing.systemKey) {
        return fail(
          'SYSTEM_ACCOUNT_PROTECTED',
          422,
          'System account systemKey cannot be changed',
          { field: 'systemKey' },
        );
      }
    }
  } else if (codeChanged || typeChanged) {
    const lineCount = await countAccountLines(db, id);
    if (lineCount > 0) {
      return fail(
        'ACCOUNT_HAS_ENTRIES',
        422,
        'Account has journal entries; code and type cannot be changed',
        { accountId: id, field: codeChanged ? 'code' : 'type', count: lineCount },
      );
    }
  }

  // A system account's active flag is fixed to true; keep the UPDATE harmless
  // when a caller re-sends `active: true`.
  if (existing.isSystem) nextActive = true;

  if (codeChanged) {
    if (await codeTaken(db, nextCode, id)) {
      return fail('ACCOUNT_CODE_TAKEN', 409, 'Account code is already in use', { code: nextCode });
    }
  }

  if (parentChangeRequested && nextParentId !== null) {
    const parent = await isValidParent(db, id, nextParentId);
    if (!parent.ok) {
      return fail('INVALID_PARENT', 422, 'Invalid parent account', {
        parentId: nextParentId,
        reason: parent.reason,
      });
    }
  }

  if (
    !codeChanged &&
    !typeChanged &&
    !hasOwn(body, 'nameAr') &&
    !hasOwn(body, 'nameEn') &&
    !parentChangeRequested &&
    !hasOwn(body, 'note') &&
    !activeChanged &&
    !systemKeyRequested
  ) {
    // Nothing changed: still refresh updated_at? Keep the row untouched.
    return json(existing);
  }

  try {
    await db
      .prepare(
        `UPDATE accounts
            SET code = ?, name_ar = ?, name_en = ?, type = ?, parent_id = ?,
                active = ?, note = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(
        nextCode,
        nextNameAr,
        nextNameEn,
        nextType,
        nextParentId,
        nextActive ? 1 : 0,
        nextNote,
        id,
      )
      .run();
  } catch (err) {
    if (await isUniqueCodeError(err)) {
      return fail('ACCOUNT_CODE_TAKEN', 409, 'Account code is already in use', { code: nextCode });
    }
    console.error('account update failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update account');
  }

  const updated = await fetchAccountDto(db, id);
  if (!updated) return fail('ACCOUNT_NOT_FOUND', 404, 'Account not found', { accountId: id });

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'account.update',
    entityType: 'account',
    entityId: String(id),
    summary: `تعديل حساب ${updated.code}`,
    before: existing,
    after: updated,
  });

  return json(updated);
}

async function handleDelete(context: AccountingAccountsContext): Promise<Response> {
  const id = parseIdFromContext(context);
  if (id === null) return fail('ACCOUNT_NOT_FOUND', 404, 'Account not found');

  const db = dbFromEnv(context.env);
  const existing = await fetchAccountDto(db, id);
  if (!existing) return fail('ACCOUNT_NOT_FOUND', 404, 'Account not found', { accountId: id });

  if (existing.isSystem) {
    return fail('SYSTEM_ACCOUNT_PROTECTED', 422, 'System accounts cannot be deleted', {
      accountId: id,
    });
  }

  const lineCount = await countAccountLines(db, id);
  if (lineCount > 0) {
    return fail(
      'ACCOUNT_HAS_ENTRIES',
      409,
      'Account has journal lines and cannot be deleted',
      { accountId: id, count: lineCount },
    );
  }

  const childCount = await countAccountChildren(db, id);
  if (childCount > 0) {
    return fail('ACCOUNT_HAS_CHILDREN', 422, 'Account has child accounts', {
      accountId: id,
      count: childCount,
    });
  }

  try {
    await db.prepare('DELETE FROM accounts WHERE id = ?').bind(id).run();
  } catch (err) {
    console.error('account delete failed', err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete account');
  }

  await writeAudit(db, context.data?.actor ?? {}, {
    action: 'account.delete',
    entityType: 'account',
    entityId: String(id),
    summary: `حذف حساب ${existing.code}`,
    before: existing,
    after: null,
  });

  return json({ deleted: id });
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                            */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/accounts`. */
export async function onRequestGet(context: AccountingAccountsContext): Promise<Response> {
  return handleList(context);
}

/** `POST /api/accounting/accounts`. */
export async function onRequestPost(context: AccountingAccountsContext): Promise<Response> {
  return handleCreate(context);
}

/** `PATCH /api/accounting/accounts/:id`. */
export async function onRequestPatch(context: AccountingAccountsContext): Promise<Response> {
  return handlePatch(context);
}

/** `DELETE /api/accounting/accounts/:id`. */
export async function onRequestDelete(context: AccountingAccountsContext): Promise<Response> {
  return handleDelete(context);
}

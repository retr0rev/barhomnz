/**
 * Users management API (Barhomnz 3.0 multi-user, docs/v3/CONTRACT.md).
 *
 * Routes (wired by server/routes.mjs; all require `users_manage`, i.e. owner):
 *
 * - `GET /api/users` → `UserDto[]` ordered by id (no password/PIN hashes;
 *   `hasApprovalPin` is derived from `approval_pin_hash`).
 * - `POST /api/users` → `201 UserDto`. Validation: username 1..64 (unique
 *   case-insensitive → `409 USERNAME_TAKEN`), password 8..200, role enum,
 *   maxDiscountPercent 0..100 (default 0), approvalPin `/^\d{4,8}$/`|null.
 * - `PATCH /api/users/:id` → partial update of role/active/
 *   maxDiscountPercent/password/approvalPin. A new password bumps
 *   `password_version` (revoking sessions). Clearing approvalPin with
 *   `null` removes it. Deactivating or demoting the last active owner is
 *   rejected with `422 LAST_OWNER`. Missing user → `404 USER_NOT_FOUND`.
 *
 * Audit entries (`user.create`, `user.update`) carry sanitized snapshots —
 * password/PIN hashes are never written.
 */
import { z } from 'zod';
import { isRole, type Role } from '../../shared/v3-users';
import { parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { hashPassword } from './_lib/password';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface UsersEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface UsersContext {
  request: Request;
  env: UsersEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export interface UserDto {
  id: number;
  username: string;
  role: Role;
  active: boolean;
  maxDiscountPercent: number;
  hasApprovalPin: boolean;
  createdAt: string;
  updatedAt: string;
}

interface UserListRow {
  id: number;
  username: string;
  role: string;
  active: number;
  max_discount_percent: number;
  approval_pin_hash: string | null;
  created_at: string;
  updated_at: string;
}

interface UserAuthRow extends UserListRow {
  password_hash: string;
  password_version: number;
}

const USER_LIST_COLUMNS = `
  id, username, role, active, max_discount_percent, approval_pin_hash,
  created_at, updated_at`;

const APPROVAL_PIN_PATTERN = /^\d{4,8}$/;

const roleSchema = z.enum(['owner', 'manager', 'cashier', 'stockkeeper']);

const approvalPinSchema = z.union([
  z.string().regex(APPROVAL_PIN_PATTERN, 'approvalPin must be 4 to 8 digits'),
  z.null(),
]);

const userCreateBody = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(8).max(200),
  role: roleSchema,
  maxDiscountPercent: z.number().int().min(0).max(100).default(0),
  approvalPin: approvalPinSchema.optional(),
});

const userPatchBody = z.object({
  role: roleSchema.optional(),
  active: z.boolean().optional(),
  maxDiscountPercent: z.number().int().min(0).max(100).optional(),
  password: z.string().min(8).max(200).optional(),
  approvalPin: approvalPinSchema.optional(),
});

function hasApprovalPin(row: { approval_pin_hash: string | null }): boolean {
  return (
    typeof row.approval_pin_hash === 'string' &&
    row.approval_pin_hash.trim().length > 0
  );
}

function toDto(row: UserListRow): UserDto {
  return {
    id: row.id,
    username: row.username,
    role: (isRole(row.role) ? row.role : 'cashier') as Role,
    active: row.active === 1,
    maxDiscountPercent: row.max_discount_percent,
    hasApprovalPin: hasApprovalPin(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

/** Audit-safe snapshot: identity + flags, never password/PIN hashes. */
function auditSnapshot(dto: UserDto): Record<string, unknown> {
  return {
    id: dto.id,
    username: dto.username,
    role: dto.role,
    active: dto.active,
    maxDiscountPercent: dto.maxDiscountPercent,
    hasApprovalPin: dto.hasApprovalPin,
  };
}

function resourceId(context: UsersContext): number | null {
  const segments = new URL(context.request.url).pathname
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean);
  const candidate = context.params?.id ?? segments[segments.length - 1];
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function fetchUser(
  db: DatabaseHandle,
  id: number,
): Promise<UserListRow | null> {
  return db
    .prepare(`SELECT ${USER_LIST_COLUMNS} FROM users WHERE id = ?`)
    .bind(id)
    .first<UserListRow>();
}

async function fetchUserAuth(
  db: DatabaseHandle,
  id: number,
): Promise<UserAuthRow | null> {
  return db
    .prepare(
      `SELECT ${USER_LIST_COLUMNS}, password_hash, password_version
         FROM users WHERE id = ?`,
    )
    .bind(id)
    .first<UserAuthRow>();
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

/** `GET /api/users` — list every user ordered by id. */
export async function onRequestGet(context: UsersContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const { results } = await db
    .prepare(`SELECT ${USER_LIST_COLUMNS} FROM users ORDER BY id ASC`)
    .all<UserListRow>();
  return json(results.map(toDto));
}

/** `POST /api/users` — create a user (201) or 409 USERNAME_TAKEN. */
export async function onRequestPost(context: UsersContext): Promise<Response> {
  const parsed = await parseBody(userCreateBody, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  const existing = await db
    .prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE')
    .bind(data.username)
    .first<{ id: number }>();
  if (existing) {
    return fail('USERNAME_TAKEN', 409, 'Username is already taken', {
      username: data.username,
    });
  }

  const passwordHash = await hashPassword(data.password);
  const pinHash =
    typeof data.approvalPin === 'string'
      ? await hashPassword(data.approvalPin)
      : null;

  let id: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO users
           (username, password_hash, role, active, max_discount_percent, approval_pin_hash)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .bind(
        data.username,
        passwordHash,
        data.role,
        data.maxDiscountPercent,
        pinHash,
      )
      .run();
    id = Number(result.meta.last_row_id);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return fail('USERNAME_TAKEN', 409, 'Username is already taken', {
        username: data.username,
      });
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create user');
  }

  const row = await fetchUser(db, id);
  if (!row) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create user');
  }
  const dto = toDto(row);
  await writeAudit(db, context.data ?? null, {
    action: 'user.create',
    entityType: 'user',
    entityId: dto.id,
    summary: `إنشاء مستخدم ${dto.username} (${dto.role})`,
    after: auditSnapshot(dto),
  });
  return json(dto, 201);
}

/** `PATCH /api/users/:id` — partial update. */
export async function onRequestPatch(context: UsersContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('USER_NOT_FOUND', 404, 'User not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchUserAuth(db, id);
  if (!existing) {
    return fail('USER_NOT_FOUND', 404, 'User not found', { userId: id });
  }

  const parsed = await parseBody(userPatchBody, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const nextRole = data.role ?? (isRole(existing.role) ? existing.role : 'cashier');
  const nextActive = data.active === undefined ? existing.active === 1 : data.active;

  // Guard: never leave the shop without an active owner.
  if (
    existing.role === 'owner' &&
    existing.active === 1 &&
    (nextRole !== 'owner' || !nextActive)
  ) {
    const other = await db
      .prepare(
        `SELECT COUNT(*) AS count FROM users
          WHERE role = 'owner' AND active = 1 AND id <> ?`,
      )
      .bind(id)
      .first<{ count: number }>();
    if (Number(other?.count ?? 0) === 0) {
      return fail(
        'LAST_OWNER',
        422,
        'At least one active owner must remain',
        { userId: id },
      );
    }
  }

  const sets: string[] = [];
  const binds: unknown[] = [];
  const changed: string[] = [];

  if (data.role !== undefined) {
    sets.push('role = ?');
    binds.push(data.role);
    changed.push('role');
  }
  if (data.active !== undefined) {
    sets.push('active = ?');
    binds.push(data.active ? 1 : 0);
    changed.push('active');
  }
  if (data.maxDiscountPercent !== undefined) {
    sets.push('max_discount_percent = ?');
    binds.push(data.maxDiscountPercent);
    changed.push('maxDiscountPercent');
  }
  if (data.password !== undefined) {
    const passwordHash = await hashPassword(data.password);
    sets.push('password_hash = ?', 'password_version = password_version + 1');
    binds.push(passwordHash);
    changed.push('password');
  }
  if (data.approvalPin !== undefined) {
    if (data.approvalPin === null) {
      sets.push('approval_pin_hash = NULL');
    } else {
      const pinHash = await hashPassword(data.approvalPin);
      sets.push('approval_pin_hash = ?');
      binds.push(pinHash);
    }
    changed.push('approvalPin');
  }

  if (changed.length === 0) {
    return json(toDto(existing));
  }

  sets.push("updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')");
  binds.push(id);

  try {
    await db
      .prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`)
      .bind(...binds)
      .run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update user');
  }

  const updated = await fetchUser(db, id);
  if (!updated) {
    return fail('USER_NOT_FOUND', 404, 'User not found', { userId: id });
  }
  const beforeDto = toDto(existing);
  const afterDto = toDto(updated);
  await writeAudit(db, context.data ?? null, {
    action: 'user.update',
    entityType: 'user',
    entityId: id,
    summary: `تعديل المستخدم ${afterDto.username}`,
    before: auditSnapshot(beforeDto),
    after: auditSnapshot(afterDto),
    metadata: { changed },
  });
  return json(afterDto);
}

// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as authApi from '../../server/api/auth';
import * as auditApi from '../../server/api/audit';
import * as usersApi from '../../server/api/users';
import { onRequest as middlewareOnRequest } from '../../server/api/_middleware';
import { writeAudit } from '../../server/api/_lib/audit';
import {
  createSession,
  hashPassword,
  resolveSession,
  verifyPassword,
  type Actor,
} from '../../server/api/_lib/auth';
import { permissionsForRole } from '../../server/api/_lib/permissions';
import type { Role } from '../../shared/v3-users';
import {
  createMigratedDb,
  insertRow,
  jsonRequest,
  type TestDatabase,
} from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

const OWNER_ACTOR: Actor = {
  email: 'admin',
  source: 'password',
  userId: 1,
  role: 'owner',
  active: true,
  permissions: ['*'],
  maxDiscountPercent: 100,
};

function ctx(
  db: DatabaseHandle,
  request: Request,
  params: Record<string, string> = {},
  actor: Actor = OWNER_ACTOR,
) {
  return { request, env: { DB: db }, params, data: { actor } };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function seedUser(
  db: DatabaseHandle,
  spec: {
    username: string;
    password: string;
    role: Role;
    active?: number;
    maxDiscountPercent?: number;
    approvalPin?: string | null;
  },
): Promise<{ id: number; passwordVersion: number }> {
  const result = await db
    .prepare(
      `INSERT INTO users
         (username, password_hash, role, active, max_discount_percent, approval_pin_hash)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      spec.username,
      await hashPassword(spec.password),
      spec.role,
      spec.active ?? 1,
      spec.maxDiscountPercent ?? 0,
      spec.approvalPin ? await hashPassword(spec.approvalPin) : null,
    )
    .run();
  const id = Number(result.meta.last_row_id);
  const row = await db
    .prepare('SELECT password_version FROM users WHERE id = ?')
    .bind(id)
    .first<{ password_version: number }>();
  return { id, passwordVersion: row?.password_version ?? 1 };
}

async function sessionTokenFor(db: DatabaseHandle, userId: number): Promise<string> {
  const row = await db
    .prepare('SELECT id, password_version FROM users WHERE id = ?')
    .bind(userId)
    .first<{ id: number; password_version: number }>();
  if (!row) throw new Error('seed user missing');
  const { token } = await createSession(db, row);
  return token;
}

function createUser(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<Response> {
  return usersApi.onRequestPost(
    ctx(db, jsonRequest('http://127.0.0.1/api/users', 'POST', body)),
  );
}

function patchUser(
  db: DatabaseHandle,
  id: string | number,
  body: Record<string, unknown>,
  useParams = true,
): Promise<Response> {
  return usersApi.onRequestPatch(
    ctx(
      db,
      jsonRequest(`http://127.0.0.1/api/users/${id}`, 'PATCH', body),
      useParams ? { id: String(id) } : {},
    ),
  );
}

function getAudit(db: DatabaseHandle, query = ''): Promise<Response> {
  return auditApi.onRequestGet(
    ctx(
      db,
      new Request(`http://127.0.0.1/api/audit${query ? `?${query}` : ''}`),
    ),
  );
}

describe('users API', () => {
  it('creates, lists, validates and never exposes hashes', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const ownerRes = await createUser(db, {
      username: '  Admin  ',
      password: 'password123',
      role: 'owner',
      maxDiscountPercent: 100,
      approvalPin: '4321',
    });
    expect(ownerRes.status).toBe(201);
    const owner = await readJson<Record<string, unknown>>(ownerRes);
    expect(owner).toMatchObject({
      username: 'Admin',
      role: 'owner',
      active: true,
      maxDiscountPercent: 100,
      hasApprovalPin: true,
    });
    expect(typeof owner.id).toBe('number');
    expect(typeof owner.createdAt).toBe('string');
    expect(typeof owner.updatedAt).toBe('string');
    const serializedOwner = JSON.stringify(owner);
    expect(serializedOwner).not.toMatch(/password|approval_pin_hash|pbkdf2/i);

    // Hashes are stored hashed, never plaintext.
    const dbRow = await db
      .prepare(
        'SELECT password_hash, approval_pin_hash, active FROM users WHERE id = ?',
      )
      .bind(owner.id)
      .first<{ password_hash: string; approval_pin_hash: string; active: number }>();
    expect(dbRow?.active).toBe(1);
    expect(dbRow?.password_hash.startsWith('pbkdf2-sha256$')).toBe(true);
    expect(dbRow?.password_hash).not.toContain('password123');
    expect(dbRow?.approval_pin_hash.startsWith('pbkdf2-sha256$')).toBe(true);
    expect(dbRow?.approval_pin_hash).not.toContain('4321');
    await expect(verifyPassword('password123', dbRow!.password_hash)).resolves.toBe(
      true,
    );
    await expect(verifyPassword('4321', dbRow!.approval_pin_hash)).resolves.toBe(
      true,
    );

    const cashierRes = await createUser(db, {
      username: 'sara',
      password: 'cashier123',
      role: 'cashier',
    });
    expect(cashierRes.status).toBe(201);
    const cashier = await readJson<Record<string, unknown>>(cashierRes);
    expect(cashier).toMatchObject({
      username: 'sara',
      role: 'cashier',
      active: true,
      maxDiscountPercent: 0,
      hasApprovalPin: false,
    });

    const nullPinRes = await createUser(db, {
      username: 'stock',
      password: 'stockkeeper1',
      role: 'stockkeeper',
      approvalPin: null,
    });
    expect(nullPinRes.status).toBe(201);
    expect(await readJson(nullPinRes)).toMatchObject({ hasApprovalPin: false });

    // Case-insensitive duplicate username → 409 USERNAME_TAKEN.
    const dupRes = await createUser(db, {
      username: 'ADMIN',
      password: 'anotherpass1',
      role: 'manager',
    });
    expect(dupRes.status).toBe(409);
    expect((await readJson<ErrorBody>(dupRes)).error.code).toBe('USERNAME_TAKEN');

    // List ordered by id, hashes absent.
    const listRes = await usersApi.onRequestGet(
      ctx(db, new Request('http://127.0.0.1/api/users')),
    );
    expect(listRes.status).toBe(200);
    const list = await readJson<Array<Record<string, unknown>>>(listRes);
    expect(list.map((u) => u.username)).toEqual(['Admin', 'sara', 'stock']);
    expect(list.map((u) => u.id)).toEqual(
      [...list.map((u) => u.id)].sort((a, b) => Number(a) - Number(b)),
    );
    expect(JSON.stringify(list)).not.toMatch(/password|pbkdf2|approval_pin_hash/i);
  });

  it('rejects invalid create payloads with 400 VALIDATION_ERROR', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const base = {
      username: 'ValidName',
      password: 'password123',
      role: 'cashier',
    };
    const invalid: Array<Record<string, unknown>> = [
      { ...base, username: '' },
      { ...base, username: '   ' },
      { ...base, username: 'a'.repeat(65) },
      { ...base, password: 'short' },
      { ...base, password: 'x'.repeat(201) },
      { ...base, role: 'admin' },
      { ...base, maxDiscountPercent: 101 },
      { ...base, maxDiscountPercent: -1 },
      { ...base, maxDiscountPercent: 2.5 },
      { ...base, approvalPin: '123' },
      { ...base, approvalPin: '123456789' },
      { ...base, approvalPin: '12ab' },
      { ...base, approvalPin: '' },
    ];
    for (const body of invalid) {
      const res = await createUser(db, body);
      expect(res.status).toBe(400);
      expect((await readJson<ErrorBody>(res)).error.code).toBe('VALIDATION_ERROR');
    }

    const count = await db
      .prepare('SELECT COUNT(*) AS count FROM users')
      .first<{ count: number }>();
    expect(Number(count?.count)).toBe(0);
  });

  it('patches users: fields, password_version bump/session revoke, PIN clear, 404', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const created = await createUser(db, {
      username: 'sara',
      password: 'cashier123',
      role: 'cashier',
      approvalPin: '4321',
    });
    expect(created.status).toBe(201);
    const user = await readJson<{ id: number }>(created);

    // Live session before the password change.
    const oldToken = await sessionTokenFor(db, user.id);
    expect(await resolveSession(db, oldToken)).not.toBeNull();

    const patchRes = await patchUser(db, user.id, {
      role: 'manager',
      maxDiscountPercent: 15,
      approvalPin: '9876',
    });
    expect(patchRes.status).toBe(200);
    expect(await readJson(patchRes)).toMatchObject({
      id: user.id,
      username: 'sara',
      role: 'manager',
      active: true,
      maxDiscountPercent: 15,
      hasApprovalPin: true,
    });

    const afterRole = await db
      .prepare('SELECT approval_pin_hash FROM users WHERE id = ?')
      .bind(user.id)
      .first<{ approval_pin_hash: string }>();
    await expect(verifyPassword('9876', afterRole!.approval_pin_hash)).resolves.toBe(
      true,
    );
    await expect(verifyPassword('4321', afterRole!.approval_pin_hash)).resolves.toBe(
      false,
    );

    // Clearing the approval PIN.
    const clearPin = await patchUser(db, user.id, { approvalPin: null });
    expect(clearPin.status).toBe(200);
    expect(await readJson(clearPin)).toMatchObject({ hasApprovalPin: false });
    const cleared = await db
      .prepare('SELECT approval_pin_hash FROM users WHERE id = ?')
      .bind(user.id)
      .first<{ approval_pin_hash: string | null }>();
    expect(cleared?.approval_pin_hash).toBeNull();

    // Deactivate and reactivate.
    const deactivate = await patchUser(db, user.id, { active: false });
    expect(deactivate.status).toBe(200);
    expect(await readJson(deactivate)).toMatchObject({ active: false });
    const reactivate = await patchUser(db, user.id, { active: true });
    expect(await readJson(reactivate)).toMatchObject({ active: true });

    // Password change bumps password_version and revokes old sessions.
    const passRes = await patchUser(db, user.id, { password: 'newpassword1' });
    expect(passRes.status).toBe(200);
    const hashRow = await db
      .prepare('SELECT password_hash, password_version FROM users WHERE id = ?')
      .bind(user.id)
      .first<{ password_hash: string; password_version: number }>();
    expect(hashRow?.password_version).toBe(2);
    await expect(verifyPassword('newpassword1', hashRow!.password_hash)).resolves.toBe(
      true,
    );
    await expect(verifyPassword('cashier123', hashRow!.password_hash)).resolves.toBe(
      false,
    );
    expect(await resolveSession(db, oldToken)).toBeNull();

    // Empty patch is a no-op 200.
    const noop = await patchUser(db, user.id, {});
    expect(noop.status).toBe(200);
    expect(await readJson(noop)).toMatchObject({ role: 'manager' });

    // Fallback id parsing from the URL when params are absent.
    const viaPath = await patchUser(db, user.id, { maxDiscountPercent: 5 }, false);
    expect(viaPath.status).toBe(200);
    expect(await readJson(viaPath)).toMatchObject({ maxDiscountPercent: 5 });

    // Missing / malformed ids → 404 USER_NOT_FOUND.
    const missing = await patchUser(db, 9999, { role: 'cashier' });
    expect(missing.status).toBe(404);
    expect((await readJson<ErrorBody>(missing)).error.code).toBe('USER_NOT_FOUND');
    const malformed = await patchUser(db, 'abc', { role: 'cashier' });
    expect(malformed.status).toBe(404);
    expect((await readJson<ErrorBody>(malformed)).error.code).toBe('USER_NOT_FOUND');

    // Invalid patch payload → 400 VALIDATION_ERROR.
    const bad = await patchUser(db, user.id, { role: 'superuser' });
    expect(bad.status).toBe(400);
    expect((await readJson<ErrorBody>(bad)).error.code).toBe('VALIDATION_ERROR');
    const badPass = await patchUser(db, user.id, { password: 'short' });
    expect(badPass.status).toBe(400);
    const badPin = await patchUser(db, user.id, { approvalPin: 'abc' });
    expect(badPin.status).toBe(400);
  });

  it('blocks demoting or deactivating the last active owner', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const owner1 = await seedUser(db, {
      username: 'owner1',
      password: 'owner1pass',
      role: 'owner',
      maxDiscountPercent: 100,
    });
    const cashier = await seedUser(db, {
      username: 'cashier1',
      password: 'cashier1pass',
      role: 'cashier',
    });
    // Non-owner deactivation is fine even with a single owner.
    const deactivateCashier = await patchUser(db, cashier.id, { active: false });
    expect(deactivateCashier.status).toBe(200);

    // Single active owner: both demotion and deactivation are refused.
    const demote = await patchUser(db, owner1.id, { role: 'manager' });
    expect(demote.status).toBe(422);
    expect((await readJson<ErrorBody>(demote)).error.code).toBe('LAST_OWNER');
    const deactivate = await patchUser(db, owner1.id, { active: false });
    expect(deactivate.status).toBe(422);
    expect((await readJson<ErrorBody>(deactivate)).error.code).toBe('LAST_OWNER');
    const unchanged = await db
      .prepare('SELECT role, active FROM users WHERE id = ?')
      .bind(owner1.id)
      .first<{ role: string; active: number }>();
    expect(unchanged).toEqual({ role: 'owner', active: 1 });

    // With a second active owner the first can be demoted...
    const owner2 = await seedUser(db, {
      username: 'owner2',
      password: 'owner2pass',
      role: 'owner',
      maxDiscountPercent: 100,
    });
    const demoteOwner1 = await patchUser(db, owner1.id, { role: 'manager' });
    expect(demoteOwner1.status).toBe(200);
    expect(await readJson(demoteOwner1)).toMatchObject({ role: 'manager' });

    // ...but the remaining active owner is protected.
    const demoteLast = await patchUser(db, owner2.id, { role: 'cashier' });
    expect(demoteLast.status).toBe(422);
    expect((await readJson<ErrorBody>(demoteLast)).error.code).toBe('LAST_OWNER');
    const deactivateLast = await patchUser(db, owner2.id, { active: false });
    expect(deactivateLast.status).toBe(422);

    // Adding a third active owner lets owner2 step down.
    await seedUser(db, {
      username: 'owner3',
      password: 'owner3pass',
      role: 'owner',
      maxDiscountPercent: 100,
    });
    const deactivateOwner2 = await patchUser(db, owner2.id, { active: false });
    expect(deactivateOwner2.status).toBe(200);
    expect(await readJson(deactivateOwner2)).toMatchObject({ active: false });
  });
});

describe('audit log', () => {
  it('writes audit rows from users mutations with sanitized snapshots', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const created = await createUser(db, {
      username: 'audited',
      password: 'secretpassword1',
      role: 'cashier',
      approvalPin: '4321',
    });
    expect(created.status).toBe(201);
    const user = await readJson<{ id: number }>(created);
    const patched = await patchUser(db, user.id, {
      role: 'manager',
      password: 'newsecret123',
      approvalPin: null,
    });
    expect(patched.status).toBe(200);

    const res = await getAudit(db);
    expect(res.status).toBe(200);
    const rows = await readJson<Array<Record<string, unknown>>>(res);
    expect(rows).toHaveLength(2);
    const [updateRow, createRow] = rows;

    expect(createRow).toMatchObject({
      action: 'user.create',
      entityType: 'user',
      entityId: String(user.id),
      username: 'admin',
      role: 'owner',
      userId: 1,
      after: {
        id: user.id,
        username: 'audited',
        role: 'cashier',
        active: true,
        maxDiscountPercent: 0,
        hasApprovalPin: true,
      },
    });
    expect(createRow.before).toBeNull();
    expect(createRow.metadata).toBeNull();
    expect(updateRow).toMatchObject({
      action: 'user.update',
      entityType: 'user',
      entityId: String(user.id),
      before: { role: 'cashier', hasApprovalPin: true },
      after: { role: 'manager', hasApprovalPin: false },
    });
    expect(updateRow.metadata).toEqual({
      changed: ['role', 'password', 'approvalPin'],
    });
    expect(typeof updateRow.createdAt).toBe('string');
    expect(Array.isArray(rows)).toBe(true);

    // No password/PIN material anywhere in the audit payloads.
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('secretpassword1');
    expect(serialized).not.toContain('newsecret123');
    expect(serialized).not.toContain('4321');
    expect(serialized).not.toMatch(/password_hash|approval_pin_hash|pbkdf2/i);
  });

  it('normalizes actor shapes in writeAudit', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    await writeAudit(
      db,
      { actor: { email: 'manager1', role: 'manager', userId: 7 } },
      {
        action: 'test.one',
        entityType: 'sale',
        entityId: 12,
        summary: 'From context',
        before: { a: 1 },
        after: { a: 2 },
        metadata: { note: 'ok' },
      },
    );
    await writeAudit(db, { username: 'direct', role: 'cashier', id: 8 }, {
      action: 'test.two',
      entityType: 'product',
      entityId: 'P-1',
    });
    await writeAudit(db, null, { action: 'test.three' });
    await writeAudit(db, {}, { action: 'test.four', entityType: '' });

    const { results } = await db
      .prepare(
        `SELECT user_id, username, role, action, entity_type, entity_id, summary,
                before_json, after_json, metadata_json
           FROM audit_log ORDER BY id ASC`,
      )
      .all<Record<string, unknown>>();
    expect(results).toHaveLength(4);
    expect(results[0]).toMatchObject({
      user_id: 7,
      username: 'manager1',
      role: 'manager',
      action: 'test.one',
      entity_type: 'sale',
      entity_id: '12',
      summary: 'From context',
      before_json: JSON.stringify({ a: 1 }),
      after_json: JSON.stringify({ a: 2 }),
      metadata_json: JSON.stringify({ note: 'ok' }),
    });
    expect(results[1]).toMatchObject({
      user_id: 8,
      username: 'direct',
      role: 'cashier',
      action: 'test.two',
      entity_id: 'P-1',
      summary: null,
      before_json: null,
      after_json: null,
      metadata_json: null,
    });
    expect(results[2]).toMatchObject({
      user_id: null,
      username: null,
      role: null,
      action: 'test.three',
      entity_type: null,
      entity_id: null,
    });
    expect(results[3]).toMatchObject({
      action: 'test.four',
      entity_type: null,
    });
  });

  it('filters, orders and limits GET /api/audit', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    await writeAudit(db, { actor: OWNER_ACTOR }, {
      action: 'product.update',
      entityType: 'product',
      entityId: 5,
      summary: 'Update, "quoted" product',
      before: { price: 1 },
      after: { price: 2 },
      metadata: { fields: ['price'] },
    });
    await writeAudit(db, { email: 'sara', role: 'cashier' }, {
      action: 'sale.create',
      entityType: 'sale',
      entityId: 9,
      summary: 'Sale 9',
      metadata: { total: 100 },
    });
    await writeAudit(db, null, {
      action: 'system.reset',
      entityType: 'system',
      summary: 'Reset',
    });
    const setCreated = (action: string, ts: string) =>
      db
        .prepare('UPDATE audit_log SET created_at = ? WHERE action = ?')
        .bind(ts, action)
        .run();
    await setCreated('product.update', '2026-01-05T10:00:00Z');
    await setCreated('sale.create', '2026-02-10T10:00:00Z');
    await setCreated('system.reset', '2026-03-15T10:00:00Z');

    // Malformed legacy JSON columns collapse to null.
    await insertRow(db, 'audit_log', {
      action: 'legacy.row',
      entity_type: 'x',
      username: 'old',
      before_json: 'not json',
      after_json: '{bad',
      metadata_json: '"a string"',
      created_at: '2026-02-01T00:00:00Z',
    });

    const all = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db),
    );
    expect(all.map((r) => r.action)).toEqual([
      'system.reset',
      'sale.create',
      'legacy.row',
      'product.update',
    ]);
    const productRow = all.find((r) => r.action === 'product.update');
    expect(productRow).toMatchObject({
      before: { price: 1 },
      after: { price: 2 },
      metadata: { fields: ['price'] },
      userId: 1,
      username: 'admin',
      role: 'owner',
    });
    const legacyRow = all.find((r) => r.action === 'legacy.row');
    expect(legacyRow).toMatchObject({
      before: null,
      after: null,
      metadata: null,
      userId: null,
      username: 'old',
      role: null,
      entityId: null,
      summary: null,
    });

    const byAction = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, 'action=sale.create'),
    );
    expect(byAction.map((r) => r.action)).toEqual(['sale.create']);

    const byEntity = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, 'entityType=product'),
    );
    expect(byEntity.map((r) => r.action)).toEqual(['product.update']);

    const byUser = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, 'username=SARA'),
    );
    expect(byUser.map((r) => r.action)).toEqual(['sale.create']);

    const byQ = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, `q=${encodeURIComponent('quoted')}`),
    );
    expect(byQ.map((r) => r.action)).toEqual(['product.update']);

    const byEntityId = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, 'q=9'),
    );
    expect(byEntityId.map((r) => r.action)).toEqual(['sale.create']);

    const ranged = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, 'from=2026-02-01&to=2026-02-28'),
    );
    expect(ranged.map((r) => r.action)).toEqual(['sale.create', 'legacy.row']);

    const dateOnlyTo = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, 'to=2026-01-05'),
    );
    expect(dateOnlyTo.map((r) => r.action)).toEqual(['product.update']);

    const fromOnly = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, 'from=2026-03-01'),
    );
    expect(fromOnly.map((r) => r.action)).toEqual(['system.reset']);

    const limited = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, 'limit=2'),
    );
    expect(limited.map((r) => r.action)).toEqual(['system.reset', 'sale.create']);

    const badLimit = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, 'limit=abc'),
    );
    expect(badLimit).toHaveLength(4);

    const wildcardQ = await readJson<Array<Record<string, unknown>>>(
      await getAudit(db, `q=${encodeURIComponent('%')}`),
    );
    expect(wildcardQ).toHaveLength(0);
  });

  it('exports filtered audit rows as CSV with escaping and details', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const baseActor = { actor: { email: 'admin', role: 'owner' } };
    await writeAudit(db, baseActor, {
      action: 'product.update',
      entityType: 'product',
      entityId: 5,
      summary: 'Update, "quoted" product',
      before: { price: 1 },
      metadata: { fields: ['price'] },
    });
    await writeAudit(db, baseActor, {
      action: 'formula.test',
      entityType: 'misc',
      summary: '=1+1',
    });
    await writeAudit(db, null, {
      action: 'system.reset',
      entityType: 'system',
      summary: 'Reset',
    });

    const res = await auditApi.onRequestExportCsv(
      ctx(db, new Request('http://127.0.0.1/api/audit/export.csv?action=product.update')),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="audit-log.csv"',
    );
    const text = await res.text();
    const lines = text.split('\r\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      'createdAt,username,role,action,entityType,entityId,summary,details',
    );
    expect(lines[1]).toContain(',admin,owner,product.update,product,5,');
    expect(lines[1]).toContain('"Update, ""quoted"" product"');
    expect(lines[1]).toContain('""before"":{""price"":1}');
    expect(lines[1]).toContain('""metadata"":{""fields"":[""price""]}');

    // Formula guard + empty details cell.
    const all = await auditApi.onRequestExportCsv(
      ctx(db, new Request('http://127.0.0.1/api/audit/export.csv')),
    );
    const allText = await all.text();
    const allLines = allText.split('\r\n').filter((line) => line.length > 0);
    expect(allLines).toHaveLength(4);
    expect(allText).toContain("'=1+1");
    const resetLine = allLines.find((line) => line.includes('system.reset'));
    expect(resetLine?.endsWith(',Reset,')).toBe(true);
  });
});

describe('auth login/me additions and inactive rejection', () => {
  async function login(
    db: DatabaseHandle,
    username: string,
    password: string,
  ): Promise<Response> {
    return authApi.onRequestPostLogin({
      request: jsonRequest('http://127.0.0.1/api/auth/login', 'POST', {
        username,
        password,
      }),
      env: { DB: db },
    });
  }

  function tokenFromSetCookie(response: Response): string | null {
    const header = response.headers.get('set-cookie');
    if (!header) return null;
    const match = /bh_session=([^;]+)/.exec(header);
    return match ? match[1] : null;
  }

  async function me(db: DatabaseHandle, token: string): Promise<Response> {
    return authApi.onRequestGetMe({
      request: new Request('http://127.0.0.1/api/auth/me', {
        headers: { cookie: `bh_session=${token}` },
      }),
      env: { DB: db },
    });
  }

  it('login and /me return role, permissions and maxDiscountPercent', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const owner = await seedUser(db, {
      username: 'Owner',
      password: 'ownerpass123',
      role: 'owner',
      maxDiscountPercent: 100,
    });
    await seedUser(db, {
      username: 'Manager',
      password: 'managerpass123',
      role: 'manager',
      maxDiscountPercent: 25,
    });

    const ownerLogin = await login(db, 'Owner', 'ownerpass123');
    expect(ownerLogin.status).toBe(200);
    const ownerToken = tokenFromSetCookie(ownerLogin);
    expect(ownerToken).toBeTruthy();
    expect(await ownerLogin.json()).toEqual({
      username: 'Owner',
      role: 'owner',
      permissions: ['*'],
      maxDiscountPercent: 100,
    });

    const ownerMe = await me(db, ownerToken!);
    expect(ownerMe.status).toBe(200);
    expect(await ownerMe.json()).toEqual({
      username: 'Owner',
      role: 'owner',
      permissions: ['*'],
      maxDiscountPercent: 100,
    });

    const mgrLogin = await login(db, 'manager', 'managerpass123');
    expect(mgrLogin.status).toBe(200);
    const mgrToken = tokenFromSetCookie(mgrLogin);
    expect(mgrToken).toBeTruthy();
    expect(await mgrLogin.json()).toEqual({
      username: 'Manager',
      role: 'manager',
      permissions: permissionsForRole('manager'),
      maxDiscountPercent: 25,
    });
    const mgrMe = await me(db, mgrToken!);
    expect(mgrMe.status).toBe(200);
    expect(await mgrMe.json()).toEqual({
      username: 'Manager',
      role: 'manager',
      permissions: permissionsForRole('manager'),
      maxDiscountPercent: 25,
    });
    expect(owner.id).toBeGreaterThan(0);
  });

  it('rejects wrong passwords and inactive users with 401 INVALID_CREDENTIALS', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    await seedUser(db, {
      username: 'Manager',
      password: 'managerpass123',
      role: 'manager',
      maxDiscountPercent: 25,
    });
    const inactive = await seedUser(db, {
      username: 'Inactive',
      password: 'inactivepass1',
      role: 'cashier',
      active: 0,
    });

    const wrongPass = await login(db, 'Manager', 'wrongpassword');
    expect(wrongPass.status).toBe(401);
    expect(await wrongPass.json()).toMatchObject({
      error: { code: 'INVALID_CREDENTIALS' },
    });

    const unknown = await login(db, 'Nobody', 'managerpass123');
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toMatchObject({
      error: { code: 'INVALID_CREDENTIALS' },
    });

    const inactiveLogin = await login(db, 'Inactive', 'inactivepass1');
    expect(inactiveLogin.status).toBe(401);
    expect(await inactiveLogin.json()).toMatchObject({
      error: { code: 'INVALID_CREDENTIALS' },
    });
    expect(inactiveLogin.headers.get('set-cookie')).toBeNull();

    // A session minted before deactivation stops working.
    const token = await sessionTokenFor(db, inactive.id);
    // inactive seeded user has active=0, so session resolves to null already.
    expect(await resolveSession(db, token)).toBeNull();
    const inactiveMe = await me(db, token);
    expect(inactiveMe.status).toBe(401);
    expect(await inactiveMe.json()).toMatchObject({
      error: { code: 'UNAUTHORIZED' },
    });

    // Deactivating an active user also invalidates their existing session.
    const active = await seedUser(db, {
      username: 'Active',
      password: 'activepass123',
      role: 'cashier',
    });
    const activeLogin = await login(db, 'Active', 'activepass123');
    expect(activeLogin.status).toBe(200);
    const activeToken = tokenFromSetCookie(activeLogin)!;
    expect((await me(db, activeToken)).status).toBe(200);
    await db
      .prepare("UPDATE users SET active = 0 WHERE id = ?")
      .bind(active.id)
      .run();
    const revokedMe = await me(db, activeToken);
    expect(revokedMe.status).toBe(401);
  });
});

describe('middleware permission enforcement', () => {
  async function runMiddleware(
    db: DatabaseHandle,
    request: Request,
    data: Record<string, unknown> = {},
  ): Promise<{ response: Response; nextCalled: boolean }> {
    let nextCalled = false;
    const response = await middlewareOnRequest({
      request,
      env: { DB: db },
      data,
      next: async () => {
        nextCalled = true;
        return new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    return { response, nextCalled };
  }

  function req(
    path: string,
    method: string,
    token: string | null,
    extraHeaders: Record<string, string> = {},
    body?: string,
  ): Request {
    const headers: Record<string, string> = { ...extraHeaders };
    if (token) headers.cookie = `bh_session=${token}`;
    return new Request(`http://127.0.0.1${path}`, {
      method,
      headers,
      body,
    });
  }

  it('returns 403 FORBIDDEN for missing permission before CSRF checks', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const cashier = await seedUser(db, {
      username: 'cashier',
      password: 'cashierpass1',
      role: 'cashier',
    });
    const cashierToken = await sessionTokenFor(db, cashier.id);

    // Cross-origin + wrong content-type would be CSRF errors, but permission
    // denial comes first (auth → permission → CSRF).
    const forbidden = await runMiddleware(
      db,
      req('/api/products', 'POST', cashierToken, {
        origin: 'https://evil.example.com',
        'content-type': 'text/plain',
      }, '{}'),
    );
    expect(forbidden.nextCalled).toBe(false);
    expect(forbidden.response.status).toBe(403);
    expect(await forbidden.response.json()).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    expect(forbidden.response.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const usersList = await runMiddleware(
      db,
      req('/api/users', 'GET', cashierToken),
    );
    expect(usersList.nextCalled).toBe(false);
    expect(usersList.response.status).toBe(403);

    const auditList = await runMiddleware(
      db,
      req('/api/audit', 'GET', cashierToken),
    );
    expect(auditList.nextCalled).toBe(false);
    expect(auditList.response.status).toBe(403);

    const reports = await runMiddleware(
      db,
      req('/api/reports/sales', 'GET', cashierToken),
    );
    expect(reports.nextCalled).toBe(false);
    expect(reports.response.status).toBe(403);

    const expenses = await runMiddleware(
      db,
      req('/api/expenses', 'GET', cashierToken),
    );
    expect(expenses.nextCalled).toBe(false);
    expect(expenses.response.status).toBe(403);

    // POS routes stay open for cashiers.
    const sell = await runMiddleware(
      db,
      req('/api/sales', 'POST', cashierToken, {
        'content-type': 'application/json',
      }, '{}'),
    );
    expect(sell.nextCalled).toBe(true);
    expect(sell.response.status).toBe(200);

    const salesList = await runMiddleware(
      db,
      req('/api/sales', 'GET', cashierToken),
    );
    expect(salesList.nextCalled).toBe(true);

    const heldCarts = await runMiddleware(
      db,
      req('/api/held-carts', 'GET', cashierToken),
    );
    expect(heldCarts.nextCalled).toBe(true);

    const shifts = await runMiddleware(
      db,
      req('/api/shifts', 'POST', cashierToken, {
        'content-type': 'application/json',
      }, '{}'),
    );
    expect(shifts.nextCalled).toBe(true);
  });

  it('lets owners through and blocks inactive/no sessions with 401', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const owner = await seedUser(db, {
      username: 'owner',
      password: 'ownerpass123',
      role: 'owner',
      maxDiscountPercent: 100,
    });
    const ownerToken = await sessionTokenFor(db, owner.id);
    const inactive = await seedUser(db, {
      username: 'inactive',
      password: 'inactivepass1',
      role: 'owner',
      active: 0,
    });
    const inactiveToken = await sessionTokenFor(db, inactive.id);

    const ownerUsers = await runMiddleware(
      db,
      req('/api/users', 'GET', ownerToken),
    );
    expect(ownerUsers.nextCalled).toBe(true);
    expect(ownerUsers.response.status).toBe(200);

    const ownerReset = await runMiddleware(
      db,
      req('/api/system/reset', 'POST', ownerToken, {
        'content-type': 'application/json',
      }, '{}'),
    );
    expect(ownerReset.nextCalled).toBe(true);

    const inactiveRes = await runMiddleware(
      db,
      req('/api/users', 'GET', inactiveToken),
    );
    expect(inactiveRes.nextCalled).toBe(false);
    expect(inactiveRes.response.status).toBe(401);
    expect(await inactiveRes.response.json()).toMatchObject({
      error: { code: 'UNAUTHORIZED' },
    });

    const noSession = await runMiddleware(db, req('/api/sales', 'GET', null));
    expect(noSession.nextCalled).toBe(false);
    expect(noSession.response.status).toBe(401);
  });
});

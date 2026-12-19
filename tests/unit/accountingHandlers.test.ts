// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as accountsApi from '../../server/api/accountingAccounts';
import * as journalApi from '../../server/api/accountingJournal';
import {
  hasPermission,
  permissionForRequest,
  permissionsForRole,
} from '../../server/api/_lib/permissions';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import { createJournalEntry } from '../../server/accounting/posting';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

interface TestActor {
  email: string;
  username: string;
  source: 'password';
  role: 'manager' | 'cashier' | 'owner';
  permissions: string[];
  userId: number;
}

const MANAGER: TestActor = {
  email: 'manager1',
  username: 'manager1',
  source: 'password',
  role: 'manager',
  permissions: ['accounting_view', 'accounting_manage'],
  userId: 2,
};

function ctx(
  db: DatabaseHandle,
  request: Request,
  params: Record<string, string> = {},
  actor: TestActor = MANAGER,
) {
  return { request, env: { DB: db }, params, data: { actor } };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

async function errorOf(response: Response): Promise<ErrorBody['error']> {
  const body = await readJson<ErrorBody>(response);
  return body.error;
}

const BASE = 'http://localhost';

function getReq(url: string): Request {
  return new Request(url, { method: 'GET' });
}

function postReq(url: string, body: unknown): Request {
  return jsonRequest(url, 'POST', body);
}

function patchReq(url: string, body: unknown): Request {
  return jsonRequest(url, 'PATCH', body);
}

function deleteReq(url: string): Request {
  return new Request(url, { method: 'DELETE' });
}

async function today(db: DatabaseHandle): Promise<string> {
  return businessDateInTz(new Date(), await storeTimezone(db));
}

function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

interface AccountDto {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string;
  type: string;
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

interface JournalLineDto {
  id: number;
  entryId: number;
  accountId: number;
  accountCode: string;
  accountNameAr: string;
  accountNameEn: string;
  accountType: string;
  debitUsdCents: number;
  creditUsdCents: number;
  memo: string | null;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
  currency: string | null;
  amountMinor: number | null;
}

interface JournalEntryDto {
  id: number;
  entryNo: string;
  entryDate: string;
  description: string;
  note: string | null;
  sourceType: string | null;
  sourceId: number | null;
  sourceRef: string | null;
  reversesEntryId: number | null;
  voidedByEntryId: number | null;
  voided: boolean;
  isReversal: boolean;
  createdBy: string | null;
  createdAt: string;
  totalDebitUsdCents: number;
  totalCreditUsdCents: number;
  lines: JournalLineDto[];
}

interface JournalListResponse {
  total: number;
  limit: number;
  offset: number;
  entries: JournalEntryDto[];
}

interface AuditRow {
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  username: string | null;
  before_json: string | null;
  after_json: string | null;
  metadata_json: string | null;
}

async function auditRows(db: DatabaseHandle, action: string): Promise<AuditRow[]> {
  const { results } = await db
    .prepare(
      `SELECT action, entity_type, entity_id, username, before_json, after_json, metadata_json
         FROM audit_log WHERE action = ? ORDER BY id ASC`,
    )
    .bind(action)
    .all<AuditRow>();
  return results;
}

async function systemAccountId(db: DatabaseHandle, systemKey: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE system_key = ?')
    .bind(systemKey)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing system account ${systemKey}`);
  return row.id;
}

async function createAccount(
  db: DatabaseHandle,
  overrides: Record<string, unknown>,
): Promise<AccountDto> {
  let code = '6100';
  let index = 0;
  let response: Response;
  // Retry with a fresh code when the caller did not pin one.
  for (;;) {
    const body = {
      nameAr: 'حساب اختبار',
      nameEn: 'Test account',
      type: 'asset',
      ...(overrides.code === undefined ? { code } : {}),
      ...overrides,
    };
    response = await accountsApi.onRequestPost(
      ctx(db, postReq(`${BASE}/api/accounting/accounts`, body)),
    );
    if (response.status !== 409 || overrides.code !== undefined) break;
    index += 1;
    code = `6${String(100 + index).padStart(3, '0')}`;
  }
  expect(response.status).toBe(201);
  return readJson<AccountDto>(response);
}

async function createManual(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<Response> {
  return journalApi.onRequestPost(
    ctx(db, postReq(`${BASE}/api/accounting/journal`, body)),
  );
}

async function createManualOk(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<JournalEntryDto> {
  const response = await createManual(db, body);
  expect(response.status).toBe(201);
  return readJson<JournalEntryDto>(response);
}

async function getAccounts(
  db: DatabaseHandle,
  query = '',
): Promise<AccountDto[]> {
  const response = await accountsApi.onRequestGet(
    ctx(db, getReq(`${BASE}/api/accounting/accounts${query}`)),
  );
  expect(response.status).toBe(200);
  return readJson<AccountDto[]>(response);
}

async function listJournal(
  db: DatabaseHandle,
  query = '',
): Promise<{ response: Response; body: JournalListResponse }> {
  const response = await journalApi.onRequestGet(
    ctx(db, getReq(`${BASE}/api/accounting/journal${query}`)),
  );
  if (response.status !== 200) {
    return { response, body: { total: 0, limit: 0, offset: 0, entries: [] } };
  }
  return { response, body: await readJson<JournalListResponse>(response) };
}

/* ------------------------------------------------------------------ */
/* Permissions                                                        */
/* ------------------------------------------------------------------ */

describe('accounting permissions', () => {
  it('adds accounting permissions to manager only (additive)', () => {
    expect(permissionsForRole('manager')).toContain('accounting_view');
    expect(permissionsForRole('manager')).toContain('accounting_manage');
    expect(permissionsForRole('cashier')).not.toContain('accounting_view');
    expect(permissionsForRole('cashier')).not.toContain('accounting_manage');
    expect(permissionsForRole('stockkeeper')).not.toContain('accounting_view');
    expect(permissionsForRole('stockkeeper')).not.toContain('accounting_manage');
    expect(hasPermission({ role: 'owner' }, 'accounting_manage')).toBe(true);
    expect(hasPermission({ role: 'manager' }, 'accounting_view')).toBe(true);
    expect(hasPermission({ role: 'manager' }, 'accounting_manage')).toBe(true);
    expect(hasPermission({ role: 'cashier' }, 'accounting_view')).toBe(false);
    expect(hasPermission({ role: 'cashier' }, 'accounting_manage')).toBe(false);
    expect(hasPermission({ role: 'stockkeeper' }, 'accounting_view')).toBe(false);
    expect(hasPermission({ role: 'stockkeeper' }, 'accounting_manage')).toBe(false);
  });

  it('maps /api/accounting GET reads to accounting_view and mutations to accounting_manage', () => {
    const getPaths = [
      '/api/accounting',
      '/api/accounting/accounts',
      '/api/accounting/accounts/5',
      '/api/accounting/journal',
      '/api/accounting/journal/12',
      '/api/accounting/summary',
      '/api/accounting/reports/trial-balance',
      '/api/accounting/reports/parties',
      '/api/accounting/cheques',
      '/api/accounting/fixed-assets',
    ];
    for (const path of getPaths) {
      expect(permissionForRequest('GET', path)).toBe('accounting_view');
    }
    const mutationCases: Array<[string, string]> = [
      ['POST', '/api/accounting/accounts'],
      ['PATCH', '/api/accounting/accounts/5'],
      ['DELETE', '/api/accounting/accounts/5'],
      ['POST', '/api/accounting/journal'],
      ['POST', '/api/accounting/journal/5/reverse'],
      ['POST', '/api/accounting/sync'],
      ['PATCH', '/api/accounting/cheques/1'],
      ['POST', '/api/accounting/fixed-assets/depreciate'],
    ];
    for (const [method, path] of mutationCases) {
      expect(permissionForRequest(method, path)).toBe('accounting_manage');
    }
    // Existing rules unchanged.
    expect(permissionForRequest('GET', '/api/stocktakes')).toBe('stocktake_view');
    expect(permissionForRequest('POST', '/api/stocktakes')).toBe('stocktake_manage');
    expect(permissionForRequest('GET', '/api/accountingx')).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Accounts                                                           */
/* ------------------------------------------------------------------ */

describe('accounting accounts API', () => {
  it('lists seeded system accounts with zero balances sorted by code', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const accounts = await getAccounts(handle.db);
    expect(accounts.length).toBeGreaterThanOrEqual(30);
    const codes = accounts.map((account) => account.code.toLowerCase());
    expect(codes).toEqual([...codes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

    const group1 = accounts.find((account) => account.code === '1');
    const group11 = accounts.find((account) => account.code === '11');
    expect(group1?.isGroup).toBe(true);
    expect(group1?.isSystem).toBe(true);
    expect(group1?.parentId).toBeNull();
    expect(group11?.isGroup).toBe(true);
    expect(group11?.parentId).toBe(group1?.id ?? null);

    const cash = accounts.find((account) => account.systemKey === 'cash');
    expect(cash).toBeDefined();
    expect(cash?.code).toBe('1000');
    expect(cash?.nameEn).toBe('Cash on hand');
    expect(cash?.type).toBe('asset');
    expect(cash?.isSystem).toBe(true);
    expect(cash?.isGroup).toBe(false);
    expect(cash?.active).toBe(true);
    expect(cash?.parentId).toBe(group11?.id ?? null);
    expect(cash?.note).toBeNull();
    expect(cash?.debitUsdCents).toBe(0);
    expect(cash?.creditUsdCents).toBe(0);
    expect(cash?.balanceUsdCents).toBe(0);
    expect(typeof cash?.createdAt).toBe('string');
    expect(typeof cash?.updatedAt).toBe('string');
    const keys = Object.keys(cash ?? {}).sort();
    expect(keys).toEqual(
      [
        'id',
        'code',
        'nameAr',
        'nameEn',
        'type',
        'parentId',
        'systemKey',
        'isSystem',
        'isGroup',
        'active',
        'note',
        'debitUsdCents',
        'creditUsdCents',
        'balanceUsdCents',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
  });

  it('creates trimmed accounts, enforces unique code, validates payload and audits', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;

    const createdResponse = await accountsApi.onRequestPost(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/accounts`, {
          code: '  6100 ',
          nameAr: '  إيجار إضافي ',
          nameEn: '  Extra rent  ',
          type: 'expense',
          note: '  note text  ',
        }),
      ),
    );
    expect(createdResponse.status).toBe(201);
    const created = await readJson<AccountDto>(createdResponse);
    expect(created.code).toBe('6100');
    expect(created.nameAr).toBe('إيجار إضافي');
    expect(created.nameEn).toBe('Extra rent');
    expect(created.type).toBe('expense');
    expect(created.parentId).toBeNull();
    expect(created.systemKey).toBeNull();
    expect(created.isSystem).toBe(false);
    expect(created.isGroup).toBe(false);
    expect(created.active).toBe(true);
    expect(created.note).toBe('note text');
    expect(created.debitUsdCents).toBe(0);
    expect(created.balanceUsdCents).toBe(0);

    const audits = await auditRows(db, 'account.create');
    expect(audits).toHaveLength(1);
    expect(audits[0].entity_type).toBe('account');
    expect(audits[0].entity_id).toBe(String(created.id));
    expect(audits[0].username).toBe('manager1');
    expect(audits[0].after_json).toContain('"code":"6100"');

    // Case-insensitive duplicate code.
    const duplicate = await accountsApi.onRequestPost(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/accounts`, {
          code: 'exists-case',
          nameAr: 'أ',
          nameEn: 'A',
          type: 'asset',
        }),
      ),
    );
    expect(duplicate.status).toBe(201);
    const duplicate2 = await accountsApi.onRequestPost(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/accounts`, {
          code: 'EXISTS-CASE',
          nameAr: 'ب',
          nameEn: 'B',
          type: 'asset',
        }),
      ),
    );
    expect(duplicate2.status).toBe(409);
    expect((await errorOf(duplicate2)).code).toBe('ACCOUNT_CODE_TAKEN');

    // Validation failures → 422 VALIDATION_ERROR with {field, reason}.
    const invalidBodies: Array<Record<string, unknown>> = [
      { code: '', nameAr: 'أ', nameEn: 'A', type: 'asset' },
      { code: 'x'.repeat(21), nameAr: 'أ', nameEn: 'A', type: 'asset' },
      { code: '6200', nameAr: '  ', nameEn: 'A', type: 'asset' },
      { code: '6200', nameAr: 'أ', nameEn: '', type: 'asset' },
      { code: '6200', nameAr: 'أ', nameEn: 'A', type: 'income' },
      { code: '6200', nameAr: 'أ', nameEn: 'A', type: 'asset', note: 'x'.repeat(301) },
      { code: '6200', nameAr: 'أ', nameEn: 'A', type: 'asset', active: 'yes' },
      { code: '6200', nameAr: 'أ', nameEn: 'A', type: 'asset', parentId: 0 },
    ];
    for (const body of invalidBodies) {
      const response = await accountsApi.onRequestPost(
        ctx(db, postReq(`${BASE}/api/accounting/accounts`, body)),
      );
      expect(response.status).toBe(422);
      const error = await errorOf(response);
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(typeof error.details?.field).toBe('string');
      expect(typeof error.details?.reason).toBe('string');
    }

    // Missing parent → 422 INVALID_PARENT.
    const badParent = await accountsApi.onRequestPost(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/accounts`, {
          code: '6201',
          nameAr: 'أ',
          nameEn: 'A',
          type: 'asset',
          parentId: 999999,
        }),
      ),
    );
    expect(badParent.status).toBe(422);
    expect((await errorOf(badParent)).code).toBe('INVALID_PARENT');

    // Valid parent + inactive account.
    const child = await createAccount(db, {
      code: '6202',
      type: 'asset',
      parentId: created.id,
      active: false,
    });
    expect(child.parentId).toBe(created.id);
    expect(child.active).toBe(false);

    const activeOnly = await getAccounts(db, '?active=1');
    expect(activeOnly.some((account) => account.id === child.id)).toBe(false);
    const inactiveOnly = await getAccounts(db, '?active=0');
    expect(inactiveOnly.map((account) => account.id)).toEqual([child.id]);
    const all = await getAccounts(db, '?active=all');
    expect(all.some((account) => account.id === child.id)).toBe(true);
    const invalidActive = await accountsApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/accounts?active=maybe`)),
    );
    expect(invalidActive.status).toBe(422);
    expect((await errorOf(invalidActive)).code).toBe('VALIDATION_ERROR');
  });

  it('patches accounts with system protections, entry guards, cycle detection and audits', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;

    const missing = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/999999`, { nameEn: 'Ghost' }),
        { id: '999999' },
      ),
    );
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe('ACCOUNT_NOT_FOUND');

    // System account protections.
    const cashId = await systemAccountId(db, 'cash');
    const systemCode = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${cashId}`, { code: '9999' }),
        { id: String(cashId) },
      ),
    );
    expect(systemCode.status).toBe(422);
    expect((await errorOf(systemCode)).code).toBe('SYSTEM_ACCOUNT_PROTECTED');

    const systemType = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${cashId}`, { type: 'expense' }),
        { id: String(cashId) },
      ),
    );
    expect(systemType.status).toBe(422);
    expect((await errorOf(systemType)).code).toBe('SYSTEM_ACCOUNT_PROTECTED');

    const systemDeactivate = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${cashId}`, { active: false }),
        { id: String(cashId) },
      ),
    );
    expect(systemDeactivate.status).toBe(422);
    expect((await errorOf(systemDeactivate)).code).toBe('SYSTEM_ACCOUNT_PROTECTED');

    const systemKeyChange = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${cashId}`, { systemKey: 'other_key' }),
        { id: String(cashId) },
      ),
    );
    expect(systemKeyChange.status).toBe(422);
    expect((await errorOf(systemKeyChange)).code).toBe('SYSTEM_ACCOUNT_PROTECTED');

    // Names/note remain editable on system accounts.
    const systemRename = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${cashId}`, {
          nameAr: 'النقدية',
          nameEn: 'Cash drawer',
          note: 'renamed',
        }),
        { id: String(cashId) },
      ),
    );
    expect(systemRename.status).toBe(200);
    const renamed = await readJson<AccountDto>(systemRename);
    expect(renamed.nameEn).toBe('Cash drawer');
    expect(renamed.code).toBe('1000');
    expect(renamed.note).toBe('renamed');

    // Non-system account edits.
    const parent = await createAccount(db, {
      code: '6300',
      nameAr: 'أصل',
      nameEn: 'Parent',
      type: 'asset',
    });
    const child = await createAccount(db, {
      code: '6301',
      nameAr: 'فرع',
      nameEn: 'Child',
      type: 'asset',
      parentId: parent.id,
    });

    const patchedResponse = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${child.id}`, {
          nameEn: 'Child renamed',
          note: 'updated',
          active: false,
        }),
        { id: String(child.id) },
      ),
    );
    expect(patchedResponse.status).toBe(200);
    const patched = await readJson<AccountDto>(patchedResponse);
    expect(patched.nameEn).toBe('Child renamed');
    expect(patched.note).toBe('updated');
    expect(patched.active).toBe(false);

    const updates = await auditRows(db, 'account.update');
    expect(updates).toHaveLength(2);
    const childUpdate = updates[updates.length - 1];
    expect(childUpdate.entity_type).toBe('account');
    expect(childUpdate.entity_id).toBe(String(child.id));
    expect(childUpdate.before_json).toContain('"nameEn":"Child"');
    expect(childUpdate.after_json).toContain('"nameEn":"Child renamed"');

    // Invalid parents: missing, self, descendant cycle.
    for (const parentId of [999999, parent.id, child.id]) {
      const response = await accountsApi.onRequestPatch(
        ctx(
          db,
          patchReq(`${BASE}/api/accounting/accounts/${parent.id}`, { parentId }),
          { id: String(parent.id) },
        ),
      );
      expect(response.status).toBe(422);
      expect((await errorOf(response)).code).toBe('INVALID_PARENT');
    }

    // Code conflict on patch.
    const other = await createAccount(db, { code: '6302', type: 'asset' });
    const codeConflict = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${other.id}`, { code: '6300' }),
        { id: String(other.id) },
      ),
    );
    expect(codeConflict.status).toBe(409);
    expect((await errorOf(codeConflict)).code).toBe('ACCOUNT_CODE_TAKEN');

    // Account with journal lines cannot change code/type.
    const debitAcc = await createAccount(db, {
      code: '6400',
      type: 'asset',
      nameAr: 'مدين',
      nameEn: 'Debit',
    });
    const creditAcc = await createAccount(db, {
      code: '6401',
      type: 'revenue',
      nameAr: 'دائن',
      nameEn: 'Credit',
    });
    await createManualOk(db, {
      entryDate: await today(db),
      description: 'lock code and type',
      lines: [
        { accountId: debitAcc.id, debitUsdCents: 1200 },
        { accountId: creditAcc.id, creditUsdCents: 1200 },
      ],
    });

    const codeLocked = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${debitAcc.id}`, { code: '6409' }),
        { id: String(debitAcc.id) },
      ),
    );
    expect(codeLocked.status).toBe(422);
    expect((await errorOf(codeLocked)).code).toBe('ACCOUNT_HAS_ENTRIES');

    const typeLocked = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${debitAcc.id}`, { type: 'expense' }),
        { id: String(debitAcc.id) },
      ),
    );
    expect(typeLocked.status).toBe(422);
    expect((await errorOf(typeLocked)).code).toBe('ACCOUNT_HAS_ENTRIES');

    const nameAllowed = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${debitAcc.id}`, {
          nameEn: 'Debit renamed',
        }),
        { id: String(debitAcc.id) },
      ),
    );
    expect(nameAllowed.status).toBe(200);
    expect((await readJson<AccountDto>(nameAllowed)).nameEn).toBe('Debit renamed');
  });

  it('deletes accounts with guards and computes balances from active lines', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;

    const cashId = await systemAccountId(db, 'cash');
    const systemDelete = await accountsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/accounts/${cashId}`), {
        id: String(cashId),
      }),
    );
    expect(systemDelete.status).toBe(422);
    expect((await errorOf(systemDelete)).code).toBe('SYSTEM_ACCOUNT_PROTECTED');

    const notFound = await accountsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/accounts/999999`), { id: '999999' }),
    );
    expect(notFound.status).toBe(404);
    expect((await errorOf(notFound)).code).toBe('ACCOUNT_NOT_FOUND');

    const parent = await createAccount(db, { code: '6500', type: 'asset' });
    const child = await createAccount(db, {
      code: '6501',
      type: 'asset',
      parentId: parent.id,
    });

    const withChildren = await accountsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/accounts/${parent.id}`), {
        id: String(parent.id),
      }),
    );
    expect(withChildren.status).toBe(422);
    expect((await errorOf(withChildren)).code).toBe('ACCOUNT_HAS_CHILDREN');

    const childDelete = await accountsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/accounts/${child.id}`), {
        id: String(child.id),
      }),
    );
    expect(childDelete.status).toBe(200);
    expect(await readJson<{ deleted: number }>(childDelete)).toEqual({ deleted: child.id });

    const parentDelete = await accountsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/accounts/${parent.id}`), {
        id: String(parent.id),
      }),
    );
    expect(parentDelete.status).toBe(200);

    // Balance aggregation over active lines: create debit/credit accounts.
    const left = await createAccount(db, { code: '6600', type: 'asset' });
    const right = await createAccount(db, { code: '6601', type: 'revenue' });
    await createManualOk(db, {
      entryDate: await today(db),
      description: 'balance seed',
      lines: [
        { accountId: left.id, debitUsdCents: 2500 },
        { accountId: right.id, creditUsdCents: 2500 },
      ],
    });

    const accounts = await getAccounts(db);
    const leftDto = accounts.find((account) => account.id === left.id);
    const rightDto = accounts.find((account) => account.id === right.id);
    expect(leftDto?.debitUsdCents).toBe(2500);
    expect(leftDto?.creditUsdCents).toBe(0);
    expect(leftDto?.balanceUsdCents).toBe(2500);
    expect(rightDto?.debitUsdCents).toBe(0);
    expect(rightDto?.creditUsdCents).toBe(2500);
    expect(rightDto?.balanceUsdCents).toBe(-2500);

    // Account with lines cannot be deleted (409).
    const withEntries = await accountsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/accounts/${left.id}`), {
        id: String(left.id),
      }),
    );
    expect(withEntries.status).toBe(409);
    const error = await errorOf(withEntries);
    expect(error.code).toBe('ACCOUNT_HAS_ENTRIES');
    expect(error.details?.count).toBe(1);

    // Deleting an unused account works and writes audit.
    const unused = await createAccount(db, { code: '6602', type: 'asset' });
    const deleteUnused = await accountsApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/accounts/${unused.id}`), {
        id: String(unused.id),
      }),
    );
    expect(deleteUnused.status).toBe(200);
    const deletes = await auditRows(db, 'account.delete');
    expect(deletes.some((row) => row.entity_id === String(unused.id))).toBe(true);
    const afterDelete = await getAccounts(db);
    expect(afterDelete.some((account) => account.id === unused.id)).toBe(false);
  });

  it('exposes isGroup, protects it on create/patch and rejects posting to group accounts', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;

    const accounts = await getAccounts(db);
    const group11 = accounts.find((account) => account.code === '11');
    expect(group11?.isGroup).toBe(true);
    const cash = accounts.find((account) => account.systemKey === 'cash');
    expect(cash?.isGroup).toBe(false);

    // Creating a group account via the API is rejected.
    const createGroup = await accountsApi.onRequestPost(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/accounts`, {
          code: '6100',
          nameAr: 'مجموعة',
          nameEn: 'Group',
          type: 'asset',
          isGroup: true,
        }),
      ),
    );
    expect(createGroup.status).toBe(422);
    expect((await errorOf(createGroup)).code).toBe('VALIDATION_ERROR');

    // isGroup is read-only on patch (both directions).
    const patchToGroup = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${cash?.id}`, { isGroup: true }),
        { id: String(cash?.id) },
      ),
    );
    expect(patchToGroup.status).toBe(422);
    expect((await errorOf(patchToGroup)).code).toBe('VALIDATION_ERROR');

    const patchGroupToLeaf = await accountsApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/accounts/${group11?.id}`, { isGroup: false }),
        { id: String(group11?.id) },
      ),
    );
    expect(patchGroupToLeaf.status).toBe(422);
    expect((await errorOf(patchGroupToLeaf)).code).toBe('VALIDATION_ERROR');

    // Manual journal postings to a group account surface ACCOUNT_IS_GROUP 422.
    const manual = await createManual(db, {
      entryDate: await today(db),
      description: 'group posting',
      lines: [
        { accountId: group11?.id, debitUsdCents: 100 },
        { accountId: cash?.id, creditUsdCents: 100 },
      ],
    });
    expect(manual.status).toBe(422);
    expect((await errorOf(manual)).code).toBe('ACCOUNT_IS_GROUP');
  });
});

/* ------------------------------------------------------------------ */
/* Journal                                                            */
/* ------------------------------------------------------------------ */

describe('accounting journal API', () => {
  it('creates a balanced manual entry with exact DTO shape and audit row', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;
    const todayDate = await today(db);
    const cashId = await systemAccountId(db, 'cash');
    const capitalId = await systemAccountId(db, 'capital');

    const response = await createManual(db, {
      entryDate: todayDate,
      description: '  Opening capital  ',
      note: '   ',
      lines: [
        { accountId: cashId, debitUsdCents: 5000, memo: '  drawer  ' },
        {
          accountId: capitalId,
          creditUsdCents: 5000,
          partyType: 'other',
          partyName: '  Owner  ',
          currency: 'USD',
          amountMinor: 5000,
        },
      ],
    });
    expect(response.status).toBe(201);
    const dto = await readJson<JournalEntryDto>(response);
    expect(dto.entryNo).toMatch(/^JE-\d{8}-\d{6}$/);
    expect(dto.entryNo).toContain(todayDate.replace(/-/g, ''));
    expect(dto.entryDate).toBe(todayDate);
    expect(dto.description).toBe('Opening capital');
    expect(dto.note).toBeNull();
    expect(dto.sourceType).toBeNull();
    expect(dto.sourceId).toBeNull();
    expect(dto.sourceRef).toBeNull();
    expect(dto.reversesEntryId).toBeNull();
    expect(dto.voidedByEntryId).toBeNull();
    expect(dto.voided).toBe(false);
    expect(dto.isReversal).toBe(false);
    expect(dto.createdBy).toBe('manager1');
    expect(typeof dto.createdAt).toBe('string');
    expect(dto.totalDebitUsdCents).toBe(5000);
    expect(dto.totalCreditUsdCents).toBe(5000);
    expect(dto.lines).toHaveLength(2);
    expect(dto.lines[0].accountId).toBe(cashId);
    expect(dto.lines[0].accountCode).toBe('1000');
    expect(dto.lines[0].accountNameAr).toBe('النقدية بالدرج');
    expect(dto.lines[0].accountNameEn).toBe('Cash on hand');
    expect(dto.lines[0].accountType).toBe('asset');
    expect(dto.lines[0].debitUsdCents).toBe(5000);
    expect(dto.lines[0].creditUsdCents).toBe(0);
    expect(dto.lines[0].memo).toBe('drawer');
    expect(dto.lines[0].partyType).toBeNull();
    expect(dto.lines[0].partyName).toBeNull();
    expect(dto.lines[0].entryId).toBe(dto.id);
    expect(dto.lines[1].accountId).toBe(capitalId);
    expect(dto.lines[1].accountCode).toBe('3100');
    expect(dto.lines[1].debitUsdCents).toBe(0);
    expect(dto.lines[1].creditUsdCents).toBe(5000);
    expect(dto.lines[1].partyType).toBe('other');
    expect(dto.lines[1].partyName).toBe('Owner');
    expect(dto.lines[1].currency).toBe('USD');
    expect(dto.lines[1].amountMinor).toBe(5000);

    const audits = await auditRows(db, 'journal.create');
    expect(audits).toHaveLength(1);
    expect(audits[0].entity_type).toBe('journal_entry');
    expect(audits[0].entity_id).toBe(String(dto.id));
    expect(audits[0].username).toBe('manager1');
    expect(audits[0].after_json).toContain(dto.entryNo);

    // partyName only defaults partyType to 'other'.
    const partyOnly = await createManualOk(db, {
      entryDate: todayDate,
      description: 'party name only',
      lines: [
        { accountId: await systemAccountId(db, 'ar'), debitUsdCents: 700 },
        { accountId: await systemAccountId(db, 'sales_revenue'), creditUsdCents: 700, partyName: 'Walk-in' },
      ],
    });
    expect(partyOnly.lines[1].partyType).toBe('other');
    expect(partyOnly.lines[1].partyName).toBe('Walk-in');
  });

  it('validates manual entry payloads (dates, lines, accounts, balance, party, currency)', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;
    const todayDate = await today(db);
    const cashId = await systemAccountId(db, 'cash');
    const capitalId = await systemAccountId(db, 'capital');

    const baseLines = [
      { accountId: cashId, debitUsdCents: 1000 },
      { accountId: capitalId, creditUsdCents: 1000 },
    ];

    async function expectError(
      body: unknown,
      status: number,
      code: string,
    ): Promise<ErrorBody['error']> {
      const response = await createManual(db, body as Record<string, unknown>);
      expect(response.status).toBe(status);
      const error = await errorOf(response);
      expect(error.code).toBe(code);
      return error;
    }

    const malformed = await journalApi.onRequestPost(
      ctx(
        db,
        new Request(`${BASE}/api/accounting/journal`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{not json',
        }),
      ),
    );
    expect(malformed.status).toBe(400);
    expect((await errorOf(malformed)).code).toBe('VALIDATION_ERROR');

    await expectError(
      { entryDate: '2026-02-30', description: 'bad date', lines: baseLines },
      422,
      'INVALID_DATE',
    );
    await expectError(
      { entryDate: 'not-a-date', description: 'bad date', lines: baseLines },
      422,
      'INVALID_DATE',
    );
    const tomorrow = shiftDate(todayDate, 1);
    await expectError(
      { entryDate: tomorrow, description: 'future', lines: baseLines },
      422,
      'INVALID_DATE',
    );

    const noDescription = await expectError(
      { entryDate: todayDate, description: '   ', lines: baseLines },
      422,
      'VALIDATION_ERROR',
    );
    expect(noDescription.details?.field).toBe('description');
    const noDate = await expectError(
      { description: 'x', lines: baseLines },
      422,
      'INVALID_DATE',
    );
    expect(noDate.code).toBe('INVALID_DATE');

    const longNote = await expectError(
      { entryDate: todayDate, description: 'x', note: 'n'.repeat(1001), lines: baseLines },
      422,
      'VALIDATION_ERROR',
    );
    expect(longNote.details?.field).toBe('note');

    await expectError(
      { entryDate: todayDate, description: 'one line', lines: [baseLines[0]] },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'both sides',
        lines: [
          { accountId: cashId, debitUsdCents: 1000, creditUsdCents: 1000 },
          { accountId: capitalId, creditUsdCents: 1000 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'no side',
        lines: [
          { accountId: cashId, debitUsdCents: 0 },
          { accountId: capitalId, creditUsdCents: 1000 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'fraction',
        lines: [
          { accountId: cashId, debitUsdCents: 10.5 },
          { accountId: capitalId, creditUsdCents: 10.5 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'negative',
        lines: [
          { accountId: cashId, debitUsdCents: -100 },
          { accountId: capitalId, creditUsdCents: 100 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'missing account id',
        lines: [{ debitUsdCents: 100 }, { accountId: capitalId, creditUsdCents: 100 }],
      },
      422,
      'VALIDATION_ERROR',
    );

    const unknownAccount = await expectError(
      {
        entryDate: todayDate,
        description: 'unknown account',
        lines: [
          { accountId: 999999, debitUsdCents: 100 },
          { accountId: capitalId, creditUsdCents: 100 },
        ],
      },
      422,
      'ACCOUNT_NOT_FOUND',
    );
    expect(unknownAccount.details?.accountId).toBe(999999);

    const inactive = await createAccount(db, {
      code: '6700',
      type: 'asset',
      active: false,
    });
    const inactiveError = await expectError(
      {
        entryDate: todayDate,
        description: 'inactive account',
        lines: [
          { accountId: inactive.id, debitUsdCents: 100 },
          { accountId: capitalId, creditUsdCents: 100 },
        ],
      },
      422,
      'ACCOUNT_INACTIVE',
    );
    expect(inactiveError.details?.accountId).toBe(inactive.id);

    const unbalanced = await expectError(
      {
        entryDate: todayDate,
        description: 'unbalanced',
        lines: [
          { accountId: cashId, debitUsdCents: 1000 },
          { accountId: capitalId, creditUsdCents: 900 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    expect(unbalanced.details?.field).toBe('lines');
    expect(unbalanced.details?.totalDebitUsdCents).toBe(1000);
    expect(unbalanced.details?.totalCreditUsdCents).toBe(900);

    await expectError(
      {
        entryDate: todayDate,
        description: 'zero total',
        lines: [
          { accountId: cashId, debitUsdCents: 0 },
          { accountId: capitalId, creditUsdCents: 0 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );

    const partyNoName = await expectError(
      {
        entryDate: todayDate,
        description: 'party missing name',
        lines: [
          { accountId: cashId, debitUsdCents: 100 },
          { accountId: capitalId, creditUsdCents: 100, partyType: 'customer' },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    expect(partyNoName.details?.field).toBe('lines[1].partyName');

    await expectError(
      {
        entryDate: todayDate,
        description: 'bad party type',
        lines: [
          { accountId: cashId, debitUsdCents: 100 },
          { accountId: capitalId, creditUsdCents: 100, partyType: 'vendor', partyName: 'X' },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'long memo',
        lines: [
          { accountId: cashId, debitUsdCents: 100, memo: 'm'.repeat(201) },
          { accountId: capitalId, creditUsdCents: 100 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'long party name',
        lines: [
          { accountId: cashId, debitUsdCents: 100 },
          {
            accountId: capitalId,
            creditUsdCents: 100,
            partyType: 'customer',
            partyName: 'p'.repeat(161),
          },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'currency without amount',
        lines: [
          { accountId: cashId, debitUsdCents: 100, currency: 'USD' },
          { accountId: capitalId, creditUsdCents: 100 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'amount without currency',
        lines: [
          { accountId: cashId, debitUsdCents: 100, amountMinor: 100 },
          { accountId: capitalId, creditUsdCents: 100 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );
    await expectError(
      {
        entryDate: todayDate,
        description: 'bad currency',
        lines: [
          { accountId: cashId, debitUsdCents: 100, currency: 'EUR', amountMinor: 100 },
          { accountId: capitalId, creditUsdCents: 100 },
        ],
      },
      422,
      'VALIDATION_ERROR',
    );

    // No entries were created by any invalid payload.
    const list = await listJournal(db);
    expect(list.body.total).toBe(0);
  });

  it('lists, filters, searches, paginates and returns journal detail', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;
    const todayDate = await today(db);
    const yesterday = shiftDate(todayDate, -1);
    const older = shiftDate(todayDate, -2);
    const cashId = await systemAccountId(db, 'cash');
    const capitalId = await systemAccountId(db, 'capital');
    const revenueId = await systemAccountId(db, 'sales_revenue');
    const arId = await systemAccountId(db, 'ar');

    const e1 = await createManualOk(db, {
      entryDate: older,
      description: 'Older capital',
      note: 'capital note alpha',
      lines: [
        { accountId: cashId, debitUsdCents: 1000 },
        { accountId: capitalId, creditUsdCents: 1000 },
      ],
    });
    const e2 = await createManualOk(db, {
      entryDate: yesterday,
      description: 'Credit sale beta',
      lines: [
        {
          accountId: arId,
          debitUsdCents: 2500,
          memo: 'invoice memo gamma',
          partyType: 'customer',
          partyName: 'Beta Customer',
        },
        { accountId: revenueId, creditUsdCents: 2500 },
      ],
    });
    const e3 = await createManualOk(db, {
      entryDate: todayDate,
      description: 'Today cash sale',
      lines: [
        { accountId: cashId, debitUsdCents: 1500 },
        { accountId: revenueId, creditUsdCents: 1500 },
      ],
    });
    // Source entry (non-manual) to test sourceType filters and source_ref search.
    const source = await createJournalEntry(db, {
      entryDate: todayDate,
      description: 'Source sale description',
      sourceType: 'sale',
      sourceId: 42,
      sourceRef: 'R-100',
      createdBy: 'system',
      lines: [
        { accountId: cashId, debitUsdCents: 800 },
        { accountId: revenueId, creditUsdCents: 800 },
      ],
    });
    const sourceDto = await readJson<JournalEntryDto>(
      await journalApi.onRequestGet(
        ctx(db, getReq(`${BASE}/api/accounting/journal/${source.id}`), {
          id: String(source.id),
        }),
      ),
    );
    expect(sourceDto.sourceType).toBe('sale');
    expect(sourceDto.sourceId).toBe(42);
    expect(sourceDto.sourceRef).toBe('R-100');

    const all = await listJournal(db);
    expect(all.response.status).toBe(200);
    expect(all.body.total).toBe(4);
    expect(all.body.limit).toBe(100);
    expect(all.body.offset).toBe(0);
    expect(all.body.entries.map((entry) => entry.id)).toEqual([
      source.id,
      e3.id,
      e2.id,
      e1.id,
    ]);
    expect(all.body.entries[0].lines.length).toBe(2);
    expect(all.body.entries[2].lines[0].partyName).toBe('Beta Customer');

    // Date filters.
    const range = await listJournal(db, `?from=${yesterday}&to=${todayDate}`);
    expect(range.body.total).toBe(3);
    expect(range.body.entries.every((entry) => entry.entryDate >= yesterday)).toBe(true);
    const fromOnly = await listJournal(db, `?from=${todayDate}`);
    expect(fromOnly.body.total).toBe(2);
    const toOnly = await listJournal(db, `?to=${yesterday}`);
    expect(toOnly.body.total).toBe(2);
    for (const query of [
      '?from=2026-02-30',
      '?to=nope',
      `?from=${todayDate}&to=${yesterday}`,
      '?accountId=abc',
      '?accountId=0',
      '?accountId=-3',
      '?limit=0',
      '?limit=abc',
      '?offset=-1',
      '?offset=1.5',
    ]) {
      const bad = await listJournal(db, query);
      expect(bad.response.status).toBe(422);
      expect((await errorOf(bad.response)).code).toBe('VALIDATION_ERROR');
    }

    // Account filter.
    const arEntries = await listJournal(db, `?accountId=${arId}`);
    expect(arEntries.body.total).toBe(1);
    expect(arEntries.body.entries[0].id).toBe(e2.id);
    const capitalEntries = await listJournal(db, `?accountId=${capitalId}`);
    expect(capitalEntries.body.total).toBe(1);

    // Source type filters (manual = NULL source_type).
    const manualOnly = await listJournal(db, '?sourceType=manual');
    expect(manualOnly.body.total).toBe(3);
    expect(manualOnly.body.entries.every((entry) => entry.sourceType === null)).toBe(true);
    const saleOnly = await listJournal(db, '?sourceType=sale');
    expect(saleOnly.body.total).toBe(1);
    expect(saleOnly.body.entries[0].id).toBe(source.id);
    const none = await listJournal(db, '?sourceType=expense');
    expect(none.body.total).toBe(0);
    expect(none.body.entries).toEqual([]);

    // Search q across all fields.
    const searchCases: Array<[string, number]> = [
      ['Older capital', 1],
      ['alpha', 1],
      ['Beta Customer', 1],
      ['gamma', 1],
      ['R-100', 1],
      ['Source sale description', 1],
      [e3.entryNo, 1],
      ['nomatch-xyz', 0],
    ];
    for (const [term, expectedTotal] of searchCases) {
      const result = await listJournal(db, `?q=${encodeURIComponent(term)}`);
      expect(result.response.status).toBe(200);
      expect(result.body.total).toBe(expectedTotal);
    }
    // LIKE wildcards are escaped.
    const wildcard = await listJournal(db, `?q=${encodeURIComponent('%')}`);
    expect(wildcard.body.total).toBe(0);

    // Pagination newest-first.
    const page1 = await listJournal(db, '?limit=2&offset=0');
    expect(page1.body.total).toBe(4);
    expect(page1.body.limit).toBe(2);
    expect(page1.body.entries.map((entry) => entry.id)).toEqual([source.id, e3.id]);
    const page2 = await listJournal(db, '?limit=2&offset=2');
    expect(page2.body.entries.map((entry) => entry.id)).toEqual([e2.id, e1.id]);
    const page3 = await listJournal(db, '?limit=2&offset=4');
    expect(page3.body.entries).toEqual([]);
    const clamped = await listJournal(db, '?limit=999');
    expect(clamped.body.limit).toBe(500);

    // Detail by id (params or pathname fallback) + 404.
    const detailResponse = await journalApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/journal/${e2.id}`)),
    );
    expect(detailResponse.status).toBe(200);
    const detail = await readJson<JournalEntryDto>(detailResponse);
    expect(detail.id).toBe(e2.id);
    expect(detail.lines).toHaveLength(2);
    const missing = await journalApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/journal/999999`), { id: '999999' }),
    );
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe('ENTRY_NOT_FOUND');
    const badId = await journalApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/journal/abc`)),
    );
    expect(badId.status).toBe(404);
    expect((await errorOf(badId)).code).toBe('ENTRY_NOT_FOUND');
  });

  it('reverses manual entries, rejects non-reversible entries and writes audit', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const db = handle.db;
    const todayDate = await today(db);
    const cashId = await systemAccountId(db, 'cash');
    const revenueId = await systemAccountId(db, 'sales_revenue');

    const original = await createManualOk(db, {
      entryDate: todayDate,
      description: 'Manual sale to reverse',
      note: 'reversal test',
      lines: [
        { accountId: cashId, debitUsdCents: 3000, memo: 'cash in' },
        {
          accountId: revenueId,
          creditUsdCents: 3000,
          partyType: 'customer',
          partyName: 'Rev Customer',
          currency: 'USD',
          amountMinor: 3000,
        },
      ],
    });

    const reverseUrl = `${BASE}/api/accounting/journal/${original.id}/reverse`;
    const reversedResponse = await journalApi.onRequestReverse(
      ctx(db, postReq(reverseUrl, { entryDate: todayDate, reason: '  entered twice  ' }), {
        id: String(original.id),
      }),
    );
    expect(reversedResponse.status).toBe(201);
    const reversal = await readJson<JournalEntryDto>(reversedResponse);
    expect(reversal.id).not.toBe(original.id);
    expect(reversal.isReversal).toBe(true);
    expect(reversal.reversesEntryId).toBe(original.id);
    expect(reversal.voided).toBe(false);
    expect(reversal.voidedByEntryId).toBeNull();
    expect(reversal.entryDate).toBe(todayDate);
    expect(reversal.description).toContain(original.entryNo);
    expect(reversal.description).toContain('entered twice');
    expect(reversal.sourceType).toBe('reversal');
    expect(reversal.sourceId).toBe(original.id);
    expect(reversal.totalDebitUsdCents).toBe(3000);
    expect(reversal.totalCreditUsdCents).toBe(3000);
    expect(reversal.lines).toHaveLength(2);
    // Lines are swapped: cash line is now a credit, revenue line a debit.
    const revCash = reversal.lines.find((line) => line.accountId === cashId);
    const revRevenue = reversal.lines.find((line) => line.accountId === revenueId);
    expect(revCash?.creditUsdCents).toBe(3000);
    expect(revCash?.debitUsdCents).toBe(0);
    expect(revRevenue?.debitUsdCents).toBe(3000);
    expect(revRevenue?.creditUsdCents).toBe(0);
    expect(revRevenue?.partyName).toBe('Rev Customer');

    const originalAfter = await readJson<JournalEntryDto>(
      await journalApi.onRequestGet(
        ctx(db, getReq(`${BASE}/api/accounting/journal/${original.id}`), {
          id: String(original.id),
        }),
      ),
    );
    expect(originalAfter.voided).toBe(true);
    expect(originalAfter.voidedByEntryId).toBe(reversal.id);

    const audits = await auditRows(db, 'journal.reverse');
    expect(audits).toHaveLength(1);
    expect(audits[0].entity_type).toBe('journal_entry');
    expect(audits[0].entity_id).toBe(String(reversal.id));
    expect(audits[0].metadata_json).toContain(`"reversedEntryId":${original.id}`);

    // Reversing the now-voided original, the reversal itself, or a sourced
    // entry is rejected with ENTRY_NOT_REVERSIBLE.
    for (const id of [original.id, reversal.id]) {
      const again = await journalApi.onRequestReverse(
        ctx(db, postReq(`${BASE}/api/accounting/journal/${id}/reverse`, {}), {
          id: String(id),
        }),
      );
      expect(again.status).toBe(422);
      expect((await errorOf(again)).code).toBe('ENTRY_NOT_REVERSIBLE');
    }

    const source = await createJournalEntry(db, {
      entryDate: todayDate,
      description: 'Sourced entry',
      sourceType: 'sale',
      sourceId: 7,
      lines: [
        { accountId: cashId, debitUsdCents: 900 },
        { accountId: revenueId, creditUsdCents: 900 },
      ],
    });
    const sourcedReverse = await journalApi.onRequestReverse(
      ctx(db, postReq(`${BASE}/api/accounting/journal/${source.id}/reverse`, {}), {
        id: String(source.id),
      }),
    );
    expect(sourcedReverse.status).toBe(422);
    expect((await errorOf(sourcedReverse)).code).toBe('ENTRY_NOT_REVERSIBLE');

    // Empty body defaults entryDate to today and reason to none.
    const second = await createManualOk(db, {
      entryDate: todayDate,
      description: 'Second manual',
      lines: [
        { accountId: cashId, debitUsdCents: 400 },
        { accountId: revenueId, creditUsdCents: 400 },
      ],
    });
    const emptyBodyResponse = await journalApi.onRequestPost(
      ctx(db, postReq(`${BASE}/api/accounting/journal/${second.id}/reverse`, {}), {
        id: String(second.id),
      }),
    );
    expect(emptyBodyResponse.status).toBe(201);
    const secondReversal = await readJson<JournalEntryDto>(emptyBodyResponse);
    expect(secondReversal.entryDate).toBe(todayDate);
    expect(secondReversal.description).toBe(`عكس القيد ${second.entryNo}`);

    // Validation errors.
    const future = shiftDate(todayDate, 1);
    const third = await createManualOk(db, {
      entryDate: todayDate,
      description: 'Third manual',
      lines: [
        { accountId: cashId, debitUsdCents: 200 },
        { accountId: revenueId, creditUsdCents: 200 },
      ],
    });
    const futureResponse = await journalApi.onRequestReverse(
      ctx(db, postReq(`${BASE}/api/accounting/journal/${third.id}/reverse`, { entryDate: future }), {
        id: String(third.id),
      }),
    );
    expect(futureResponse.status).toBe(422);
    expect((await errorOf(futureResponse)).code).toBe('INVALID_DATE');

    const badDate = await journalApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/journal/${third.id}/reverse`, { entryDate: '2026-13-40' }),
        { id: String(third.id) },
      ),
    );
    expect(badDate.status).toBe(422);
    expect((await errorOf(badDate)).code).toBe('INVALID_DATE');

    const longReason = await journalApi.onRequestReverse(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/journal/${third.id}/reverse`, {
          reason: 'r'.repeat(301),
        }),
        { id: String(third.id) },
      ),
    );
    expect(longReason.status).toBe(422);
    expect((await errorOf(longReason)).code).toBe('VALIDATION_ERROR');

    const missing = await journalApi.onRequestReverse(
      ctx(db, postReq(`${BASE}/api/accounting/journal/999999/reverse`, {}), {
        id: '999999',
      }),
    );
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe('ENTRY_NOT_FOUND');

    // Original voided + reversal both remain visible in the journal list.
    const all = await listJournal(db, '?limit=500');
    expect(all.body.total).toBe(6);
    const originalListed = all.body.entries.find((entry) => entry.id === original.id);
    const reversalListed = all.body.entries.find((entry) => entry.id === reversal.id);
    expect(originalListed?.voided).toBe(true);
    expect(originalListed?.voidedByEntryId).toBe(reversal.id);
    expect(reversalListed?.isReversal).toBe(true);
    expect(reversalListed?.reversesEntryId).toBe(original.id);
  });
});

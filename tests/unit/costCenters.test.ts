// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as costCentersApi from '../../server/api/costCenters';
import * as journalApi from '../../server/api/accountingJournal';
import * as vouchersApi from '../../server/api/accountingVouchers';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import { journalEntryCreate } from '../../shared/v4-accounting';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

const BASE = 'http://localhost';

interface TestActor {
  email: string;
  username: string;
  source: 'password';
  role: 'manager';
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

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor: MANAGER } };
}

async function freshDb(): Promise<DatabaseHandle> {
  const handle = await createMigratedDb();
  open.push(handle);
  return handle.db;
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

async function accountIdByCode(db: DatabaseHandle, code: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE code = ?')
    .bind(code)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing account ${code}`);
  return Number(row.id);
}

interface CostCenterDto {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

interface CostCenterReportRowDto {
  costCenterId: number | null;
  code: string | null;
  nameAr: string;
  nameEn: string;
  revenueUsdCents: number;
  expenseUsdCents: number;
  netUsdCents: number;
  linesCount: number;
}

interface CostCenterReportDto {
  from: string;
  to: string;
  rows: CostCenterReportRowDto[];
  totals: {
    revenueUsdCents: number;
    expenseUsdCents: number;
    netUsdCents: number;
  };
}

interface JournalLineDto {
  id: number;
  entryId: number;
  accountId: number;
  accountCode: string;
  debitUsdCents: number;
  creditUsdCents: number;
  costCenterId: number | null;
  costCenterCode: string | null;
  costCenterNameAr: string | null;
  costCenterNameEn: string | null;
}

interface JournalEntryDto {
  id: number;
  entryNo: string;
  entryDate: string;
  lines: JournalLineDto[];
}

interface VoucherDto {
  id: number;
  voucherNo: string;
  kind: string;
  status: string;
  entryId: number | null;
  costCenterId: number | null;
  costCenterCode: string | null;
  costCenterNameAr: string | null;
  costCenterNameEn: string | null;
}

async function createCostCenter(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<{ response: Response; dto: CostCenterDto | null }> {
  const response = await costCentersApi.onRequestPost(
    ctx(db, postReq(`${BASE}/api/accounting/cost-centers`, body)),
  );
  if (response.status === 201) {
    return { response, dto: await readJson<CostCenterDto>(response) };
  }
  return { response, dto: null };
}

async function createManualEntry(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<Response> {
  return journalApi.onRequestPost(
    ctx(db, postReq(`${BASE}/api/accounting/journal`, body)),
  );
}

async function createVoucher(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<{ response: Response; dto: VoucherDto | null }> {
  const response = await vouchersApi.onRequestCreate(
    ctx(db, postReq(`${BASE}/api/accounting/vouchers`, body)),
  );
  if (response.status === 201 || response.status === 200) {
    return { response, dto: await readJson<VoucherDto>(response) };
  }
  return { response, dto: null };
}

/* ------------------------------------------------------------------ */
/* CRUD, validation, delete guards                                     */
/* ------------------------------------------------------------------ */

describe('cost centers CRUD', () => {
  it('creates, lists, updates and deletes cost centers with case-insensitive code uniqueness', async () => {
    const db = await freshDb();

    const emptyList = await costCentersApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/cost-centers`)),
    );
    expect(emptyList.status).toBe(200);
    expect(await readJson<CostCenterDto[]>(emptyList)).toEqual([]);

    const created = await createCostCenter(db, {
      code: ' CC-01 ',
      nameAr: ' المبيعات ',
      nameEn: ' Sales ',
    });
    expect(created.response.status).toBe(201);
    const dto = created.dto as CostCenterDto;
    expect(dto.code).toBe('CC-01');
    expect(dto.nameAr).toBe('المبيعات');
    expect(dto.nameEn).toBe('Sales');
    expect(dto.active).toBe(true);
    expect(typeof dto.createdAt).toBe('string');
    expect(typeof dto.updatedAt).toBe('string');

    // Duplicate code in another case → 409 COST_CENTER_CODE_TAKEN.
    const duplicate = await createCostCenter(db, {
      code: 'cc-01',
      nameAr: 'مكرر',
      nameEn: 'Duplicate',
    });
    expect(duplicate.response.status).toBe(409);
    expect((await errorOf(duplicate.response)).code).toBe('COST_CENTER_CODE_TAKEN');

    // Invalid payloads.
    const invalidCases: Array<Record<string, unknown>> = [
      { code: '', nameAr: 'أ', nameEn: 'A' },
      { code: 'x'.repeat(41), nameAr: 'أ', nameEn: 'A' },
      { code: 'CC-X', nameAr: '', nameEn: 'A' },
      { code: 'CC-X', nameAr: 'أ', nameEn: '' },
      { code: 'CC-X', nameAr: 'أ'.repeat(121), nameEn: 'A' },
      { code: 'CC-X', nameAr: 'أ', nameEn: 'A'.repeat(121) },
      { code: 'CC-X', nameAr: 'أ', nameEn: 'A', active: 'yes' },
      { nameAr: 'أ', nameEn: 'A' },
    ];
    for (const payload of invalidCases) {
      const response = await costCentersApi.onRequestPost(
        ctx(db, postReq(`${BASE}/api/accounting/cost-centers`, payload)),
      );
      expect(response.status).toBe(422);
      expect((await errorOf(response)).code).toBe('VALIDATION_ERROR');
    }

    // Inactive cost center is hidden by default and shown with includeInactive=1.
    const inactive = await createCostCenter(db, {
      code: 'CC-OLD',
      nameAr: 'قديم',
      nameEn: 'Old',
      active: false,
    });
    expect(inactive.response.status).toBe(201);
    expect(inactive.dto?.active).toBe(false);

    const activeOnly = await readJson<CostCenterDto[]>(
      await costCentersApi.onRequestGet(
        ctx(db, getReq(`${BASE}/api/accounting/cost-centers`)),
      ),
    );
    expect(activeOnly.map((c) => c.code)).toEqual(['CC-01']);

    const withInactive = await readJson<CostCenterDto[]>(
      await costCentersApi.onRequestGet(
        ctx(db, getReq(`${BASE}/api/accounting/cost-centers?includeInactive=1`)),
      ),
    );
    expect(withInactive.map((c) => c.code)).toEqual(['CC-01', 'CC-OLD']);

    const badInclude = await costCentersApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/cost-centers?includeInactive=maybe`)),
    );
    expect(badInclude.status).toBe(422);

    // PATCH partial update (names + active) and code conflict.
    const second = await createCostCenter(db, {
      code: 'CC-02',
      nameAr: 'المشتريات',
      nameEn: 'Purchasing',
    });
    const secondId = (second.dto as CostCenterDto).id;

    const patchedResponse = await costCentersApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/cost-centers/${secondId}`, {
          nameAr: 'المشتريات العامة',
          nameEn: 'General Purchasing',
          active: false,
        }),
        { id: String(secondId) },
      ),
    );
    expect(patchedResponse.status).toBe(200);
    const patched = await readJson<CostCenterDto>(patchedResponse);
    expect(patched.code).toBe('CC-02');
    expect(patched.nameAr).toBe('المشتريات العامة');
    expect(patched.nameEn).toBe('General Purchasing');
    expect(patched.active).toBe(false);

    const conflictPatch = await costCentersApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/cost-centers/${secondId}`, { code: 'cc-01' }),
        { id: String(secondId) },
      ),
    );
    expect(conflictPatch.status).toBe(409);
    expect((await errorOf(conflictPatch)).code).toBe('COST_CENTER_CODE_TAKEN');

    const invalidPatch = await costCentersApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/cost-centers/${secondId}`, { code: '' }),
        { id: String(secondId) },
      ),
    );
    expect(invalidPatch.status).toBe(422);

    const missingPatch = await costCentersApi.onRequestPatch(
      ctx(
        db,
        patchReq(`${BASE}/api/accounting/cost-centers/999999`, { nameEn: 'Nope' }),
        { id: '999999' },
      ),
    );
    expect(missingPatch.status).toBe(404);
    expect((await errorOf(missingPatch)).code).toBe('COST_CENTER_NOT_FOUND');

    // DELETE unused cost center then 404 on repeat.
    const deletedResponse = await costCentersApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/cost-centers/${secondId}`), {
        id: String(secondId),
      }),
    );
    expect(deletedResponse.status).toBe(200);
    expect(await readJson<{ deleted: number }>(deletedResponse)).toEqual({ deleted: secondId });

    const deleteAgain = await costCentersApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/cost-centers/${secondId}`), {
        id: String(secondId),
      }),
    );
    expect(deleteAgain.status).toBe(404);
    expect((await errorOf(deleteAgain)).code).toBe('COST_CENTER_NOT_FOUND');

    const afterDelete = await readJson<CostCenterDto[]>(
      await costCentersApi.onRequestGet(
        ctx(db, getReq(`${BASE}/api/accounting/cost-centers?includeInactive=1`)),
      ),
    );
    expect(afterDelete.map((c) => c.code)).toEqual(['CC-01', 'CC-OLD']);

    const auditCount = await db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_type = 'cost_center'")
      .bind()
      .first<{ n: number }>();
    expect(Number(auditCount?.n ?? 0)).toBeGreaterThanOrEqual(4);
  });

  it('refuses to delete a cost center referenced by journal lines or vouchers', async () => {
    const db = await freshDb();
    const cc = (await createCostCenter(db, { code: 'CC-1', nameAr: 'أ', nameEn: 'A' }))
      .dto as CostCenterDto;
    const voucherOnly = (
      await createCostCenter(db, { code: 'CC-V', nameAr: 'ب', nameEn: 'B' })
    ).dto as CostCenterDto;
    const cashId = await accountIdByCode(db, '1000');
    const revenueId = await accountIdByCode(db, '4000');
    const capitalId = await accountIdByCode(db, '3100');
    const todayDate = await today(db);

    const entryResponse = await createManualEntry(db, {
      entryDate: todayDate,
      description: 'قيد مرتبط بمركز تكلفة',
      lines: [
        { accountId: cashId, debitUsdCents: 5000 },
        { accountId: revenueId, creditUsdCents: 5000, costCenterId: cc.id },
      ],
    });
    expect(entryResponse.status).toBe(201);

    const inUse = await costCentersApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/cost-centers/${cc.id}`), {
        id: String(cc.id),
      }),
    );
    expect(inUse.status).toBe(409);
    const inUseError = await errorOf(inUse);
    expect(inUseError.code).toBe('COST_CENTER_IN_USE');
    expect(inUseError.details?.journalLines).toBeGreaterThanOrEqual(1);

    // A voucher-only reference (no journal line) also blocks deletion.
    await insertRow(db, 'vouchers', {
      voucher_no: 'RV-TEST-000001',
      kind: 'receipt',
      voucher_date: todayDate,
      contra_account_id: capitalId,
      method: 'card',
      currency: 'USD',
      amount_minor: 100,
      amount_usd_cents: 100,
      description: 'سند اختباري',
      cost_center_id: voucherOnly.id,
    });
    const voucherInUse = await costCentersApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/api/accounting/cost-centers/${voucherOnly.id}`), {
        id: String(voucherOnly.id),
      }),
    );
    expect(voucherInUse.status).toBe(409);
    const voucherError = await errorOf(voucherInUse);
    expect(voucherError.code).toBe('COST_CENTER_IN_USE');
    expect(voucherError.details?.vouchers).toBe(1);

    // Both rows still exist.
    const remaining = await db
      .prepare('SELECT COUNT(*) AS n FROM cost_centers WHERE id IN (?, ?)')
      .bind(cc.id, voucherOnly.id)
      .first<{ n: number }>();
    expect(Number(remaining?.n ?? 0)).toBe(2);
  });
});

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

describe('cost centers report', () => {
  it('aggregates revenue/expense per cost center from active entries with unassigned row and totals', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const cashId = await accountIdByCode(db, '1000');
    const bankId = await accountIdByCode(db, '1020');
    const revenueId = await accountIdByCode(db, '4000');
    const returnsId = await accountIdByCode(db, '4010');
    const rentId = await accountIdByCode(db, '5100');

    const cc1 = (await createCostCenter(db, { code: 'CC-01', nameAr: 'المبيعات', nameEn: 'Sales' }))
      .dto as CostCenterDto;
    const cc2 = (await createCostCenter(db, { code: 'CC-02', nameAr: 'الإدارة', nameEn: 'Admin' }))
      .dto as CostCenterDto;
    const ccUnused = (
      await createCostCenter(db, { code: 'CC-03', nameAr: 'غير مستخدم', nameEn: 'Unused' })
    ).dto as CostCenterDto;

    // CC-01: revenue +10000, expense +2000, revenue return -3000 → revenue 7000.
    expect(
      (
        await createManualEntry(db, {
          entryDate: todayDate,
          description: 'إيراد CC-01',
          lines: [
            { accountId: cashId, debitUsdCents: 10000 },
            { accountId: revenueId, creditUsdCents: 10000, costCenterId: cc1.id },
          ],
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await createManualEntry(db, {
          entryDate: todayDate,
          description: 'مصروف CC-01',
          lines: [
            { accountId: rentId, debitUsdCents: 2000, costCenterId: cc1.id },
            { accountId: cashId, creditUsdCents: 2000 },
          ],
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await createManualEntry(db, {
          entryDate: todayDate,
          description: 'مرتجع CC-01',
          lines: [
            { accountId: returnsId, debitUsdCents: 3000, costCenterId: cc1.id },
            { accountId: cashId, creditUsdCents: 3000 },
          ],
        })
      ).status,
    ).toBe(201);

    // CC-02: expense 1500.
    expect(
      (
        await createManualEntry(db, {
          entryDate: todayDate,
          description: 'مصروف CC-02',
          lines: [
            { accountId: rentId, debitUsdCents: 1500, costCenterId: cc2.id },
            { accountId: cashId, creditUsdCents: 1500 },
          ],
        })
      ).status,
    ).toBe(201);

    // Unassigned revenue 500.
    expect(
      (
        await createManualEntry(db, {
          entryDate: todayDate,
          description: 'إيراد بدون مركز',
          lines: [
            { accountId: cashId, debitUsdCents: 500 },
            { accountId: revenueId, creditUsdCents: 500 },
          ],
        })
      ).status,
    ).toBe(201);

    // Asset-only entry with a cost center must not appear in the P&L report.
    expect(
      (
        await createManualEntry(db, {
          entryDate: todayDate,
          description: 'تحويل بين حسابات أصول',
          lines: [
            { accountId: cashId, debitUsdCents: 4000, costCenterId: cc1.id },
            { accountId: bankId, creditUsdCents: 4000, costCenterId: cc2.id },
          ],
        })
      ).status,
    ).toBe(201);

    // Voided entry + reversal for CC-02 must net to zero and not affect the report.
    const reversed = await createManualEntry(db, {
      entryDate: todayDate,
      description: 'قيد سيُعكس',
      lines: [
        { accountId: cashId, debitUsdCents: 9000 },
        { accountId: revenueId, creditUsdCents: 9000, costCenterId: cc2.id },
      ],
    });
    expect(reversed.status).toBe(201);
    const reversedDto = await readJson<JournalEntryDto>(reversed);
    const reverseResponse = await journalApi.onRequestPost(
      ctx(db, postReq(`${BASE}/api/accounting/journal/${reversedDto.id}/reverse`, {})),
    );
    expect(reverseResponse.status).toBe(201);

    // Old entry (outside the default month range).
    expect(
      (
        await createManualEntry(db, {
          entryDate: '2000-01-15',
          description: 'إيراد قديم CC-01',
          lines: [
            { accountId: cashId, debitUsdCents: 9999 },
            { accountId: revenueId, creditUsdCents: 9999, costCenterId: cc1.id },
          ],
        })
      ).status,
    ).toBe(201);

    // Default range: month start .. today.
    const defaultResponse = await costCentersApi.onRequestReport(
      ctx(db, getReq(`${BASE}/api/accounting/cost-centers/report`)),
    );
    expect(defaultResponse.status).toBe(200);
    const report = await readJson<CostCenterReportDto>(defaultResponse);
    expect(report.from).toBe(`${todayDate.slice(0, 7)}-01`);
    expect(report.to).toBe(todayDate);

    expect(report.rows.map((r) => r.costCenterId)).toEqual([cc1.id, cc2.id, null]);
    expect(report.rows.map((r) => r.code)).toEqual(['CC-01', 'CC-02', null]);

    const row1 = report.rows[0];
    expect(row1).toMatchObject({
      costCenterId: cc1.id,
      code: 'CC-01',
      nameAr: 'المبيعات',
      nameEn: 'Sales',
      revenueUsdCents: 7000,
      expenseUsdCents: 2000,
      netUsdCents: 5000,
      linesCount: 3,
    });

    const row2 = report.rows[1];
    expect(row2).toMatchObject({
      costCenterId: cc2.id,
      code: 'CC-02',
      nameAr: 'الإدارة',
      nameEn: 'Admin',
      revenueUsdCents: 0,
      expenseUsdCents: 1500,
      netUsdCents: -1500,
      linesCount: 1,
    });

    const unassigned = report.rows[2];
    expect(unassigned).toMatchObject({
      costCenterId: null,
      code: null,
      nameAr: 'غير محدد',
      nameEn: 'Unassigned',
      revenueUsdCents: 500,
      expenseUsdCents: 0,
      netUsdCents: 500,
      linesCount: 1,
    });

    // Unused active cost centers are not fabricated into the report.
    expect(report.rows.some((r) => r.costCenterId === ccUnused.id)).toBe(false);

    expect(report.totals).toEqual({
      revenueUsdCents: 7500,
      expenseUsdCents: 3500,
      netUsdCents: 4000,
    });

    // Explicit wide range includes the 2000 entry for CC-01 (+9999 revenue).
    const wideResponse = await costCentersApi.onRequestReport(
      ctx(
        db,
        getReq(`${BASE}/api/accounting/cost-centers/report?from=2000-01-01&to=${todayDate}`),
      ),
    );
    expect(wideResponse.status).toBe(200);
    const wide = await readJson<CostCenterReportDto>(wideResponse);
    expect(wide.from).toBe('2000-01-01');
    expect(wide.rows[0].revenueUsdCents).toBe(16999);
    expect(wide.rows[0].netUsdCents).toBe(14999);
    expect(wide.totals.revenueUsdCents).toBe(17499);

    // Empty range yields no rows and zero totals.
    const emptyResponse = await costCentersApi.onRequestReport(
      ctx(
        db,
        getReq(`${BASE}/api/accounting/cost-centers/report?from=1990-01-01&to=1990-12-31`),
      ),
    );
    expect(emptyResponse.status).toBe(200);
    expect(await readJson<CostCenterReportDto>(emptyResponse)).toEqual({
      from: '1990-01-01',
      to: '1990-12-31',
      rows: [],
      totals: { revenueUsdCents: 0, expenseUsdCents: 0, netUsdCents: 0 },
    });

    // Invalid dates and inverted ranges.
    const badDate = await costCentersApi.onRequestReport(
      ctx(
        db,
        getReq(`${BASE}/api/accounting/cost-centers/report?from=2026-02-30&to=${todayDate}`),
      ),
    );
    expect(badDate.status).toBe(422);
    expect((await errorOf(badDate)).code).toBe('VALIDATION_ERROR');

    const inverted = await costCentersApi.onRequestReport(
      ctx(
        db,
        getReq(`${BASE}/api/accounting/cost-centers/report?from=${todayDate}&to=2000-01-01`),
      ),
    );
    expect(inverted.status).toBe(422);
    expect((await errorOf(inverted)).details?.field).toBe('from');
  });
});

/* ------------------------------------------------------------------ */
/* Journal + voucher integration                                       */
/* ------------------------------------------------------------------ */

describe('cost center journal and voucher integration', () => {
  it('accepts costCenterId on manual journal lines, validates it and returns cost-center fields', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const cashId = await accountIdByCode(db, '1000');
    const revenueId = await accountIdByCode(db, '4000');

    const active = (
      await createCostCenter(db, { code: 'CC-J', nameAr: 'المبيعات', nameEn: 'Sales' })
    ).dto as CostCenterDto;
    const inactive = (
      await createCostCenter(db, {
        code: 'CC-OFF',
        nameAr: 'متوقف',
        nameEn: 'Inactive',
        active: false,
      })
    ).dto as CostCenterDto;

    // Shared schema keeps costCenterId only when supplied.
    const parsedWith = journalEntryCreate.parse({
      entryDate: todayDate,
      description: 'schema test',
      lines: [
        { accountId: cashId, debitUsdCents: 100 },
        { accountId: revenueId, creditUsdCents: 100, costCenterId: active.id },
      ],
    });
    expect(parsedWith.lines[1].costCenterId).toBe(active.id);
    const parsedWithout = journalEntryCreate.parse({
      entryDate: todayDate,
      description: 'schema test',
      lines: [
        { accountId: cashId, debitUsdCents: 100 },
        { accountId: revenueId, creditUsdCents: 100 },
      ],
    });
    expect(Object.prototype.hasOwnProperty.call(parsedWithout.lines[1], 'costCenterId')).toBe(false);
    expect(
      journalEntryCreate.safeParse({
        entryDate: todayDate,
        description: 'bad cost center',
        lines: [
          { accountId: cashId, debitUsdCents: 100 },
          {
            accountId: revenueId,
            creditUsdCents: 100,
            costCenterId: 0,
          },
        ],
      }).success,
    ).toBe(false);

    const createdResponse = await createManualEntry(db, {
      entryDate: todayDate,
      description: 'قيد مع مركز تكلفة',
      lines: [
        { accountId: cashId, debitUsdCents: 8000 },
        { accountId: revenueId, creditUsdCents: 8000, costCenterId: active.id },
      ],
    });
    expect(createdResponse.status).toBe(201);
    const entry = await readJson<JournalEntryDto>(createdResponse);
    const cashLine = entry.lines.find((line) => line.accountId === cashId) as JournalLineDto;
    const revenueLine = entry.lines.find((line) => line.accountId === revenueId) as JournalLineDto;
    expect(cashLine.costCenterId).toBeNull();
    expect(cashLine.costCenterCode).toBeNull();
    expect(cashLine.costCenterNameAr).toBeNull();
    expect(cashLine.costCenterNameEn).toBeNull();
    expect(revenueLine.costCenterId).toBe(active.id);
    expect(revenueLine.costCenterCode).toBe('CC-J');
    expect(revenueLine.costCenterNameAr).toBe('المبيعات');
    expect(revenueLine.costCenterNameEn).toBe('Sales');

    // GET detail carries the same cost-center fields.
    const detailResponse = await journalApi.onRequestGet(
      ctx(db, getReq(`${BASE}/api/accounting/journal/${entry.id}`), { id: String(entry.id) }),
    );
    expect(detailResponse.status).toBe(200);
    const detail = await readJson<JournalEntryDto>(detailResponse);
    expect(
      detail.lines.find((line) => line.accountId === revenueId)?.costCenterCode,
    ).toBe('CC-J');

    // Reversal copies cost_center_id through the posting engine.
    const reverseResponse = await journalApi.onRequestPost(
      ctx(db, postReq(`${BASE}/api/accounting/journal/${entry.id}/reverse`, {})),
    );
    expect(reverseResponse.status).toBe(201);
    const reversal = await readJson<JournalEntryDto>(reverseResponse);
    expect(
      reversal.lines.find((line) => line.accountId === revenueId)?.costCenterId,
    ).toBe(active.id);

    // Missing cost center → 422 COST_CENTER_NOT_FOUND.
    const missing = await createManualEntry(db, {
      entryDate: todayDate,
      description: 'مركز غير موجود',
      lines: [
        { accountId: cashId, debitUsdCents: 100 },
        { accountId: revenueId, creditUsdCents: 100, costCenterId: 999999 },
      ],
    });
    expect(missing.status).toBe(422);
    const missingError = await errorOf(missing);
    expect(missingError.code).toBe('COST_CENTER_NOT_FOUND');
    expect(missingError.details?.costCenterId).toBe(999999);

    // Inactive cost center → 422 COST_CENTER_INACTIVE.
    const inactiveResponse = await createManualEntry(db, {
      entryDate: todayDate,
      description: 'مركز متوقف',
      lines: [
        { accountId: cashId, debitUsdCents: 100 },
        { accountId: revenueId, creditUsdCents: 100, costCenterId: inactive.id },
      ],
    });
    expect(inactiveResponse.status).toBe(422);
    expect((await errorOf(inactiveResponse)).code).toBe('COST_CENTER_INACTIVE');

    // Malformed costCenterId → 422 VALIDATION_ERROR on the line field.
    const malformed = await createManualEntry(db, {
      entryDate: todayDate,
      description: 'مركز غير صالح',
      lines: [
        { accountId: cashId, debitUsdCents: 100 },
        { accountId: revenueId, creditUsdCents: 100, costCenterId: -3 },
      ],
    });
    expect(malformed.status).toBe(422);
    const malformedError = await errorOf(malformed);
    expect(malformedError.code).toBe('VALIDATION_ERROR');
    expect(malformedError.details?.field).toBe('lines[1].costCenterId');
  });

  it('stores costCenterId on vouchers and posts it to the contra journal line', async () => {
    const db = await freshDb();
    const todayDate = await today(db);
    const capitalId = await accountIdByCode(db, '3100');
    const bankId = await accountIdByCode(db, '1020');

    const active = (
      await createCostCenter(db, { code: 'CC-V', nameAr: 'التشغيل', nameEn: 'Operations' })
    ).dto as CostCenterDto;
    const inactive = (
      await createCostCenter(db, {
        code: 'CC-VX',
        nameAr: 'متوقف',
        nameEn: 'Inactive',
        active: false,
      })
    ).dto as CostCenterDto;

    const base = {
      kind: 'receipt',
      voucherDate: todayDate,
      contraAccountId: capitalId,
      method: 'card',
      currency: 'USD',
      amountMinor: 2500,
      description: 'إيداع رأسمالي مع مركز تكلفة',
    };

    const created = await createVoucher(db, { ...base, costCenterId: active.id });
    expect(created.response.status).toBe(201);
    const dto = created.dto as VoucherDto;
    expect(dto.costCenterId).toBe(active.id);
    expect(dto.costCenterCode).toBe('CC-V');
    expect(dto.costCenterNameAr).toBe('التشغيل');
    expect(dto.costCenterNameEn).toBe('Operations');

    // Contra line (capital) carries the cost center; payment line (bank) does not.
    const entryRow = await db
      .prepare(
        `SELECT id FROM journal_entries
          WHERE source_type = 'receipt_voucher' AND source_id = ?
            AND reverses_entry_id IS NULL
          ORDER BY id ASC LIMIT 1`,
      )
      .bind(dto.id)
      .first<{ id: number }>();
    expect(entryRow).not.toBeNull();
    const entryId = Number(entryRow?.id);
    const { results: lines } = await db
      .prepare(
        `SELECT account_id, debit_usd_cents, credit_usd_cents, cost_center_id
           FROM journal_lines WHERE entry_id = ? ORDER BY id ASC`,
      )
      .bind(entryId)
      .all<{
        account_id: number;
        debit_usd_cents: number;
        credit_usd_cents: number;
        cost_center_id: number | null;
      }>();
    expect(lines).toHaveLength(2);
    const bankLine = lines.find((line) => Number(line.account_id) === bankId);
    const capitalLine = lines.find((line) => Number(line.account_id) === capitalId);
    expect(Number(bankLine?.debit_usd_cents)).toBe(2500);
    expect(bankLine?.cost_center_id ?? null).toBeNull();
    expect(Number(capitalLine?.credit_usd_cents)).toBe(2500);
    expect(Number(capitalLine?.cost_center_id)).toBe(active.id);

    // Reversal copies the cost center to the reversal journal line.
    const reverseResponse = await vouchersApi.onRequestCreate(
      ctx(
        db,
        postReq(`${BASE}/api/accounting/vouchers/${dto.id}/reverse`, {}),
      ),
    );
    expect(reverseResponse.status).toBe(200);
    const reversed = await readJson<VoucherDto>(reverseResponse);
    expect(reversed.status).toBe('reversed');
    expect(reversed.costCenterId).toBe(active.id);
    const reversalEntry = await db
      .prepare(
        'SELECT id FROM journal_entries WHERE reverses_entry_id = ? ORDER BY id ASC LIMIT 1',
      )
      .bind(entryId)
      .first<{ id: number }>();
    const reversalLine = await db
      .prepare(
        `SELECT cost_center_id FROM journal_lines
          WHERE entry_id = ? AND account_id = ? LIMIT 1`,
      )
      .bind(Number(reversalEntry?.id), capitalId)
      .first<{ cost_center_id: number | null }>();
    expect(Number(reversalLine?.cost_center_id)).toBe(active.id);

    // Voucher without a cost center exposes null cost-center fields.
    const plain = await createVoucher(db, {
      ...base,
      description: 'سند بدون مركز تكلفة',
    });
    expect(plain.response.status).toBe(201);
    expect(plain.dto?.costCenterId).toBeNull();
    expect(plain.dto?.costCenterCode).toBeNull();
    expect(plain.dto?.costCenterNameAr).toBeNull();
    expect(plain.dto?.costCenterNameEn).toBeNull();

    // Invalid cost centers are rejected before any row is inserted.
    const before = await db
      .prepare('SELECT COUNT(*) AS n FROM vouchers')
      .bind()
      .first<{ n: number }>();

    const missing = await createVoucher(db, { ...base, costCenterId: 999999 });
    expect(missing.response.status).toBe(422);
    expect((await errorOf(missing.response)).code).toBe('COST_CENTER_NOT_FOUND');

    const inactiveResponse = await createVoucher(db, { ...base, costCenterId: inactive.id });
    expect(inactiveResponse.response.status).toBe(422);
    expect((await errorOf(inactiveResponse.response)).code).toBe('COST_CENTER_INACTIVE');

    const malformed = await createVoucher(db, { ...base, costCenterId: 0 });
    expect(malformed.response.status).toBe(422);
    expect((await errorOf(malformed.response)).code).toBe('VALIDATION_ERROR');

    const after = await db
      .prepare('SELECT COUNT(*) AS n FROM vouchers')
      .bind()
      .first<{ n: number }>();
    expect(Number(after?.n ?? -1)).toBe(Number(before?.n ?? 0));
  });
});

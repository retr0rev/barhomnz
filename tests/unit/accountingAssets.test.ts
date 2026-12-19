// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as assetsApi from '../../server/api/accountingAssets';
import { todayStoreDate } from '../../server/accounting/posting';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = {
  email: 'actor@example.com',
  username: 'tester',
  source: 'password' as const,
  role: 'owner',
};

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

async function freshDb(): Promise<DatabaseHandle> {
  const handle = await createMigratedDb();
  open.push(handle);
  return handle.db;
}

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return { request, env: { DB: db }, params, data: { actor } };
}

function getRequest(path: string): Request {
  return new Request(`http://local${path}`, { method: 'GET' });
}

async function readJson<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function errorOf(response: Response): Promise<{ code: string; message: string; details?: unknown }> {
  const body = await readJson<{ error?: { code: string; message: string; details?: unknown } }>(response);
  return body.error ?? { code: '', message: '' };
}

function addDays(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

interface DepreciationDto {
  id: number;
  period: string;
  amountUsdCents: number;
  journalEntryId: number | null;
  createdAt: string;
}

interface AssetDto {
  id: number;
  code: string | null;
  nameAr: string;
  nameEn: string;
  category: string | null;
  purchaseDate: string;
  costUsdCents: number;
  salvageUsdCents: number;
  usefulLifeMonths: number;
  monthlyDepreciationUsdCents: number;
  accumulatedDepreciationUsdCents: number;
  netBookValueUsdCents: number;
  fundingAccountId: number;
  fundingAccountCode: string | null;
  fundingAccountNameAr: string | null;
  fundingAccountNameEn: string | null;
  status: string;
  notes: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  depreciations: DepreciationDto[];
}

interface EntryRow {
  id: number;
  entry_no: string;
  entry_date: string;
  description: string;
  note: string | null;
  source_type: string | null;
  source_id: number | null;
  source_ref: string | null;
  reverses_entry_id: number | null;
  voided_by_entry_id: number | null;
  created_by: string | null;
}

interface LineRow {
  id: number;
  entry_id: number;
  account_id: number;
  debit_usd_cents: number;
  credit_usd_cents: number;
  memo: string | null;
  party_type: string | null;
  party_name: string | null;
}

async function accountId(db: DatabaseHandle, systemKey: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE system_key = ?')
    .bind(systemKey)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing system account ${systemKey}`);
  return row.id;
}

async function getEntry(db: DatabaseHandle, id: number): Promise<EntryRow> {
  const row = await db.prepare('SELECT * FROM journal_entries WHERE id = ?').bind(id).first<EntryRow>();
  if (!row) throw new Error(`entry ${id} not found`);
  return row;
}

async function linesForEntry(db: DatabaseHandle, entryId: number): Promise<LineRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM journal_lines WHERE entry_id = ? ORDER BY id ASC')
    .bind(entryId)
    .all<LineRow>();
  return results;
}

async function entriesForSource(db: DatabaseHandle, sourceType: string, sourceId: number): Promise<EntryRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM journal_entries WHERE source_type = ? AND source_id = ? ORDER BY id ASC')
    .bind(sourceType, sourceId)
    .all<EntryRow>();
  return results;
}

async function activeEntriesForSource(db: DatabaseHandle, sourceType: string, sourceId: number): Promise<EntryRow[]> {
  const all = await entriesForSource(db, sourceType, sourceId);
  return all.filter((entry) => entry.reverses_entry_id === null && entry.voided_by_entry_id === null);
}

async function auditRows(db: DatabaseHandle): Promise<Array<{ action: string; username: string | null; entity_type: string | null; entity_id: string | null; metadata_json: string | null }>> {
  const { results } = await db
    .prepare('SELECT action, username, entity_type, entity_id, metadata_json FROM audit_log ORDER BY id ASC')
    .all<{ action: string; username: string | null; entity_type: string | null; entity_id: string | null; metadata_json: string | null }>();
  return results;
}

async function createAsset(
  db: DatabaseHandle,
  overrides: Record<string, unknown> = {},
): Promise<{ response: Response; dto: AssetDto }> {
  const payload = {
    code: 'FA-001',
    nameAr: 'آلة قهوة',
    nameEn: 'Coffee Machine',
    category: 'Equipment',
    purchaseDate: '2024-01-15',
    costUsdCents: 120000,
    salvageUsdCents: 12000,
    usefulLifeMonths: 12,
    fundingAccountId: await accountId(db, 'bank'),
    notes: 'main machine',
    ...overrides,
  };
  const response = await assetsApi.onRequestPost(
    ctx(db, jsonRequest('http://local/api/accounting/fixed-assets', 'POST', payload)),
  );
  const dto = (await response.clone().json()) as AssetDto;
  return { response, dto };
}

interface DepreciationResult {
  period: string;
  periodEndDate: string;
  processed: Array<{
    assetId: number;
    amountUsdCents: number;
    depreciationId: number;
    journalEntryId: number;
    entryNo?: string;
  }>;
  skipped: Array<{ assetId: number; reason: string }>;
}

async function depreciate(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<{ response: Response; result: DepreciationResult }> {
  const response = await assetsApi.onRequestDepreciate(
    ctx(db, jsonRequest('http://local/api/accounting/fixed-assets/depreciate', 'POST', body)),
  );
  const result = (await response.clone().json()) as DepreciationResult;
  return { response, result };
}

describe('accounting fixed assets API', () => {
  it('creates an asset, posts the acquisition entry and writes an audit row', async () => {
    const db = await freshDb();
    const bankId = await accountId(db, 'bank');
    const { response, dto } = await createAsset(db, { code: '  FA-001  ' });
    expect(response.status).toBe(201);
    expect(typeof dto.id).toBe('number');
    expect(dto.code).toBe('FA-001');
    expect(dto.nameAr).toBe('آلة قهوة');
    expect(dto.nameEn).toBe('Coffee Machine');
    expect(dto.category).toBe('Equipment');
    expect(dto.purchaseDate).toBe('2024-01-15');
    expect(dto.costUsdCents).toBe(120000);
    expect(dto.salvageUsdCents).toBe(12000);
    expect(dto.usefulLifeMonths).toBe(12);
    expect(dto.monthlyDepreciationUsdCents).toBe(9000);
    expect(dto.accumulatedDepreciationUsdCents).toBe(0);
    expect(dto.netBookValueUsdCents).toBe(120000);
    expect(dto.fundingAccountId).toBe(bankId);
    expect(dto.fundingAccountCode).toBe('1020');
    expect(dto.fundingAccountNameAr).toBe('البنك والبطاقات');
    expect(dto.fundingAccountNameEn).toBe('Bank & cards');
    expect(dto.status).toBe('active');
    expect(dto.notes).toBe('main machine');
    expect(dto.createdBy).toBe('tester');
    expect(typeof dto.createdAt).toBe('string');
    expect(typeof dto.updatedAt).toBe('string');
    expect(dto.depreciations).toEqual([]);

    const entries = await entriesForSource(db, 'fixed_asset', dto.id);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry.entry_date).toBe('2024-01-15');
    expect(entry.description).toBe('شراء أصل ثابت — آلة قهوة');
    expect(entry.source_type).toBe('fixed_asset');
    expect(entry.source_id).toBe(dto.id);
    expect(entry.source_ref).toBe('FA-001');
    expect(entry.created_by).toBe('tester');
    expect(entry.reverses_entry_id).toBeNull();
    expect(entry.voided_by_entry_id).toBeNull();

    const fixedAssetsId = await accountId(db, 'fixed_assets');
    const lines = await linesForEntry(db, entry.id);
    expect(lines).toHaveLength(2);
    const debitLine = lines.find((line) => line.account_id === fixedAssetsId);
    const creditLine = lines.find((line) => line.account_id === bankId);
    expect(debitLine?.debit_usd_cents).toBe(120000);
    expect(debitLine?.credit_usd_cents).toBe(0);
    expect(creditLine?.debit_usd_cents).toBe(0);
    expect(creditLine?.credit_usd_cents).toBe(120000);
    expect(lines.reduce((sum, line) => sum + line.debit_usd_cents, 0)).toBe(120000);
    expect(lines.reduce((sum, line) => sum + line.credit_usd_cents, 0)).toBe(120000);

    const audits = await auditRows(db);
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('fixed_asset.create');
    expect(audits[0].username).toBe('tester');
    expect(audits[0].entity_type).toBe('fixed_asset');
    expect(audits[0].entity_id).toBe(String(dto.id));

    // Minimal payload: salvage defaults to 0; source ref falls back to id string;
    // monthly depreciation floors.
    const minimal = await createAsset(db, {
      code: undefined,
      category: undefined,
      notes: undefined,
      salvageUsdCents: undefined,
      purchaseDate: '2024-03-01',
      costUsdCents: 10000,
      usefulLifeMonths: 3,
    });
    expect(minimal.response.status).toBe(201);
    expect(minimal.dto.code).toBeNull();
    expect(minimal.dto.category).toBeNull();
    expect(minimal.dto.notes).toBeNull();
    expect(minimal.dto.salvageUsdCents).toBe(0);
    expect(minimal.dto.monthlyDepreciationUsdCents).toBe(3333);
    const minimalEntries = await entriesForSource(db, 'fixed_asset', minimal.dto.id);
    expect(minimalEntries).toHaveLength(1);
    expect(minimalEntries[0].source_ref).toBe(String(minimal.dto.id));

    // Asset can be funded by a liability or equity account too.
    const apId = await accountId(db, 'ap');
    const viaPayable = await createAsset(db, { code: 'FA-AP', fundingAccountId: apId });
    expect(viaPayable.response.status).toBe(201);
    const capitalId = await accountId(db, 'capital');
    const viaEquity = await createAsset(db, { code: 'FA-EQ', fundingAccountId: capitalId });
    expect(viaEquity.response.status).toBe(201);
  });

  it('validates create input, dates and funding accounts without leaving rows behind', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const bankId = await accountId(db, 'bank');
    const inactiveId = await insertRow(db, 'accounts', {
      code: '9001',
      name_ar: 'حساب معطل',
      name_en: 'Inactive Account',
      type: 'asset',
      active: 0,
      is_system: 0,
    });
    const revenueId = await accountId(db, 'sales_revenue');
    const expenseId = await accountId(db, 'exp_rent');

    const future = await createAsset(db, { purchaseDate: addDays(today, 1) });
    expect(future.response.status).toBe(422);
    expect((await errorOf(future.response)).code).toBe('INVALID_DATE');

    const invalidFuture = await createAsset(db, { purchaseDate: '2999-01-01' });
    expect(invalidFuture.response.status).toBe(422);
    expect((await errorOf(invalidFuture.response)).code).toBe('INVALID_DATE');

    for (const purchaseDate of ['2024-02-30', '15-01-2024', '2024-13-01']) {
      const bad = await createAsset(db, { purchaseDate });
      expect(bad.response.status, purchaseDate).toBe(422);
      expect((await errorOf(bad.response)).code).toBe('INVALID_DATE');
    }

    const invalidCases: Array<Record<string, unknown>> = [
      { salvageUsdCents: 120001 },
      { salvageUsdCents: -1 },
      { costUsdCents: 0 },
      { costUsdCents: -100 },
      { costUsdCents: 100.5 },
      { usefulLifeMonths: 0 },
      { usefulLifeMonths: 1201 },
      { usefulLifeMonths: 12.5 },
      { nameAr: '   ' },
      { nameEn: '' },
      { nameAr: 'A'.repeat(121) },
      { nameEn: 'B'.repeat(121) },
      { code: 'C'.repeat(41) },
      { category: 'D'.repeat(81) },
      { notes: 'E'.repeat(501) },
    ];
    for (const override of invalidCases) {
      const { response } = await createAsset(db, override);
      expect(response.status, JSON.stringify(override)).toBe(422);
      expect((await errorOf(response)).code).toBe('VALIDATION_ERROR');
    }

    const badFundingCases: Array<Record<string, unknown>> = [
      { fundingAccountId: 999999 },
      { fundingAccountId: inactiveId },
      { fundingAccountId: revenueId },
      { fundingAccountId: expenseId },
    ];
    for (const override of badFundingCases) {
      const { response } = await createAsset(db, override);
      expect(response.status, JSON.stringify(override)).toBe(422);
      expect((await errorOf(response)).code).toBe('INVALID_FUNDING_ACCOUNT');
    }
    for (const override of [{ fundingAccountId: 0 }, { fundingAccountId: 'bank' }]) {
      const { response } = await createAsset(db, override);
      expect(response.status).toBe(422);
      expect((await errorOf(response)).code).toBe('VALIDATION_ERROR');
    }

    // Nothing inserted and no journal entries from the rejected attempts.
    const countRow = await db
      .prepare('SELECT COUNT(*) AS count FROM fixed_assets')
      .bind()
      .first<{ count: number }>();
    expect(countRow?.count).toBe(0);
    const entryCount = await db
      .prepare('SELECT COUNT(*) AS count FROM journal_entries')
      .bind()
      .first<{ count: number }>();
    expect(entryCount?.count).toBe(0);

    const malformed = await assetsApi.onRequestPost(
      ctx(db, new Request('http://local/api/accounting/fixed-assets', { method: 'POST', body: '{oops' })),
    );
    expect(malformed.status).toBe(400);
    expect((await errorOf(malformed)).code).toBe('VALIDATION_ERROR');

    // Sanity: bank was valid all along.
    const ok = await createAsset(db, { fundingAccountId: bankId });
    expect(ok.response.status).toBe(201);
  });

  it('lists assets id DESC with filters, funding account names and depreciation lists', async () => {
    const db = await freshDb();
    const first = await createAsset(db, {
      code: 'LIST-1',
      nameAr: 'مولد كهرباء',
      nameEn: 'Generator',
      category: 'Machinery',
      costUsdCents: 100000,
      salvageUsdCents: 0,
      usefulLifeMonths: 10,
      purchaseDate: '2024-01-10',
    });
    const second = await createAsset(db, {
      code: 'LIST-2',
      nameAr: 'ثلاجة عرض',
      nameEn: 'Display Fridge',
      category: 'Cooling',
      costUsdCents: 50000,
      salvageUsdCents: 5000,
      usefulLifeMonths: 5,
      purchaseDate: '2024-02-10',
    });
    const third = await createAsset(db, {
      code: 'LIST-3',
      nameAr: 'حاسوب',
      nameEn: 'Laptop',
      category: 'Office',
      costUsdCents: 30000,
      salvageUsdCents: 3000,
      usefulLifeMonths: 12,
      purchaseDate: '2024-03-10',
    });
    await db.prepare("UPDATE fixed_assets SET status = 'disposed' WHERE id = ?").bind(third.dto.id).run();

    // Give the first asset two depreciation periods out of order to verify sorting.
    const dep2 = await depreciate(db, { period: '2024-03', assetIds: [first.dto.id] });
    expect(dep2.response.status).toBe(200);
    const dep1 = await depreciate(db, { period: '2024-01', assetIds: [first.dto.id] });
    expect(dep1.response.status).toBe(200);

    const list = async (query = ''): Promise<{ status: number; items: AssetDto[] }> => {
      const response = await assetsApi.onRequestGet(
        ctx(db, getRequest(`/api/accounting/fixed-assets${query}`)),
      );
      const items = (await response.json()) as AssetDto[];
      return { status: response.status, items };
    };

    const all = await list();
    expect(all.status).toBe(200);
    expect(all.items.map((item) => item.code)).toEqual(['LIST-3', 'LIST-2', 'LIST-1']);

    const listedFirst = all.items.find((item) => item.id === first.dto.id);
    expect(listedFirst).toBeDefined();
    expect(listedFirst?.fundingAccountCode).toBe('1020');
    expect(listedFirst?.fundingAccountNameAr).toBe('البنك والبطاقات');
    expect(listedFirst?.fundingAccountNameEn).toBe('Bank & cards');
    expect(listedFirst?.accumulatedDepreciationUsdCents).toBe(20000);
    expect(listedFirst?.netBookValueUsdCents).toBe(80000);
    expect(listedFirst?.monthlyDepreciationUsdCents).toBe(10000);
    expect(listedFirst?.depreciations.map((item) => item.period)).toEqual(['2024-01', '2024-03']);
    expect(listedFirst?.depreciations.map((item) => item.amountUsdCents)).toEqual([10000, 10000]);
    for (const dep of listedFirst?.depreciations ?? []) {
      expect(dep.journalEntryId).not.toBeNull();
      expect(typeof dep.createdAt).toBe('string');
    }

    const active = await list('?status=active');
    expect(active.items.map((item) => item.code)).toEqual(['LIST-2', 'LIST-1']);
    const disposed = await list('?status=disposed');
    expect(disposed.items.map((item) => item.code)).toEqual(['LIST-3']);

    expect((await list('?q=LIST-2')).items.map((item) => item.id)).toEqual([second.dto.id]);
    expect((await list('?q=مولد')).items.map((item) => item.id)).toEqual([first.dto.id]);
    expect((await list('?q=Display')).items.map((item) => item.id)).toEqual([second.dto.id]);
    expect((await list('?q=Cooling')).items.map((item) => item.id)).toEqual([second.dto.id]);
    expect((await list('?q=Office')).items.map((item) => item.id)).toEqual([third.dto.id]);
    expect((await list('?q=nomatch')).items).toEqual([]);

    const invalid = await list('?status=broken');
    expect(invalid.status).toBe(422);
  });

  it('patches non-financial fields without reposting and financial fields with reverse + repost', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const bankId = await accountId(db, 'bank');
    const cashId = await accountId(db, 'cash');
    const fixedAssetsId = await accountId(db, 'fixed_assets');
    const { dto } = await createAsset(db, {
      code: 'PATCH-1',
      nameAr: 'طابعة',
      nameEn: 'Printer',
      costUsdCents: 60000,
      salvageUsdCents: 6000,
      usefulLifeMonths: 6,
      purchaseDate: '2024-01-10',
      fundingAccountId: bankId,
    });
    const [initialEntry] = await entriesForSource(db, 'fixed_asset', dto.id);

    const patch = (id: number, body: unknown) =>
      assetsApi.onRequestPatch(
        ctx(db, jsonRequest(`http://local/api/accounting/fixed-assets/${id}`, 'PATCH', body), {
          id: String(id),
        }),
      );

    // Non-financial edit: same entry stays active, no reversal created.
    const renamed = await patch(dto.id, {
      nameAr: 'طابعة ليزر',
      nameEn: 'Laser Printer',
      category: 'Office',
      notes: 'updated notes',
      code: 'PATCH-1A',
    });
    expect(renamed.status).toBe(200);
    const renamedDto = await readJson<AssetDto>(renamed);
    expect(renamedDto.nameAr).toBe('طابعة ليزر');
    expect(renamedDto.nameEn).toBe('Laser Printer');
    expect(renamedDto.category).toBe('Office');
    expect(renamedDto.notes).toBe('updated notes');
    expect(renamedDto.code).toBe('PATCH-1A');
    expect(renamedDto.costUsdCents).toBe(60000);
    expect(await entriesForSource(db, 'fixed_asset', dto.id)).toHaveLength(1);
    const stillActive = await activeEntriesForSource(db, 'fixed_asset', dto.id);
    expect(stillActive).toHaveLength(1);
    expect(stillActive[0].id).toBe(initialEntry.id);

    // Financial edit: reverse old entry (today) + create new entry (new purchaseDate).
    const changed = await patch(dto.id, {
      costUsdCents: 120000,
      salvageUsdCents: 12000,
      usefulLifeMonths: 24,
      purchaseDate: '2024-02-01',
      fundingAccountId: cashId,
    });
    expect(changed.status).toBe(200);
    const changedDto = await readJson<AssetDto>(changed);
    expect(changedDto.costUsdCents).toBe(120000);
    expect(changedDto.salvageUsdCents).toBe(12000);
    expect(changedDto.usefulLifeMonths).toBe(24);
    expect(changedDto.monthlyDepreciationUsdCents).toBe(4500);
    expect(changedDto.netBookValueUsdCents).toBe(120000);
    expect(changedDto.purchaseDate).toBe('2024-02-01');
    expect(changedDto.fundingAccountId).toBe(cashId);
    expect(changedDto.fundingAccountCode).toBe('1000');

    const allEntries = await entriesForSource(db, 'fixed_asset', dto.id);
    expect(allEntries).toHaveLength(2);
    expect(allEntries.some((entry) => entry.voided_by_entry_id !== null)).toBe(true);
    const oldEntry = await getEntry(db, initialEntry.id);
    expect(oldEntry.voided_by_entry_id).not.toBeNull();
    const reversal = await getEntry(db, oldEntry.voided_by_entry_id as number);
    expect(reversal.reverses_entry_id).toBe(initialEntry.id);
    expect(reversal.entry_date).toBe(today);
    expect(reversal.description).toContain('تعديل أصل ثابت');

    const active = await activeEntriesForSource(db, 'fixed_asset', dto.id);
    expect(active).toHaveLength(1);
    expect(active[0].id).not.toBe(initialEntry.id);
    expect(active[0].entry_date).toBe('2024-02-01');
    expect(active[0].description).toBe('شراء أصل ثابت — طابعة ليزر');
    expect(active[0].source_ref).toBe('PATCH-1A');
    expect(active[0].created_by).toBe('tester');
    const newLines = await linesForEntry(db, active[0].id);
    expect(newLines.find((line) => line.account_id === fixedAssetsId)?.debit_usd_cents).toBe(120000);
    expect(newLines.find((line) => line.account_id === cashId)?.credit_usd_cents).toBe(120000);
    expect(newLines.find((line) => line.account_id === bankId)).toBeUndefined();

    // Reversal lines swap the original.
    const reversalLines = await linesForEntry(db, reversal.id);
    expect(reversalLines.find((line) => line.account_id === fixedAssetsId)?.credit_usd_cents).toBe(60000);
    expect(reversalLines.find((line) => line.account_id === bankId)?.debit_usd_cents).toBe(60000);

    // Invalid merged edits.
    const badSalvage = await patch(dto.id, { salvageUsdCents: 120001 });
    expect(badSalvage.status).toBe(422);
    expect((await errorOf(badSalvage)).code).toBe('VALIDATION_ERROR');
    const badFunding = await patch(dto.id, { fundingAccountId: 999999 });
    expect(badFunding.status).toBe(422);
    expect((await errorOf(badFunding)).code).toBe('INVALID_FUNDING_ACCOUNT');
    const futureDate = await patch(dto.id, { purchaseDate: addDays(today, 1) });
    expect(futureDate.status).toBe(422);
    expect((await errorOf(futureDate)).code).toBe('INVALID_DATE');

    // Missing asset.
    const missing = await patch(999999, { notes: 'x' });
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe('ASSET_NOT_FOUND');

    const audits = await auditRows(db);
    const updateAudits = audits.filter(
      (row) => row.action === 'fixed_asset.update' && row.entity_id === String(dto.id),
    );
    expect(updateAudits).toHaveLength(2);
    const financialAudit = updateAudits.find((row) => {
      const metadata = JSON.parse(row.metadata_json ?? '{}') as Record<string, unknown>;
      return metadata.financialChanged === true;
    });
    expect(financialAudit).toBeDefined();
  });

  it('blocks financial edits (but allows names/notes) once depreciation exists', async () => {
    const db = await freshDb();
    const { dto } = await createAsset(db, {
      code: 'LOCK-1',
      purchaseDate: '2024-01-15',
      costUsdCents: 120000,
      salvageUsdCents: 12000,
      usefulLifeMonths: 12,
    });
    const dep = await depreciate(db, { period: '2024-01', assetIds: [dto.id] });
    expect(dep.response.status).toBe(200);
    expect(dep.result.processed).toHaveLength(1);

    const patch = (body: unknown) =>
      assetsApi.onRequestPatch(
        ctx(
          db,
          jsonRequest(`http://local/api/accounting/fixed-assets/${dto.id}`, 'PATCH', body),
          { id: String(dto.id) },
        ),
      );

    const financialFields: Array<Record<string, unknown>> = [
      { purchaseDate: '2024-01-16' },
      { costUsdCents: 130000 },
      { salvageUsdCents: 11000 },
      { usefulLifeMonths: 24 },
      { fundingAccountId: await accountId(db, 'cash') },
    ];
    for (const body of financialFields) {
      const res = await patch(body);
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect((await errorOf(res)).code).toBe('ASSET_HAS_DEPRECIATION');
    }

    // Providing the same financial value is not a change → allowed.
    const sameValue = await patch({ costUsdCents: 120000, nameAr: 'اسم جديد' });
    expect(sameValue.status).toBe(200);
    const dtoAfter = await readJson<AssetDto>(sameValue);
    expect(dtoAfter.nameAr).toBe('اسم جديد');
    expect(dtoAfter.costUsdCents).toBe(120000);

    const nonFinancial = await patch({ nameEn: 'New English', category: 'Updated', notes: 'hello' });
    expect(nonFinancial.status).toBe(200);
    const dtoAfter2 = await readJson<AssetDto>(nonFinancial);
    expect(dtoAfter2.nameEn).toBe('New English');
    expect(dtoAfter2.category).toBe('Updated');
    expect(dtoAfter2.notes).toBe('hello');
    expect(dtoAfter2.accumulatedDepreciationUsdCents).toBe(9000);
    expect(dtoAfter2.netBookValueUsdCents).toBe(111000);
    expect(dtoAfter2.depreciations).toHaveLength(1);

    // Depreciation entry untouched by non-financial edits.
    const entries = await entriesForSource(db, 'fixed_asset', dto.id);
    expect(entries).toHaveLength(1);
    expect(entries[0].voided_by_entry_id).toBeNull();
  });

  it('runs depreciation monthly, posts balanced entries, caps at remaining and skips duplicates', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const { dto } = await createAsset(db, {
      code: 'DEP-A',
      nameAr: 'معدة إنتاج',
      nameEn: 'Production Machine',
      purchaseDate: '2024-01-05',
      costUsdCents: 10000,
      salvageUsdCents: 0,
      usefulLifeMonths: 3,
    });

    // Future periods are rejected.
    const futureYear = Number(today.slice(0, 4)) + 1;
    const future = await depreciate(db, { period: `${futureYear}-01`, assetIds: [dto.id] });
    expect(future.response.status).toBe(422);
    expect((await errorOf(future.response)).code).toBe('INVALID_PERIOD_FUTURE');

    for (const period of ['2024-13', '2024-00', '2024-1', '202401', 'abcd-01', '']) {
      const bad = await depreciate(db, { period, assetIds: [dto.id] });
      expect(bad.response.status, period).toBe(422);
      expect((await errorOf(bad.response)).code).toBe('VALIDATION_ERROR');
    }

    const emptyIds = await depreciate(db, { period: '2024-01', assetIds: [] });
    expect(emptyIds.response.status).toBe(422);
    expect((await errorOf(emptyIds.response)).code).toBe('VALIDATION_ERROR');

    const unknownId = await depreciate(db, { period: '2024-01', assetIds: [dto.id, 999999] });
    expect(unknownId.response.status).toBe(404);
    expect((await errorOf(unknownId.response)).code).toBe('ASSET_NOT_FOUND');

    const expenseId = await accountId(db, 'depreciation_expense');
    const accumId = await accountId(db, 'accum_depreciation');

    const first = await depreciate(db, { period: '2024-01', assetIds: [dto.id] });
    expect(first.response.status).toBe(200);
    expect(first.result.period).toBe('2024-01');
    expect(first.result.periodEndDate).toBe('2024-01-31');
    expect(first.result.skipped).toEqual([]);
    expect(first.result.processed).toHaveLength(1);
    const item = first.result.processed[0];
    expect(item.assetId).toBe(dto.id);
    expect(item.amountUsdCents).toBe(3333);
    expect(typeof item.depreciationId).toBe('number');
    expect(typeof item.journalEntryId).toBe('number');
    expect(typeof item.entryNo).toBe('string');

    const depEntries = await entriesForSource(db, 'fixed_asset_depreciation', item.depreciationId);
    expect(depEntries).toHaveLength(1);
    const entry = depEntries[0];
    expect(entry.id).toBe(item.journalEntryId);
    expect(entry.entry_date).toBe('2024-01-31');
    expect(entry.description).toBe('إهلاك 2024-01 — معدة إنتاج');
    expect(entry.source_type).toBe('fixed_asset_depreciation');
    expect(entry.source_id).toBe(item.depreciationId);
    expect(entry.source_ref).toBe('DEP-A/2024-01');
    expect(entry.created_by).toBe('tester');
    expect(entry.reverses_entry_id).toBeNull();
    expect(entry.voided_by_entry_id).toBeNull();

    const lines = await linesForEntry(db, entry.id);
    expect(lines).toHaveLength(2);
    const expenseLine = lines.find((line) => line.account_id === expenseId);
    const accumLine = lines.find((line) => line.account_id === accumId);
    expect(expenseLine?.debit_usd_cents).toBe(3333);
    expect(expenseLine?.credit_usd_cents).toBe(0);
    expect(accumLine?.debit_usd_cents).toBe(0);
    expect(accumLine?.credit_usd_cents).toBe(3333);
    expect(lines.reduce((sum, line) => sum + line.debit_usd_cents, 0)).toBe(
      lines.reduce((sum, line) => sum + line.credit_usd_cents, 0),
    );

    const depRow = await db
      .prepare('SELECT * FROM fixed_asset_depreciations WHERE id = ?')
      .bind(item.depreciationId)
      .first<{ asset_id: number; period: string; amount_usd_cents: number; journal_entry_id: number | null; created_by: string | null }>();
    expect(depRow?.asset_id).toBe(dto.id);
    expect(depRow?.period).toBe('2024-01');
    expect(depRow?.amount_usd_cents).toBe(3333);
    expect(depRow?.journal_entry_id).toBe(item.journalEntryId);
    expect(depRow?.created_by).toBe('tester');

    const afterFirst = await assetsApi.onRequestGet(
      ctx(db, getRequest('/api/accounting/fixed-assets')),
    );
    const [listedAfterFirst] = await readJson<AssetDto[]>(afterFirst);
    expect(listedAfterFirst.accumulatedDepreciationUsdCents).toBe(3333);
    expect(listedAfterFirst.netBookValueUsdCents).toBe(6667);
    expect(listedAfterFirst.depreciations).toHaveLength(1);
    expect(listedAfterFirst.depreciations[0].id).toBe(item.depreciationId);
    expect(listedAfterFirst.depreciations[0].journalEntryId).toBe(item.journalEntryId);

    // Re-running the same period skips it.
    const duplicate = await depreciate(db, { period: '2024-01', assetIds: [dto.id] });
    expect(duplicate.response.status).toBe(200);
    expect(duplicate.result.processed).toEqual([]);
    expect(duplicate.result.skipped).toEqual([{ assetId: dto.id, reason: 'ALREADY_DEPRECIATED' }]);
    expect(await entriesForSource(db, 'fixed_asset_depreciation', item.depreciationId)).toHaveLength(1);

    // Periods 2 and 3 are flat; period 4 caps to the remaining cent.
    const second = await depreciate(db, { period: '2024-02', assetIds: [dto.id] });
    expect(second.result.processed[0].amountUsdCents).toBe(3333);
    const third = await depreciate(db, { period: '2024-03', assetIds: [dto.id] });
    expect(third.result.processed[0].amountUsdCents).toBe(3333);
    const fourth = await depreciate(db, { period: '2024-04', assetIds: [dto.id] });
    expect(fourth.result.processed[0].amountUsdCents).toBe(1);
    expect(fourth.result.periodEndDate).toBe('2024-04-30');
    const fourthLines = await linesForEntry(db, fourth.result.processed[0].journalEntryId);
    expect(fourthLines.find((line) => line.account_id === expenseId)?.debit_usd_cents).toBe(1);
    expect(fourthLines.find((line) => line.account_id === accumId)?.credit_usd_cents).toBe(1);

    // Fully depreciated afterwards.
    const fifth = await depreciate(db, { period: '2024-05', assetIds: [dto.id] });
    expect(fifth.result.processed).toEqual([]);
    expect(fifth.result.skipped).toEqual([{ assetId: dto.id, reason: 'FULLY_DEPRECIATED' }]);

    const finalList = await assetsApi.onRequestGet(ctx(db, getRequest('/api/accounting/fixed-assets')));
    const [finalDto] = await readJson<AssetDto[]>(finalList);
    expect(finalDto.accumulatedDepreciationUsdCents).toBe(10000);
    expect(finalDto.netBookValueUsdCents).toBe(0);
    expect(finalDto.depreciations.map((dep) => dep.period)).toEqual([
      '2024-01',
      '2024-02',
      '2024-03',
      '2024-04',
    ]);
    expect(finalDto.depreciations.map((dep) => dep.amountUsdCents)).toEqual([3333, 3333, 3333, 1]);

    // Audit entry for the run.
    const audits = await auditRows(db);
    const depAudits = audits.filter((row) => row.action === 'fixed_asset.depreciate');
    expect(depAudits.length).toBeGreaterThanOrEqual(5);
    const firstAudit = depAudits[0];
    expect(firstAudit.username).toBe('tester');
    const metadata = JSON.parse(firstAudit.metadata_json ?? '{}') as Record<string, unknown>;
    expect(metadata.period).toBe('2024-01');
    expect(metadata.processedCount).toBe(1);
    expect(metadata.skippedCount).toBe(0);
    expect(metadata.totalAmountUsdCents).toBe(3333);
  });

  it('reports NOT_ACQUIRED_YET, ZERO_AMOUNT and FULLY_DEPRECIATED skip reasons', async () => {
    const db = await freshDb();
    const latePurchase = await createAsset(db, {
      code: 'SKIP-LATE',
      purchaseDate: '2024-06-10',
      costUsdCents: 60000,
      salvageUsdCents: 0,
      usefulLifeMonths: 6,
    });
    const zeroAmount = await createAsset(db, {
      code: 'SKIP-ZERO',
      purchaseDate: '2024-01-10',
      costUsdCents: 100,
      salvageUsdCents: 99,
      usefulLifeMonths: 12,
    });
    const fullyDep = await createAsset(db, {
      code: 'SKIP-FULL',
      purchaseDate: '2024-01-10',
      costUsdCents: 900,
      salvageUsdCents: 0,
      usefulLifeMonths: 1,
    });

    // Period before purchase month → NOT_ACQUIRED_YET (even in the same test run).
    const before = await depreciate(db, {
      period: '2024-05',
      assetIds: [latePurchase.dto.id, zeroAmount.dto.id, fullyDep.dto.id],
    });
    expect(before.response.status).toBe(200);
    expect(before.result.processed.map((item) => item.assetId)).toEqual([fullyDep.dto.id]);
    expect(before.result.processed[0].amountUsdCents).toBe(900);
    const beforeSkipped = Object.fromEntries(before.result.skipped.map((item) => [item.assetId, item.reason]));
    expect(beforeSkipped[latePurchase.dto.id]).toBe('NOT_ACQUIRED_YET');
    expect(beforeSkipped[zeroAmount.dto.id]).toBe('ZERO_AMOUNT');

    // Period at purchase month processes the late asset (but not earlier than its month).
    const atPurchase = await depreciate(db, {
      period: '2024-06',
      assetIds: [latePurchase.dto.id, fullyDep.dto.id],
    });
    expect(atPurchase.result.processed.map((item) => item.assetId)).toEqual([latePurchase.dto.id]);
    expect(atPurchase.result.processed[0].amountUsdCents).toBe(10000);
    expect(atPurchase.result.periodEndDate).toBe('2024-06-30');
    expect(atPurchase.result.skipped).toEqual([{ assetId: fullyDep.dto.id, reason: 'FULLY_DEPRECIATED' }]);
  });

  it('depreciates all active assets by default and excludes disposed ones', async () => {
    const db = await freshDb();
    const activeOne = await createAsset(db, {
      code: 'ALL-1',
      purchaseDate: '2024-01-01',
      costUsdCents: 10000,
      salvageUsdCents: 0,
      usefulLifeMonths: 2,
    });
    const activeTwo = await createAsset(db, {
      code: 'ALL-2',
      purchaseDate: '2024-02-01',
      costUsdCents: 20000,
      salvageUsdCents: 2000,
      usefulLifeMonths: 9,
    });
    const notYet = await createAsset(db, {
      code: 'ALL-3',
      purchaseDate: '2024-08-01',
      costUsdCents: 30000,
      salvageUsdCents: 0,
      usefulLifeMonths: 10,
    });
    const disposed = await createAsset(db, {
      code: 'ALL-4',
      purchaseDate: '2024-01-01',
      costUsdCents: 40000,
      salvageUsdCents: 0,
      usefulLifeMonths: 10,
    });
    await db.prepare("UPDATE fixed_assets SET status = 'disposed' WHERE id = ?").bind(disposed.dto.id).run();

    const run = await depreciate(db, { period: '2024-07' });
    expect(run.response.status).toBe(200);
    expect(run.result.processed.map((item) => item.assetId)).toEqual([
      activeOne.dto.id,
      activeTwo.dto.id,
    ]);
    expect(run.result.processed.map((item) => item.amountUsdCents)).toEqual([5000, 2000]);
    expect(run.result.skipped).toEqual([{ assetId: notYet.dto.id, reason: 'NOT_ACQUIRED_YET' }]);
    expect(run.result.processed.some((item) => item.assetId === disposed.dto.id)).toBe(false);
    expect(run.result.skipped.some((item) => item.assetId === disposed.dto.id)).toBe(false);

    for (const item of run.result.processed) {
      const lines = await linesForEntry(db, item.journalEntryId);
      expect(lines.reduce((sum, line) => sum + line.debit_usd_cents, 0)).toBe(item.amountUsdCents);
      expect(lines.reduce((sum, line) => sum + line.credit_usd_cents, 0)).toBe(item.amountUsdCents);
    }

    const audit = (await auditRows(db)).filter((row) => row.action === 'fixed_asset.depreciate').pop();
    const metadata = JSON.parse(audit?.metadata_json ?? '{}') as Record<string, unknown>;
    expect(metadata.period).toBe('2024-07');
    expect(metadata.processedCount).toBe(2);
    expect(metadata.skippedCount).toBe(1);
    expect(metadata.totalAmountUsdCents).toBe(7000);
  });

  it('deletes assets without depreciation (reversing the acquisition entry) and blocks deletion after depreciation', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const { dto } = await createAsset(db, { code: 'DEL-1', purchaseDate: '2024-01-15' });
    const [entry] = await entriesForSource(db, 'fixed_asset', dto.id);

    const del = await assetsApi.onRequestDelete(
      ctx(db, new Request(`http://local/api/accounting/fixed-assets/${dto.id}`, { method: 'DELETE' }), {
        id: String(dto.id),
      }),
    );
    expect(del.status).toBe(200);
    expect(await readJson(del)).toEqual({ deleted: dto.id });

    const row = await db.prepare('SELECT id FROM fixed_assets WHERE id = ?').bind(dto.id).first();
    expect(row).toBeNull();

    const oldEntry = await getEntry(db, entry.id);
    expect(oldEntry.voided_by_entry_id).not.toBeNull();
    const reversal = await getEntry(db, oldEntry.voided_by_entry_id as number);
    expect(reversal.reverses_entry_id).toBe(entry.id);
    expect(reversal.entry_date).toBe(today);
    expect(reversal.description).toContain('حذف أصل ثابت');
    expect(reversal.source_type).toBe('reversal');
    expect(await activeEntriesForSource(db, 'fixed_asset', dto.id)).toHaveLength(0);
    const reversalLines = await linesForEntry(db, reversal.id);
    const fixedAssetsId = await accountId(db, 'fixed_assets');
    const bankId = await accountId(db, 'bank');
    expect(reversalLines.find((line) => line.account_id === fixedAssetsId)?.credit_usd_cents).toBe(120000);
    expect(reversalLines.find((line) => line.account_id === bankId)?.debit_usd_cents).toBe(120000);

    const audits = await auditRows(db);
    const delAudit = audits.find(
      (item) => item.action === 'fixed_asset.delete' && item.entity_id === String(dto.id),
    );
    expect(delAudit).toBeDefined();
    expect(delAudit?.username).toBe('tester');

    const again = await assetsApi.onRequestDelete(
      ctx(db, new Request(`http://local/api/accounting/fixed-assets/${dto.id}`, { method: 'DELETE' }), {
        id: String(dto.id),
      }),
    );
    expect(again.status).toBe(404);
    expect((await errorOf(again)).code).toBe('ASSET_NOT_FOUND');

    // Asset with depreciation cannot be deleted.
    const kept = await createAsset(db, { code: 'DEL-KEEP' });
    await depreciate(db, { period: '2024-01', assetIds: [kept.dto.id] });
    const blocked = await assetsApi.onRequestDelete(
      ctx(db, new Request(`http://local/api/accounting/fixed-assets/${kept.dto.id}`, { method: 'DELETE' }), {
        id: String(kept.dto.id),
      }),
    );
    expect(blocked.status).toBe(409);
    expect((await errorOf(blocked)).code).toBe('ASSET_HAS_DEPRECIATION');
    const stillThere = await db
      .prepare('SELECT id FROM fixed_assets WHERE id = ?')
      .bind(kept.dto.id)
      .first();
    expect(stillThere).not.toBeNull();
    expect(await activeEntriesForSource(db, 'fixed_asset', kept.dto.id)).toHaveLength(1);
  });

  it('supports path-based ids and the onRequestPost /depreciate fallback', async () => {
    const db = await freshDb();
    const { dto } = await createAsset(db, {
      code: 'PATH-A',
      purchaseDate: '2024-01-10',
      costUsdCents: 12000,
      salvageUsdCents: 0,
      usefulLifeMonths: 12,
    });
    const renamed = await assetsApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://local/api/accounting/fixed-assets/${dto.id}`, 'PATCH', { notes: 'path patch' }),
      ),
    );
    expect(renamed.status).toBe(200);
    expect((await readJson<AssetDto>(renamed)).notes).toBe('path patch');

    const dep = await assetsApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://local/api/accounting/fixed-assets/depreciate', 'POST', {
          period: '2024-01',
          assetIds: [dto.id],
        }),
      ),
    );
    expect(dep.status).toBe(200);
    const result = await readJson<DepreciationResult>(dep);
    expect(result.processed).toHaveLength(1);
    expect(result.processed[0].amountUsdCents).toBe(1000);
  });
});

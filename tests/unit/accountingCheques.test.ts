// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as chequesApi from '../../server/api/accountingCheques';
import { todayStoreDate } from '../../server/accounting/posting';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';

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

interface ChequeDto {
  id: number;
  chequeNo: string;
  direction: string;
  partyType: string;
  partyName: string;
  bankName: string | null;
  currency: string;
  amountMinor: number;
  amountUsdCents: number;
  dueDate: string;
  issueDate: string | null;
  status: string;
  notes: string | null;
  reference: string | null;
  createdBy: string | null;
  clearedAt: string | null;
  createdAt: string;
  updatedAt: string;
  isOverdue: boolean;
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
  party_id: number | null;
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

async function entriesForSource(db: DatabaseHandle, sourceType: string, sourceId: number): Promise<EntryRow[]> {
  const { results } = await db
    .prepare(
      'SELECT * FROM journal_entries WHERE source_type = ? AND source_id = ? ORDER BY id ASC',
    )
    .bind(sourceType, sourceId)
    .all<EntryRow>();
  return results;
}

async function activeEntriesForSource(db: DatabaseHandle, sourceType: string, sourceId: number): Promise<EntryRow[]> {
  const all = await entriesForSource(db, sourceType, sourceId);
  return all.filter((entry) => entry.reverses_entry_id === null && entry.voided_by_entry_id === null);
}

async function linesForEntry(db: DatabaseHandle, entryId: number): Promise<LineRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM journal_lines WHERE entry_id = ? ORDER BY id ASC')
    .bind(entryId)
    .all<LineRow>();
  return results;
}

async function getEntry(db: DatabaseHandle, id: number): Promise<EntryRow> {
  const row = await db.prepare('SELECT * FROM journal_entries WHERE id = ?').bind(id).first<EntryRow>();
  if (!row) throw new Error(`entry ${id} not found`);
  return row;
}

async function auditActions(db: DatabaseHandle): Promise<Array<{ action: string; username: string | null; entity_type: string | null; entity_id: string | null; metadata_json: string | null }>> {
  const { results } = await db
    .prepare('SELECT action, username, entity_type, entity_id, metadata_json FROM audit_log ORDER BY id ASC')
    .all<{ action: string; username: string | null; entity_type: string | null; entity_id: string | null; metadata_json: string | null }>();
  return results;
}

async function createCheque(
  db: DatabaseHandle,
  overrides: Record<string, unknown> = {},
): Promise<{ response: Response; dto: ChequeDto }> {
  const today = await todayStoreDate(db);
  const payload = {
    chequeNo: 'CHQ-001',
    direction: 'incoming',
    partyType: 'customer',
    partyName: 'Acme Customer',
    bankName: 'Bank of Syria',
    currency: 'USD',
    amountMinor: 150000,
    amountUsdCents: 150000,
    dueDate: addDays(today, 10),
    issueDate: addDays(today, -5),
    reference: 'REF-1',
    notes: 'initial note',
    ...overrides,
  };
  const response = await chequesApi.onRequestPost(
    ctx(db, jsonRequest('http://local/api/accounting/cheques', 'POST', payload)),
  );
  const dto = (await response.clone().json()) as ChequeDto;
  return { response, dto };
}

async function setStatus(
  db: DatabaseHandle,
  id: number,
  body: Record<string, unknown>,
): Promise<{ response: Response; dto: ChequeDto }> {
  const response = await chequesApi.onRequestStatus(
    ctx(db, jsonRequest(`http://local/api/accounting/cheques/${id}/status`, 'POST', body), { id: String(id) }),
  );
  const dto = (await response.clone().json()) as ChequeDto;
  return { response, dto };
}

describe('accounting cheques API', () => {
  it('creates a cheque with defaults, exact DTO fields and an audit row', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const { response, dto } = await createCheque(db, {
      chequeNo: '  CHQ-001  ',
      bankName: '  Bank of Syria  ',
    });
    expect(response.status).toBe(201);
    expect(typeof dto.id).toBe('number');
    expect(dto.chequeNo).toBe('CHQ-001');
    expect(dto.direction).toBe('incoming');
    expect(dto.partyType).toBe('customer');
    expect(dto.partyName).toBe('Acme Customer');
    expect(dto.bankName).toBe('Bank of Syria');
    expect(dto.currency).toBe('USD');
    expect(dto.amountMinor).toBe(150000);
    expect(dto.amountUsdCents).toBe(150000);
    expect(dto.dueDate).toBe(addDays(today, 10));
    expect(dto.issueDate).toBe(addDays(today, -5));
    expect(dto.status).toBe('pending');
    expect(dto.notes).toBe('initial note');
    expect(dto.reference).toBe('REF-1');
    expect(dto.createdBy).toBe('tester');
    expect(dto.clearedAt).toBeNull();
    expect(typeof dto.createdAt).toBe('string');
    expect(typeof dto.updatedAt).toBe('string');
    expect(dto.isOverdue).toBe(false);

    const audit = await auditActions(db);
    expect(audit).toHaveLength(1);
    expect(audit[0].action).toBe('cheque.create');
    expect(audit[0].username).toBe('tester');
    expect(audit[0].entity_type).toBe('cheque');
    expect(audit[0].entity_id).toBe(String(dto.id));

    // Minimal body: defaults + status forced to pending even if supplied.
    const minimal = await chequesApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://local/api/accounting/cheques', 'POST', {
          chequeNo: 'MIN-1',
          direction: 'outgoing',
          partyName: 'Supplier Co',
          amountMinor: 2500,
          amountUsdCents: 2500,
          dueDate: addDays(today, 1),
          status: 'cleared',
        }),
      ),
    );
    expect(minimal.status).toBe(201);
    const minimalDto = await readJson<ChequeDto>(minimal);
    expect(minimalDto.partyType).toBe('other');
    expect(minimalDto.currency).toBe('USD');
    expect(minimalDto.bankName).toBeNull();
    expect(minimalDto.issueDate).toBeNull();
    expect(minimalDto.notes).toBeNull();
    expect(minimalDto.reference).toBeNull();
    expect(minimalDto.status).toBe('pending');
    expect(minimalDto.clearedAt).toBeNull();
  });

  it('validates create input: USD equality, dates, amounts, enums and malformed JSON', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);

    const mismatch = await chequesApi.onRequestPost(
      ctx(
        db,
        jsonRequest('http://local/api/accounting/cheques', 'POST', {
          chequeNo: 'USD-1',
          direction: 'incoming',
          partyName: 'P',
          currency: 'USD',
          amountMinor: 10000,
          amountUsdCents: 9999,
          dueDate: today,
        }),
      ),
    );
    expect(mismatch.status).toBe(422);
    expect((await errorOf(mismatch)).code).toBe('VALIDATION_ERROR');

    // Non-USD active currency allows a different USD equivalent.
    const syp = await createCheque(db, {
      chequeNo: 'SYP-1',
      currency: 'SYP',
      amountMinor: 500000,
      amountUsdCents: 10000,
    });
    expect(syp.response.status).toBe(201);
    expect(syp.dto.currency).toBe('SYP');
    expect(syp.dto.amountMinor).toBe(500000);
    expect(syp.dto.amountUsdCents).toBe(10000);

    // Turkish Lira is retired for new writes (legacy rows remain readable).
    const tl = await createCheque(db, {
      chequeNo: 'TL-1',
      currency: 'TL',
      amountMinor: 500000,
      amountUsdCents: 10000,
    });
    expect(tl.response.status).toBe(422);
    expect((await errorOf(tl.response)).code).toBe('UNSUPPORTED_CURRENCY');

    const invalidCases: Array<Record<string, unknown>> = [
      { dueDate: '2025-02-30' },
      { dueDate: '2025-13-01' },
      { dueDate: '25-01-01' },
      { issueDate: '2025-04-31' },
      { chequeNo: '   ' },
      { partyName: '' },
      { direction: 'sideways' },
      { partyType: 'vendor' },
      { currency: 'EUR' },
      { amountMinor: 0 },
      { amountMinor: -5 },
      { amountMinor: 10.5 },
      { amountUsdCents: 0 },
      { amountUsdCents: 12.5 },
      { amountUsdCents: Number.MAX_SAFE_INTEGER + 1 },
      { chequeNo: 'X'.repeat(81) },
      { partyName: 'Y'.repeat(161) },
      { bankName: 'B'.repeat(121) },
      { reference: 'R'.repeat(121) },
      { notes: 'N'.repeat(501) },
    ];
    for (const override of invalidCases) {
      const { response } = await createCheque(db, { chequeNo: 'BAD-CASE', ...override });
      expect(response.status, JSON.stringify(override)).toBe(422);
      expect((await errorOf(response)).code).toBe('VALIDATION_ERROR');
    }

    const malformed = await chequesApi.onRequestPost(
      ctx(db, new Request('http://local/api/accounting/cheques', { method: 'POST', body: '{nope' })),
    );
    expect(malformed.status).toBe(400);
    expect((await errorOf(malformed)).code).toBe('VALIDATION_ERROR');

    const arrayBody = await chequesApi.onRequestPost(
      ctx(db, jsonRequest('http://local/api/accounting/cheques', 'POST', [1, 2])),
    );
    expect(arrayBody.status).toBe(400);
  });

  it('lists with filters, overdue flag, search and due-date ordering', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    await createCheque(db, {
      chequeNo: 'CHQ-A',
      partyName: 'Alpha',
      dueDate: addDays(today, 5),
      amountMinor: 1000,
      amountUsdCents: 1000,
    });
    const b = await createCheque(db, {
      chequeNo: 'CHQ-B',
      direction: 'incoming',
      partyType: 'supplier',
      partyName: 'Beta',
      dueDate: addDays(today, -3),
      amountMinor: 2000,
      amountUsdCents: 2000,
    });
    await setStatus(db, b.dto.id, { status: 'deposited' });
    await createCheque(db, {
      chequeNo: 'CHQ-C',
      direction: 'outgoing',
      partyType: 'customer',
      partyName: 'Gamma',
      dueDate: addDays(today, -1),
      amountMinor: 3000,
      amountUsdCents: 3000,
    });
    const d = await createCheque(db, {
      chequeNo: 'CHQ-D',
      direction: 'outgoing',
      partyType: 'supplier',
      partyName: 'Delta',
      dueDate: addDays(today, -2),
      amountMinor: 4000,
      amountUsdCents: 4000,
    });
    await setStatus(db, d.dto.id, { status: 'cancelled' });
    await createCheque(db, {
      chequeNo: 'CHQ-E',
      partyType: 'customer',
      partyName: 'Epsilon',
      bankName: 'Special Bank',
      dueDate: addDays(today, -10),
      notes: 'rent cheque',
      reference: 'LEASE-99',
      amountMinor: 5000,
      amountUsdCents: 5000,
    });

    const list = async (query = ''): Promise<{ status: number; items: ChequeDto[] }> => {
      const response = await chequesApi.onRequestGet(ctx(db, getRequest(`/api/accounting/cheques${query}`)));
      const items = (await response.json()) as ChequeDto[];
      return { status: response.status, items };
    };

    const all = await list();
    expect(all.status).toBe(200);
    expect(all.items.map((item) => item.chequeNo)).toEqual([
      'CHQ-E',
      'CHQ-B',
      'CHQ-D',
      'CHQ-C',
      'CHQ-A',
    ]);
    const overdueByNo = Object.fromEntries(all.items.map((item) => [item.chequeNo, item.isOverdue]));
    expect(overdueByNo).toEqual({
      'CHQ-E': true,
      'CHQ-B': true,
      'CHQ-D': false,
      'CHQ-C': true,
      'CHQ-A': false,
    });

    expect((await list('?direction=outgoing')).items.map((i) => i.chequeNo)).toEqual(['CHQ-D', 'CHQ-C']);
    expect((await list('?status=pending')).items.map((i) => i.chequeNo)).toEqual([
      'CHQ-E',
      'CHQ-C',
      'CHQ-A',
    ]);
    expect((await list('?partyType=customer')).items.map((i) => i.chequeNo)).toEqual([
      'CHQ-E',
      'CHQ-C',
      'CHQ-A',
    ]);
    expect((await list('?overdue=1')).items.map((i) => i.chequeNo)).toEqual([
      'CHQ-E',
      'CHQ-B',
      'CHQ-C',
    ]);
    expect((await list(`?from=${addDays(today, -2)}&to=${addDays(today, 1)}`)).items.map((i) => i.chequeNo)).toEqual([
      'CHQ-D',
      'CHQ-C',
    ]);
    expect((await list('?from=2020-01-01&to=2020-01-31')).items).toEqual([]);

    // q matches cheque_no, party_name, bank_name, reference, notes.
    expect((await list('?q=CHQ-C')).items.map((i) => i.chequeNo)).toEqual(['CHQ-C']);
    expect((await list('?q=Gamma')).items.map((i) => i.chequeNo)).toEqual(['CHQ-C']);
    expect((await list('?q=Special')).items.map((i) => i.chequeNo)).toEqual(['CHQ-E']);
    expect((await list('?q=LEASE-99')).items.map((i) => i.chequeNo)).toEqual(['CHQ-E']);
    expect((await list('?q=rent')).items.map((i) => i.chequeNo)).toEqual(['CHQ-E']);
    expect((await list('?q=%25')).items).toEqual([]);

    // Same due date → higher id first.
    const tied1 = await createCheque(db, {
      chequeNo: 'TIED-1',
      partyName: 'Tied Party',
      dueDate: addDays(today, 20),
      amountMinor: 1100,
      amountUsdCents: 1100,
    });
    const tied2 = await createCheque(db, {
      chequeNo: 'TIED-2',
      partyName: 'Tied Party',
      dueDate: addDays(today, 20),
      amountMinor: 1200,
      amountUsdCents: 1200,
    });
    expect(tied2.dto.id).toBeGreaterThan(tied1.dto.id);
    expect((await list('?q=Tied')).items.map((i) => i.chequeNo)).toEqual(['TIED-2', 'TIED-1']);

    // Filter validation.
    expect((await list('?direction=up')).status).toBe(422);
    expect((await list('?status=unknown')).status).toBe(422);
    expect((await list('?partyType=vendor')).status).toBe(422);
    expect((await list('?from=2025-02-30')).status).toBe(422);
    expect((await list('?from=2025-02-02&to=2025-02-01')).status).toBe(422);
  });

  it('patches pending/deposited cheques, validates merged values and blocks status changes', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const { dto } = await createCheque(db, { chequeNo: 'EDIT-1' });

    const patch = (id: number, body: unknown) =>
      chequesApi.onRequestPatch(
        ctx(db, jsonRequest(`http://local/api/accounting/cheques/${id}`, 'PATCH', body), { id: String(id) }),
      );

    const updatedRes = await patch(dto.id, {
      bankName: '  New Bank ',
      notes: null,
      amountMinor: 200000,
      amountUsdCents: 200000,
      dueDate: addDays(today, 15),
      reference: '',
    });
    expect(updatedRes.status).toBe(200);
    const updated = await readJson<ChequeDto>(updatedRes);
    expect(updated.bankName).toBe('New Bank');
    expect(updated.notes).toBeNull();
    expect(updated.reference).toBeNull();
    expect(updated.amountMinor).toBe(200000);
    expect(updated.amountUsdCents).toBe(200000);
    expect(updated.dueDate).toBe(addDays(today, 15));
    expect(updated.chequeNo).toBe('EDIT-1');
    expect(updated.status).toBe('pending');

    const audits = await auditActions(db);
    expect(audits.some((row) => row.action === 'cheque.update' && row.entity_id === String(dto.id))).toBe(true);

    // Merged USD rule: switch SYP cheque to USD without fixing USD amount → 422.
    const syp = await createCheque(db, {
      chequeNo: 'SYP-EDIT',
      currency: 'SYP',
      amountMinor: 500000,
      amountUsdCents: 10000,
    });
    const badCurrency = await patch(syp.dto.id, { currency: 'USD' });
    expect(badCurrency.status).toBe(422);
    expect((await errorOf(badCurrency)).code).toBe('VALIDATION_ERROR');
    const fixedCurrency = await patch(syp.dto.id, { currency: 'USD', amountUsdCents: 500000 });
    expect(fixedCurrency.status).toBe(200);
    expect((await readJson<ChequeDto>(fixedCurrency)).currency).toBe('USD');

    // Switching any cheque to retired Turkish Lira is rejected.
    const tlPatch = await patch(dto.id, { currency: 'TL', amountUsdCents: 1000 });
    expect(tlPatch.status).toBe(422);
    expect((await errorOf(tlPatch)).code).toBe('UNSUPPORTED_CURRENCY');

    const badSalvageLike = await patch(dto.id, { dueDate: '2026-02-30' });
    expect(badSalvageLike.status).toBe(422);
    const negative = await patch(dto.id, { amountMinor: -1 });
    expect(negative.status).toBe(422);

    const statusAttempt = await patch(dto.id, { status: 'cleared' });
    expect(statusAttempt.status).toBe(422);
    expect((await errorOf(statusAttempt)).code).toBe('VALIDATION_ERROR');

    const emptyPatch = await patch(dto.id, {});
    expect(emptyPatch.status).toBe(200);

    const missing = await patch(999999, { notes: 'x' });
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe('CHEQUE_NOT_FOUND');

    // Deposited is still editable; cleared and cancelled are locked.
    await setStatus(db, dto.id, { status: 'deposited' });
    const depositedEdit = await patch(dto.id, { partyName: 'Renamed Customer' });
    expect(depositedEdit.status).toBe(200);
    expect((await readJson<ChequeDto>(depositedEdit)).partyName).toBe('Renamed Customer');

    await setStatus(db, dto.id, { status: 'cleared' });
    const lockedCleared = await patch(dto.id, { notes: 'nope' });
    expect(lockedCleared.status).toBe(409);
    expect((await errorOf(lockedCleared)).code).toBe('CHEQUE_LOCKED');

    const cancelled = await createCheque(db, { chequeNo: 'EDIT-CANCEL' });
    await setStatus(db, cancelled.dto.id, { status: 'cancelled' });
    const lockedCancelled = await patch(cancelled.dto.id, { notes: 'nope' });
    expect(lockedCancelled.status).toBe(409);
    expect((await errorOf(lockedCancelled)).code).toBe('CHEQUE_LOCKED');

    const bounced = await createCheque(db, { chequeNo: 'EDIT-BOUNCE' });
    await setStatus(db, bounced.dto.id, { status: 'bounced' });
    const lockedBounced = await patch(bounced.dto.id, { notes: 'nope' });
    expect(lockedBounced.status).toBe(409);
    expect((await errorOf(lockedBounced)).code).toBe('CHEQUE_LOCKED');
  });

  it('clears an incoming cheque: Dr bank / Cr AR with party and idempotent same-status', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const clearDate = addDays(today, -1);
    const { dto } = await createCheque(db, {
      chequeNo: 'IN-100',
      direction: 'incoming',
      partyType: 'customer',
      partyName: 'Acme Customer',
      amountMinor: 123456,
      amountUsdCents: 123456,
    });

    const deposited = await setStatus(db, dto.id, { status: 'deposited' });
    expect(deposited.response.status).toBe(200);
    expect(deposited.dto.status).toBe('deposited');
    expect(deposited.dto.clearedAt).toBeNull();
    expect(await entriesForSource(db, 'cheque_cleared', dto.id)).toHaveLength(0);

    const cleared = await setStatus(db, dto.id, {
      status: 'cleared',
      date: clearDate,
      note: 'deposited at bank',
    });
    expect(cleared.response.status).toBe(200);
    expect(cleared.dto.status).toBe('cleared');
    expect(cleared.dto.clearedAt).toBe(clearDate);

    const entries = await entriesForSource(db, 'cheque_cleared', dto.id);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry.entry_date).toBe(clearDate);
    expect(entry.description).toBe('تحصيل شيك وارد رقم IN-100 — Acme Customer');
    expect(entry.source_type).toBe('cheque_cleared');
    expect(entry.source_id).toBe(dto.id);
    expect(entry.source_ref).toBe('IN-100');
    expect(entry.created_by).toBe('tester');
    expect(entry.note).toBe('deposited at bank');
    expect(entry.reverses_entry_id).toBeNull();
    expect(entry.voided_by_entry_id).toBeNull();

    const bankId = await accountId(db, 'bank');
    const arId = await accountId(db, 'ar');
    const lines = await linesForEntry(db, entry.id);
    expect(lines).toHaveLength(2);
    const bankLine = lines.find((line) => line.account_id === bankId);
    const arLine = lines.find((line) => line.account_id === arId);
    expect(bankLine).toBeDefined();
    expect(arLine).toBeDefined();
    expect(bankLine?.debit_usd_cents).toBe(123456);
    expect(bankLine?.credit_usd_cents).toBe(0);
    expect(bankLine?.party_type).toBeNull();
    expect(bankLine?.party_name).toBeNull();
    expect(arLine?.debit_usd_cents).toBe(0);
    expect(arLine?.credit_usd_cents).toBe(123456);
    expect(arLine?.party_type).toBe('customer');
    expect(arLine?.party_name).toBe('Acme Customer');
    expect(arLine?.party_id).toBeNull();
    const totalDebit = lines.reduce((sum, line) => sum + line.debit_usd_cents, 0);
    const totalCredit = lines.reduce((sum, line) => sum + line.credit_usd_cents, 0);
    expect(totalDebit).toBe(123456);
    expect(totalDebit).toBe(totalCredit);

    // Same status is idempotent: 200 DTO, no new journal entry, no new audit.
    const auditsBefore = (await auditActions(db)).length;
    const again = await setStatus(db, dto.id, { status: 'cleared', date: addDays(today, -2) });
    expect(again.response.status).toBe(200);
    expect(again.dto.status).toBe('cleared');
    expect(again.dto.clearedAt).toBe(clearDate);
    expect(await entriesForSource(db, 'cheque_cleared', dto.id)).toHaveLength(1);
    const auditsAfter = await auditActions(db);
    expect(auditsAfter).toHaveLength(auditsBefore);
    expect(auditsAfter[auditsAfter.length - 1].action).toBe('cheque.status');

    // Immutability after clearing.
    const lockedPatch = await chequesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://local/api/accounting/cheques/${dto.id}`, 'PATCH', { notes: 'x' }),
        { id: String(dto.id) },
      ),
    );
    expect(lockedPatch.status).toBe(409);
    expect((await errorOf(lockedPatch)).code).toBe('CHEQUE_LOCKED');

    const blockedDelete = await chequesApi.onRequestDelete(
      ctx(db, new Request(`http://local/api/accounting/cheques/${dto.id}`, { method: 'DELETE' }), {
        id: String(dto.id),
      }),
    );
    expect(blockedDelete.status).toBe(409);
    expect((await errorOf(blockedDelete)).code).toBe('CHEQUE_CLEARED');

    // Audit rows include metadata.
    const auditRows = await auditActions(db);
    const statusRows = auditRows.filter((row) => row.action === 'cheque.status');
    expect(statusRows.length).toBeGreaterThanOrEqual(2);
    const clearedAudit = statusRows.find((row) => {
      const metadata = JSON.parse(row.metadata_json ?? '{}') as Record<string, unknown>;
      return metadata.to === 'cleared';
    });
    expect(clearedAudit).toBeDefined();
    const metadata = JSON.parse(clearedAudit?.metadata_json ?? '{}') as Record<string, unknown>;
    expect(metadata.from).toBe('deposited');
    expect(metadata.to).toBe('cleared');
    expect(metadata.date).toBe(clearDate);
    expect(metadata.note).toBe('deposited at bank');
    expect(metadata.journalEntryId).toBe(entry.id);
  });

  it('clears an outgoing cheque: Dr AP (party) / Cr bank', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const { dto } = await createCheque(db, {
      chequeNo: 'OUT-200',
      direction: 'outgoing',
      partyType: 'supplier',
      partyName: 'Supplier Co',
      amountMinor: 75000,
      amountUsdCents: 75000,
    });

    const cleared = await setStatus(db, dto.id, { status: 'cleared', date: today });
    expect(cleared.response.status).toBe(200);
    expect(cleared.dto.clearedAt).toBe(today);

    const entries = await entriesForSource(db, 'cheque_cleared', dto.id);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry.entry_date).toBe(today);
    expect(entry.description).toBe('صرف شيك صادر رقم OUT-200 — Supplier Co');
    expect(entry.source_ref).toBe('OUT-200');
    expect(entry.created_by).toBe('tester');

    const apId = await accountId(db, 'ap');
    const bankId = await accountId(db, 'bank');
    const lines = await linesForEntry(db, entry.id);
    expect(lines).toHaveLength(2);
    const apLine = lines.find((line) => line.account_id === apId);
    const bankLine = lines.find((line) => line.account_id === bankId);
    expect(apLine?.debit_usd_cents).toBe(75000);
    expect(apLine?.credit_usd_cents).toBe(0);
    expect(apLine?.party_type).toBe('supplier');
    expect(apLine?.party_name).toBe('Supplier Co');
    expect(bankLine?.debit_usd_cents).toBe(0);
    expect(bankLine?.credit_usd_cents).toBe(75000);
    expect(bankLine?.party_type).toBeNull();
    expect(lines.reduce((sum, line) => sum + line.debit_usd_cents, 0)).toBe(
      lines.reduce((sum, line) => sum + line.credit_usd_cents, 0),
    );
  });

  it('maps an outgoing cheque with partyType other to AP without forcing supplier', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const { dto } = await createCheque(db, {
      chequeNo: 'OUT-OTHER',
      direction: 'outgoing',
      partyType: 'other',
      partyName: 'Misc Payee',
      amountMinor: 4200,
      amountUsdCents: 4200,
    });
    await setStatus(db, dto.id, { status: 'cleared', date: today });
    const [entry] = await entriesForSource(db, 'cheque_cleared', dto.id);
    const apId = await accountId(db, 'ap');
    const lines = await linesForEntry(db, entry.id);
    const apLine = lines.find((line) => line.account_id === apId);
    expect(apLine?.party_type).toBe('other');
    expect(apLine?.party_name).toBe('Misc Payee');
  });

  it('reverses the GL entry when a cleared cheque bounces and allows re-clearing', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const clearDate = addDays(today, -4);
    const bounceDate = addDays(today, -1);
    const { dto } = await createCheque(db, {
      chequeNo: 'BNC-1',
      direction: 'incoming',
      partyType: 'customer',
      partyName: 'Bounce Customer',
      amountMinor: 88000,
      amountUsdCents: 88000,
    });

    await setStatus(db, dto.id, { status: 'cleared', date: clearDate, note: 'first deposit' });
    const [first] = await entriesForSource(db, 'cheque_cleared', dto.id);
    expect(first).toBeDefined();

    const bounced = await setStatus(db, dto.id, { status: 'bounced', date: bounceDate, note: 'NSF' });
    expect(bounced.response.status).toBe(200);
    expect(bounced.dto.status).toBe('bounced');
    expect(bounced.dto.clearedAt).toBeNull();

    const allEntries = await entriesForSource(db, 'cheque_cleared', dto.id);
    // Original normal entry + reversal remain; original is voided.
    let original = await getEntry(db, first.id);
    expect(original.voided_by_entry_id).not.toBeNull();
    const reversal = await getEntry(db, original.voided_by_entry_id as number);
    expect(reversal.reverses_entry_id).toBe(first.id);
    expect(reversal.source_type).toBe('reversal');
    expect(reversal.entry_date).toBe(bounceDate);
    expect(reversal.description).toContain(first.entry_no);
    expect(reversal.description).toContain('ارتداد الشيك BNC-1');
    expect(reversal.description).toContain('NSF');
    expect(reversal.created_by).toBe('tester');

    const bankId = await accountId(db, 'bank');
    const arId = await accountId(db, 'ar');
    const originalLines = await linesForEntry(db, first.id);
    const reversalLines = await linesForEntry(db, reversal.id);
    expect(reversalLines).toHaveLength(originalLines.length);
    for (const line of originalLines) {
      const opposite = reversalLines.find((r) => r.account_id === line.account_id);
      expect(opposite).toBeDefined();
      expect(opposite?.debit_usd_cents).toBe(line.credit_usd_cents);
      expect(opposite?.credit_usd_cents).toBe(line.debit_usd_cents);
    }
    const reversalBank = reversalLines.find((line) => line.account_id === bankId);
    const reversalAr = reversalLines.find((line) => line.account_id === arId);
    expect(reversalBank?.credit_usd_cents).toBe(88000);
    expect(reversalAr?.debit_usd_cents).toBe(88000);
    expect(reversalAr?.party_type).toBe('customer');
    expect(reversalAr?.party_name).toBe('Bounce Customer');

    // No active cheque_cleared entry after bounce.
    expect(await activeEntriesForSource(db, 'cheque_cleared', dto.id)).toHaveLength(0);
    expect(allEntries).toHaveLength(1);

    // Re-deposit and re-clear → a fresh active normal entry (old voided entry stays).
    const pending = await setStatus(db, dto.id, { status: 'pending' });
    expect(pending.dto.status).toBe('pending');
    const redeposit = await setStatus(db, dto.id, { status: 'deposited' });
    expect(redeposit.dto.status).toBe('deposited');
    const recleared = await setStatus(db, dto.id, { status: 'cleared', date: today });
    expect(recleared.response.status).toBe(200);
    expect(recleared.dto.status).toBe('cleared');
    expect(recleared.dto.clearedAt).toBe(today);

    const afterAll = await entriesForSource(db, 'cheque_cleared', dto.id);
    expect(afterAll).toHaveLength(2);
    expect(afterAll.some((entry) => entry.voided_by_entry_id === reversal.id)).toBe(true);
    const active = await activeEntriesForSource(db, 'cheque_cleared', dto.id);
    expect(active).toHaveLength(1);
    expect(active[0].id).not.toBe(first.id);
    expect(active[0].entry_date).toBe(today);
    const activeLines = await linesForEntry(db, active[0].id);
    expect(activeLines.find((l) => l.account_id === bankId)?.debit_usd_cents).toBe(88000);
    expect(activeLines.find((l) => l.account_id === arId)?.credit_usd_cents).toBe(88000);

    // Original stays voided by the reversal.
    original = await getEntry(db, first.id);
    expect(original.voided_by_entry_id).toBe(reversal.id);
  });

  it('bounce without note uses the default Arabic reason', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);
    const { dto } = await createCheque(db, { chequeNo: 'BNC-2' });
    await setStatus(db, dto.id, { status: 'cleared', date: today });
    const [first] = await entriesForSource(db, 'cheque_cleared', dto.id);
    const bounced = await setStatus(db, dto.id, { status: 'bounced' });
    expect(bounced.response.status).toBe(200);
    const original = await getEntry(db, first.id);
    const reversal = await getEntry(db, original.voided_by_entry_id as number);
    expect(reversal.description).toContain('ارتداد الشيك BNC-2');
    expect(reversal.entry_date).toBe(today);
    expect(bounced.dto.clearedAt).toBeNull();
  });

  it('enforces the exact status transition table and date rules', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);

    const transitionError = async (current: string[], target: string) => {
      const { dto } = await createCheque(db, { chequeNo: `TR-${Math.random().toString(36).slice(2, 8)}` });
      for (const status of current) {
        const res = await setStatus(db, dto.id, { status });
        expect(res.response.status).toBe(200);
      }
      const res = await setStatus(db, dto.id, { status: target });
      return res;
    };

    // Same status idempotent.
    const { dto: same } = await createCheque(db, { chequeNo: 'SAME-1' });
    const sameRes = await setStatus(db, same.id, { status: 'pending' });
    expect(sameRes.response.status).toBe(200);
    expect(sameRes.dto.status).toBe('pending');
    expect(await entriesForSource(db, 'cheque_cleared', same.id)).toHaveLength(0);

    // Valid paths.
    const validPaths: Array<[string[], string]> = [
      [['pending'], 'deposited'],
      [['pending'], 'cleared'],
      [['pending'], 'bounced'],
      [['pending'], 'cancelled'],
      [['pending', 'deposited'], 'cleared'],
      [['pending', 'deposited'], 'bounced'],
      [['pending', 'deposited'], 'cancelled'],
      [['pending', 'deposited'], 'pending'],
      [['pending', 'cleared'], 'bounced'],
      [['pending', 'bounced'], 'pending'],
      [['pending', 'bounced'], 'deposited'],
      [['pending', 'bounced'], 'cancelled'],
    ];
    for (const [pathStates, target] of validPaths) {
      const res = await transitionError(pathStates, target);
      expect(res.response.status, `${pathStates.join('→')} → ${target}`).toBe(200);
      expect(res.dto.status).toBe(target);
    }

    // Invalid paths.
    const invalidPaths: Array<[string[], string, string]> = [
      [['pending', 'cleared'], 'pending', 'cleared'],
      [['pending', 'cleared'], 'deposited', 'cleared'],
      [['pending', 'cleared'], 'cancelled', 'cleared'],
      [['pending', 'cancelled'], 'pending', 'cancelled'],
      [['pending', 'cancelled'], 'deposited', 'cancelled'],
      [['pending', 'cancelled'], 'cleared', 'cancelled'],
      [['pending', 'cancelled'], 'bounced', 'cancelled'],
      [['pending', 'bounced'], 'cleared', 'bounced'],
    ];
    for (const [pathStates, target, expectedFrom] of invalidPaths) {
      const res = await transitionError(pathStates, target);
      expect(res.response.status, `${pathStates.join('→')} → ${target}`).toBe(422);
      const err = await errorOf(res.response);
      expect(err.code).toBe('INVALID_CHEQUE_STATUS');
      expect(err.details).toEqual({ from: expectedFrom, to: target });
    }

    // Cancelled is terminal but same-status is idempotent.
    const { dto: terminal } = await createCheque(db, { chequeNo: 'TERM-1' });
    await setStatus(db, terminal.id, { status: 'cancelled' });
    const sameCancelled = await setStatus(db, terminal.id, { status: 'cancelled' });
    expect(sameCancelled.response.status).toBe(200);
    const blocked = await setStatus(db, terminal.id, { status: 'deposited' });
    expect(blocked.response.status).toBe(422);
    expect((await errorOf(blocked.response)).code).toBe('INVALID_CHEQUE_STATUS');

    // Date rules on status transitions.
    const future = await setStatus(db, same.id, { status: 'cleared', date: addDays(today, 1) });
    expect(future.response.status).toBe(422);
    expect((await errorOf(future.response)).code).toBe('INVALID_DATE');
    const unchanged = await db.prepare('SELECT status FROM cheques WHERE id = ?').bind(same.id).first<{ status: string }>();
    expect(unchanged?.status).toBe('pending');
    expect(await entriesForSource(db, 'cheque_cleared', same.id)).toHaveLength(0);

    const badDate = await setStatus(db, same.id, { status: 'cleared', date: '2025-02-30' });
    expect(badDate.response.status).toBe(422);
    expect((await errorOf(badDate.response)).code).toBe('INVALID_DATE');

    const badStatus = await setStatus(db, same.id, { status: 'lost' });
    expect(badStatus.response.status).toBe(422);
    expect((await errorOf(badStatus.response)).code).toBe('VALIDATION_ERROR');

    const unknownId = await setStatus(db, 999999, { status: 'deposited' });
    expect(unknownId.response.status).toBe(404);
    expect((await errorOf(unknownId.response)).code).toBe('CHEQUE_NOT_FOUND');

    // Cancelled/deposited clear without an explicit date uses today.
    const { dto: dated } = await createCheque(db, { chequeNo: 'TODAY-CLEAR' });
    const clearedToday = await setStatus(db, dated.id, { status: 'cleared' });
    expect(clearedToday.dto.clearedAt).toBe(today);
    const [entry] = await entriesForSource(db, 'cheque_cleared', dated.id);
    expect(entry.entry_date).toBe(today);
  });

  it('deletes non-cleared cheques (including bounced) and audits, with 404 for unknown ids', async () => {
    const db = await freshDb();
    const today = await todayStoreDate(db);

    const pending = await createCheque(db, { chequeNo: 'DEL-1' });
    const delPending = await chequesApi.onRequestDelete(
      ctx(db, new Request(`http://local/api/accounting/cheques/${pending.dto.id}`, { method: 'DELETE' }), {
        id: String(pending.dto.id),
      }),
    );
    expect(delPending.status).toBe(200);
    expect(await readJson(delPending)).toEqual({ deleted: pending.dto.id });
    const gone = await db.prepare('SELECT id FROM cheques WHERE id = ?').bind(pending.dto.id).first();
    expect(gone).toBeNull();

    const audits = await auditActions(db);
    const delAudit = audits.find((row) => row.action === 'cheque.delete' && row.entity_id === String(pending.dto.id));
    expect(delAudit).toBeDefined();
    expect(delAudit?.entity_type).toBe('cheque');

    // Bounced cheque: old entry already reversed, delete is allowed.
    const bounced = await createCheque(db, { chequeNo: 'DEL-2' });
    await setStatus(db, bounced.dto.id, { status: 'cleared', date: today });
    await setStatus(db, bounced.dto.id, { status: 'bounced', date: today });
    const delBounced = await chequesApi.onRequestDelete(
      ctx(db, new Request(`http://local/api/accounting/cheques/${bounced.dto.id}`, { method: 'DELETE' }), {
        id: String(bounced.dto.id),
      }),
    );
    expect(delBounced.status).toBe(200);
    expect(await activeEntriesForSource(db, 'cheque_cleared', bounced.dto.id)).toHaveLength(0);

    const missing = await chequesApi.onRequestDelete(
      ctx(db, new Request('http://local/api/accounting/cheques/999999', { method: 'DELETE' }), {
        id: '999999',
      }),
    );
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe('CHEQUE_NOT_FOUND');
  });

  it('falls back to pathname ids when params are absent', async () => {
    const db = await freshDb();
    const { dto } = await createCheque(db, { chequeNo: 'PATH-1' });
    const statusRes = await chequesApi.onRequestStatus(
      ctx(db, jsonRequest(`http://local/api/accounting/cheques/${dto.id}/status`, 'POST', { status: 'deposited' })),
    );
    expect(statusRes.status).toBe(200);
    expect((await readJson<ChequeDto>(statusRes)).status).toBe('deposited');

    // onRequestPost fallback for /status path.
    const fallbackStatus = await chequesApi.onRequestPost(
      ctx(db, jsonRequest(`http://local/api/accounting/cheques/${dto.id}/status`, 'POST', { status: 'pending' })),
    );
    expect(fallbackStatus.status).toBe(200);
    expect((await readJson<ChequeDto>(fallbackStatus)).status).toBe('pending');

    const patchRes = await chequesApi.onRequestPatch(
      ctx(db, jsonRequest(`http://local/api/accounting/cheques/${dto.id}`, 'PATCH', { notes: 'via path' })),
    );
    expect(patchRes.status).toBe(200);
    expect((await readJson<ChequeDto>(patchRes)).notes).toBe('via path');
  });
});

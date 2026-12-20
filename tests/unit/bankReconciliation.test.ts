// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as bankApi from '../../server/api/bankReconciliation';
import { createJournalEntry, reverseEntry } from '../../server/accounting/posting';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import {
  createMigratedDb,
  jsonRequest,
  type TestDatabase,
} from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

const MANAGER = {
  email: 'manager1',
  username: 'manager1',
  source: 'password' as const,
  role: 'manager',
  permissions: ['accounting_view', 'accounting_manage'],
  userId: 2,
};

const BASE = 'http://localhost/api/accounting/bank-reconciliations';

function ctx(db: DatabaseHandle, request: Request, params?: Record<string, string>) {
  return { request, env: { DB: db }, params: params ?? {}, data: { actor: MANAGER } };
}

async function readJson<T = any>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function getReq(url: string): Request {
  return new Request(url, { method: 'GET' });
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

async function accountId(db: DatabaseHandle, systemKey: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM accounts WHERE system_key = ?')
    .bind(systemKey)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing system account ${systemKey}`);
  return Number(row.id);
}

async function addEntry(
  db: DatabaseHandle,
  input: {
    entryDate: string;
    description: string;
    lines: Array<{
      accountId: number;
      debitUsdCents?: number;
      creditUsdCents?: number;
      memo?: string | null;
    }>;
  },
): Promise<number> {
  const created = await createJournalEntry(db, {
    entryDate: input.entryDate,
    description: input.description,
    createdBy: 'tester',
    lines: input.lines,
  });
  return created.id;
}

async function lineIdForEntry(
  db: DatabaseHandle,
  entryId: number,
  accId: number,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT id FROM journal_lines
        WHERE entry_id = ? AND account_id = ?
        ORDER BY id ASC LIMIT 1`,
    )
    .bind(entryId, accId)
    .first<{ id: number }>();
  if (!row) throw new Error(`missing line for entry ${entryId} / account ${accId}`);
  return Number(row.id);
}

interface LineDto {
  journalLineId: number;
  entryId: number;
  entryNo: string;
  entryDate: string;
  description: string;
  memo: string | null;
  partyName: string | null;
  sourceType: string | null;
  sourceRef: string | null;
  debitUsdCents: number;
  creditUsdCents: number;
  runningBalanceUsdCents: number;
  cleared: boolean;
  reconciliationId: number | null;
}

interface ReconciliationDto {
  id: number;
  accountId: number;
  accountCode: string;
  accountNameAr: string;
  accountNameEn: string;
  statementDate: string;
  statementBalanceUsdCents: number;
  bookBalanceUsdCents: number;
  clearedBalanceUsdCents: number;
  differenceUsdCents: number;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  clearedLineIds: number[];
}

interface DraftDto {
  account: { id: number; code: string; nameAr: string; nameEn: string; systemKey: string | null };
  asOf: string;
  bookBalanceUsdCents: number;
  clearedBalanceUsdCents: number;
  statementBalanceUsdCents: number | null;
  differenceUsdCents: number | null;
  lines: LineDto[];
  lastReconciliation: ReconciliationDto | null;
  history: ReconciliationDto[];
}

async function getDraft(
  db: DatabaseHandle,
  query: string,
): Promise<{ status: number; body: DraftDto; raw: any }> {
  const res = await bankApi.onRequestGet(ctx(db, getReq(`${BASE}?${query}`)));
  const raw = await readJson(res);
  return { status: res.status, body: raw as DraftDto, raw };
}

describe('bank reconciliation API', () => {
  it('returns running balances and uncleared flags for active lines up to asOf', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const todayDate = await today(db);
    const d10 = shiftDate(todayDate, -10);
    const d5 = shiftDate(todayDate, -5);
    const d2 = shiftDate(todayDate, -2);

    const bank = await accountId(db, 'bank');
    const capital = await accountId(db, 'capital');
    const rent = await accountId(db, 'exp_rent');

    const entryA = await addEntry(db, {
      entryDate: d10,
      description: 'إيداع افتتاحي',
      lines: [
        { accountId: bank, debitUsdCents: 50000, memo: 'إيداع بنكي' },
        { accountId: capital, creditUsdCents: 50000 },
      ],
    });
    const entryB = await addEntry(db, {
      entryDate: d5,
      description: 'دفع إيجار',
      lines: [
        { accountId: rent, debitUsdCents: 20000 },
        { accountId: bank, creditUsdCents: 20000 },
      ],
    });
    // Reversed entry must be excluded from the reconciliation lines.
    const entryC = await addEntry(db, {
      entryDate: d2,
      description: 'قيد سيُعكس',
      lines: [
        { accountId: bank, debitUsdCents: 3000 },
        { accountId: capital, creditUsdCents: 3000 },
      ],
    });
    const reversalId = await reverseEntry(db, entryC, { date: todayDate, createdBy: 'tester' });
    expect(reversalId).not.toBeNull();

    const draftRes = await getDraft(db, `accountId=${bank}&asOf=${todayDate}`);
    expect(draftRes.status).toBe(200);
    const draft = draftRes.body;
    expect(draft.account).toMatchObject({
      id: bank,
      code: '1020',
      nameEn: 'Bank & cards',
      systemKey: 'bank',
    });
    expect(draft.asOf).toBe(todayDate);
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines[0]).toMatchObject({
      entryId: entryA,
      entryDate: d10,
      description: 'إيداع افتتاحي',
      memo: 'إيداع بنكي',
      partyName: null,
      sourceType: null,
      sourceRef: null,
      debitUsdCents: 50000,
      creditUsdCents: 0,
      runningBalanceUsdCents: 50000,
      cleared: false,
      reconciliationId: null,
    });
    expect(draft.lines[0].entryNo).toMatch(/^JE-/);
    expect(draft.lines[1]).toMatchObject({
      entryId: entryB,
      entryDate: d5,
      description: 'دفع إيجار',
      debitUsdCents: 0,
      creditUsdCents: 20000,
      runningBalanceUsdCents: 30000,
      cleared: false,
      reconciliationId: null,
    });
    expect(draft.bookBalanceUsdCents).toBe(30000);
    expect(draft.clearedBalanceUsdCents).toBe(0);
    expect(draft.statementBalanceUsdCents).toBeNull();
    expect(draft.differenceUsdCents).toBeNull();
    expect(draft.lastReconciliation).toBeNull();
    expect(draft.history).toEqual([]);

    // asOf slices the lines: on d10 only the first entry exists.
    const earlier = await getDraft(db, `accountId=${bank}&asOf=${d10}`);
    expect(earlier.status).toBe(200);
    expect(earlier.body.lines).toHaveLength(1);
    expect(earlier.body.bookBalanceUsdCents).toBe(50000);
  });

  it('creates a reconciliation from a cleared subset and reflects the snapshot on GET', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const todayDate = await today(db);
    const d10 = shiftDate(todayDate, -10);
    const d5 = shiftDate(todayDate, -5);

    const bank = await accountId(db, 'bank');
    const capital = await accountId(db, 'capital');
    const rent = await accountId(db, 'exp_rent');

    const entryA = await addEntry(db, {
      entryDate: d10,
      description: 'إيداع',
      lines: [
        { accountId: bank, debitUsdCents: 50000 },
        { accountId: capital, creditUsdCents: 50000 },
      ],
    });
    const entryB = await addEntry(db, {
      entryDate: d5,
      description: 'دفع إيجار',
      lines: [
        { accountId: rent, debitUsdCents: 20000 },
        { accountId: bank, creditUsdCents: 20000 },
      ],
    });
    const lineA = await lineIdForEntry(db, entryA, bank);
    const lineB = await lineIdForEntry(db, entryB, bank);

    const createRes = await bankApi.onRequestPost(
      ctx(
        db,
        jsonRequest(BASE, 'POST', {
          accountId: bank,
          statementDate: todayDate,
          statementBalanceUsdCents: 40000,
          clearedLineIds: [lineA],
          note: 'كشف شهر 12',
          clientRequestId: 'bank-rec-create-1',
        }),
      ),
    );
    expect(createRes.status).toBe(201);
    const created = await readJson<ReconciliationDto>(createRes);
    expect(created).toMatchObject({
      accountId: bank,
      accountCode: '1020',
      statementDate: todayDate,
      statementBalanceUsdCents: 40000,
      bookBalanceUsdCents: 30000,
      clearedBalanceUsdCents: 50000,
      differenceUsdCents: -10000,
      note: 'كشف شهر 12',
      createdBy: 'manager1',
      clearedLineIds: [lineA],
    });
    expect(created.id).toBeGreaterThan(0);
    expect(created.createdAt).toBeTruthy();

    const storedLines = await db
      .prepare(
        'SELECT reconciliation_id, journal_line_id FROM bank_reconciliation_lines ORDER BY journal_line_id',
      )
      .all<{ reconciliation_id: number; journal_line_id: number }>();
    expect(storedLines.results).toEqual([
      { reconciliation_id: created.id, journal_line_id: lineA },
    ]);

    const draftRes = await getDraft(db, `accountId=${bank}&asOf=${todayDate}`);
    expect(draftRes.status).toBe(200);
    const draft = draftRes.body;
    expect(draft.bookBalanceUsdCents).toBe(30000);
    expect(draft.clearedBalanceUsdCents).toBe(50000);
    expect(draft.statementBalanceUsdCents).toBe(40000);
    expect(draft.differenceUsdCents).toBe(-10000);
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines[0]).toMatchObject({
      journalLineId: lineA,
      cleared: true,
      reconciliationId: created.id,
    });
    expect(draft.lines[1]).toMatchObject({
      journalLineId: lineB,
      cleared: false,
      reconciliationId: null,
    });
    expect(draft.lastReconciliation).toEqual(created);
    expect(draft.history).toEqual([created]);

    const detailRes = await bankApi.onRequestGet(ctx(db, getReq(`${BASE}/${created.id}`)));
    expect(detailRes.status).toBe(200);
    expect(await readJson<ReconciliationDto>(detailRes)).toEqual(created);
  });

  it('keeps snapshots independent across superset reconciliations and deletes correctly', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const todayDate = await today(db);
    const d10 = shiftDate(todayDate, -10);
    const d5 = shiftDate(todayDate, -5);

    const bank = await accountId(db, 'bank');
    const capital = await accountId(db, 'capital');
    const rent = await accountId(db, 'exp_rent');

    const entryA = await addEntry(db, {
      entryDate: d10,
      description: 'إيداع',
      lines: [
        { accountId: bank, debitUsdCents: 50000 },
        { accountId: capital, creditUsdCents: 50000 },
      ],
    });
    const entryB = await addEntry(db, {
      entryDate: d5,
      description: 'دفع إيجار',
      lines: [
        { accountId: rent, debitUsdCents: 20000 },
        { accountId: bank, creditUsdCents: 20000 },
      ],
    });
    const lineA = await lineIdForEntry(db, entryA, bank);
    const lineB = await lineIdForEntry(db, entryB, bank);

    async function postRecon(
      statementDate: string,
      statementBalanceUsdCents: number,
      clearedLineIds: number[],
    ): Promise<ReconciliationDto> {
      const res = await bankApi.onRequestPost(
        ctx(
          db,
          jsonRequest(BASE, 'POST', {
            accountId: bank,
            statementDate,
            statementBalanceUsdCents,
            clearedLineIds,
          }),
        ),
      );
      expect(res.status).toBe(201);
      return readJson<ReconciliationDto>(res);
    }

    const recA = await postRecon(d5, 30000, [lineA]);
    expect(recA).toMatchObject({
      bookBalanceUsdCents: 30000,
      clearedBalanceUsdCents: 50000,
      differenceUsdCents: -20000,
      clearedLineIds: [lineA],
    });

    const recB = await postRecon(todayDate, 30000, [lineA, lineB]);
    expect(recB).toMatchObject({
      bookBalanceUsdCents: 30000,
      clearedBalanceUsdCents: 30000,
      differenceUsdCents: 0,
      clearedLineIds: [lineA, lineB],
    });

    // At d5 the latest snapshot is recA: only lineA is cleared.
    const atD5 = await getDraft(db, `accountId=${bank}&asOf=${d5}`);
    expect(atD5.status).toBe(200);
    expect(atD5.body.lastReconciliation?.id).toBe(recA.id);
    expect(atD5.body.lines.map((line) => line.cleared)).toEqual([true, false]);
    expect(atD5.body.clearedBalanceUsdCents).toBe(50000);
    // History lists every reconciliation for the account, newest first.
    expect(atD5.body.history.map((rec) => rec.id)).toEqual([recB.id, recA.id]);

    // At today the latest snapshot is recB (superset): both lines cleared.
    const atToday = await getDraft(db, `accountId=${bank}&asOf=${todayDate}`);
    expect(atToday.status).toBe(200);
    expect(atToday.body.lastReconciliation?.id).toBe(recB.id);
    expect(atToday.body.lines.map((line) => line.cleared)).toEqual([true, true]);
    expect(atToday.body.clearedBalanceUsdCents).toBe(30000);
    expect(atToday.body.history.map((rec) => rec.id)).toEqual([recB.id, recA.id]);

    // Delete latest (recB) → the previous snapshot (recA) becomes active.
    const delLatest = await bankApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/${recB.id}`)),
    );
    expect(delLatest.status).toBe(200);
    expect(await readJson(delLatest)).toEqual({ deleted: recB.id });
    const recBLines = await db
      .prepare('SELECT COUNT(*) AS n FROM bank_reconciliation_lines WHERE reconciliation_id = ?')
      .bind(recB.id)
      .first<{ n: number }>();
    expect(Number(recBLines?.n ?? 0)).toBe(0);

    const afterDeleteLatest = await getDraft(db, `accountId=${bank}&asOf=${todayDate}`);
    expect(afterDeleteLatest.status).toBe(200);
    expect(afterDeleteLatest.body.lastReconciliation?.id).toBe(recA.id);
    expect(afterDeleteLatest.body.lines.map((line) => line.cleared)).toEqual([true, false]);
    expect(afterDeleteLatest.body.clearedBalanceUsdCents).toBe(50000);
    expect(afterDeleteLatest.body.differenceUsdCents).toBe(-20000);
    expect(afterDeleteLatest.body.history.map((rec) => rec.id)).toEqual([recA.id]);

    // Create a newer superset snapshot again, then delete the older middle one:
    // deleting it must not affect the later snapshot.
    const recC = await postRecon(todayDate, 30000, [lineA, lineB]);
    const delOlder = await bankApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/${recA.id}`)),
    );
    expect(delOlder.status).toBe(200);
    const afterDeleteOlder = await getDraft(db, `accountId=${bank}&asOf=${todayDate}`);
    expect(afterDeleteOlder.status).toBe(200);
    expect(afterDeleteOlder.body.lastReconciliation?.id).toBe(recC.id);
    expect(afterDeleteOlder.body.lines.map((line) => line.cleared)).toEqual([true, true]);
    expect(afterDeleteOlder.body.history.map((rec) => rec.id)).toEqual([recC.id]);

    // Delete everything → back to uncleared draft.
    const delLast = await bankApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/${recC.id}`)),
    );
    expect(delLast.status).toBe(200);
    const emptyDraft = await getDraft(db, `accountId=${bank}&asOf=${todayDate}`);
    expect(emptyDraft.status).toBe(200);
    expect(emptyDraft.body.lastReconciliation).toBeNull();
    expect(emptyDraft.body.history).toEqual([]);
    expect(emptyDraft.body.lines.map((line) => line.cleared)).toEqual([false, false]);
    expect(emptyDraft.body.clearedBalanceUsdCents).toBe(0);
    expect(emptyDraft.body.statementBalanceUsdCents).toBeNull();
    expect(emptyDraft.body.differenceUsdCents).toBeNull();
  });

  it('replays an idempotent create when clientRequestId already exists', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const todayDate = await today(db);
    const d10 = shiftDate(todayDate, -10);

    const bank = await accountId(db, 'bank');
    const capital = await accountId(db, 'capital');
    const entry = await addEntry(db, {
      entryDate: d10,
      description: 'إيداع',
      lines: [
        { accountId: bank, debitUsdCents: 50000 },
        { accountId: capital, creditUsdCents: 50000 },
      ],
    });
    const line = await lineIdForEntry(db, entry, bank);
    const body = {
      accountId: bank,
      statementDate: todayDate,
      statementBalanceUsdCents: 50000,
      clearedLineIds: [line],
      note: 'أول مرة',
      clientRequestId: 'bank-rec-replay-1',
    };

    const firstRes = await bankApi.onRequestPost(ctx(db, jsonRequest(BASE, 'POST', body)));
    expect(firstRes.status).toBe(201);
    const first = await readJson<ReconciliationDto>(firstRes);

    const replayRes = await bankApi.onRequestPost(ctx(db, jsonRequest(BASE, 'POST', body)));
    expect(replayRes.status).toBe(200);
    const replay = await readJson<ReconciliationDto>(replayRes);
    expect(replay).toEqual(first);

    const count = await db
      .prepare('SELECT COUNT(*) AS n FROM bank_reconciliations')
      .first<{ n: number }>();
    expect(Number(count?.n ?? 0)).toBe(1);
    const lineCount = await db
      .prepare('SELECT COUNT(*) AS n FROM bank_reconciliation_lines')
      .first<{ n: number }>();
    expect(Number(lineCount?.n ?? 0)).toBe(1);

    const draftRes = await getDraft(db, `accountId=${bank}&asOf=${todayDate}`);
    expect(draftRes.body.history).toHaveLength(1);
    expect(draftRes.body.lastReconciliation?.id).toBe(first.id);
  });

  it('validates account, date, balance and cleared line inputs; allows negative overdraft balances', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;
    const todayDate = await today(db);
    const d10 = shiftDate(todayDate, -10);
    const d2 = shiftDate(todayDate, -2);
    const future = shiftDate(todayDate, 5);

    const bank = await accountId(db, 'bank');
    const capital = await accountId(db, 'capital');
    const ar = await accountId(db, 'ar');

    const entryBank = await addEntry(db, {
      entryDate: d10,
      description: 'إيداع',
      lines: [
        { accountId: bank, debitUsdCents: 50000 },
        { accountId: capital, creditUsdCents: 50000 },
      ],
    });
    const lineBank = await lineIdForEntry(db, entryBank, bank);

    // A bank line dated after the statement date we will submit.
    const entryLate = await addEntry(db, {
      entryDate: d2,
      description: 'حركة متأخرة',
      lines: [
        { accountId: bank, debitUsdCents: 1000 },
        { accountId: capital, creditUsdCents: 1000 },
      ],
    });
    const lineLate = await lineIdForEntry(db, entryLate, bank);

    // A line on another account (AR) must be rejected as cleared.
    const entryOther = await addEntry(db, {
      entryDate: d10,
      description: 'ذمة مدينة',
      lines: [
        { accountId: ar, debitUsdCents: 1000 },
        { accountId: capital, creditUsdCents: 1000 },
      ],
    });
    const lineOther = await lineIdForEntry(db, entryOther, ar);

    // GET validation.
    const missingAccount = await getDraft(db, 'asOf=2026-12-01');
    expect(missingAccount.status).toBe(422);
    expect(missingAccount.raw.error.code).toBe('VALIDATION_ERROR');
    expect(missingAccount.raw.error.details.field).toBe('accountId');

    const badAccount = await getDraft(db, 'accountId=abc');
    expect(badAccount.status).toBe(422);
    expect(badAccount.raw.error.details.field).toBe('accountId');

    const missingRow = await getDraft(db, 'accountId=99999');
    expect(missingRow.status).toBe(404);
    expect(missingRow.raw.error.code).toBe('ACCOUNT_NOT_FOUND');

    const nonCash = await getDraft(db, `accountId=${ar}`);
    expect(nonCash.status).toBe(422);
    expect(nonCash.raw.error.code).toBe('VALIDATION_ERROR');
    expect(nonCash.raw.error.details.field).toBe('accountId');

    const badAsOf = await getDraft(db, `accountId=${bank}&asOf=2026-02-30`);
    expect(badAsOf.status).toBe(422);
    expect(badAsOf.raw.error.details.field).toBe('asOf');

    // POST validation.
    async function post(body: Record<string, unknown>): Promise<Response> {
      return bankApi.onRequestPost(ctx(db, jsonRequest(BASE, 'POST', body)));
    }

    const nonCashPost = await post({
      accountId: ar,
      statementDate: todayDate,
      statementBalanceUsdCents: 0,
      clearedLineIds: [],
    });
    expect(nonCashPost.status).toBe(422);
    expect((await readJson(nonCashPost)).error.details.field).toBe('accountId');

    const futurePost = await post({
      accountId: bank,
      statementDate: future,
      statementBalanceUsdCents: 1000,
      clearedLineIds: [],
    });
    expect(futurePost.status).toBe(422);
    expect((await readJson(futurePost)).error.details.field).toBe('statementDate');

    const invalidDate = await post({
      accountId: bank,
      statementDate: '2026-02-30',
      statementBalanceUsdCents: 1000,
      clearedLineIds: [],
    });
    expect(invalidDate.status).toBe(422);
    expect((await readJson(invalidDate)).error.details.field).toBe('statementDate');

    for (const badBalance of ['100', 12.5, null, undefined]) {
      const res = await post({
        accountId: bank,
        statementDate: d10,
        statementBalanceUsdCents: badBalance,
        clearedLineIds: [],
      });
      expect(res.status).toBe(422);
      expect((await readJson(res)).error.details.field).toBe('statementBalanceUsdCents');
    }

    const notArray = await post({
      accountId: bank,
      statementDate: d10,
      statementBalanceUsdCents: 1000,
      clearedLineIds: lineBank,
    });
    expect(notArray.status).toBe(422);
    expect((await readJson(notArray)).error.details.field).toBe('clearedLineIds');

    const duplicate = await post({
      accountId: bank,
      statementDate: d10,
      statementBalanceUsdCents: 1000,
      clearedLineIds: [lineBank, lineBank],
    });
    expect(duplicate.status).toBe(422);
    expect((await readJson(duplicate)).error.details.field).toBe('clearedLineIds');

    const wrongAccountLine = await post({
      accountId: bank,
      statementDate: d10,
      statementBalanceUsdCents: 1000,
      clearedLineIds: [lineOther],
    });
    expect(wrongAccountLine.status).toBe(422);
    const wrongAccountBody = await readJson(wrongAccountLine);
    expect(wrongAccountBody.error.code).toBe('VALIDATION_ERROR');
    expect(wrongAccountBody.error.details.field).toBe('clearedLineIds');
    expect(wrongAccountBody.error.details.lineId).toBe(lineOther);

    const afterDateLine = await post({
      accountId: bank,
      statementDate: d10,
      statementBalanceUsdCents: 1000,
      clearedLineIds: [lineLate],
    });
    expect(afterDateLine.status).toBe(422);
    const afterDateBody = await readJson(afterDateLine);
    expect(afterDateBody.error.details.field).toBe('clearedLineIds');
    expect(afterDateBody.error.details.lineId).toBe(lineLate);

    const missingLine = await post({
      accountId: bank,
      statementDate: d10,
      statementBalanceUsdCents: 1000,
      clearedLineIds: [999999],
    });
    expect(missingLine.status).toBe(422);

    const badNote = await post({
      accountId: bank,
      statementDate: d10,
      statementBalanceUsdCents: 1000,
      clearedLineIds: [],
      note: 123,
    });
    expect(badNote.status).toBe(422);
    expect((await readJson(badNote)).error.details.field).toBe('note');

    // Detail / delete 404s.
    const missingDetail = await bankApi.onRequestGet(
      ctx(db, getReq(`${BASE}/999999`)),
    );
    expect(missingDetail.status).toBe(404);
    expect((await readJson(missingDetail)).error.code).toBe('RECONCILIATION_NOT_FOUND');

    const missingDelete = await bankApi.onRequestDelete(
      ctx(db, deleteReq(`${BASE}/999999`)),
    );
    expect(missingDelete.status).toBe(404);
    expect((await readJson(missingDelete)).error.code).toBe('RECONCILIATION_NOT_FOUND');

    const deleteNoId = await bankApi.onRequestDelete(ctx(db, deleteReq(BASE)));
    expect(deleteNoId.status).toBe(404);

    // Negative (overdraft) statement balance with no cleared lines is allowed.
    const overdraftRes = await post({
      accountId: bank,
      statementDate: d10,
      statementBalanceUsdCents: -5000,
      clearedLineIds: [],
    });
    expect(overdraftRes.status).toBe(201);
    const overdraft = await readJson<ReconciliationDto>(overdraftRes);
    expect(overdraft).toMatchObject({
      statementBalanceUsdCents: -5000,
      bookBalanceUsdCents: 50000,
      clearedBalanceUsdCents: 0,
      differenceUsdCents: -5000,
      clearedLineIds: [],
      note: null,
    });
  });
});

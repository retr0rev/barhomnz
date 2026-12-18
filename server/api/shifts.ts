/**
 * Shifts: open, current, close with per-currency reconciliation (Task 9,
 * spec §6/§8.2, owner decision §11).
 *
 * Routes handled here (see `handleShifts`):
 *
 * - `GET /api/shifts/current` → `{ open: ShiftDto | null, summary:
 *   ShiftSummaryDto | null }` (v2 adds the live summary)
 * - `GET /api/shifts/history` → `ShiftSummaryDto[]` newest first
 * - `POST /api/shifts/open` → `201 ShiftDto`; `409 SHIFT_ALREADY_OPEN`
 *   when a shift is already open (one open shift at a time — close before
 *   the next opens; several shifts per day are allowed sequentially).
 * - `POST /api/shifts/:id/close` → `200 ShiftDto` with expected/counted/
 *   variance per currency; `404 SHIFT_NOT_FOUND`; `409 SHIFT_NOT_OPEN`
 *   when already closed (closing is immutable — there is no reopen path).
 *
 * `business_date` is resolved per transaction in the store timezone, so a
 * shift opened after local midnight gets the new date even though the
 * previous day's shift may still have been open (spec §11). Opening writes
 * the shift row plus all three `shift_currency_totals` rows in one database batch.
 *
 * Route note: the server's route table sends every `/api/shifts/*` path to
 * `onRequest` below, which parses the sub-path (`current`, `open`,
 * `:id/close`) itself. All logic stays here.
 */
import { parseBody, shiftClose, shiftOpen } from '../../shared/validation';
import type {
  CurrencyCode,
  ShiftCurrencyTotalDto,
  ShiftDto,
  ShiftLiveExpected,
  ShiftSummaryDto,
} from '../../shared/types';
import { fail, json } from './_lib/errors';
import type { Actor } from './_lib/auth';
import {
  CURRENCY_ORDER,
  businessDateInTz,
  computeShiftTotals,
  storeTimezone,
} from './_lib/shiftMath';

interface ShiftsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

interface ShiftsContext {
  request: Request;
  env: ShiftsEnv;
  data?: { actor?: Actor } & Record<string, unknown>;
}

interface ShiftRow {
  id: number;
  business_date: string;
  status: 'open' | 'closed';
  opened_at: string;
  closed_at: string | null;
  opened_by: string | null;
  closed_by: string | null;
  notes: string | null;
}

interface ShiftTotalRow {
  currency: string;
  opening_float_minor: number;
  expected_cash_minor: number | null;
  counted_cash_minor: number | null;
  variance_cash_minor: number | null;
  expected_shamcash_minor: number | null;
  counted_shamcash_minor: number | null;
  variance_shamcash_minor: number | null;
}

/** UTC ISO timestamp with second precision (`YYYY-MM-DDTHH:MM:SSZ`). */
function utcTimestamp(instant: Date): string {
  return instant.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function actorEmail(context: ShiftsContext): string | null {
  return context.data?.actor?.email ?? null;
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

/** Map one `shift_currency_totals` row (or a missing one) to the DTO. */
function toCurrencyTotalDto(
  currency: CurrencyCode,
  row: ShiftTotalRow | undefined,
): ShiftCurrencyTotalDto {
  return {
    currency,
    openingFloatMinor: row?.opening_float_minor ?? 0,
    expectedCashMinor: row?.expected_cash_minor ?? null,
    countedCashMinor: row?.counted_cash_minor ?? null,
    varianceCashMinor: row?.variance_cash_minor ?? null,
    expectedShamCashMinor: row?.expected_shamcash_minor ?? null,
    countedShamCashMinor: row?.counted_shamcash_minor ?? null,
    varianceShamCashMinor: row?.variance_shamcash_minor ?? null,
  };
}

/** Full `ShiftDto` (shift + USD/TL/SYP totals), or null when it is gone. */
async function loadShiftDto(db: DatabaseHandle, shiftId: number): Promise<ShiftDto | null> {
  const shift = await db
    .prepare(
      `SELECT id, business_date, status, opened_at, closed_at, opened_by, closed_by, notes
         FROM shifts
        WHERE id = ?`,
    )
    .bind(shiftId)
    .first<ShiftRow>();
  if (!shift) return null;

  const totals = await db
    .prepare(
      `SELECT currency, opening_float_minor,
              expected_cash_minor, counted_cash_minor, variance_cash_minor,
              expected_shamcash_minor, counted_shamcash_minor, variance_shamcash_minor
         FROM shift_currency_totals
        WHERE shift_id = ?`,
    )
    .bind(shiftId)
    .all<ShiftTotalRow>();

  const byCurrency = new Map(totals.results.map((row) => [row.currency, row]));

  return {
    id: shift.id,
    businessDate: shift.business_date,
    status: shift.status,
    openedAt: shift.opened_at,
    closedAt: shift.closed_at,
    openedBy: shift.opened_by,
    closedBy: shift.closed_by,
    notes: shift.notes,
    currencyTotals: CURRENCY_ORDER.map((currency) =>
      toCurrencyTotalDto(currency, byCurrency.get(currency)),
    ),
  };
}

function emptyLiveExpected(): ShiftLiveExpected {
  return {
    USD: { cash: 0, shamcash: 0 },
    TL: { cash: 0, shamcash: 0 },
    SYP: { cash: 0, shamcash: 0 },
  };
}

/**
 * Build one `ShiftSummaryDto` (docs/v2/API.md): aggregate totals plus the
 * expected buckets — live-computed for an open shift, stored values for a
 * closed one — and counted buckets only for closed shifts.
 */
async function loadShiftSummary(
  db: DatabaseHandle,
  shift: ShiftDto,
): Promise<ShiftSummaryDto> {
  const [salesRow, refundsRow, expensesRow] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(net_usd_cents), 0) AS total
           FROM sales WHERE shift_id = ?`,
      )
      .bind(shift.id)
      .first<{ n: number; total: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(net_usd_cents), 0) AS total
           FROM refunds WHERE shift_id = ?`,
      )
      .bind(shift.id)
      .first<{ n: number; total: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(amount_usd_cents), 0) AS total
           FROM expenses WHERE shift_id = ? AND voided_at IS NULL`,
      )
      .bind(shift.id)
      .first<{ total: number }>(),
  ]);

  let expectedByCurrency: ShiftLiveExpected;
  let countedByCurrency: ShiftLiveExpected | undefined;
  if (shift.status === 'open') {
    const buckets = await computeShiftTotals(db, shift.id);
    expectedByCurrency = emptyLiveExpected();
    for (const currency of CURRENCY_ORDER) {
      expectedByCurrency[currency] = {
        cash: buckets[currency].expectedCash,
        shamcash: buckets[currency].expectedShamCash,
      };
    }
  } else {
    expectedByCurrency = emptyLiveExpected();
    countedByCurrency = emptyLiveExpected();
    for (const total of shift.currencyTotals) {
      expectedByCurrency[total.currency] = {
        cash: total.expectedCashMinor ?? 0,
        shamcash: total.expectedShamCashMinor ?? 0,
      };
      countedByCurrency[total.currency] = {
        cash: total.countedCashMinor ?? 0,
        shamcash: total.countedShamCashMinor ?? 0,
      };
    }
  }

  const summary: ShiftSummaryDto = {
    shift,
    salesCount: Number(salesRow?.n ?? 0),
    salesTotalUsdCents: Number(salesRow?.total ?? 0),
    refundsCount: Number(refundsRow?.n ?? 0),
    refundsTotalUsdCents: Number(refundsRow?.total ?? 0),
    expensesTotalUsdCents: Number(expensesRow?.total ?? 0),
    expectedByCurrency,
  };
  if (countedByCurrency !== undefined) {
    summary.countedByCurrency = countedByCurrency;
  }
  return summary;
}

/**
 * `GET /api/shifts/current` → `{ open: ShiftDto | null, summary:
 * ShiftSummaryDto | null }` (the legacy `open` key is unchanged; `summary`
 * is additive, live-computed for the open shift).
 */
async function getCurrentShift(context: ShiftsContext): Promise<Response> {
  const db = context.env.DB;
  const open = await db
    .prepare("SELECT id FROM shifts WHERE status = 'open' LIMIT 1")
    .first<{ id: number }>();
  if (!open) return json({ open: null, summary: null });

  const dto = await loadShiftDto(db, open.id);
  if (!dto) return json({ open: null, summary: null });
  const summary = await loadShiftSummary(db, dto);
  return json({ open: dto, summary });
}

/** `GET /api/shifts/history` → `ShiftSummaryDto[]` newest first. */
async function getShiftHistory(context: ShiftsContext): Promise<Response> {
  const db = context.env.DB;
  const { results } = await db
    .prepare('SELECT id FROM shifts ORDER BY opened_at DESC, id DESC')
    .all<{ id: number }>();
  const summaries: ShiftSummaryDto[] = [];
  for (const row of results) {
    const dto = await loadShiftDto(db, row.id);
    if (!dto) continue;
    summaries.push(await loadShiftSummary(db, dto));
  }
  return json(summaries);
}

/** `POST /api/shifts/open` — insert shift + 3 total rows in one batch. */
async function openShift(context: ShiftsContext): Promise<Response> {
  const parsed = await parseBody(shiftOpen, context.request);
  if (!parsed.ok) return parsed.response;

  const db = context.env.DB;
  const existing = await db
    .prepare("SELECT id FROM shifts WHERE status = 'open' LIMIT 1")
    .first<{ id: number }>();
  if (existing) {
    return fail('SHIFT_ALREADY_OPEN', 409, 'A shift is already open; close it first', {
      shiftId: existing.id,
    });
  }

  const now = new Date();
  const businessDate =
    parsed.data.businessDate ?? businessDateInTz(now, await storeTimezone(db));
  const openedAt = utcTimestamp(now);
  const actor = actorEmail(context);
  const { floats } = parsed.data;

  const insertShift = db
    .prepare(
      `INSERT INTO shifts (business_date, status, opened_at, opened_by)
       VALUES (?, 'open', ?, ?)`,
    )
    .bind(businessDate, openedAt, actor);

  // The scalar subquery resolves the shift inserted by the previous
  // statement in this same batch; the unique open-shift index guarantees
  // exactly one match.
  const insertTotals = db
    .prepare(
      `INSERT INTO shift_currency_totals (shift_id, currency, opening_float_minor)
       VALUES ((SELECT id FROM shifts WHERE status = 'open'), 'USD', ?),
              ((SELECT id FROM shifts WHERE status = 'open'), 'TL', ?),
              ((SELECT id FROM shifts WHERE status = 'open'), 'SYP', ?)`,
    )
    .bind(floats.USD, floats.TL, floats.SYP);

  try {
    await db.batch([insertShift, insertTotals]);
  } catch (error) {
    // Two racing opens: the partial unique index rejects the loser.
    if (isUniqueConstraintError(error)) {
      return fail('SHIFT_ALREADY_OPEN', 409, 'A shift is already open; close it first');
    }
    throw error;
  }

  const opened = await db
    .prepare("SELECT id FROM shifts WHERE status = 'open' LIMIT 1")
    .first<{ id: number }>();
  const dto = opened ? await loadShiftDto(db, opened.id) : null;
  if (!dto) {
    return fail('SHIFT_OPEN_FAILED', 500, 'Shift was not created');
  }
  return json(dto, 201);
}

/**
 * `POST /api/shifts/:id/close` — freeze expected/counted/variance buckets.
 *
 * Gate-first close (review I4): the guarded `status='open'` → `'closed'`
 * UPDATE runs BEFORE any totals are computed or written, and only the
 * request whose gate actually flipped the row (`meta.changes === 1`) may
 * fill the totals. A concurrent close therefore loses the gate and gets
 * `409 SHIFT_NOT_OPEN` without ever overwriting the winner's counted
 * values (the previous totals-first batch let racing closes overwrite
 * each other). Totals writes are additionally guarded
 * `counted_cash_minor IS NULL`, so they only fill rows nobody filled.
 *
 * A shift already `closed` but with all counted values still NULL (crash
 * between the gate and the totals batch, or a SQL-forced fixture) takes
 * the retry-safe completion path: the gate is skipped and the totals are
 * filled, returning 200. Once any counted value is stored the shift is
 * closed-complete and further closes are `409 SHIFT_NOT_OPEN`.
 *
 * Residual limitation (documented, review I4): a sale/refund that read
 * the shift as open just before the gate may still batch-commit
 * referencing the now-closed shift. Eliminating fully would need
 * serialized coordination between checkout and close — out of scope for
 * this single-cashier app.
 */
async function closeShift(context: ShiftsContext, shiftId: number): Promise<Response> {
  const db = context.env.DB;
  const shift = await db
    .prepare('SELECT id, status FROM shifts WHERE id = ?')
    .bind(shiftId)
    .first<{ id: number; status: 'open' | 'closed' }>();
  if (!shift) {
    return fail('SHIFT_NOT_FOUND', 404, 'Shift not found', { shiftId });
  }

  // Closed-complete: status closed AND a counted cash value was already
  // stored in some totals row — the close finished, so it is immutable.
  let closedComplete = false;
  if (shift.status === 'closed') {
    const { results } = await db
      .prepare('SELECT counted_cash_minor FROM shift_currency_totals WHERE shift_id = ?')
      .bind(shiftId)
      .all<{ counted_cash_minor: number | null }>();
    closedComplete = results.some((row) => row.counted_cash_minor !== null);
    if (closedComplete) {
      return fail('SHIFT_NOT_OPEN', 409, 'Shift is already closed', { shiftId });
    }
  }

  const parsed = await parseBody(shiftClose, context.request);
  if (!parsed.ok) return parsed.response;

  const { countedCash, countedShamCash, notes } = parsed.data;
  const closedAt = utcTimestamp(new Date());
  const actor = actorEmail(context);

  // Gate first (open shifts only): exactly one concurrent close wins.
  if (shift.status === 'open') {
    const gate = await db
      .prepare(
        `UPDATE shifts
            SET status = 'closed',
                closed_at = ?,
                closed_by = ?,
                notes = COALESCE(NULLIF(?, ''), notes)
          WHERE id = ? AND status = 'open'`,
      )
      .bind(closedAt, actor, notes ?? null, shiftId)
      .run();
    if (gate.meta.changes !== 1) {
      // Someone else closed concurrently — do NOT write totals.
      return fail('SHIFT_NOT_OPEN', 409, 'Shift is already closed', { shiftId });
    }
  }
  // Closed-but-incomplete shifts skip the gate and complete below.

  const expected = await computeShiftTotals(db, shiftId);
  const statements = CURRENCY_ORDER.map((currency) => {
    const expectedCash = expected[currency].expectedCash;
    const expectedShamCash = expected[currency].expectedShamCash;
    const countedCashMinor = countedCash[currency];
    const countedShamCashMinor = countedShamCash[currency];
    return db
      .prepare(
        `UPDATE shift_currency_totals
            SET expected_cash_minor = ?,
                counted_cash_minor = ?,
                variance_cash_minor = ?,
                expected_shamcash_minor = ?,
                counted_shamcash_minor = ?,
                variance_shamcash_minor = ?
          WHERE shift_id = ? AND currency = ? AND counted_cash_minor IS NULL`,
      )
      .bind(
        expectedCash,
        countedCashMinor,
        countedCashMinor - expectedCash,
        expectedShamCash,
        countedShamCashMinor,
        countedShamCashMinor - expectedShamCash,
        shiftId,
        currency,
      );
  });

  await db.batch(statements);

  const dto = await loadShiftDto(db, shiftId);
  if (!dto) {
    return fail('SHIFT_NOT_FOUND', 404, 'Shift not found', { shiftId });
  }
  return json(dto);
}

/**
 * Route dispatcher for every `/api/shifts*` request. Exported as
 * `onRequest` so the same handler serves `/api/shifts` and the
 * `shifts/[[path]].ts` catch-all.
 */
export async function handleShifts(context: ShiftsContext): Promise<Response> {
  const url = new URL(context.request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = context.request.method.toUpperCase();

  if ((path === '/api/shifts' || path === '/api/shifts/current') && method === 'GET') {
    return getCurrentShift(context);
  }

  if (path === '/api/shifts/history') {
    if (method === 'GET') return getShiftHistory(context);
    return fail('METHOD_NOT_ALLOWED', 405, `Method ${method} not allowed`);
  }

  if (path === '/api/shifts/open') {
    if (method === 'POST') return openShift(context);
    return fail('METHOD_NOT_ALLOWED', 405, `Method ${method} not allowed`);
  }

  const closeMatch = /^\/api\/shifts\/(\d+)\/close$/.exec(path);
  if (closeMatch) {
    if (method !== 'POST') {
      return fail('METHOD_NOT_ALLOWED', 405, `Method ${method} not allowed`);
    }
    const shiftId = Number(closeMatch[1]);
    if (!Number.isSafeInteger(shiftId) || shiftId <= 0) {
      return fail('SHIFT_NOT_FOUND', 404, 'Shift not found');
    }
    return closeShift(context, shiftId);
  }

  return fail('NOT_FOUND', 404, 'Not found');
}

export const onRequest = handleShifts;

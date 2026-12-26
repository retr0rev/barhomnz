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
    .bind(floats.USD, floats.TL ?? 0, floats.SYP);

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
  const countedFor = (
    record: { USD: number; SYP: number; TL?: 0 },
    currency: CurrencyCode,
  ): number => (currency === 'USD' ? record.USD : currency === 'SYP' ? record.SYP : (record.TL ?? 0));
  const statements = CURRENCY_ORDER.map((currency) => {
    const expectedCash = expected[currency].expectedCash;
    const expectedShamCash = expected[currency].expectedShamCash;
    const countedCashMinor = countedFor(countedCash, currency);
    const countedShamCashMinor = countedFor(countedShamCash, currency);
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
  // Data-safety: snapshot after a successful close. The backup surface is
  // optional (API tests construct the handler without one) and best-effort —
  // a failed backup must never undo or fail the close.
  try {
    const backupSurface = context.env.BACKUP as
      | { onShiftClosed?: () => Promise<unknown> }
      | undefined;
    if (typeof backupSurface?.onShiftClosed === 'function') {
      await backupSurface.onShiftClosed();
    }
  } catch (error) {
    console.error('[backup-shift] failed:', error);
  }
  return json(dto);
}

/* ------------------------------------------------------------------------- *
 * X/Z shift report (v3, Feature 4)
 * ------------------------------------------------------------------------- */

export type ShiftReportKind = 'x' | 'z';

export interface ShiftReportStore {
  nameAr: string;
  nameEn: string;
  phone: string | null;
  address: string | null;
  taxNumber: string | null;
}

export interface ShiftReportTotals {
  salesCount: number;
  grossSalesUsdCents: number;
  discountsUsdCents: number;
  refundsUsdCents: number;
  expensesUsdCents: number;
  netSalesUsdCents: number;
  promoDiscountsUsdCents: number;
}

export interface ShiftReportPaymentTotal {
  method: string;
  currency: CurrencyCode;
  amountMinor: number;
  count: number;
}

export interface ShiftReportCashMovements {
  payIn: Record<CurrencyCode, number>;
  payOut: Record<CurrencyCode, number>;
  drop: Record<CurrencyCode, number>;
  noSaleCount: number;
}

export interface ShiftReportDto {
  kind: ShiftReportKind;
  shift: ShiftDto;
  generatedAt: string;
  store: ShiftReportStore;
  totals: ShiftReportTotals;
  paymentTotals: ShiftReportPaymentTotal[];
  cashMovements: ShiftReportCashMovements;
  opening: Record<CurrencyCode, number>;
  expected: ShiftLiveExpected;
  counted: ShiftLiveExpected | null;
  variance: ShiftLiveExpected | null;
  notes: string | null;
  text: string;
}

/** Typed failure raised by {@link buildShiftReport}. */
export class ShiftReportError extends Error {
  readonly code: 'SHIFT_NOT_FOUND' | 'SHIFT_NOT_CLOSED';
  readonly status: number;
  readonly details?: unknown;

  constructor(
    code: 'SHIFT_NOT_FOUND' | 'SHIFT_NOT_CLOSED',
    status: number,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'ShiftReportError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash: 'نقدي',
  shamcash: 'شام كاش',
  card: 'بطاقة',
  wallet: 'محفظة',
  credit: 'رصيد',
  points: 'نقاط',
};

const PAYMENT_METHOD_ORDER = ['cash', 'shamcash', 'card', 'wallet', 'credit', 'points'];

function emptyCurrencyMap(): Record<CurrencyCode, number> {
  return { USD: 0, TL: 0, SYP: 0 };
}

function groupThousands(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Human-readable minor-unit amount with its currency symbol. */
export function formatShiftMinor(minor: number, currency: CurrencyCode): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const symbol = currency === 'USD' ? '$' : currency === 'TL' ? '₺' : 'SYP ';
  if (currency === 'SYP') {
    return `${sign}${symbol}${groupThousands(String(abs))}`;
  }
  const intPart = String(Math.floor(abs / 100));
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${symbol}${groupThousands(intPart)}.${frac}`;
}

function nonEmptyText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

async function loadReportStore(db: DatabaseHandle): Promise<ShiftReportStore> {
  const { results } = await db
    .prepare(
      `SELECT key, value FROM settings
        WHERE key IN ('shop_name_ar', 'shop_name_en', 'shop_phone',
                      'shop_address_ar', 'shop_address_en', 'shop_address',
                      'tax_number')`,
    )
    .bind()
    .all<{ key: string; value: string }>();
  const byKey = new Map(results.map((row) => [row.key, row.value ?? '']));
  const addressAr = nonEmptyText(byKey.get('shop_address_ar'));
  const addressEn = nonEmptyText(byKey.get('shop_address_en'));
  const addressLegacy = nonEmptyText(byKey.get('shop_address'));
  return {
    nameAr: nonEmptyText(byKey.get('shop_name_ar')) ?? 'برهومنز',
    nameEn: nonEmptyText(byKey.get('shop_name_en')) ?? 'Barhomnz',
    phone: nonEmptyText(byKey.get('shop_phone')),
    address: addressAr ?? addressEn ?? addressLegacy,
    taxNumber: nonEmptyText(byKey.get('tax_number')),
  };
}

function buildShiftReportText(report: Omit<ShiftReportDto, 'text'>): string {
  const { shift, totals, paymentTotals, cashMovements, opening, expected, counted, variance, store } = report;
  const title = report.kind === 'z' ? 'تقرير إغلاق الصندوق (Z)' : 'تقرير وردية (X)';
  const lines: string[] = [];
  lines.push(`${store.nameAr} — ${store.nameEn}`);
  if (store.address) lines.push(store.address);
  if (store.phone) lines.push(`هاتف: ${store.phone}`);
  if (store.taxNumber) lines.push(`الرقم الضريبي: ${store.taxNumber}`);
  lines.push('========================================');
  lines.push(title);
  lines.push(`رقم الوردية: ${shift.id}`);
  lines.push(`تاريخ العمل: ${shift.businessDate}`);
  lines.push(`الحالة: ${shift.status === 'open' ? 'مفتوحة' : 'مغلقة'}`);
  lines.push(
    `فُتحت: ${shift.openedAt}${shift.openedBy ? ` — ${shift.openedBy}` : ''}`,
  );
  lines.push(
    `أُغلقت: ${shift.closedAt ?? '—'}${shift.closedBy ? ` — ${shift.closedBy}` : ''}`,
  );
  lines.push(`تاريخ الإصدار: ${report.generatedAt}`);
  lines.push('----------------------------------------');
  lines.push('المبيعات:');
  lines.push(`عدد الفواتير: ${totals.salesCount}`);
  lines.push(`إجمالي المبيعات: ${formatShiftMinor(totals.grossSalesUsdCents, 'USD')}`);
  lines.push(`الخصومات: ${formatShiftMinor(totals.discountsUsdCents, 'USD')}`);
  if (totals.promoDiscountsUsdCents > 0) {
    lines.push(`خصومات العروض: ${formatShiftMinor(totals.promoDiscountsUsdCents, 'USD')}`);
  }
  lines.push(`المرتجعات: ${formatShiftMinor(totals.refundsUsdCents, 'USD')}`);
  lines.push(`المصروفات: ${formatShiftMinor(totals.expensesUsdCents, 'USD')}`);
  lines.push(`صافي المبيعات: ${formatShiftMinor(totals.netSalesUsdCents, 'USD')}`);
  lines.push('----------------------------------------');
  lines.push('المدفوعات:');
  if (paymentTotals.length === 0) {
    lines.push('لا توجد مدفوعات');
  } else {
    for (const payment of paymentTotals) {
      const methodLabel = PAYMENT_METHOD_LABELS[payment.method] ?? payment.method;
      lines.push(
        `${methodLabel} ${payment.currency}: ${formatShiftMinor(payment.amountMinor, payment.currency)} (${payment.count})`,
      );
    }
  }
  lines.push('----------------------------------------');
  lines.push('حركة النقد:');
  for (const currency of CURRENCY_ORDER) {
    lines.push(`إيداع ${currency}: ${formatShiftMinor(cashMovements.payIn[currency], currency)}`);
    lines.push(`سحب ${currency}: ${formatShiftMinor(cashMovements.payOut[currency], currency)}`);
    lines.push(`توريد للخزنة ${currency}: ${formatShiftMinor(cashMovements.drop[currency], currency)}`);
  }
  lines.push(`فتح الدرج بدون بيع: ${cashMovements.noSaleCount}`);
  lines.push('----------------------------------------');
  lines.push('الرصيد الافتتاحي:');
  for (const currency of CURRENCY_ORDER) {
    lines.push(`${currency}: ${formatShiftMinor(opening[currency], currency)}`);
  }
  lines.push('----------------------------------------');
  lines.push('المتوقع:');
  for (const currency of CURRENCY_ORDER) {
    lines.push(
      `${currency} — نقدي: ${formatShiftMinor(expected[currency].cash, currency)} | شام كاش: ${formatShiftMinor(expected[currency].shamcash, currency)}`,
    );
  }
  if (counted !== null) {
    lines.push('----------------------------------------');
    lines.push('المعدود:');
    for (const currency of CURRENCY_ORDER) {
      lines.push(
        `${currency} — نقدي: ${formatShiftMinor(counted[currency].cash, currency)} | شام كاش: ${formatShiftMinor(counted[currency].shamcash, currency)}`,
      );
    }
  }
  if (variance !== null) {
    lines.push('----------------------------------------');
    lines.push('الفرق:');
    for (const currency of CURRENCY_ORDER) {
      lines.push(
        `${currency} — نقدي: ${formatShiftMinor(variance[currency].cash, currency)} | شام كاش: ${formatShiftMinor(variance[currency].shamcash, currency)}`,
      );
    }
  }
  if (report.notes) {
    lines.push('----------------------------------------');
    lines.push('ملاحظات:');
    lines.push(report.notes);
  }
  lines.push('========================================');
  return lines.join('\n');
}

/**
 * Build the X/Z shift report DTO for one shift (v3, Feature 4).
 *
 * - X report: live-computed expected buckets while the shift is open,
 *   stored buckets once it is closed (allowed on open and closed shifts).
 * - Z report: closed shifts only (`ShiftReportError` 409
 *   `SHIFT_NOT_CLOSED` on an open shift); expected/counted/variance are
 *   the stored close values.
 *
 * Throws {@link ShiftReportError} (`SHIFT_NOT_FOUND` 404 /
 * `SHIFT_NOT_CLOSED` 409) so both the HTTP route and the print endpoint
 * map failures the same way.
 */
export async function buildShiftReport(
  db: DatabaseHandle,
  shiftId: number,
  kind: ShiftReportKind,
): Promise<ShiftReportDto> {
  if (!Number.isSafeInteger(shiftId) || shiftId <= 0) {
    throw new ShiftReportError('SHIFT_NOT_FOUND', 404, 'Shift not found');
  }
  const shift = await loadShiftDto(db, shiftId);
  if (!shift) {
    throw new ShiftReportError('SHIFT_NOT_FOUND', 404, 'Shift not found', { shiftId });
  }
  if (kind === 'z' && shift.status !== 'closed') {
    throw new ShiftReportError(
      'SHIFT_NOT_CLOSED',
      409,
      'Shift is still open; close it before printing a Z report',
      { shiftId },
    );
  }

  const [
    salesRow,
    refundsRow,
    expensesRow,
    salePaymentResult,
    refundPaymentResult,
    movementResult,
    store,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS sales_count,
                COALESCE(SUM(subtotal_usd_cents), 0) AS gross_sales_usd_cents,
                COALESCE(SUM(discount_usd_cents), 0) AS discounts_usd_cents,
                COALESCE(SUM(net_usd_cents), 0) AS sales_net_usd_cents,
                COALESCE(SUM(promo_discount_usd_cents), 0) AS promo_discounts_usd_cents
           FROM sales WHERE shift_id = ?`,
      )
      .bind(shiftId)
      .first<{
        sales_count: number;
        gross_sales_usd_cents: number;
        discounts_usd_cents: number;
        sales_net_usd_cents: number;
        promo_discounts_usd_cents: number;
      }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(net_usd_cents), 0) AS refunds_usd_cents
           FROM refunds WHERE shift_id = ?`,
      )
      .bind(shiftId)
      .first<{ refunds_usd_cents: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(amount_usd_cents), 0) AS expenses_usd_cents
           FROM expenses WHERE shift_id = ? AND voided_at IS NULL`,
      )
      .bind(shiftId)
      .first<{ expenses_usd_cents: number }>(),
    db
      .prepare(
        `SELECT sp.method AS method,
                COALESCE(sp.currency, s.payment_currency) AS currency,
                sp.amount_payment_minor AS amount_minor
           FROM sale_payments sp
           JOIN sales s ON s.id = sp.sale_id
          WHERE s.shift_id = ?
         UNION ALL
         SELECT s.payment_method AS method,
                s.payment_currency AS currency,
                s.total_due_minor AS amount_minor
           FROM sales s
          WHERE s.shift_id = ?
            AND NOT EXISTS (SELECT 1 FROM sale_payments sp WHERE sp.sale_id = s.id)`,
      )
      .bind(shiftId, shiftId)
      .all<{ method: string; currency: string; amount_minor: number }>(),
    db
      .prepare(
        `SELECT COALESCE(refund_method, payment_method) AS method,
                payment_currency AS currency,
                total_due_minor AS amount_minor
           FROM refunds
          WHERE shift_id = ?`,
      )
      .bind(shiftId)
      .all<{ method: string; currency: string; amount_minor: number }>(),
    db
      .prepare(
        `SELECT kind, currency, amount_minor
           FROM cash_movements
          WHERE shift_id = ?
          ORDER BY id ASC`,
      )
      .bind(shiftId)
      .all<{ kind: string; currency: string; amount_minor: number }>(),
    loadReportStore(db),
  ]);

  const grossSalesUsdCents = Number(salesRow?.gross_sales_usd_cents ?? 0);
  const discountsUsdCents = Number(salesRow?.discounts_usd_cents ?? 0);
  const salesNetUsdCents = Number(salesRow?.sales_net_usd_cents ?? 0);
  const refundsUsdCents = Number(refundsRow?.refunds_usd_cents ?? 0);
  const expensesUsdCents = Number(expensesRow?.expenses_usd_cents ?? 0);
  const totals: ShiftReportTotals = {
    salesCount: Number(salesRow?.sales_count ?? 0),
    grossSalesUsdCents,
    discountsUsdCents,
    refundsUsdCents,
    expensesUsdCents,
    netSalesUsdCents: salesNetUsdCents - refundsUsdCents,
    promoDiscountsUsdCents: Number(salesRow?.promo_discounts_usd_cents ?? 0),
  };

  // paymentTotals: sale payment rows in their own row currency, net of
  // refunds in the refund's effective method/currency.
  interface PaymentAccumulator {
    method: string;
    currency: CurrencyCode;
    amountMinor: number;
    count: number;
  }
  const paymentMap = new Map<string, PaymentAccumulator>();
  const accumulate = (
    method: string,
    rawCurrency: string,
    amountMinor: number,
    sign: 1 | -1,
  ) => {
    const currency = rawCurrency as CurrencyCode;
    const key = `${method}|${currency}`;
    const existing = paymentMap.get(key) ?? { method, currency, amountMinor: 0, count: 0 };
    existing.amountMinor += sign * amountMinor;
    existing.count += sign;
    paymentMap.set(key, existing);
  };
  for (const row of salePaymentResult.results) {
    accumulate(row.method, row.currency, row.amount_minor, 1);
  }
  for (const row of refundPaymentResult.results) {
    accumulate(row.method, row.currency, row.amount_minor, -1);
  }
  const methodRank = (method: string): number => {
    const index = PAYMENT_METHOD_ORDER.indexOf(method);
    return index === -1 ? PAYMENT_METHOD_ORDER.length : index;
  };
  const currencyRank = (currency: CurrencyCode): number => {
    const index = CURRENCY_ORDER.indexOf(currency);
    return index === -1 ? CURRENCY_ORDER.length : index;
  };
  const paymentTotals: ShiftReportPaymentTotal[] = [...paymentMap.values()]
    .filter((row) => row.amountMinor !== 0 || row.count !== 0)
    .sort(
      (a, b) =>
        methodRank(a.method) - methodRank(b.method) ||
        currencyRank(a.currency) - currencyRank(b.currency),
    );

  const cashMovements: ShiftReportCashMovements = {
    payIn: emptyCurrencyMap(),
    payOut: emptyCurrencyMap(),
    drop: emptyCurrencyMap(),
    noSaleCount: 0,
  };
  for (const row of movementResult.results) {
    const currency = row.currency as CurrencyCode;
    if (row.kind === 'pay_in') cashMovements.payIn[currency] += row.amount_minor;
    else if (row.kind === 'pay_out') cashMovements.payOut[currency] += row.amount_minor;
    else if (row.kind === 'drop') cashMovements.drop[currency] += row.amount_minor;
    else if (row.kind === 'no_sale') cashMovements.noSaleCount += 1;
  }

  const opening = emptyCurrencyMap();
  for (const total of shift.currencyTotals) {
    opening[total.currency] = total.openingFloatMinor;
  }

  const expected = emptyLiveExpected();
  if (shift.status === 'open') {
    const buckets = await computeShiftTotals(db, shiftId);
    for (const currency of CURRENCY_ORDER) {
      expected[currency] = {
        cash: buckets[currency].expectedCash,
        shamcash: buckets[currency].expectedShamCash,
      };
    }
  } else {
    for (const total of shift.currencyTotals) {
      expected[total.currency] = {
        cash: total.expectedCashMinor ?? 0,
        shamcash: total.expectedShamCashMinor ?? 0,
      };
    }
  }

  let counted: ShiftLiveExpected | null = null;
  let variance: ShiftLiveExpected | null = null;
  if (shift.status === 'closed') {
    counted = emptyLiveExpected();
    variance = emptyLiveExpected();
    for (const total of shift.currencyTotals) {
      const countedCash = total.countedCashMinor ?? 0;
      const countedSham = total.countedShamCashMinor ?? 0;
      counted[total.currency] = { cash: countedCash, shamcash: countedSham };
      variance[total.currency] = {
        cash: total.varianceCashMinor ?? countedCash - expected[total.currency].cash,
        shamcash: total.varianceShamCashMinor ?? countedSham - expected[total.currency].shamcash,
      };
    }
  }

  const generatedAt = utcTimestamp(new Date());
  const base: Omit<ShiftReportDto, 'text'> = {
    kind,
    shift,
    generatedAt,
    store,
    totals,
    paymentTotals,
    cashMovements,
    opening,
    expected,
    counted,
    variance,
    notes: shift.notes,
  };
  return { ...base, text: buildShiftReportText(base) };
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

  const reportMatch = /^\/api\/shifts\/(\d+)\/report$/.exec(path);
  if (reportMatch) {
    if (method !== 'GET') {
      return fail('METHOD_NOT_ALLOWED', 405, `Method ${method} not allowed`);
    }
    const shiftId = Number(reportMatch[1]);
    if (!Number.isSafeInteger(shiftId) || shiftId <= 0) {
      return fail('SHIFT_NOT_FOUND', 404, 'Shift not found');
    }
    const rawKind = url.searchParams.get('kind');
    let kind: ShiftReportKind = 'z';
    if (rawKind !== null && rawKind.trim() !== '') {
      const normalized = rawKind.trim().toLowerCase();
      if (normalized !== 'x' && normalized !== 'z') {
        return fail('VALIDATION_ERROR', 422, 'kind must be "x" or "z"', { kind: rawKind });
      }
      kind = normalized;
    }
    try {
      const report = await buildShiftReport(context.env.DB, shiftId, kind);
      return json(report);
    } catch (error) {
      if (error instanceof ShiftReportError) {
        return fail(error.code, error.status, error.message, error.details);
      }
      throw error;
    }
  }

  return fail('NOT_FOUND', 404, 'Not found');
}

export const onRequest = handleShifts;

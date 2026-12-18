/**
 * Business-date + shift-reconciliation math (Task 9, spec §8.2).
 *
 * Two layers live here on purpose:
 *
 * - {@link businessDateInTz} + {@link storeTimezone}: the owner decision
 *   (spec §11) that `business_date` is per transaction in the store
 *   timezone, never UTC and never a per-shift constant.
 * - {@link computeExpectedFromRows} (pure) and {@link computeShiftTotals}
 *   (thin database reader): the §8.2 formulas
 *
 *   ```
 *   expected_cash     = opening_float + cash_sales_due − cash_refunds_paid
 *                       − cash_expenses_paid
 *   expected_shamcash = shamcash_sales − shamcash_refunds_sent
 *                       − shamcash_expenses_paid
 *   variance          = counted − expected        (per currency)
 *   ```
 *
 *   Buckets are strictly per currency and never merged across currencies.
 *   Callers pass only the rows of the shift being reconciled: refunds are
 *   recorded against the shift they were *issued* in (§8.2), so an older
 *   sale reversed today hits today's bucket via `refunds.shift_id`.
 *
 * This is the single code path shared by shift close (Task 9) and the
 * reconciliation report (Task 15) so the two can never drift.
 *
 * Money stays integer minor units throughout — no float money math.
 */
import type { CurrencyCode } from '../../../shared/types';

/** Currency order used by every DTO/list in this module (USD first, base). */
export const CURRENCY_ORDER = ['USD', 'TL', 'SYP'] as const satisfies readonly CurrencyCode[];

/** Default store timezone (seeded in `settings.timezone`, spec §6). */
export const DEFAULT_TIMEZONE = 'Asia/Damascus';

/**
 * Payment methods that can appear on a shift row. Only `cash` and
 * `shamcash` affect the drawer; card/wallet/credit/points are ignored by
 * the expected-bucket math (v2 effective payments).
 */
export type ShiftMathMethod = 'cash' | 'shamcash' | 'card' | 'wallet' | 'credit' | 'points';

const SHIFT_MATH_METHODS: ReadonlySet<string> = new Set([
  'cash',
  'shamcash',
  'card',
  'wallet',
  'credit',
  'points',
]);

/** One payment row as posted by a sale or a refund (original currency/amount). */
export interface ShiftMathPaymentRow {
  method: ShiftMathMethod;
  currency: CurrencyCode;
  totalDueMinor: number;
}

/** Pure input to {@link computeExpectedFromRows}. */
export interface ShiftMathInput {
  floats: Record<CurrencyCode, number>;
  sales: readonly ShiftMathPaymentRow[];
  refunds: readonly ShiftMathPaymentRow[];
  /** Non-voided drawer expenses paid during the shift (1.5). */
  expenses?: readonly ShiftMathPaymentRow[];
}

/** Expected drawer + ShamCash bucket per currency (never summed together). */
export type ExpectedBuckets = Record<
  CurrencyCode,
  { expectedCash: number; expectedShamCash: number }
>;

/**
 * The minimal database surface this module needs. Declared structurally (rather
 * than importing `DatabaseHandle`) so unit tests can exercise the module without
 * pulling in runtime globals.
 */
export interface ShiftMathDb {
  prepare(query: string): {
    bind(...values: unknown[]): {
      all(): Promise<{ results: unknown[] }>;
      first(): Promise<unknown>;
    };
  };
}

function assertSafeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer, got ${value}`);
  }
}

/** Runtime guard for drift between DB TEXT values and the shared union. */
function assertCurrency(currency: string): CurrencyCode {
  if (currency === 'USD' || currency === 'TL' || currency === 'SYP') {
    return currency;
  }
  throw new RangeError(`Unknown currency code: "${currency}"`);
}

function emptyBuckets(): ExpectedBuckets {
  return {
    USD: { expectedCash: 0, expectedShamCash: 0 },
    TL: { expectedCash: 0, expectedShamCash: 0 },
    SYP: { expectedCash: 0, expectedShamCash: 0 },
  };
}

function applyPaymentRow(
  buckets: ExpectedBuckets,
  row: ShiftMathPaymentRow,
  sign: 1 | -1,
): void {
  const currency = assertCurrency(row.currency);
  assertSafeInteger(row.totalDueMinor, 'totalDueMinor');
  if (row.totalDueMinor < 0) {
    throw new RangeError(`totalDueMinor must be non-negative, got ${row.totalDueMinor}`);
  }
  const delta = sign * row.totalDueMinor;
  if (row.method === 'cash') {
    buckets[currency].expectedCash += delta;
    return;
  }
  if (row.method === 'shamcash') {
    buckets[currency].expectedShamCash += delta;
    return;
  }
  // Non-drawer tenders (card, wallet, credit, points) never move the
  // cash/ShamCash expected buckets.
  if (row.method === 'card' || row.method === 'wallet' || row.method === 'credit' || row.method === 'points') {
    return;
  }
  throw new RangeError(`Unknown payment method: "${row.method}"`);
}

/**
 * Apply the §8.2 formulas to already-loaded rows.
 *
 * Starts every currency bucket at its opening float, adds cash/ShamCash sale
 * amounts, then subtracts refunds in the same method+currency bucket. The
 * result is exact integer math; ShamCash can legitimately go negative when a
 * refund reverses a sale from an earlier shift (never clamped).
 */
export function computeExpectedFromRows(input: ShiftMathInput): ExpectedBuckets {
  const buckets = emptyBuckets();

  for (const currency of CURRENCY_ORDER) {
    const float = input.floats[currency];
    assertSafeInteger(float, `floats.${currency}`);
    if (float < 0) {
      throw new RangeError(`floats.${currency} must be non-negative, got ${float}`);
    }
    buckets[currency].expectedCash = float;
  }

  for (const sale of input.sales) {
    applyPaymentRow(buckets, sale, 1);
  }
  for (const refund of input.refunds) {
    applyPaymentRow(buckets, refund, -1);
  }
  for (const expense of input.expenses ?? []) {
    applyPaymentRow(buckets, expense, -1);
  }

  return buckets;
}

/** Raw `shift_currency_totals` row (only the column this module reads). */
export interface ShiftFloatRow {
  currency: string;
  opening_float_minor: number;
}

/** Raw `sales` / `refunds` row shape used by {@link computeShiftTotals}. */
export interface ShiftPaymentDbRow {
  payment_method: string;
  payment_currency: string;
  total_due_minor: number;
}

function toInputRow(row: ShiftPaymentDbRow): ShiftMathPaymentRow {
  if (!SHIFT_MATH_METHODS.has(row.payment_method)) {
    throw new RangeError(`Unknown payment method: "${row.payment_method}"`);
  }
  return {
    method: row.payment_method as ShiftMathMethod,
    currency: assertCurrency(row.payment_currency),
    totalDueMinor: row.total_due_minor,
  };
}

/**
 * Load one shift's floats, sales and refunds from the database and delegate to
 * {@link computeExpectedFromRows}. Sales are counted by `sales.shift_id`
 * (the shift that rang them up); refunds by `refunds.shift_id` (the shift
 * they were issued in), which is what carries a past sale's reversal into
 * today's drawer.
 */
export async function computeShiftTotals(
  db: ShiftMathDb,
  shiftId: number,
): Promise<ExpectedBuckets> {
  assertSafeInteger(shiftId, 'shiftId');

  const [floatResult, saleResult, refundResult, expenseResult] = await Promise.all([
    db
      .prepare('SELECT currency, opening_float_minor FROM shift_currency_totals WHERE shift_id = ?')
      .bind(shiftId)
      .all(),
    // Effective sale payments (v2): when sale_payments rows exist, each
    // row's applied share moves its own method bucket; legacy sales with no
    // rows fall back to the single legacy payment columns.
    db
      .prepare(
        `SELECT sp.method AS payment_method,
                s.payment_currency AS payment_currency,
                sp.amount_payment_minor AS total_due_minor
           FROM sale_payments sp
           JOIN sales s ON s.id = sp.sale_id
          WHERE s.shift_id = ?
         UNION ALL
         SELECT s.payment_method AS payment_method,
                s.payment_currency AS payment_currency,
                s.total_due_minor AS total_due_minor
           FROM sales s
          WHERE s.shift_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM sale_payments sp WHERE sp.sale_id = s.id
            )`,
      )
      .bind(shiftId, shiftId)
      .all(),
    db
      .prepare(
        `SELECT COALESCE(refund_method, payment_method) AS payment_method,
                payment_currency,
                total_due_minor
           FROM refunds
          WHERE shift_id = ?`,
      )
      .bind(shiftId)
      .all(),
    db
      .prepare(
        `SELECT payment_method, currency AS payment_currency,
                amount_minor AS total_due_minor
           FROM expenses
          WHERE shift_id = ? AND voided_at IS NULL`,
      )
      .bind(shiftId)
      .all(),
  ]);

  const floats: Record<CurrencyCode, number> = { USD: 0, TL: 0, SYP: 0 };
  for (const row of floatResult.results as ShiftFloatRow[]) {
    floats[assertCurrency(row.currency)] = row.opening_float_minor;
  }

  return computeExpectedFromRows({
    floats,
    sales: (saleResult.results as ShiftPaymentDbRow[]).map(toInputRow),
    refunds: (refundResult.results as ShiftPaymentDbRow[]).map(toInputRow),
    expenses: (expenseResult.results as ShiftPaymentDbRow[]).map(toInputRow),
  });
}

/**
 * Read `settings.timezone`, falling back to {@link DEFAULT_TIMEZONE} when the
 * row is missing or blank (the migration seeds it, but the app must not 500
 * on an empty settings table).
 */
export async function storeTimezone(db: ShiftMathDb): Promise<string> {
  const row = (await db.prepare("SELECT value FROM settings WHERE key = 'timezone'").bind().first()) as
    | { value?: unknown }
    | null;
  const value = row && typeof row.value === 'string' ? row.value.trim() : '';
  return value.length > 0 ? value : DEFAULT_TIMEZONE;
}

/**
 * `business_date` of an instant in the store timezone, `YYYY-MM-DD`.
 *
 * Uses `Intl.DateTimeFormat` with an explicit `timeZone` and assembles the
 * year/month/day parts manually, so the result never depends on the host
 * locale's formatting order or separators.
 */
export function businessDateInTz(instant: Date, timeZone: string): string {
  if (Number.isNaN(instant.getTime())) {
    throw new RangeError('businessDateInTz received an invalid Date');
  }

  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  let year = '';
  let month = '';
  let day = '';
  for (const part of formatter.formatToParts(instant)) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }

  if (year.length === 0 || month.length === 0 || day.length === 0) {
    throw new Error(`Could not resolve a business date in timezone "${timeZone}"`);
  }
  return `${year}-${month}-${day}`;
}

/**
 * Local wall-clock time of an instant in the store timezone, `HH:MM`
 * (24-hour). Frozen into receipt snapshots alongside the business date
 * (M4) so a receipt shows the time the sale was rung up in local terms
 * even though `createdAt` stays UTC ISO.
 */
export function businessTimeInTz(instant: Date, timeZone: string): string {
  if (Number.isNaN(instant.getTime())) {
    throw new RangeError('businessTimeInTz received an invalid Date');
  }

  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

  let hour = '';
  let minute = '';
  for (const part of formatter.formatToParts(instant)) {
    if (part.type === 'hour') hour = part.value;
    else if (part.type === 'minute') minute = part.value;
  }

  if (hour.length === 0 || minute.length === 0) {
    throw new Error(`Could not resolve a business time in timezone "${timeZone}"`);
  }
  return `${hour}:${minute}`;
}

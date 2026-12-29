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

/** Drawer cash movement kinds (v3, `cash_movements.kind`). */
export type ShiftCashMovementKind = 'pay_in' | 'pay_out' | 'drop' | 'no_sale';

/** One cash movement as posted against a shift (v3). */
export interface ShiftMathCashMovementRow {
  kind: ShiftCashMovementKind;
  currency: CurrencyCode;
  amountMinor: number;
}

/** Voucher kind as stored in `vouchers.kind` (v4.1). */
export type ShiftMathVoucherKind = 'receipt' | 'payment';

/** One active receipt/payment voucher attached to a shift (v4.1). */
export interface ShiftMathVoucherRow {
  kind: ShiftMathVoucherKind;
  method: string;
  currency: CurrencyCode;
  amountMinor: number;
}

/** One active supplier payment attached to a shift (v4.1, USD base). */
export interface ShiftMathSupplierPaymentRow {
  method: string;
  currency: CurrencyCode;
  totalDueMinor: number;
}

/** One posted payroll run paid from a shift drawer (v5.0, USD base). */
export interface ShiftMathPayrollRow {
  method: string;
  amountMinor: number;
}

/** Pure input to {@link computeExpectedFromRows}. */
export interface ShiftMathInput {
  floats: Record<CurrencyCode, number>;
  sales: readonly ShiftMathPaymentRow[];
  refunds: readonly ShiftMathPaymentRow[];
  /** Non-voided drawer expenses paid during the shift (1.5). */
  expenses?: readonly ShiftMathPaymentRow[];
  /**
   * Cash movements recorded in the shift (v3): `pay_in` adds to the
   * currency's expected cash, `pay_out`/`drop` subtract, `no_sale` never
   * changes any bucket.
   */
  cashMovements?: readonly ShiftMathCashMovementRow[];
  /**
   * Active receipt/payment vouchers attached to the shift (v4.1): receipt
   * cash adds expected cash, receipt shamcash adds expected ShamCash;
   * payment vouchers subtract the matching bucket. Card/wallet vouchers
   * never move the drawer buckets.
   */
  vouchers?: readonly ShiftMathVoucherRow[];
  /**
   * Active (non-voided) supplier payments attached to the shift (v4.1):
   * cash/shamcash payments subtract from the matching bucket (USD base).
   */
  supplierPayments?: readonly ShiftMathSupplierPaymentRow[];
  /**
   * Posted payroll runs paid from the shift drawer (v5.0): payroll amounts
   * are USD base, so a cash run subtracts USD expected cash, a shamcash run
   * subtracts USD expected ShamCash, and card/wallet runs never move the
   * drawer buckets.
   */
  payroll?: readonly ShiftMathPayrollRow[];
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
  for (const movement of input.cashMovements ?? []) {
    const currency = assertCurrency(movement.currency);
    assertSafeInteger(movement.amountMinor, 'cashMovements.amountMinor');
    if (movement.amountMinor < 0) {
      throw new RangeError(
        `cashMovements.amountMinor must be non-negative, got ${movement.amountMinor}`,
      );
    }
    if (movement.kind === 'pay_in') {
      buckets[currency].expectedCash += movement.amountMinor;
      continue;
    }
    if (movement.kind === 'pay_out' || movement.kind === 'drop') {
      buckets[currency].expectedCash -= movement.amountMinor;
      continue;
    }
    if (movement.kind === 'no_sale') {
      // Opening the drawer without a sale moves no money.
      continue;
    }
    throw new RangeError(`Unknown cash movement kind: "${String(movement.kind)}"`);
  }

  for (const voucher of input.vouchers ?? []) {
    const currency = assertCurrency(voucher.currency);
    assertSafeInteger(voucher.amountMinor, 'vouchers.amountMinor');
    if (voucher.amountMinor < 0) {
      throw new RangeError(
        `vouchers.amountMinor must be non-negative, got ${voucher.amountMinor}`,
      );
    }
    if (voucher.kind !== 'receipt' && voucher.kind !== 'payment') {
      throw new RangeError(`Unknown voucher kind: "${String(voucher.kind)}"`);
    }
    const delta = (voucher.kind === 'receipt' ? 1 : -1) * voucher.amountMinor;
    if (voucher.method === 'cash') {
      buckets[currency].expectedCash += delta;
      continue;
    }
    if (voucher.method === 'shamcash') {
      buckets[currency].expectedShamCash += delta;
      continue;
    }
    if (voucher.method === 'card' || voucher.method === 'wallet') {
      // Non-drawer voucher methods never move the cash/ShamCash buckets.
      continue;
    }
    throw new RangeError(`Unknown voucher method: "${voucher.method}"`);
  }

  for (const payment of input.supplierPayments ?? []) {
    const currency = assertCurrency(payment.currency);
    assertSafeInteger(payment.totalDueMinor, 'supplierPayments.totalDueMinor');
    if (payment.totalDueMinor < 0) {
      throw new RangeError(
        `supplierPayments.totalDueMinor must be non-negative, got ${payment.totalDueMinor}`,
      );
    }
    if (payment.method === 'cash') {
      buckets[currency].expectedCash -= payment.totalDueMinor;
      continue;
    }
    if (payment.method === 'shamcash') {
      buckets[currency].expectedShamCash -= payment.totalDueMinor;
      continue;
    }
    if (
      payment.method === 'card' ||
      payment.method === 'wallet' ||
      payment.method === 'credit' ||
      payment.method === 'points'
    ) {
      continue;
    }
    throw new RangeError(`Unknown payment method: "${payment.method}"`);
  }

  for (const payroll of input.payroll ?? []) {
    assertSafeInteger(payroll.amountMinor, 'payroll.amountMinor');
    if (payroll.amountMinor < 0) {
      throw new RangeError(
        `payroll.amountMinor must be non-negative, got ${payroll.amountMinor}`,
      );
    }
    // Payroll is always USD base.
    if (payroll.method === 'cash') {
      buckets.USD.expectedCash -= payroll.amountMinor;
      continue;
    }
    if (payroll.method === 'shamcash') {
      buckets.USD.expectedShamCash -= payroll.amountMinor;
      continue;
    }
    if (payroll.method === 'card' || payroll.method === 'wallet') {
      continue;
    }
    throw new RangeError(`Unknown payroll method: "${payroll.method}"`);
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

/** Raw `cash_movements` row shape used by {@link computeShiftTotals}. */
export interface ShiftCashMovementDbRow {
  kind: ShiftCashMovementKind;
  currency: string;
  amount_minor: number;
}

/** Raw `vouchers` row shape used by {@link computeShiftTotals} (v4.1). */
export interface ShiftVoucherDbRow {
  kind: string;
  method: string;
  currency: string;
  amount_minor: number;
}

/** Raw `supplier_payments` row shape used by {@link computeShiftTotals} (v4.1). */
export interface ShiftSupplierPaymentDbRow {
  method: string;
  amount_usd_cents: number;
}

/** Raw `payroll_runs` row shape used by {@link computeShiftTotals} (v5.0). */
export interface ShiftPayrollDbRow {
  payment_method: string;
  net_usd_cents: number;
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
    // Effective sale payments (v2/v3): when sale_payments rows exist, each
    // row's applied share moves its own method bucket. v3 cross-currency
    // rows carry their own `currency`; legacy rows keep NULL there and fall
    // back to the sale's payment currency. Legacy sales with no rows fall
    // back to the single legacy payment columns.
    db
      .prepare(
        `SELECT sp.method AS payment_method,
                COALESCE(sp.currency, s.payment_currency) AS payment_currency,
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

  // v3 cash movements (pay_in / pay_out / drop / no_sale). Loaded in its
  // own guarded query so minimal test doubles / pre-0015 fixtures without
  // the table degrade to "no cash movements".
  let movementRows: ShiftCashMovementDbRow[] = [];
  try {
    const movementResult = await db
      .prepare(
        `SELECT kind, currency, amount_minor
           FROM cash_movements
          WHERE shift_id = ?
          ORDER BY id ASC`,
      )
      .bind(shiftId)
      .all();
    movementRows = movementResult.results as ShiftCashMovementDbRow[];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such table|unexpected query/i.test(message)) throw error;
  }

  // v4.1 vouchers (receipt/payment) attached to the shift. Guarded in its
  // own query so pre-0020 fixtures / minimal test doubles degrade to none.
  let voucherRows: ShiftVoucherDbRow[] = [];
  try {
    const voucherResult = await db
      .prepare(
        `SELECT kind, method, currency, amount_minor
           FROM vouchers
          WHERE shift_id = ? AND status = 'active'
          ORDER BY id ASC`,
      )
      .bind(shiftId)
      .all();
    voucherRows = voucherResult.results as ShiftVoucherDbRow[];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such table|no such column|unexpected query/i.test(message)) throw error;
  }

  // v4.1 supplier payments attached to the shift (non-voided, USD base).
  // Contra sale-to-purchase offsets (`offset_sale_id IS NOT NULL`) never touch
  // physical drawers and are always excluded.
  let supplierPaymentRows: ShiftSupplierPaymentDbRow[] = [];
  try {
    const supplierPaymentResult = await db
      .prepare(
        `SELECT method, amount_usd_cents
           FROM supplier_payments
          WHERE shift_id = ? AND voided_at IS NULL AND offset_sale_id IS NULL
          ORDER BY id ASC`,
      )
      .bind(shiftId)
      .all();
    supplierPaymentRows = supplierPaymentResult.results as ShiftSupplierPaymentDbRow[];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such column/i.test(message)) {
      try {
        const legacyResult = await db
          .prepare(
            `SELECT method, amount_usd_cents
               FROM supplier_payments
              WHERE shift_id = ? AND voided_at IS NULL
              ORDER BY id ASC`,
          )
          .bind(shiftId)
          .all();
        supplierPaymentRows = legacyResult.results as ShiftSupplierPaymentDbRow[];
      } catch (legacyError) {
        const legacyMessage =
          legacyError instanceof Error ? legacyError.message : String(legacyError);
        if (!/no such table|no such column|unexpected query/i.test(legacyMessage)) {
          throw legacyError;
        }
      }
    } else if (!/no such table|unexpected query/i.test(message)) {
      throw error;
    }
  }

  // v5.0 posted payroll runs paid from this shift's drawer (USD base). Only
  // `posted` runs count: drafts never touched the drawer and reversed runs
  // were reversed back out. Guarded so pre-0021 fixtures degrade to none.
  let payrollRows: ShiftPayrollDbRow[] = [];
  try {
    const payrollResult = await db
      .prepare(
        `SELECT payment_method, net_usd_cents
           FROM payroll_runs
          WHERE shift_id = ? AND status = 'posted'
          ORDER BY id ASC`,
      )
      .bind(shiftId)
      .all();
    payrollRows = payrollResult.results as ShiftPayrollDbRow[];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such table|no such column|unexpected query/i.test(message)) throw error;
  }

  const floats: Record<CurrencyCode, number> = { USD: 0, TL: 0, SYP: 0 };
  for (const row of floatResult.results as ShiftFloatRow[]) {
    floats[assertCurrency(row.currency)] = row.opening_float_minor;
  }

  return computeExpectedFromRows({
    floats,
    sales: (saleResult.results as ShiftPaymentDbRow[]).map(toInputRow),
    refunds: (refundResult.results as ShiftPaymentDbRow[]).map(toInputRow),
    expenses: (expenseResult.results as ShiftPaymentDbRow[]).map(toInputRow),
    cashMovements: movementRows.map((row) => ({
      kind: row.kind,
      currency: assertCurrency(row.currency),
      amountMinor: row.amount_minor,
    })),
    vouchers: voucherRows.map((row) => ({
      kind: row.kind as ShiftMathVoucherKind,
      method: row.method,
      currency: assertCurrency(row.currency),
      amountMinor: row.amount_minor,
    })),
    supplierPayments: supplierPaymentRows.map((row) => ({
      method: row.method,
      currency: 'USD' as CurrencyCode,
      totalDueMinor: row.amount_usd_cents,
    })),
    payroll: payrollRows.map((row) => ({
      method: row.payment_method,
      amountMinor: row.net_usd_cents,
    })),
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

/**
 * Reports API + CSV export (Task 15 backend, spec §8.5).
 *
 * Every report has exactly ONE implementation, `fetchX(db, params)`, which
 * returns plain rows; the JSON endpoints wrap those rows in a response and
 * `GET /api/reports/export.csv` flattens the same rows, so a CSV can never
 * drift from the screen.
 *
 * Date semantics (owner decision):
 * - Sales are grouped by `sales.business_date` (per-transaction date in the
 *   store timezone, `settings.timezone`).
 * - The `refunds` table has **no `business_date` column** (migration
 *   0001_init.sql), but the refund's own business date is frozen in
 *   `refunds.receipt_snapshot.businessDate` at issue time (M3), so a
 *   later `settings.timezone` change can never move a past refund to a
 *   different day. The SQL `created_at` window stays only a ±1 day
 *   prefilter (`from − 1 day` .. `to + 2 days`, exclusive); the exact
 *   bucket is the snapshot date, falling back to
 *   {@link businessDateInTz}`(created_at, tz)` only when the snapshot
 *   is missing/unreadable.
 * - Purchases have no frozen business date either: the SQL side is a
 *   ±1 day UTC prefilter on `received_at` and the exact bucket is
 *   {@link businessDateInTz}`(received_at, tz)` resolved in JS (M3) —
 *   never SQL `date(received_at)` (UTC).
 * - `from`/`to` are inclusive `YYYY-MM-DD`; when omitted they default to
 *   today in the store timezone. `from > to` is a 400.
 *
 * Money is integer minor units / USD cents everywhere; `marginBps` is
 * integer basis points.
 *
 * Daily bucket semantics (pinned by the endpoint contract):
 * - `grossDueMinor` = Σ `sales.total_due_minor` of the sales on that date
 *   (all statuses, including later-refunded sales) — the cash/ShamCash
 *   amount actually due.
 * - `grossUsdCents` = Σ `sales.net_usd_cents` (the canonical USD value of
 *   the same dues) — the USD counterpart of `grossDueMinor`.
 * - Refunds land in the bucket of the refund's own method/currency on the
 *   refund's business date: `refundsDueMinor` = Σ `refunds.total_due_minor`,
 *   `refundsUsdCents` = Σ `refunds.net_usd_cents`.
 * - `netDueMinor = grossDueMinor − refundsDueMinor` and
 *   `netUsdCents = grossUsdCents − refundsUsdCents` (owner formula:
 *   `net = gross − refunds`).
 * - `count` is the number of sale receipts in the bucket (a refund-only
 *   bucket therefore has count 0).
 *
 * Routes (Routing: `reports.ts` serves `/api/reports` exactly;
 * the thin `reports/[[path]].ts` splat forwards `/api/reports/*` here):
 *
 * - `GET /api/reports/daily?date=` → {@link DailyReport}
 * - `GET /api/reports/profit?from=&to=` → {@link ProfitReport}
 * - `GET /api/reports/top-sellers?from=&to=&limit=` → {@link TopSellerReportRow}[]
 * - `GET /api/reports/stock` → {@link StockReportRow}[]
 * - `GET /api/reports/low-stock` → {@link LowStockReportRow}[]
 * - `GET /api/reports/reconciliation?shiftId=` → {@link ReconciliationReport}
 * - `GET /api/reports/purchases?from=&to=` → {@link PurchaseReportRow}[]
 * - `GET /api/reports/overview?days=` → `ReportOverviewDto` (v2)
 * - `GET /api/reports/dashboard` → `DashboardDto` (v2)
 * - `GET /api/reports/export.csv?type=…&<same params>` → `text/csv`
 *   (v2 adds `products`, `customers`, `sales`, `inventory` alias of
 *   `stock`, `returns`, `expenses`; v3 adds `reorder`, `dead-stock`,
 *   `inventory-age`)
 * - `GET /api/reports/reorder` → {@link ReorderReport} (v3)
 * - `GET /api/reports/dead-stock?days=` → {@link DeadStockReport} (v3)
 * - `GET /api/reports/inventory-age` → {@link InventoryAgeReport} (v3)
 */
import { allocateByLargestRemainder } from '../../shared/money';
import type {
  BaseUnit,
  CategorySliceDto,
  CurrencyCode,
  DashboardDto,
  DayPointDto,
  ExpenseCategory,
  ExpenseDto,
  HourPointDto,
  PaymentMethod,
  PaymentSliceDto,
  PeriodStatsDto,
  ProductDto,
  ProductUnit,
  RefundMethod,
  ReportOverviewDto,
  SaleDto,
  SaleLineDto,
  SalePaymentDto,
  SalePaymentMethod,
  SaleState,
  SaleStatus,
  SecondaryUnit,
  ShiftCurrencyTotalDto,
  ShopSnapshot,
  TopProductDto,
} from '../../shared/types';
import { buildCsv } from '../../shared/csv';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { cogsReversalForReturn } from './_lib/returns';
import {
  CURRENCY_ORDER,
  businessDateInTz,
  computeShiftTotals,
  storeTimezone,
} from './_lib/shiftMath';
import { DEFAULT_UNIT_FACTORS, SECONDARY_UNIT_KEYS, loadProductFactors } from './_lib/units';

export interface ReportsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface ReportsContext {
  request: Request;
  env: ReportsEnv;
  params?: Record<string, string>;
  data?: { actor?: { email?: string } } & Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* Shared dates + params                                              */
/* ------------------------------------------------------------------ */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Parse an optional `YYYY-MM-DD` query param; `null` means absent. */
function parseDateParam(
  raw: string | null,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw.trim() === '') return { ok: true, value: null };
  const value = raw.trim();
  if (!DATE_PATTERN.test(value) || !isCalendarDate(value)) return { ok: false };
  return { ok: true, value };
}

/** `YYYY-MM-DD` shifted by whole UTC days (calendar arithmetic only). */
function addDays(date: string, delta: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + delta);
  return base.toISOString().slice(0, 10);
}

/** Today's business date in the store timezone. */
async function storeToday(db: DatabaseHandle): Promise<string> {
  return businessDateInTz(new Date(), await storeTimezone(db));
}

interface DateRange {
  from: string;
  to: string;
}

/**
 * Resolve `from`/`to` for range reports: each defaults to today; both are
 * validated as calendar dates and ordered. Returns a ready 400 response on
 * failure.
 */
async function resolveRange(
  db: DatabaseHandle,
  url: URL,
): Promise<{ ok: true; range: DateRange; today: string } | { ok: false; response: Response }> {
  const today = await storeToday(db);
  const from = parseDateParam(url.searchParams.get('from'));
  if (!from.ok) {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'from must be a YYYY-MM-DD date'),
    };
  }
  const to = parseDateParam(url.searchParams.get('to'));
  if (!to.ok) {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'to must be a YYYY-MM-DD date'),
    };
  }
  const range: DateRange = { from: from.value ?? today, to: to.value ?? today };
  if (range.from > range.to) {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'from must not be after to', range),
    };
  }
  return { ok: true, range, today };
}

/** `limit` query param: default 10, clamped to 1..100. */
function parseLimit(raw: string | null): { ok: true; value: number } | { ok: false } {
  if (raw === null || raw.trim() === '') return { ok: true, value: 10 };
  const value = Number(raw);
  if (!Number.isInteger(value)) return { ok: false };
  return { ok: true, value: Math.min(100, Math.max(1, value)) };
}

/* ------------------------------------------------------------------ */
/* Refund date resolution (no refunds.business_date column)           */
/* ------------------------------------------------------------------ */

interface RefundWindowRow {
  id: number;
  sale_id: number;
  created_at: string;
  payment_method: string;
  refund_method: string | null;
  payment_currency: string;
  total_due_minor: number;
  net_usd_cents: number;
  receipt_snapshot: string | null;
}

const REFUND_WINDOW_SELECT = `
  SELECT id, sale_id, created_at, payment_method, refund_method, payment_currency,
         total_due_minor, net_usd_cents, receipt_snapshot
    FROM refunds`;

/**
 * Refund business date (M3): the date frozen in
 * `refunds.receipt_snapshot.businessDate` at issue time, so reports
 * stay stable when `settings.timezone` changes later. The snapshot is
 * parsed defensively — only a real calendar `YYYY-MM-DD` is trusted;
 * anything missing/unreadable falls back to {@link businessDateInTz}
 * on `created_at` in the *current* store timezone.
 */
function refundBusinessDate(row: RefundWindowRow, timeZone: string): string {
  if (typeof row.receipt_snapshot === 'string') {
    try {
      const parsed: unknown = JSON.parse(row.receipt_snapshot);
      if (typeof parsed === 'object' && parsed !== null) {
        const frozen = (parsed as Record<string, unknown>).businessDate;
        if (typeof frozen === 'string' && DATE_PATTERN.test(frozen) && isCalendarDate(frozen)) {
          return frozen;
        }
      }
    } catch {
      // Unreadable snapshot: fall through to the created_at fallback.
    }
  }
  return businessDateInTz(new Date(row.created_at), timeZone);
}

/**
 * Refunds whose business date falls in `[from, to]`. The SQL window is
 * only a ±1 day UTC prefilter on `created_at` (the frozen snapshot
 * date can sit at most a day from the UTC date); the exact bucket is
 * {@link refundBusinessDate} resolved in JS.
 */
async function fetchRefundsInRange(
  db: DatabaseHandle,
  from: string,
  to: string,
  timeZone: string,
): Promise<RefundWindowRow[]> {
  const lower = `${addDays(from, -1)}T00:00:00Z`;
  const upper = `${addDays(to, 2)}T00:00:00Z`;
  const { results } = await db
    .prepare(`${REFUND_WINDOW_SELECT} WHERE created_at >= ? AND created_at < ? ORDER BY id ASC`)
    .bind(lower, upper)
    .all<RefundWindowRow>();

  return results.filter((row) => {
    const date = refundBusinessDate(row, timeZone);
    return date >= from && date <= to;
  });
}

interface RefundItemCostRow {
  refund_id: number;
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  qty: number;
  refund_usd_cents: number;
  cost_usd_cents: number;
  restock: number;
}

/** Per-line return rows (1.4 refund_items) for a set of refund ids. */
async function loadRefundItemCosts(
  db: DatabaseHandle,
  refundIds: number[],
): Promise<Map<number, RefundItemCostRow[]>> {
  const byRefund = new Map<number, RefundItemCostRow[]>();
  for (let index = 0; index < refundIds.length; index += 90) {
    const chunk = refundIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT refund_id, product_id, sku, name_en, name_ar, qty,
                refund_usd_cents, cost_usd_cents, restock
           FROM refund_items
          WHERE refund_id IN (${placeholders})`,
      )
      .bind(...chunk)
      .all<RefundItemCostRow>();
    for (const row of results) {
      const list = byRefund.get(row.refund_id);
      if (list) list.push(row);
      else byRefund.set(row.refund_id, [row]);
    }
  }
  return byRefund;
}

/* ------------------------------------------------------------------ */
/* 1. Daily sales                                                     */
/* ------------------------------------------------------------------ */

export type DailyPaymentMethod = PaymentMethod | SalePaymentMethod | RefundMethod;

export interface DailyBucket {
  paymentMethod: DailyPaymentMethod;
  paymentCurrency: CurrencyCode;
  grossDueMinor: number;
  refundsDueMinor: number;
  netDueMinor: number;
  grossUsdCents: number;
  refundsUsdCents: number;
  netUsdCents: number;
  count: number;
}

export interface DailyTotalsUsd {
  grossUsdCents: number;
  refundsUsdCents: number;
  netUsdCents: number;
  receiptCount: number;
}

export interface DailyReport {
  date: string;
  receiptCount: number;
  buckets: DailyBucket[];
  totalsUsd: DailyTotalsUsd;
}

interface DailySaleRow {
  id: number;
  payment_method: string;
  payment_currency: string;
  total_due_minor: number;
  net_usd_cents: number;
}

interface DailySalePaymentRow {
  sale_id: number;
  method: string;
  amount_payment_minor: number;
  usd_cents: number;
}

const METHOD_RANK: Record<string, number> = {
  cash: 0,
  shamcash: 1,
  card: 2,
  wallet: 3,
  credit: 4,
  points: 5,
};

function currencyRank(currency: string): number {
  const index = (CURRENCY_ORDER as readonly string[]).indexOf(currency);
  return index === -1 ? CURRENCY_ORDER.length : index;
}

/**
 * Daily report for one business date (all sale statuses count gross).
 *
 * v2: sales with effective `sale_payments` rows are bucketed per payment
 * row (method + applied minor + applied USD cents); legacy sales without
 * payment rows keep the original single-method bucketing. Refunds use
 * their effective method (`COALESCE(refund_method, payment_method)`).
 * `count` is the number of distinct sale receipts appearing in the bucket,
 * while `receiptCount` stays the number of sales receipts on the date.
 */
export async function fetchDaily(
  db: DatabaseHandle,
  date: string,
  timeZone: string,
): Promise<DailyReport> {
  const [salesResult, paymentResult, refunds] = await Promise.all([
    db
      .prepare(
        `SELECT id, payment_method, payment_currency, total_due_minor, net_usd_cents
           FROM sales
          WHERE business_date = ?`,
      )
      .bind(date)
      .all<DailySaleRow>(),
    db
      .prepare(
        `SELECT sp.sale_id, sp.method, sp.amount_payment_minor, sp.usd_cents
           FROM sale_payments sp
           JOIN sales s ON s.id = sp.sale_id
          WHERE s.business_date = ?
          ORDER BY sp.id ASC`,
      )
      .bind(date)
      .all<DailySalePaymentRow>(),
    fetchRefundsInRange(db, date, date, timeZone),
  ]);

  const paymentsBySale = new Map<number, DailySalePaymentRow[]>();
  for (const row of paymentResult.results) {
    const list = paymentsBySale.get(row.sale_id);
    if (list) list.push(row);
    else paymentsBySale.set(row.sale_id, [row]);
  }

  interface BucketAccumulator {
    bucket: DailyBucket;
    saleIds: Set<number>;
  }
  const buckets = new Map<string, BucketAccumulator>();
  const keyOf = (method: string, currency: string): string => `${method}|${currency}`;
  const bucketFor = (method: string, currency: string): BucketAccumulator => {
    const key = keyOf(method, currency);
    let entry = buckets.get(key);
    if (!entry) {
      entry = {
        bucket: {
          paymentMethod: method as DailyPaymentMethod,
          paymentCurrency: currency as CurrencyCode,
          grossDueMinor: 0,
          refundsDueMinor: 0,
          netDueMinor: 0,
          grossUsdCents: 0,
          refundsUsdCents: 0,
          netUsdCents: 0,
          count: 0,
        },
        saleIds: new Set<number>(),
      };
      buckets.set(key, entry);
    }
    return entry;
  };

  for (const sale of salesResult.results) {
    const paymentRows = paymentsBySale.get(sale.id);
    if (paymentRows && paymentRows.length > 0) {
      for (const payment of paymentRows) {
        const entry = bucketFor(payment.method, sale.payment_currency);
        entry.bucket.grossDueMinor += payment.amount_payment_minor;
        entry.bucket.grossUsdCents += payment.usd_cents;
        entry.saleIds.add(sale.id);
      }
    } else {
      const entry = bucketFor(sale.payment_method, sale.payment_currency);
      entry.bucket.grossDueMinor += sale.total_due_minor;
      entry.bucket.grossUsdCents += sale.net_usd_cents;
      entry.saleIds.add(sale.id);
    }
  }

  for (const refund of refunds) {
    const method = refund.refund_method ?? refund.payment_method;
    const entry = bucketFor(method, refund.payment_currency);
    entry.bucket.refundsDueMinor += refund.total_due_minor;
    entry.bucket.refundsUsdCents += refund.net_usd_cents;
  }

  const ordered = [...buckets.values()]
    .map(({ bucket, saleIds }) => ({
      ...bucket,
      count: saleIds.size,
      netDueMinor: bucket.grossDueMinor - bucket.refundsDueMinor,
      netUsdCents: bucket.grossUsdCents - bucket.refundsUsdCents,
    }))
    .sort(
      (a, b) =>
        (METHOD_RANK[a.paymentMethod] ?? 9) - (METHOD_RANK[b.paymentMethod] ?? 9) ||
        currencyRank(a.paymentCurrency) - currencyRank(b.paymentCurrency),
    );

  const totalsUsd = ordered.reduce<DailyTotalsUsd>(
    (totals, bucket) => ({
      grossUsdCents: totals.grossUsdCents + bucket.grossUsdCents,
      refundsUsdCents: totals.refundsUsdCents + bucket.refundsUsdCents,
      netUsdCents: totals.netUsdCents + bucket.netUsdCents,
      receiptCount: totals.receiptCount,
    }),
    {
      grossUsdCents: 0,
      refundsUsdCents: 0,
      netUsdCents: 0,
      receiptCount: 0,
    },
  );

  const receiptCount = salesResult.results.length;
  totalsUsd.receiptCount = receiptCount;

  return { date, receiptCount, buckets: ordered, totalsUsd };
}

/* ------------------------------------------------------------------ */
/* 2. Profit                                                          */
/* ------------------------------------------------------------------ */

export interface ProfitDay {
  date: string;
  netRevenueUsdCents: number;
  costUsdCents: number;
  /** Revenue minus cost of goods, before operating expenses. */
  grossProfitUsdCents: number;
  /** Non-voided drawer expenses dated on this business day. */
  expensesUsdCents: number;
  /** Gross profit minus operating expenses. */
  profitUsdCents: number;
}

export interface ProfitReport {
  from: string;
  to: string;
  netRevenueUsdCents: number;
  costUsdCents: number;
  grossProfitUsdCents: number;
  expensesUsdCents: number;
  profitUsdCents: number;
  marginBps: number;
  byDay: ProfitDay[];
}

interface SaleLineCostRow {
  qty: number;
  unit_cost_usd_cents: number;
  net_line_total_usd_cents: number;
}

interface DailyMoneyAccumulator {
  netRevenueUsdCents: number;
  costUsdCents: number;
  expensesUsdCents: number;
}

/**
 * Profit over `[from, to]`: net revenue from sale-line nets minus cost
 * snapshots (`qty × unit_cost`), with every refund in the range reversing
 * its ORIGINAL sale's line nets/costs on the refund's business date.
 */
export async function fetchProfit(
  db: DatabaseHandle,
  from: string,
  to: string,
  timeZone: string,
): Promise<ProfitReport> {
  const days = new Map<string, DailyMoneyAccumulator>();
  const dayFor = (date: string): DailyMoneyAccumulator => {
    let day = days.get(date);
    if (!day) {
      day = { netRevenueUsdCents: 0, costUsdCents: 0, expensesUsdCents: 0 };
      days.set(date, day);
    }
    return day;
  };

  const salesResult = await db
    .prepare(
      `SELECT s.business_date AS date,
              si.base_qty AS qty, si.unit_cost_usd_cents, si.net_line_total_usd_cents
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id
        WHERE s.business_date >= ? AND s.business_date <= ?`,
    )
    .bind(from, to)
    .all<SaleLineCostRow & { date: string }>();

  for (const row of salesResult.results) {
    const day = dayFor(row.date);
    day.netRevenueUsdCents += row.net_line_total_usd_cents;
    day.costUsdCents += row.qty * row.unit_cost_usd_cents;
  }

  const refunds = await fetchRefundsInRange(db, from, to, timeZone);
  const refundItemsByRefund = await loadRefundItemCosts(
    db,
    refunds.map((refund) => refund.id),
  );

  for (const refund of refunds) {
    const day = dayFor(refundBusinessDate(refund, timeZone));
    for (const item of refundItemsByRefund.get(refund.id) ?? []) {
      day.netRevenueUsdCents -= item.refund_usd_cents;
      day.costUsdCents -= cogsReversalForReturn(item.cost_usd_cents, item.restock === 1);
    }
  }

  const expenseResult = await db
    .prepare(
      `SELECT business_date AS date,
              COALESCE(SUM(amount_usd_cents), 0) AS expenses_usd_cents
         FROM expenses
        WHERE voided_at IS NULL AND business_date >= ? AND business_date <= ?
        GROUP BY business_date`,
    )
    .bind(from, to)
    .all<{ date: string; expenses_usd_cents: number }>();
  for (const row of expenseResult.results) {
    const day = dayFor(row.date);
    day.expensesUsdCents += row.expenses_usd_cents;
  }

  const byDay: ProfitDay[] = [...days.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, day]) => {
      const grossProfitUsdCents = day.netRevenueUsdCents - day.costUsdCents;
      return {
        date,
        netRevenueUsdCents: day.netRevenueUsdCents,
        costUsdCents: day.costUsdCents,
        grossProfitUsdCents,
        expensesUsdCents: day.expensesUsdCents,
        profitUsdCents: grossProfitUsdCents - day.expensesUsdCents,
      };
    });

  const netRevenueUsdCents = byDay.reduce((sum, day) => sum + day.netRevenueUsdCents, 0);
  const costUsdCents = byDay.reduce((sum, day) => sum + day.costUsdCents, 0);
  const grossProfitUsdCents = netRevenueUsdCents - costUsdCents;
  const expensesUsdCents = byDay.reduce((sum, day) => sum + day.expensesUsdCents, 0);
  const profitUsdCents = grossProfitUsdCents - expensesUsdCents;
  const marginBps =
    netRevenueUsdCents === 0 ? 0 : Math.trunc((profitUsdCents * 10000) / netRevenueUsdCents);

  return {
    from,
    to,
    netRevenueUsdCents,
    costUsdCents,
    grossProfitUsdCents,
    expensesUsdCents,
    profitUsdCents,
    marginBps,
    byDay,
  };
}

/* ------------------------------------------------------------------ */
/* 3. Top sellers                                                     */
/* ------------------------------------------------------------------ */

export interface TopSellerReportRow {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qtySold: number;
  netUsdCents: number;
  profitUsdCents: number;
}

interface TopSellerLineRow {
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  qty: number;
  unit_cost_usd_cents: number;
  net_line_total_usd_cents: number;
}

interface TopSellerAccumulator {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qtySold: number;
  netUsdCents: number;
  costUsdCents: number;
}

/**
 * Top sellers by quantity, tie-broken by profit (both descending), then SKU
 * for determinism. Quantity is gross sold in range minus refunded quantity,
 * the reversal attributed to the refund's business date. Names/SKU come
 * from the `sale_items` snapshot (the newest in-range sale line wins).
 */
export async function fetchTopSellers(
  db: DatabaseHandle,
  from: string,
  to: string,
  timeZone: string,
  limit: number,
): Promise<TopSellerReportRow[]> {
  const accumulators = new Map<number, TopSellerAccumulator>();
  const accumulatorFor = (row: TopSellerLineRow): TopSellerAccumulator => {
    let accumulator = accumulators.get(row.product_id);
    if (!accumulator) {
      accumulator = {
        productId: row.product_id,
        sku: row.sku,
        nameEn: normalizeText(row.name_en),
        nameAr: normalizeText(row.name_ar),
        qtySold: 0,
        netUsdCents: 0,
        costUsdCents: 0,
      };
      accumulators.set(row.product_id, accumulator);
    }
    // Snapshot names from the newest line seen (rows are ascending).
    accumulator.sku = row.sku;
    accumulator.nameEn = normalizeText(row.name_en);
    accumulator.nameAr = normalizeText(row.name_ar);
    return accumulator;
  };

  const salesResult = await db
    .prepare(
      `SELECT si.product_id, si.sku, si.name_en, si.name_ar, si.base_qty AS qty,
              si.unit_cost_usd_cents, si.net_line_total_usd_cents
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id
        WHERE s.business_date >= ? AND s.business_date <= ?
        ORDER BY s.business_date ASC, si.sale_id ASC, si.id ASC`,
    )
    .bind(from, to)
    .all<TopSellerLineRow>();

  for (const row of salesResult.results) {
    const accumulator = accumulatorFor(row);
    accumulator.qtySold += row.qty;
    accumulator.netUsdCents += row.net_line_total_usd_cents;
    accumulator.costUsdCents += row.qty * row.unit_cost_usd_cents;
  }

  const refunds = await fetchRefundsInRange(db, from, to, timeZone);
  const refundItemsByRefund = await loadRefundItemCosts(
    db,
    refunds.map((refund) => refund.id),
  );

  for (const refund of refunds) {
    for (const item of refundItemsByRefund.get(refund.id) ?? []) {
      const accumulator = accumulatorFor({
        product_id: item.product_id,
        sku: item.sku,
        name_en: item.name_en,
        name_ar: item.name_ar,
        qty: item.qty,
        unit_cost_usd_cents: 0,
        net_line_total_usd_cents: 0,
      });
      accumulator.qtySold -= item.qty;
      accumulator.netUsdCents -= item.refund_usd_cents;
      accumulator.costUsdCents -= cogsReversalForReturn(item.cost_usd_cents, item.restock === 1);
    }
  }

  return [...accumulators.values()]
    .map<TopSellerReportRow>((accumulator) => ({
      productId: accumulator.productId,
      sku: accumulator.sku,
      nameEn: accumulator.nameEn,
      nameAr: accumulator.nameAr,
      qtySold: accumulator.qtySold,
      netUsdCents: accumulator.netUsdCents,
      profitUsdCents: accumulator.netUsdCents - accumulator.costUsdCents,
    }))
    .sort(
      (a, b) =>
        b.qtySold - a.qtySold ||
        b.profitUsdCents - a.profitUsdCents ||
        a.sku.localeCompare(b.sku),
    )
    .slice(0, limit);
}

/* ------------------------------------------------------------------ */
/* 4/5. Stock + low stock                                             */
/* ------------------------------------------------------------------ */

export type StockStatus = 'in' | 'low' | 'out';

export interface StockReportRow {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  categoryId: number | null;
  binLabel: string | null;
  onHand: number;
  unit: string;
  costUsdCents: number;
  stockValueUsdCents: number;
  status: StockStatus;
}

export interface LowStockReportRow extends StockReportRow {
  reorderPoint: number;
  lowStockThreshold: number | null;
  effectiveThreshold: number;
}

interface StockDbRow {
  id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  category_id: number | null;
  bin_label: string | null;
  on_hand: number;
  reorder_point: number;
  unit: string;
  base_unit: string;
  cost_usd_cents: number;
  low_stock_threshold: number | null;
}

const STOCK_SELECT = `
  SELECT id, sku, name_en, name_ar, category_id, bin_label, on_hand,
         reorder_point, unit, base_unit, cost_usd_cents, low_stock_threshold
    FROM products
   WHERE active = 1`;

/**
 * Spec §3 C14 / SCHEMA effective threshold: out = `on_hand <= 0`,
 * low = `0 < on_hand <= threshold`, else in. Callers pass the effective
 * threshold (see {@link effectiveLowStockThreshold}).
 */
export function stockStatus(onHand: number, reorderPoint: number): StockStatus {
  if (onHand <= 0) return 'out';
  if (onHand <= reorderPoint) return 'low';
  return 'in';
}

/**
 * Effective low-stock threshold (SCHEMA.md):
 * `COALESCE(low_stock_threshold, reorder_point > 0 ? reorder_point :
 * global low_stock_threshold)`. With default global 0 and reorder_point 0
 * this reproduces legacy behavior exactly.
 */
export function effectiveLowStockThreshold(
  lowStockThreshold: number | null | undefined,
  reorderPoint: number,
  globalThreshold: number,
): number {
  if (typeof lowStockThreshold === 'number' && Number.isFinite(lowStockThreshold)) {
    return lowStockThreshold;
  }
  if (reorderPoint > 0) return reorderPoint;
  return globalThreshold > 0 ? globalThreshold : 0;
}

/** Read `settings.low_stock_threshold` (non-negative int; fallback 0). */
async function globalLowStockThreshold(db: DatabaseHandle): Promise<number> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'low_stock_threshold'")
    .bind()
    .first<{ value: string }>();
  const value = Number((row?.value ?? '').trim());
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function toStockRow(row: StockDbRow, globalThreshold: number): StockReportRow {
  const threshold = effectiveLowStockThreshold(
    row.low_stock_threshold,
    row.reorder_point,
    globalThreshold,
  );
  return {
    productId: row.id,
    sku: row.sku,
    nameEn: normalizeText(row.name_en),
    nameAr: normalizeText(row.name_ar),
    categoryId: row.category_id,
    binLabel: normalizeText(row.bin_label),
    onHand: row.on_hand,
    unit: row.base_unit === 'kg' ? 'kg' : 'piece',
    costUsdCents: row.cost_usd_cents,
    stockValueUsdCents: row.on_hand * row.cost_usd_cents,
    status: stockStatus(row.on_hand, threshold),
  };
}

/** Active products, ordered by SKU (case-insensitive). */
export async function fetchStock(db: DatabaseHandle): Promise<StockReportRow[]> {
  const [globalThreshold, { results }] = await Promise.all([
    globalLowStockThreshold(db),
    db
      .prepare(`${STOCK_SELECT} ORDER BY sku COLLATE NOCASE ASC, id ASC`)
      .all<StockDbRow>(),
  ]);
  return results.map((row) => toStockRow(row, globalThreshold));
}

/**
 * Low-stock/reorder list: `status` low or out (C14), out-of-stock first,
 * then `onHand` ascending, then SKU.
 */
export async function fetchLowStock(db: DatabaseHandle): Promise<LowStockReportRow[]> {
  const [globalThreshold, { results }] = await Promise.all([
    globalLowStockThreshold(db),
    db
      .prepare(`${STOCK_SELECT} ORDER BY sku COLLATE NOCASE ASC, id ASC`)
      .all<StockDbRow>(),
  ]);

  return results
    .map<LowStockReportRow>((row) => {
      const effectiveThreshold = effectiveLowStockThreshold(
        row.low_stock_threshold,
        row.reorder_point,
        globalThreshold,
      );
      return {
        ...toStockRow(row, globalThreshold),
        reorderPoint: row.reorder_point,
        lowStockThreshold: row.low_stock_threshold,
        effectiveThreshold,
      };
    })
    .filter((row) => row.status === 'low' || row.status === 'out')
    .sort(
      (a, b) =>
        Number(a.status === 'out' ? 0 : 1) - Number(b.status === 'out' ? 0 : 1) ||
        a.onHand - b.onHand ||
        a.sku.localeCompare(b.sku),
    );
}

/* ------------------------------------------------------------------ */
/* 6. Reconciliation                                                  */
/* ------------------------------------------------------------------ */

export interface ReconciliationReport {
  shiftId: number;
  businessDate: string;
  status: 'open' | 'closed';
  openedAt: string;
  closedAt: string | null;
  currencyTotals: ShiftCurrencyTotalDto[];
}

export type ReconciliationResult =
  | { ok: true; report: ReconciliationReport }
  | { ok: false; code: 'NO_SHIFT' | 'SHIFT_NOT_FOUND'; message: string; details?: unknown };

interface ShiftDbRow {
  id: number;
  business_date: string;
  status: 'open' | 'closed';
  opened_at: string;
  closed_at: string | null;
}

interface ShiftTotalDbRow {
  currency: string;
  opening_float_minor: number;
  expected_cash_minor: number | null;
  counted_cash_minor: number | null;
  variance_cash_minor: number | null;
  expected_shamcash_minor: number | null;
  counted_shamcash_minor: number | null;
  variance_shamcash_minor: number | null;
}

/**
 * Reconciliation for one shift (default: most recently closed). Closed
 * shifts read their frozen snapshot; an open shift computes expected
 * buckets live through {@link computeShiftTotals} (counted/variance null) —
 * the same code path as shift close.
 */
export async function fetchReconciliation(
  db: DatabaseHandle,
  shiftIdParam: number | null,
): Promise<ReconciliationResult> {
  let shift: ShiftDbRow | null;
  if (shiftIdParam !== null) {
    shift = await db
      .prepare(
        `SELECT id, business_date, status, opened_at, closed_at
           FROM shifts WHERE id = ?`,
      )
      .bind(shiftIdParam)
      .first<ShiftDbRow>();
    if (!shift) {
      return {
        ok: false,
        code: 'SHIFT_NOT_FOUND',
        message: 'Shift not found',
        details: { shiftId: shiftIdParam },
      };
    }
  } else {
    shift = await db
      .prepare(
        `SELECT id, business_date, status, opened_at, closed_at
           FROM shifts
          WHERE status = 'closed'
          ORDER BY closed_at DESC, id DESC
          LIMIT 1`,
      )
      .bind()
      .first<ShiftDbRow>();
    if (!shift) {
      return { ok: false, code: 'NO_SHIFT', message: 'No closed shift to reconcile' };
    }
  }

  const totalsResult = await db
    .prepare(
      `SELECT currency, opening_float_minor,
              expected_cash_minor, counted_cash_minor, variance_cash_minor,
              expected_shamcash_minor, counted_shamcash_minor, variance_shamcash_minor
         FROM shift_currency_totals
        WHERE shift_id = ?`,
    )
    .bind(shift.id)
    .all<ShiftTotalDbRow>();
  const byCurrency = new Map(totalsResult.results.map((row) => [row.currency, row]));

  const liveExpected =
    shift.status === 'open' ? await computeShiftTotals(db, shift.id) : null;

  const currencyTotals: ShiftCurrencyTotalDto[] = CURRENCY_ORDER.map((currency) => {
    const row = byCurrency.get(currency);
    if (liveExpected) {
      return {
        currency,
        openingFloatMinor: row?.opening_float_minor ?? 0,
        expectedCashMinor: liveExpected[currency].expectedCash,
        countedCashMinor: null,
        varianceCashMinor: null,
        expectedShamCashMinor: liveExpected[currency].expectedShamCash,
        countedShamCashMinor: null,
        varianceShamCashMinor: null,
      };
    }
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
  });

  return {
    ok: true,
    report: {
      shiftId: shift.id,
      businessDate: shift.business_date,
      status: shift.status,
      openedAt: shift.opened_at,
      closedAt: shift.closed_at,
      currencyTotals,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 7. Purchase history                                                */
/* ------------------------------------------------------------------ */

export interface PurchaseReportRow {
  id: number;
  receivedAt: string;
  supplierId: number;
  supplierName: string;
  invoiceRef: string | null;
  totalCostUsdCents: number;
  actor: string | null;
  lineCount: number;
  totalQty: number;
}

interface PurchaseReportDbRow {
  id: number;
  received_at: string;
  supplier_id: number;
  supplier_name: string;
  invoice_ref: string | null;
  total_cost_usd_cents: number;
  actor: string | null;
  line_count: number;
  total_qty: number;
}

/**
 * Receiving history in `[from, to]`, newest first. Purchases carry no
 * frozen business date, so the SQL side is a ±1 day UTC prefilter on
 * `received_at` and the exact bucket is
 * {@link businessDateInTz}`(received_at, tz)` resolved in JS (M3) —
 * never SQL `date(received_at)`, which is UTC and would mis-bucket
 * receipts near local midnight. `timeZone` defaults to the store
 * timezone when omitted (handlers always pass it explicitly).
 */
export async function fetchPurchases(
  db: DatabaseHandle,
  from: string,
  to: string,
  timeZone?: string,
): Promise<PurchaseReportRow[]> {
  const tz = timeZone ?? (await storeTimezone(db));
  const lower = `${addDays(from, -1)}T00:00:00Z`;
  const upper = `${addDays(to, 2)}T00:00:00Z`;
  const { results } = await db
    .prepare(
      `SELECT p.id, p.received_at, p.supplier_id, s.name AS supplier_name,
              p.invoice_ref, p.total_cost_usd_cents, p.actor,
              (SELECT COUNT(*) FROM purchase_items pi WHERE pi.purchase_id = p.id)
                AS line_count,
              (SELECT COALESCE(SUM(pi.base_qty), 0) FROM purchase_items pi
                WHERE pi.purchase_id = p.id) AS total_qty
         FROM purchases p
         JOIN suppliers s ON s.id = p.supplier_id
        WHERE p.received_at >= ? AND p.received_at < ?
        ORDER BY p.received_at DESC, p.id DESC`,
    )
    .bind(lower, upper)
    .all<PurchaseReportDbRow>();

  return results
    .filter((row) => {
      const instant = new Date(row.received_at);
      if (Number.isNaN(instant.getTime())) return false;
      const date = businessDateInTz(instant, tz);
      return date >= from && date <= to;
    })
    .map((row) => ({
      id: row.id,
      receivedAt: row.received_at,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      invoiceRef: normalizeText(row.invoice_ref),
      totalCostUsdCents: row.total_cost_usd_cents,
      actor: row.actor,
      lineCount: row.line_count,
      totalQty: row.total_qty,
    }));
}

/* ------------------------------------------------------------------ */
/* 8. Overview + dashboard (v2)                                       */
/* ------------------------------------------------------------------ */

/** Half-up integer division on magnitude (negative halves round away from zero). */
export function roundDiv(numerator: number, denominator: number): number {
  if (denominator === 0) return 0;
  const negative = (numerator < 0) !== (denominator < 0);
  let n = BigInt(Math.abs(Math.trunc(numerator)));
  const d = BigInt(Math.abs(Math.trunc(denominator)));
  let quotient = n / d;
  const remainder = n % d;
  if (remainder * 2n >= d) quotient += 1n;
  const result = Number(quotient);
  return negative ? -result : result;
}

export interface OverviewSaleRow {
  id: number;
  businessDate: string;
  createdAt: string;
  netUsdCents: number;
  taxUsdCents: number;
  discountUsdCents: number;
  paymentMethod: string;
}

export interface OverviewSaleLineRow {
  saleId: number;
  businessDate: string;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  baseQty: number;
  unitCostUsdCents: number;
  netLineTotalUsdCents: number;
  netExTaxUsdCents: number | null;
  taxUsdCents: number;
}

export interface OverviewRefundRow {
  id: number;
  businessDate: string;
  createdAt: string;
  netUsdCents: number;
  taxUsdCents: number;
  paymentMethod: string;
  refundMethod: string | null;
}

export interface OverviewRefundItemRow {
  refundId: number;
  businessDate: string;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qty: number;
  refundUsdCents: number;
  taxUsdCents: number;
  costUsdCents: number;
  restock: boolean;
}

export interface OverviewSalePaymentRow {
  saleId: number;
  method: string;
  usdCents: number;
}

export interface OverviewExpenseRow {
  businessDate: string;
  amountUsdCents: number;
}

export interface ProductCategoryInfo {
  categoryId: number | null;
  nameEn: string | null;
  nameAr: string | null;
  color: string | null;
}

/** Per-day ledger feeding both the period summary and the sales series. */
export interface DailyLedgerDay {
  salesNet: number;
  refundsNet: number;
  salesTax: number;
  refundsTax: number;
  discounts: number;
  orders: number;
  saleCogs: number;
  refundCogs: number;
  expenses: number;
  saleQty: number;
  refundQty: number;
}

function emptyLedgerDay(): DailyLedgerDay {
  return {
    salesNet: 0,
    refundsNet: 0,
    salesTax: 0,
    refundsTax: 0,
    discounts: 0,
    orders: 0,
    saleCogs: 0,
    refundCogs: 0,
    expenses: 0,
    saleQty: 0,
    refundQty: 0,
  };
}

/** Net sale-line USD excluding tax (legacy rows fall back to net line total). */
function lineNetExTax(line: OverviewSaleLineRow): number {
  if (typeof line.netExTaxUsdCents === 'number') return line.netExTaxUsdCents;
  return line.netLineTotalUsdCents - line.taxUsdCents;
}

/** Refund line net excluding tax. */
function refundItemNetExTax(item: OverviewRefundItemRow): number {
  return item.refundUsdCents - item.taxUsdCents;
}

/**
 * Pure ledger build: bucket sales, sale lines, refunds, refund items and
 * non-voided expenses by their business date (`YYYY-MM-DD`).
 *
 * Refund COGS follows the existing returns rule: only restocked lines
 * reverse cost (`cogsReversalForReturn`), matching `fetchProfit`.
 */
export function buildDailyLedger(
  sales: readonly OverviewSaleRow[],
  saleLines: readonly OverviewSaleLineRow[],
  refunds: readonly OverviewRefundRow[],
  refundItems: readonly OverviewRefundItemRow[],
  expenses: readonly OverviewExpenseRow[],
): Map<string, DailyLedgerDay> {
  const ledger = new Map<string, DailyLedgerDay>();
  const dayFor = (date: string): DailyLedgerDay => {
    let day = ledger.get(date);
    if (!day) {
      day = emptyLedgerDay();
      ledger.set(date, day);
    }
    return day;
  };

  for (const sale of sales) {
    const day = dayFor(sale.businessDate);
    day.salesNet += sale.netUsdCents;
    day.salesTax += sale.taxUsdCents;
    day.discounts += sale.discountUsdCents;
    day.orders += 1;
  }
  for (const line of saleLines) {
    const day = dayFor(line.businessDate);
    day.saleCogs += line.baseQty * line.unitCostUsdCents;
    day.saleQty += line.baseQty;
  }
  for (const refund of refunds) {
    const day = dayFor(refund.businessDate);
    day.refundsNet += refund.netUsdCents;
    day.refundsTax += refund.taxUsdCents;
  }
  for (const item of refundItems) {
    const day = dayFor(item.businessDate);
    day.refundCogs += cogsReversalForReturn(item.costUsdCents, item.restock);
    day.refundQty += item.qty;
  }
  for (const expense of expenses) {
    const day = dayFor(expense.businessDate);
    day.expenses += expense.amountUsdCents;
  }

  return ledger;
}

/** Aggregate a ledger into `PeriodStatsDto` (API.md formulas). */
export function summarizeLedger(
  ledger: ReadonlyMap<string, DailyLedgerDay> | readonly DailyLedgerDay[],
): PeriodStatsDto {
  const values: readonly DailyLedgerDay[] = Array.isArray(ledger)
    ? ledger
    : [...(ledger as ReadonlyMap<string, DailyLedgerDay>).values()];

  let grossSales = 0;
  let refunds = 0;
  let salesTax = 0;
  let refundsTax = 0;
  let discounts = 0;
  let orders = 0;
  let saleCogs = 0;
  let refundCogs = 0;
  let expenses = 0;
  let saleQty = 0;
  let refundQty = 0;
  for (const day of values) {
    grossSales += day.salesNet;
    refunds += day.refundsNet;
    salesTax += day.salesTax;
    refundsTax += day.refundsTax;
    discounts += day.discounts;
    orders += day.orders;
    saleCogs += day.saleCogs;
    refundCogs += day.refundCogs;
    expenses += day.expenses;
    saleQty += day.saleQty;
    refundQty += day.refundQty;
  }

  const revenue = grossSales - refunds;
  const tax = salesTax - refundsTax;
  const cogs = saleCogs - refundCogs;
  const subtotal = revenue - tax;
  const profit = subtotal - cogs - expenses;
  const marginBp = subtotal > 0 ? roundDiv(profit * 10_000, subtotal) : 0;
  const avgOrder = roundDiv(revenue, Math.max(orders, 1));

  return {
    revenue,
    grossSales,
    refunds,
    orders,
    avgOrder,
    profit,
    cogs,
    tax,
    expenses,
    discounts,
    itemsSold: saleQty - refundQty,
    marginBp,
    subtotal,
  };
}

/** Continuous calendar-day series `from..to`, zero-filled. */
export function buildSalesSeries(
  from: string,
  to: string,
  ledger: ReadonlyMap<string, DailyLedgerDay>,
): DayPointDto[] {
  const points: DayPointDto[] = [];
  if (from > to) return points;
  let date = from;
  let guard = 0;
  while (date <= to && guard < 100_000) {
    const day = ledger.get(date) ?? emptyLedgerDay();
    const revenue = day.salesNet - day.refundsNet;
    const salesProfit = day.salesNet - day.salesTax - day.saleCogs;
    const refundsProfit = day.refundsNet - day.refundsTax - day.refundCogs;
    points.push({
      date,
      revenue,
      profit: salesProfit - refundsProfit - day.expenses,
      orders: day.orders,
    });
    date = addDays(date, 1);
    guard += 1;
  }
  return points;
}

/** Top products by net revenue (net ex-tax minus refund net ex-tax). */
export function computeTopProducts(
  saleLines: readonly OverviewSaleLineRow[],
  refundItems: readonly OverviewRefundItemRow[],
  limit: number,
): TopProductDto[] {
  interface Accumulator {
    productId: number | null;
    sku: string;
    nameEn: string | null;
    nameAr: string | null;
    qty: number;
    revenue: number;
  }
  const accumulators = new Map<string, Accumulator>();
  const accumulatorFor = (
    productId: number | null,
    sku: string,
    nameEn: string | null,
    nameAr: string | null,
  ): Accumulator => {
    const key = productId === null ? `name:${normalizeText(nameEn) ?? normalizeText(nameAr) ?? sku}` : `id:${productId}`;
    let accumulator = accumulators.get(key);
    if (!accumulator) {
      accumulator = { productId, sku, nameEn: normalizeText(nameEn), nameAr: normalizeText(nameAr), qty: 0, revenue: 0 };
      accumulators.set(key, accumulator);
    }
    // Snapshot names come from the newest line seen (rows load ascending).
    accumulator.productId = productId;
    accumulator.sku = sku;
    accumulator.nameEn = normalizeText(nameEn);
    accumulator.nameAr = normalizeText(nameAr);
    return accumulator;
  };

  for (const line of saleLines) {
    const accumulator = accumulatorFor(line.productId, line.sku, line.nameEn, line.nameAr);
    accumulator.qty += line.baseQty;
    accumulator.revenue += lineNetExTax(line);
  }
  for (const item of refundItems) {
    const accumulator = accumulatorFor(item.productId, item.sku, item.nameEn, item.nameAr);
    accumulator.qty -= item.qty;
    accumulator.revenue -= refundItemNetExTax(item);
  }

  return [...accumulators.values()]
    .map<TopProductDto>((accumulator) => ({
      productId: accumulator.productId,
      nameEn: accumulator.nameEn,
      nameAr: accumulator.nameAr,
      sku: accumulator.sku,
      qty: accumulator.qty,
      revenue: accumulator.revenue,
    }))
    .sort(
      (a, b) =>
        b.revenue - a.revenue ||
        b.qty - a.qty ||
        a.sku.localeCompare(b.sku),
    )
    .slice(0, limit);
}

/** Category revenue slices (current product category; uncategorized fallback). */
export function computeCategoryBreakdown(
  saleLines: readonly OverviewSaleLineRow[],
  refundItems: readonly OverviewRefundItemRow[],
  productCategories: ReadonlyMap<number, ProductCategoryInfo | null>,
): CategorySliceDto[] {
  const UNCATEGORIZED_EN = 'غير مصنف';
  const UNCATEGORIZED_AR = 'غير مصنف';
  const UNCATEGORIZED_COLOR = '#94A3B8';

  interface Bucket {
    categoryId: number | null;
    nameEn: string;
    nameAr: string;
    color: string;
    revenue: number;
  }
  const buckets = new Map<string, Bucket>();
  const bucketForProduct = (productId: number): Bucket => {
    const info = productCategories.get(productId) ?? null;
    const categoryId = info?.categoryId ?? null;
    const key = categoryId === null ? 'none' : `id:${categoryId}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      if (categoryId === null || !info) {
        bucket = {
          categoryId,
          nameEn: UNCATEGORIZED_EN,
          nameAr: UNCATEGORIZED_AR,
          color: UNCATEGORIZED_COLOR,
          revenue: 0,
        };
      } else {
        const nameEn = normalizeText(info.nameEn) ?? normalizeText(info.nameAr) ?? UNCATEGORIZED_EN;
        const nameAr = normalizeText(info.nameAr) ?? normalizeText(info.nameEn) ?? UNCATEGORIZED_AR;
        bucket = {
          categoryId,
          nameEn,
          nameAr,
          color: normalizeText(info.color) ?? UNCATEGORIZED_COLOR,
          revenue: 0,
        };
      }
      buckets.set(key, bucket);
    }
    return bucket;
  };

  for (const line of saleLines) {
    bucketForProduct(line.productId).revenue += lineNetExTax(line);
  }
  for (const item of refundItems) {
    bucketForProduct(item.productId).revenue -= refundItemNetExTax(item);
  }

  const slices = [...buckets.values()];
  const totalPositive = slices.reduce((sum, slice) => sum + Math.max(slice.revenue, 0), 0);
  return slices
    .map<CategorySliceDto>((slice) => ({
      categoryId: slice.categoryId,
      nameEn: slice.nameEn,
      nameAr: slice.nameAr,
      color: slice.color,
      revenue: slice.revenue,
      share:
        totalPositive > 0
          ? Math.min(1, Math.max(0, slice.revenue) / totalPositive)
          : 0,
    }))
    .sort((a, b) => b.revenue - a.revenue || a.nameEn.localeCompare(b.nameEn));
}

/** Payment-method breakdown in USD cents (effective payments when present). */
export function computePaymentBreakdown(
  sales: readonly OverviewSaleRow[],
  salePayments: readonly OverviewSalePaymentRow[],
  refunds: readonly OverviewRefundRow[],
): PaymentSliceDto[] {
  const paymentsBySale = new Map<number, OverviewSalePaymentRow[]>();
  for (const payment of salePayments) {
    const list = paymentsBySale.get(payment.saleId);
    if (list) list.push(payment);
    else paymentsBySale.set(payment.saleId, [payment]);
  }

  const map = new Map<string, { amount: number; count: number }>();
  const entryFor = (method: string): { amount: number; count: number } => {
    let entry = map.get(method);
    if (!entry) {
      entry = { amount: 0, count: 0 };
      map.set(method, entry);
    }
    return entry;
  };

  for (const sale of sales) {
    const paymentRows = paymentsBySale.get(sale.id);
    if (paymentRows && paymentRows.length > 0) {
      for (const payment of paymentRows) {
        const entry = entryFor(payment.method);
        entry.amount += payment.usdCents;
        entry.count += 1;
      }
    } else {
      const entry = entryFor(sale.paymentMethod);
      entry.amount += sale.netUsdCents;
      entry.count += 1;
    }
  }
  for (const refund of refunds) {
    const method = refund.refundMethod ?? refund.paymentMethod;
    entryFor(method).amount -= refund.netUsdCents;
    // Refund amounts reduce the method total; the payment count is unchanged.
  }

  return [...map.entries()]
    .filter(([, value]) => value.amount !== 0 || value.count > 0)
    .map<PaymentSliceDto>(([method, value]) => ({
      method,
      amount: value.amount,
      count: value.count,
    }))
    .sort((a, b) => b.amount - a.amount || a.method.localeCompare(b.method));
}

/** Local hour (0..23) of an instant in the store timezone. */
function hourInTz(instant: Date, timeZone: string): number {
  if (Number.isNaN(instant.getTime())) return 0;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    });
    const hourPart = formatter.formatToParts(instant).find((part) => part.type === 'hour');
    const hour = Number(hourPart?.value ?? '0');
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return 0;
    return hour;
  } catch {
    return instant.getUTCHours();
  }
}

/** 24 local-hour buckets: sale orders/revenue minus refunds revenue. */
export function computeHourly(
  sales: readonly OverviewSaleRow[],
  refunds: readonly OverviewRefundRow[],
  timeZone: string,
): HourPointDto[] {
  const orders = new Array<number>(24).fill(0);
  const revenue = new Array<number>(24).fill(0);
  for (const sale of sales) {
    const hour = hourInTz(new Date(sale.createdAt), timeZone);
    orders[hour] += 1;
    revenue[hour] += sale.netUsdCents;
  }
  for (const refund of refunds) {
    const hour = hourInTz(new Date(refund.createdAt), timeZone);
    revenue[hour] -= refund.netUsdCents;
  }
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    orders: orders[hour],
    revenue: revenue[hour],
  }));
}

interface OverviewDbData {
  sales: OverviewSaleRow[];
  saleLines: OverviewSaleLineRow[];
  salePayments: OverviewSalePaymentRow[];
  refunds: OverviewRefundRow[];
  refundItems: OverviewRefundItemRow[];
  expenses: ExpenseDto[];
  productCategories: Map<number, ProductCategoryInfo | null>;
}

interface ExpenseDbRow {
  id: number;
  shift_id: number;
  business_date: string;
  category: string;
  note: string | null;
  amount_minor: number;
  currency: string;
  rate_id: number | null;
  rate_units_per_usd: string | null;
  amount_usd_cents: number;
  payment_method: string;
  actor: string | null;
  client_request_id: string;
  voided_at: string | null;
  voided_by: string | null;
  void_reason: string | null;
  created_at: string;
}

function toExpenseDto(row: ExpenseDbRow): ExpenseDto {
  return {
    id: row.id,
    shiftId: row.shift_id,
    businessDate: row.business_date,
    category: row.category as ExpenseCategory,
    note: normalizeText(row.note),
    amountMinor: row.amount_minor,
    currency: row.currency as CurrencyCode,
    rateId: row.rate_id,
    rateUnitsPerUsd: row.rate_units_per_usd,
    amountUsdCents: row.amount_usd_cents,
    paymentMethod: row.payment_method as PaymentMethod,
    actor: row.actor,
    clientRequestId: row.client_request_id,
    voidedAt: row.voided_at,
    voidedBy: row.voided_by,
    voidReason: normalizeText(row.void_reason),
    createdAt: row.created_at,
  };
}

/** Load every raw row needed for an overview/dashboard range. */
async function loadOverviewData(
  db: DatabaseHandle,
  from: string,
  to: string,
): Promise<OverviewDbData> {
  const [
    salesResult,
    linesResult,
    paymentsResult,
    refundsResult,
    refundItemsResult,
    expensesResult,
    categoryResult,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT id, business_date, created_at, net_usd_cents, tax_usd_cents,
                discount_usd_cents, payment_method
           FROM sales
          WHERE business_date >= ? AND business_date <= ?
          ORDER BY business_date ASC, id ASC`,
      )
      .bind(from, to)
      .all<{
        id: number;
        business_date: string;
        created_at: string;
        net_usd_cents: number;
        tax_usd_cents: number;
        discount_usd_cents: number;
        payment_method: string;
      }>(),
    db
      .prepare(
        `SELECT si.sale_id, s.business_date, si.product_id, si.sku, si.name_en,
                si.name_ar, si.base_qty, si.unit_cost_usd_cents,
                si.net_line_total_usd_cents, si.net_ex_tax_usd_cents, si.tax_usd_cents
           FROM sale_items si
           JOIN sales s ON s.id = si.sale_id
          WHERE s.business_date >= ? AND s.business_date <= ?
          ORDER BY s.business_date ASC, si.sale_id ASC, si.id ASC`,
      )
      .bind(from, to)
      .all<{
        sale_id: number;
        business_date: string;
        product_id: number;
        sku: string;
        name_en: string | null;
        name_ar: string | null;
        base_qty: number;
        unit_cost_usd_cents: number;
        net_line_total_usd_cents: number;
        net_ex_tax_usd_cents: number | null;
        tax_usd_cents: number;
      }>(),
    db
      .prepare(
        `SELECT sp.sale_id, sp.method, sp.usd_cents
           FROM sale_payments sp
           JOIN sales s ON s.id = sp.sale_id
          WHERE s.business_date >= ? AND s.business_date <= ?
          ORDER BY sp.id ASC`,
      )
      .bind(from, to)
      .all<{ sale_id: number; method: string; usd_cents: number }>(),
    db
      .prepare(
        `SELECT id, business_date, created_at, net_usd_cents, tax_usd_cents,
                payment_method, refund_method
           FROM refunds
          WHERE business_date >= ? AND business_date <= ?
          ORDER BY id ASC`,
      )
      .bind(from, to)
      .all<{
        id: number;
        business_date: string;
        created_at: string;
        net_usd_cents: number;
        tax_usd_cents: number;
        payment_method: string;
        refund_method: string | null;
      }>(),
    db
      .prepare(
        `SELECT ri.refund_id, r.business_date, ri.product_id, ri.sku, ri.name_en,
                ri.name_ar, ri.qty, ri.refund_usd_cents, ri.tax_usd_cents,
                ri.cost_usd_cents, ri.restock
           FROM refund_items ri
           JOIN refunds r ON r.id = ri.refund_id
          WHERE r.business_date >= ? AND r.business_date <= ?
          ORDER BY r.business_date ASC, ri.refund_id ASC, ri.id ASC`,
      )
      .bind(from, to)
      .all<{
        refund_id: number;
        business_date: string;
        product_id: number;
        sku: string;
        name_en: string | null;
        name_ar: string | null;
        qty: number;
        refund_usd_cents: number;
        tax_usd_cents: number;
        cost_usd_cents: number;
        restock: number;
      }>(),
    db
      .prepare(
        `SELECT id, shift_id, business_date, category, note, amount_minor,
                currency, rate_id, rate_units_per_usd, amount_usd_cents,
                payment_method, actor, client_request_id, voided_at, voided_by,
                void_reason, created_at
           FROM expenses
          WHERE voided_at IS NULL AND business_date >= ? AND business_date <= ?
          ORDER BY business_date DESC, id DESC`,
      )
      .bind(from, to)
      .all<ExpenseDbRow>(),
    db
      .prepare(
        `SELECT p.id AS product_id, c.id AS category_id, c.name_en, c.name_ar, c.color
           FROM products p
           LEFT JOIN categories c ON c.id = p.category_id`,
      )
      .bind()
      .all<{
        product_id: number;
        category_id: number | null;
        name_en: string | null;
        name_ar: string | null;
        color: string | null;
      }>(),
  ]);

  const productCategories = new Map<number, ProductCategoryInfo | null>();
  for (const row of categoryResult.results) {
    productCategories.set(
      row.product_id,
      row.category_id === null
        ? null
        : {
            categoryId: row.category_id,
            nameEn: row.name_en,
            nameAr: row.name_ar,
            color: row.color,
          },
    );
  }

  return {
    sales: salesResult.results.map((row) => ({
      id: row.id,
      businessDate: row.business_date,
      createdAt: row.created_at,
      netUsdCents: row.net_usd_cents,
      taxUsdCents: row.tax_usd_cents,
      discountUsdCents: row.discount_usd_cents,
      paymentMethod: row.payment_method,
    })),
    saleLines: linesResult.results.map((row) => ({
      saleId: row.sale_id,
      businessDate: row.business_date,
      productId: row.product_id,
      sku: row.sku,
      nameEn: row.name_en,
      nameAr: row.name_ar,
      baseQty: row.base_qty,
      unitCostUsdCents: row.unit_cost_usd_cents,
      netLineTotalUsdCents: row.net_line_total_usd_cents,
      netExTaxUsdCents: row.net_ex_tax_usd_cents,
      taxUsdCents: row.tax_usd_cents,
    })),
    salePayments: paymentsResult.results.map((row) => ({
      saleId: row.sale_id,
      method: row.method,
      usdCents: row.usd_cents,
    })),
    refunds: refundsResult.results.map((row) => ({
      id: row.id,
      businessDate: row.business_date,
      createdAt: row.created_at,
      netUsdCents: row.net_usd_cents,
      taxUsdCents: row.tax_usd_cents,
      paymentMethod: row.payment_method,
      refundMethod: row.refund_method,
    })),
    refundItems: refundItemsResult.results.map((row) => ({
      refundId: row.refund_id,
      businessDate: row.business_date,
      productId: row.product_id,
      sku: row.sku,
      nameEn: row.name_en,
      nameAr: row.name_ar,
      qty: row.qty,
      refundUsdCents: row.refund_usd_cents,
      taxUsdCents: row.tax_usd_cents,
      costUsdCents: row.cost_usd_cents,
      restock: row.restock === 1,
    })),
    expenses: expensesResult.results.map(toExpenseDto),
    productCategories,
  };
}

/** Earliest business date across sales/refunds/expenses, or null. */
async function earliestActivityDate(db: DatabaseHandle): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT MIN(d) AS min_date FROM (
         SELECT MIN(business_date) AS d FROM sales
         UNION ALL SELECT MIN(business_date) AS d FROM refunds
         UNION ALL SELECT MIN(business_date) AS d FROM expenses
       )`,
    )
    .bind()
    .first<{ min_date: string | null }>();
  const value = row?.min_date?.trim() ?? '';
  return value.length > 0 ? value : null;
}

function ledgerInputExpenses(data: OverviewDbData): OverviewExpenseRow[] {
  return data.expenses.map((expense) => ({
    businessDate: expense.businessDate,
    amountUsdCents: expense.amountUsdCents,
  }));
}

function ledgerFor(data: OverviewDbData): Map<string, DailyLedgerDay> {
  return buildDailyLedger(
    data.sales,
    data.saleLines,
    data.refunds,
    data.refundItems,
    ledgerInputExpenses(data),
  );
}

/** `GET /api/reports/overview` core (pure DB → DTO). */
export async function fetchReportOverview(
  db: DatabaseHandle,
  days: number,
  today: string,
  timeZone: string,
): Promise<ReportOverviewDto> {
  const effectiveDays = days > 3650 ? 3650 : days;
  let from: string;
  if (effectiveDays === 1) {
    from = today;
  } else if (effectiveDays === 0) {
    const cap = addDays(today, -364);
    const earliest = await earliestActivityDate(db);
    from = earliest ?? cap;
    if (from < cap) from = cap;
    if (from > today) from = today;
  } else {
    from = addDays(today, -(effectiveDays - 1));
  }
  const to = today;

  const data = await loadOverviewData(db, from, to);
  const ledger = ledgerFor(data);

  return {
    rangeDays: days,
    from,
    to,
    summary: summarizeLedger(ledger),
    salesSeries: buildSalesSeries(from, to, ledger),
    topProducts: computeTopProducts(data.saleLines, data.refundItems, 8),
    categoryBreakdown: computeCategoryBreakdown(
      data.saleLines,
      data.refundItems,
      data.productCategories,
    ),
    paymentBreakdown: computePaymentBreakdown(data.sales, data.salePayments, data.refunds),
    hourly: computeHourly(data.sales, data.refunds, timeZone),
    expenses: data.expenses,
  };
}

/* ---- Dashboard helpers ------------------------------------------- */

interface DashboardProductRow {
  id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  category_id: number | null;
  cost_usd_cents: number;
  on_hand: number;
  bin_label: string | null;
  reorder_point: number;
  unit: string;
  base_unit: string;
  weight_grams: number | null;
  active: number;
  sale_price_usd_cents: number;
  barcode: string | null;
  description: string | null;
  tax_rate_bp: number | null;
  is_favorite: number;
  low_stock_threshold: number | null;
  category_name_en: string | null;
  category_name_ar: string | null;
  category_color: string | null;
  category_icon: string | null;
}

function toDashboardProductDto(
  row: DashboardProductRow,
  factors: Partial<Record<SecondaryUnit, number>>,
): ProductDto {
  const baseUnit: BaseUnit = row.base_unit === 'kg' ? 'kg' : 'piece';
  const unit: ProductUnit = (
    ['piece', 'dozen', 'set', 'pack', 'kg', 'carton'] as readonly string[]
  ).includes(row.unit)
    ? (row.unit as ProductUnit)
    : 'piece';
  const mergedFactors: Partial<Record<SecondaryUnit, number>> =
    baseUnit === 'kg'
      ? {}
      : Object.fromEntries(
          SECONDARY_UNIT_KEYS.map((key) => [
            key,
            factors[key] ?? DEFAULT_UNIT_FACTORS[key],
          ]),
        );
  return {
    id: row.id,
    sku: row.sku,
    nameEn: normalizeText(row.name_en),
    nameAr: normalizeText(row.name_ar),
    categoryId: row.category_id,
    costUsdCents: row.cost_usd_cents,
    onHand: row.on_hand,
    binLabel: normalizeText(row.bin_label),
    reorderPoint: row.reorder_point,
    unit,
    baseUnit,
    unitFactors: mergedFactors,
    weightGrams: row.weight_grams,
    active: row.active === 1,
    salePriceUsdCents: row.sale_price_usd_cents ?? 0,
    barcode: normalizeText(row.barcode),
    description: normalizeText(row.description),
    taxRateBp: row.tax_rate_bp,
    isFavorite: row.is_favorite === 1,
    lowStockThreshold: row.low_stock_threshold,
    categoryNameEn: normalizeText(row.category_name_en),
    categoryNameAr: normalizeText(row.category_name_ar),
    categoryColor: normalizeText(row.category_color),
    categoryIcon: normalizeText(row.category_icon),
  };
}

/* ---- Recent sales (full SaleDto for the dashboard) --------------- */

interface RecentSaleDbRow {
  id: number;
  receipt_no: string;
  shift_id: number;
  business_date: string;
  status: string;
  subtotal_usd_cents: number;
  discount_usd_cents: number;
  net_usd_cents: number;
  payment_method: string;
  payment_currency: string;
  rate_id: number | null;
  rate_units_per_usd: string | null;
  converted_subtotal_minor: number;
  discount_payment_minor: number;
  discount_currency: string;
  total_due_minor: number;
  tendered_minor: number | null;
  change_minor: number | null;
  shamcash_receipt_no: string | null;
  duplicate_acknowledged: number;
  receipt_snapshot: string;
  client_request_id: string;
  created_at: string;
  actor: string | null;
  customer_id: number | null;
  customer_name: string | null;
  note: string | null;
  tax_usd_cents: number;
  tax_payment_minor: number;
  tax_inclusive: number;
  points_earned: number;
  points_redeemed: number;
  points_paid_usd_cents: number;
}

interface RecentSaleItemDbRow {
  id: number;
  sale_id: number;
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  unit: string;
  unit_factor: number;
  qty: number;
  base_qty: number;
  unit_price_usd_cents: number;
  unit_price_minor: number | null;
  line_total_minor: number | null;
  net_line_total_minor: number | null;
  unit_cost_usd_cents: number;
  gross_line_total_usd_cents: number;
  allocated_discount_usd_cents: number;
  net_line_total_usd_cents: number;
  profit_usd_cents: number;
  tax_rate_bp: number;
  tax_usd_cents: number;
  tax_payment_minor: number;
  net_ex_tax_usd_cents: number | null;
}

interface RecentSalePaymentDbRow {
  id: number;
  sale_id: number;
  method: string;
  amount_payment_minor: number;
  tendered_payment_minor: number | null;
  change_payment_minor: number | null;
  usd_cents: number;
  points: number;
  reference: string | null;
  shamcash_receipt_no: string | null;
}

function paymentShares(
  lineGrossTotalsUsdCents: number[],
  convertedSubtotalMinor: number,
  discountPaymentMinor: number,
): Array<{ allocatedDiscountPaymentMinor: number; netLineTotalMinor: number }> {
  const convertedShares = allocateByLargestRemainder(
    lineGrossTotalsUsdCents,
    convertedSubtotalMinor,
  );
  const discountShares =
    discountPaymentMinor > 0
      ? allocateByLargestRemainder(convertedShares, discountPaymentMinor)
      : lineGrossTotalsUsdCents.map(() => 0);
  return convertedShares.map((convertedShare, index) => ({
    allocatedDiscountPaymentMinor: discountShares[index],
    netLineTotalMinor: convertedShare - discountShares[index],
  }));
}

function recentSaleLineDto(
  row: RecentSaleItemDbRow,
  payment: { allocatedDiscountPaymentMinor: number; netLineTotalMinor: number },
): SaleLineDto {
  const lineTotalMinor =
    row.line_total_minor ?? payment.netLineTotalMinor + payment.allocatedDiscountPaymentMinor;
  const netLineTotalMinor = row.net_line_total_minor ?? payment.netLineTotalMinor;
  const unit: ProductUnit = (
    ['piece', 'dozen', 'set', 'pack', 'kg', 'carton'] as readonly string[]
  ).includes(row.unit)
    ? (row.unit as ProductUnit)
    : 'piece';
  return {
    id: row.id,
    productId: row.product_id,
    sku: row.sku,
    nameEn: normalizeText(row.name_en),
    nameAr: normalizeText(row.name_ar),
    unit,
    unitFactor: row.unit_factor,
    baseQty: row.base_qty,
    qty: row.qty,
    unitPriceMinor:
      row.unit_price_minor ?? (row.qty > 0 ? Math.floor(lineTotalMinor / row.qty) : 0),
    lineTotalMinor,
    unitPriceUsdCents: row.unit_price_usd_cents,
    unitCostUsdCents: row.unit_cost_usd_cents,
    grossLineTotalUsdCents: row.gross_line_total_usd_cents,
    allocatedDiscountUsdCents: row.allocated_discount_usd_cents,
    netLineTotalUsdCents: row.net_line_total_usd_cents,
    profitUsdCents: row.profit_usd_cents,
    allocatedDiscountPaymentMinor: lineTotalMinor - netLineTotalMinor,
    netLineTotalMinor,
    taxRateBp: row.tax_rate_bp ?? 0,
    taxUsdCents: row.tax_usd_cents ?? 0,
    taxPaymentMinor: row.tax_payment_minor ?? 0,
    netExTaxUsdCents: row.net_ex_tax_usd_cents ?? row.net_line_total_usd_cents,
  };
}

function shopFromSnapshot(snapshotText: string): ShopSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(snapshotText);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const snapshot = parsed as Record<string, unknown>;
    const asText = (value: unknown): string | null =>
      typeof value === 'string' ? normalizeText(value) : null;
    const shop = snapshot.shop;
    if (typeof shop === 'object' && shop !== null) {
      const record = shop as Record<string, unknown>;
      const nameEn = asText(record.shop_name_en);
      const nameAr = asText(record.shop_name_ar);
      if (nameEn !== null || nameAr !== null) {
        return {
          shop_name_en: nameEn ?? 'Barhomnz',
          shop_name_ar: nameAr ?? 'برهومنز',
          shop_phone: asText(record.shop_phone),
          shop_address_en: asText(record.shop_address_en),
          shop_address_ar: asText(record.shop_address_ar),
        };
      }
    }
    return {
      shop_name_en: asText(snapshot.shopNameEn) ?? 'Barhomnz',
      shop_name_ar: asText(snapshot.shopNameAr) ?? 'برهومنز',
      shop_phone: asText(snapshot.shopPhone),
      shop_address_en: asText(snapshot.shopAddress),
      shop_address_ar: null,
    };
  } catch {
    return null;
  }
}

function recentSaleDto(
  row: RecentSaleDbRow,
  items: RecentSaleItemDbRow[],
  paymentRows: RecentSalePaymentDbRow[],
  refundedQty: number,
): SaleDto {
  const shares = paymentShares(
    items.map((item) => item.gross_line_total_usd_cents),
    row.converted_subtotal_minor,
    row.discount_payment_minor,
  );
  const lines = items.map((item, index) => recentSaleLineDto(item, shares[index]));
  const soldQty = items.reduce((sum, item) => sum + item.base_qty, 0);
  let refundState: SaleState = 'completed';
  if (row.status === 'refunded' || (soldQty > 0 && refundedQty >= soldQty)) {
    refundState = 'refunded';
  } else if (refundedQty > 0) {
    refundState = 'partially_refunded';
  }

  let payments: SalePaymentDto[];
  if (paymentRows.length > 0) {
    payments = paymentRows.map((payment) => ({
      id: payment.id,
      saleId: payment.sale_id,
      method: payment.method as SalePaymentMethod,
      amountMinor: payment.amount_payment_minor,
      tenderedMinor: payment.tendered_payment_minor,
      changeMinor: payment.change_payment_minor,
      usdCents: payment.usd_cents,
      points: payment.points,
      reference: normalizeText(payment.reference),
      shamcashReceiptNo: normalizeText(payment.shamcash_receipt_no),
    }));
  } else {
    payments = [
      {
        id: 0,
        saleId: row.id,
        method: row.payment_method as SalePaymentMethod,
        amountMinor: row.total_due_minor,
        tenderedMinor: row.tendered_minor,
        changeMinor: row.change_minor,
        usdCents: row.net_usd_cents,
        points: 0,
        reference: null,
        shamcashReceiptNo: normalizeText(row.shamcash_receipt_no),
      },
    ];
  }

  const dto: SaleDto = {
    id: row.id,
    receiptNo: row.receipt_no,
    shiftId: row.shift_id,
    businessDate: row.business_date,
    createdAt: row.created_at,
    status: row.status as SaleStatus,
    subtotalUsdCents: row.subtotal_usd_cents,
    discountUsdCents: row.discount_usd_cents,
    netUsdCents: row.net_usd_cents,
    paymentMethod: row.payment_method as PaymentMethod,
    paymentCurrency: row.payment_currency as CurrencyCode,
    rateId: row.rate_id,
    rateUnitsPerUsd: row.rate_units_per_usd,
    convertedSubtotalMinor: row.converted_subtotal_minor,
    discountPaymentMinor: row.discount_payment_minor,
    discountCurrency: row.discount_currency as CurrencyCode,
    totalDueMinor: row.total_due_minor,
    tenderedMinor: row.tendered_minor,
    changeMinor: row.change_minor,
    shamcashReceiptNo: row.shamcash_receipt_no,
    duplicateAcknowledged: row.duplicate_acknowledged === 1,
    warnings: lines.some((line) => line.profitUsdCents < 0) ? ['BELOW_COST'] : [],
    lines,
    customerId: row.customer_id ?? null,
    customerName: normalizeText(row.customer_name),
    note: normalizeText(row.note),
    taxUsdCents: row.tax_usd_cents ?? 0,
    taxPaymentMinor: row.tax_payment_minor ?? 0,
    taxInclusive: row.tax_inclusive === 1,
    pointsEarned: row.points_earned ?? 0,
    pointsRedeemed: row.points_redeemed ?? 0,
    pointsPaidUsdCents: row.points_paid_usd_cents ?? 0,
    refundState,
    cashier: normalizeText(row.actor),
    payments,
  };
  const shop = shopFromSnapshot(row.receipt_snapshot);
  if (shop !== null) dto.shop = shop;
  return dto;
}

/** Latest `limit` sales as full `SaleDto`s (dashboard recent sales). */
async function loadRecentSales(db: DatabaseHandle, limit: number): Promise<SaleDto[]> {
  const { results: saleRows } = await db
    .prepare(
      `SELECT id, receipt_no, shift_id, business_date, status,
              subtotal_usd_cents, discount_usd_cents, net_usd_cents,
              payment_method, payment_currency, rate_id, rate_units_per_usd,
              converted_subtotal_minor, discount_payment_minor, discount_currency,
              total_due_minor, tendered_minor, change_minor, shamcash_receipt_no,
              duplicate_acknowledged, receipt_snapshot, client_request_id, created_at,
              actor, customer_id, customer_name, note, tax_usd_cents,
              tax_payment_minor, tax_inclusive, points_earned, points_redeemed,
              points_paid_usd_cents
         FROM sales
        ORDER BY id DESC
        LIMIT ?`,
    )
    .bind(limit)
    .all<RecentSaleDbRow>();
  if (saleRows.length === 0) return [];

  const ids = saleRows.map((row) => row.id);
  const placeholders = ids.map(() => '?').join(', ');

  const [itemsResult, paymentsResult, refundedResult] = await Promise.all([
    db
      .prepare(
        `SELECT id, sale_id, product_id, sku, name_en, name_ar, unit, unit_factor,
                qty, base_qty, unit_price_usd_cents, unit_price_minor,
                line_total_minor, net_line_total_minor, unit_cost_usd_cents,
                gross_line_total_usd_cents, allocated_discount_usd_cents,
                net_line_total_usd_cents, profit_usd_cents, tax_rate_bp,
                tax_usd_cents, tax_payment_minor, net_ex_tax_usd_cents
           FROM sale_items
          WHERE sale_id IN (${placeholders})
          ORDER BY id ASC`,
      )
      .bind(...ids)
      .all<RecentSaleItemDbRow>(),
    db
      .prepare(
        `SELECT id, sale_id, method, amount_payment_minor, tendered_payment_minor,
                change_payment_minor, usd_cents, points, reference, shamcash_receipt_no
           FROM sale_payments
          WHERE sale_id IN (${placeholders})
          ORDER BY id ASC`,
      )
      .bind(...ids)
      .all<RecentSalePaymentDbRow>(),
    db
      .prepare(
        `SELECT r.sale_id AS sale_id, COALESCE(SUM(ri.qty), 0) AS refunded_qty
           FROM refund_items ri
           JOIN refunds r ON r.id = ri.refund_id
          WHERE r.sale_id IN (${placeholders})
          GROUP BY r.sale_id`,
      )
      .bind(...ids)
      .all<{ sale_id: number; refunded_qty: number }>(),
  ]);

  const itemsBySale = new Map<number, RecentSaleItemDbRow[]>();
  for (const item of itemsResult.results) {
    const list = itemsBySale.get(item.sale_id);
    if (list) list.push(item);
    else itemsBySale.set(item.sale_id, [item]);
  }
  const paymentsBySale = new Map<number, RecentSalePaymentDbRow[]>();
  for (const payment of paymentsResult.results) {
    const list = paymentsBySale.get(payment.sale_id);
    if (list) list.push(payment);
    else paymentsBySale.set(payment.sale_id, [payment]);
  }
  const refundedBySale = new Map<number, number>();
  for (const row of refundedResult.results) {
    refundedBySale.set(row.sale_id, row.refunded_qty);
  }

  return saleRows.map((row) =>
    recentSaleDto(
      row,
      itemsBySale.get(row.id) ?? [],
      paymentsBySale.get(row.id) ?? [],
      refundedBySale.get(row.id) ?? 0,
    ),
  );
}

/** `GET /api/reports/dashboard` core (pure DB → DTO). */
export async function fetchDashboardReport(
  db: DatabaseHandle,
  today: string,
): Promise<DashboardDto> {
  const monthStart = `${today.slice(0, 8)}01`;
  const seriesFrom = addDays(today, -13);

  const [todayData, monthData, seriesData, productResult, customerCountRow, recentSales] =
    await Promise.all([
      loadOverviewData(db, today, today),
      loadOverviewData(db, monthStart, today),
      loadOverviewData(db, seriesFrom, today),
      db
        .prepare(
          `SELECT p.id, p.sku, p.name_en, p.name_ar, p.category_id, p.cost_usd_cents,
                  p.on_hand, p.bin_label, p.reorder_point, p.unit, p.base_unit,
                  p.weight_grams, p.active, p.sale_price_usd_cents, p.barcode,
                  p.description, p.tax_rate_bp, p.is_favorite, p.low_stock_threshold,
                  c.name_en AS category_name_en, c.name_ar AS category_name_ar,
                  c.color AS category_color, c.icon AS category_icon
             FROM products p
             LEFT JOIN categories c ON c.id = p.category_id
            WHERE p.active = 1
            ORDER BY p.on_hand ASC, p.sku COLLATE NOCASE ASC, p.id ASC`,
        )
        .bind()
        .all<DashboardProductRow>(),
      db.prepare('SELECT COUNT(*) AS n FROM customers').bind().first<{ n: number }>(),
      loadRecentSales(db, 6),
    ]);

  const globalThreshold = await globalLowStockThreshold(db);
  const products = productResult.results;
  let inventoryCostValueUsdCents = 0;
  let inventoryRetailValueUsdCents = 0;
  let lowStockCount = 0;
  let outOfStockCount = 0;
  const lowStockRows: DashboardProductRow[] = [];
  for (const product of products) {
    inventoryCostValueUsdCents += product.on_hand * product.cost_usd_cents;
    inventoryRetailValueUsdCents += product.on_hand * (product.sale_price_usd_cents ?? 0);
    if (product.on_hand <= 0) {
      outOfStockCount += 1;
      continue;
    }
    const threshold = effectiveLowStockThreshold(
      product.low_stock_threshold,
      product.reorder_point,
      globalThreshold,
    );
    if (product.on_hand <= threshold) {
      lowStockCount += 1;
      lowStockRows.push(product);
    }
  }
  const lowStockList = lowStockRows.slice(0, 8);
  const { byProduct: factorsByProduct } = await loadProductFactors(
    db,
    lowStockList.map((row) => row.id),
  );
  const lowStock = lowStockList.map((row) =>
    toDashboardProductDto(row, factorsByProduct.get(row.id) ?? {}),
  );

  const todayLedger = ledgerFor(todayData);
  const monthLedger = ledgerFor(monthData);
  const seriesLedger = ledgerFor(seriesData);

  return {
    today: summarizeLedger(todayLedger),
    month: summarizeLedger(monthLedger),
    salesSeries: buildSalesSeries(seriesFrom, today, seriesLedger),
    lowStock,
    topProducts: computeTopProducts(monthData.saleLines, monthData.refundItems, 5),
    recentSales,
    paymentBreakdown: computePaymentBreakdown(
      todayData.sales,
      todayData.salePayments,
      todayData.refunds,
    ),
    inventoryCostValueUsdCents,
    inventoryRetailValueUsdCents,
    totalProducts: products.length,
    totalCustomers: Number(customerCountRow?.n ?? 0),
    lowStockCount,
    outOfStockCount,
  };
}

/* ------------------------------------------------------------------ */
/* 9. Reorder suggestions / dead stock / inventory age (v3)           */
/* ------------------------------------------------------------------ */

/** Read an integer setting, falling back when missing or out of range. */
async function readIntSetting(
  db: DatabaseHandle,
  key: string,
  fallback: number,
  min: number,
  max: number,
): Promise<number> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  const trimmed = (row?.value ?? '').trim();
  if (!/^-?\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) return fallback;
  return value;
}

/** Round to one decimal place (half-up for non-negative values). */
function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Whole-day difference `toDate - fromDate` on `YYYY-MM-DD` calendar dates. */
function daysBetween(fromDate: string, toDate: string): number {
  const fromMs = Date.parse(`${fromDate}T00:00:00Z`);
  const toMs = Date.parse(`${toDate}T00:00:00Z`);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return 0;
  return Math.round((toMs - fromMs) / 86_400_000);
}

interface ReorderProductRow {
  id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  on_hand: number;
  unit: string;
  base_unit: string;
  cost_usd_cents: number;
  low_stock_threshold: number | null;
}

export interface ReorderReportRow {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  onHand: number;
  unit: string;
  baseUnit: string;
  reorderPoint: number;
  lowStockThreshold: number;
  sold30: number;
  avgDaily: number;
  daysLeft: number | null;
  onOrder: number;
  suggestedQty: number;
  unitCostUsdCents: number;
  estimatedCostUsdCents: number;
  supplierId: number | null;
  supplierName: string | null;
}

export interface ReorderReport {
  leadDays: number;
  coverDays: number;
  generatedAt: string;
  rows: ReorderReportRow[];
}

/**
 * Reorder suggestions over the trailing 30 days.
 *
 * - `sold30` = Σ `sale_items.base_qty` for sales with `business_date` in
 *   `[today−29, today]` minus Σ `refund_items.qty` for refunds with
 *   `business_date` in the same window.
 * - `avgDaily = sold30 / 30`; `daysLeft = avgDaily > 0 ? round1(onHand /
 *   avgDaily) : null`; `onOrder` = Σ `(qty − qty_received) * unit_factor`
 *   of open purchase-order lines (`status IN ('ordered','partial')`).
 * - `target = ceil(avgDaily * (leadDays + coverDays))`;
 *   `suggestedQty = avgDaily > 0 ? max(0, target − onHand − onOrder) : 0`.
 * - `reorderPoint = max(lowStockThreshold, ceil(avgDaily * leadDays))`,
 *   where `lowStockThreshold` is the product's `low_stock_threshold ?? 0`.
 * - Included rows (active products only): `suggestedQty > 0`, OR
 *   `onHand > 0 && onHand <= lowStockThreshold`, OR
 *   `onHand <= 0 && sold30 > 0`.
 * - Supplier = supplier of the product's latest purchase line
 *   (`purchases.received_at DESC, purchases.id DESC, purchase_items.id DESC`).
 */
export async function fetchReorder(db: DatabaseHandle, today: string): Promise<ReorderReport> {
  const [leadDays, coverDays] = await Promise.all([
    readIntSetting(db, 'reorder_lead_days', 7, 0, 365),
    readIntSetting(db, 'reorder_cover_days', 14, 0, 365),
  ]);
  const from30 = addDays(today, -29);

  const [
    productResult,
    salesResult,
    refundResult,
    onOrderResult,
    supplierResult,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT id, sku, name_en, name_ar, on_hand, unit, base_unit,
                cost_usd_cents, low_stock_threshold
           FROM products
          WHERE active = 1
          ORDER BY id ASC`,
      )
      .bind()
      .all<ReorderProductRow>(),
    db
      .prepare(
        `SELECT si.product_id AS product_id, COALESCE(SUM(si.base_qty), 0) AS qty
           FROM sale_items si
           JOIN sales s ON s.id = si.sale_id
          WHERE s.business_date >= ? AND s.business_date <= ?
          GROUP BY si.product_id`,
      )
      .bind(from30, today)
      .all<{ product_id: number; qty: number }>(),
    db
      .prepare(
        `SELECT ri.product_id AS product_id, COALESCE(SUM(ri.qty), 0) AS qty
           FROM refund_items ri
           JOIN refunds r ON r.id = ri.refund_id
          WHERE r.business_date >= ? AND r.business_date <= ?
          GROUP BY ri.product_id`,
      )
      .bind(from30, today)
      .all<{ product_id: number; qty: number }>(),
    db
      .prepare(
        `SELECT poi.product_id AS product_id,
                COALESCE(SUM((poi.qty - poi.qty_received) * poi.unit_factor), 0) AS qty
           FROM purchase_order_items poi
           JOIN purchase_orders po ON po.id = poi.purchase_order_id
          WHERE po.status IN ('ordered', 'partial')
          GROUP BY poi.product_id`,
      )
      .bind()
      .all<{ product_id: number; qty: number }>(),
    db
      .prepare(
        `SELECT pi.product_id AS product_id, p.supplier_id AS supplier_id,
                s.name AS supplier_name
           FROM purchase_items pi
           JOIN purchases p ON p.id = pi.purchase_id
           JOIN suppliers s ON s.id = p.supplier_id
          ORDER BY p.received_at DESC, p.id DESC, pi.id DESC`,
      )
      .bind()
      .all<{ product_id: number; supplier_id: number; supplier_name: string }>(),
  ]);

  const soldByProduct = new Map<number, number>();
  for (const row of salesResult.results) soldByProduct.set(row.product_id, row.qty);
  const refundedByProduct = new Map<number, number>();
  for (const row of refundResult.results) refundedByProduct.set(row.product_id, row.qty);
  const onOrderByProduct = new Map<number, number>();
  for (const row of onOrderResult.results) onOrderByProduct.set(row.product_id, row.qty);
  const latestSupplier = new Map<number, { id: number; name: string }>();
  for (const row of supplierResult.results) {
    if (!latestSupplier.has(row.product_id)) {
      latestSupplier.set(row.product_id, {
        id: row.supplier_id,
        name: row.supplier_name,
      });
    }
  }

  const rows: ReorderReportRow[] = [];
  for (const product of productResult.results) {
    const lowStockThreshold = product.low_stock_threshold ?? 0;
    const sold30 =
      (soldByProduct.get(product.id) ?? 0) - (refundedByProduct.get(product.id) ?? 0);
    const avgDaily = sold30 / 30;
    const daysLeft = avgDaily > 0 ? round1(product.on_hand / avgDaily) : null;
    const onOrder = onOrderByProduct.get(product.id) ?? 0;
    const target = Math.ceil(avgDaily * (leadDays + coverDays));
    const suggestedQty = avgDaily > 0 ? Math.max(0, target - product.on_hand - onOrder) : 0;
    const reorderPoint = Math.max(lowStockThreshold, Math.ceil(avgDaily * leadDays));
    const include =
      suggestedQty > 0 ||
      (product.on_hand > 0 &&
        lowStockThreshold > 0 &&
        product.on_hand <= lowStockThreshold) ||
      (product.on_hand <= 0 && sold30 > 0);
    if (!include) continue;
    const supplier = latestSupplier.get(product.id) ?? null;
    rows.push({
      productId: product.id,
      sku: product.sku,
      nameEn: normalizeText(product.name_en),
      nameAr: normalizeText(product.name_ar),
      onHand: product.on_hand,
      unit: product.unit,
      baseUnit: product.base_unit,
      reorderPoint,
      lowStockThreshold,
      sold30,
      avgDaily,
      daysLeft,
      onOrder,
      suggestedQty,
      unitCostUsdCents: product.cost_usd_cents,
      estimatedCostUsdCents: suggestedQty * product.cost_usd_cents,
      supplierId: supplier?.id ?? null,
      supplierName: supplier?.name ?? null,
    });
  }

  rows.sort(
    (a, b) =>
      b.suggestedQty - a.suggestedQty ||
      a.onHand - b.onHand ||
      a.productId - b.productId,
  );

  return { leadDays, coverDays, generatedAt: new Date().toISOString(), rows };
}

interface ValuationProductRow {
  id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  on_hand: number;
  unit: string;
  base_unit: string;
  cost_usd_cents: number;
  sale_price_usd_cents: number;
  created_at: string;
}

export interface DeadStockReportRow {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  onHand: number;
  unit: string;
  baseUnit: string;
  unitCostUsdCents: number;
  stockValueUsdCents: number;
  retailValueUsdCents: number;
  lastSoldDate: string | null;
  daysSinceLastSale: number | null;
}

export interface DeadStockReport {
  days: number;
  totals: {
    count: number;
    stockValueUsdCents: number;
    retailValueUsdCents: number;
  };
  rows: DeadStockReportRow[];
}

/** Latest `sales.business_date` per product (products with no sale absent). */
async function lastSoldDates(db: DatabaseHandle): Promise<Map<number, string>> {
  const { results } = await db
    .prepare(
      `SELECT si.product_id AS product_id, MAX(s.business_date) AS last_sold_date
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id
        GROUP BY si.product_id`,
    )
    .bind()
    .all<{ product_id: number; last_sold_date: string }>();
  const map = new Map<number, string>();
  for (const row of results) {
    if (row.last_sold_date) map.set(row.product_id, row.last_sold_date);
  }
  return map;
}

/**
 * Dead stock: active products with `on_hand > 0` whose last sale business
 * date is missing or strictly before `today − days`. Retail value uses
 * `products.sale_price_usd_cents` (same basis as the dashboard).
 */
export async function fetchDeadStock(
  db: DatabaseHandle,
  days: number,
  today: string,
): Promise<DeadStockReport> {
  const [productResult, lastSold] = await Promise.all([
    db
      .prepare(
        `SELECT id, sku, name_en, name_ar, on_hand, unit, base_unit,
                cost_usd_cents, sale_price_usd_cents, created_at
           FROM products
          WHERE active = 1 AND on_hand > 0
          ORDER BY id ASC`,
      )
      .bind()
      .all<ValuationProductRow>(),
    lastSoldDates(db),
  ]);

  const cutoff = addDays(today, -days);
  const rows: DeadStockReportRow[] = [];
  for (const product of productResult.results) {
    const lastSoldDate = lastSold.get(product.id) ?? null;
    if (lastSoldDate !== null && lastSoldDate >= cutoff) continue;
    rows.push({
      productId: product.id,
      sku: product.sku,
      nameEn: normalizeText(product.name_en),
      nameAr: normalizeText(product.name_ar),
      onHand: product.on_hand,
      unit: product.unit,
      baseUnit: product.base_unit,
      unitCostUsdCents: product.cost_usd_cents,
      stockValueUsdCents: product.on_hand * product.cost_usd_cents,
      retailValueUsdCents: product.on_hand * (product.sale_price_usd_cents ?? 0),
      lastSoldDate,
      daysSinceLastSale: lastSoldDate ? daysBetween(lastSoldDate, today) : null,
    });
  }
  rows.sort(
    (a, b) => b.stockValueUsdCents - a.stockValueUsdCents || a.productId - b.productId,
  );

  const totals = rows.reduce(
    (accumulator, row) => ({
      count: accumulator.count + 1,
      stockValueUsdCents: accumulator.stockValueUsdCents + row.stockValueUsdCents,
      retailValueUsdCents: accumulator.retailValueUsdCents + row.retailValueUsdCents,
    }),
    { count: 0, stockValueUsdCents: 0, retailValueUsdCents: 0 },
  );

  return { days, totals, rows };
}

export type InventoryAgeBucketKey = '0_30' | '31_60' | '61_90' | '90_plus';

export interface InventoryAgeBucket {
  key: InventoryAgeBucketKey;
  units: number;
  productsCount: number;
  stockValueUsdCents: number;
}

export interface InventoryAgeReportRow {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  onHand: number;
  unit: string;
  baseUnit: string;
  unitCostUsdCents: number;
  stockValueUsdCents: number;
  lastSoldDate: string | null;
  ageDays: number;
  bucket: InventoryAgeBucketKey;
}

export interface InventoryAgeReport {
  buckets: InventoryAgeBucket[];
  rows: InventoryAgeReportRow[];
}

const INVENTORY_AGE_BUCKET_KEYS: readonly InventoryAgeBucketKey[] = [
  '0_30',
  '31_60',
  '61_90',
  '90_plus',
];

function ageBucketFor(ageDays: number): InventoryAgeBucketKey {
  if (ageDays <= 30) return '0_30';
  if (ageDays <= 60) return '31_60';
  if (ageDays <= 90) return '61_90';
  return '90_plus';
}

/**
 * Inventory age for active products with `on_hand > 0`:
 * `ageDays = today − referenceDate`, where referenceDate is the last sale
 * business date, else the latest purchase business date (store timezone),
 * else `substr(products.created_at, 1, 10)`.
 */
export async function fetchInventoryAge(
  db: DatabaseHandle,
  today: string,
  timeZone: string,
): Promise<InventoryAgeReport> {
  const [productResult, lastSold, purchaseResult] = await Promise.all([
    db
      .prepare(
        `SELECT id, sku, name_en, name_ar, on_hand, unit, base_unit,
                cost_usd_cents, sale_price_usd_cents, created_at
           FROM products
          WHERE active = 1 AND on_hand > 0
          ORDER BY id ASC`,
      )
      .bind()
      .all<ValuationProductRow>(),
    lastSoldDates(db),
    db
      .prepare(
        `SELECT pi.product_id AS product_id, MAX(p.received_at) AS last_received_at
           FROM purchase_items pi
           JOIN purchases p ON p.id = pi.purchase_id
          GROUP BY pi.product_id`,
      )
      .bind()
      .all<{ product_id: number; last_received_at: string | null }>(),
  ]);

  const lastPurchaseDate = new Map<number, string>();
  for (const row of purchaseResult.results) {
    if (!row.last_received_at) continue;
    const instant = new Date(row.last_received_at);
    if (Number.isNaN(instant.getTime())) continue;
    lastPurchaseDate.set(row.product_id, businessDateInTz(instant, timeZone));
  }

  const buckets = new Map<InventoryAgeBucketKey, InventoryAgeBucket>(
    INVENTORY_AGE_BUCKET_KEYS.map((key) => [
      key,
      { key, units: 0, productsCount: 0, stockValueUsdCents: 0 },
    ]),
  );

  const rows: InventoryAgeReportRow[] = [];
  for (const product of productResult.results) {
    const lastSoldDate = lastSold.get(product.id) ?? null;
    const referenceDate =
      lastSoldDate ??
      lastPurchaseDate.get(product.id) ??
      product.created_at.slice(0, 10);
    const ageDays = daysBetween(referenceDate, today);
    const bucket = ageBucketFor(ageDays);
    const stockValueUsdCents = product.on_hand * product.cost_usd_cents;
    rows.push({
      productId: product.id,
      sku: product.sku,
      nameEn: normalizeText(product.name_en),
      nameAr: normalizeText(product.name_ar),
      onHand: product.on_hand,
      unit: product.unit,
      baseUnit: product.base_unit,
      unitCostUsdCents: product.cost_usd_cents,
      stockValueUsdCents,
      lastSoldDate,
      ageDays,
      bucket,
    });
    const summary = buckets.get(bucket)!;
    summary.units += product.on_hand;
    summary.productsCount += 1;
    summary.stockValueUsdCents += stockValueUsdCents;
  }

  rows.sort((a, b) => b.ageDays - a.ageDays || a.productId - b.productId);

  return { buckets: INVENTORY_AGE_BUCKET_KEYS.map((key) => buckets.get(key)!), rows };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/** Line cost columns for a set of sales, chunked under the 100-bind limit. */
export async function loadLineCosts(
  db: DatabaseHandle,
  saleIds: number[],
): Promise<Map<number, SaleLineCostRow[]>> {
  const bySale = new Map<number, SaleLineCostRow[]>();
  for (let index = 0; index < saleIds.length; index += 90) {
    const chunk = saleIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT sale_id, base_qty AS qty, unit_cost_usd_cents, net_line_total_usd_cents
           FROM sale_items WHERE sale_id IN (${placeholders})`,
      )
      .bind(...chunk)
      .all<SaleLineCostRow & { sale_id: number }>();
    for (const row of results) {
      const lines = bySale.get(row.sale_id);
      if (lines) lines.push(row);
      else bySale.set(row.sale_id, [row]);
    }
  }
  return bySale;
}

/** Full snapshot line rows for a set of sales, chunked under the bind limit. */
export async function loadTopSellerLines(
  db: DatabaseHandle,
  saleIds: number[],
): Promise<Map<number, TopSellerLineRow[]>> {
  const bySale = new Map<number, TopSellerLineRow[]>();
  for (let index = 0; index < saleIds.length; index += 90) {
    const chunk = saleIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT sale_id, product_id, sku, name_en, name_ar, base_qty AS qty,
                unit_cost_usd_cents, net_line_total_usd_cents
           FROM sale_items WHERE sale_id IN (${placeholders})`,
      )
      .bind(...chunk)
      .all<TopSellerLineRow & { sale_id: number }>();
    for (const row of results) {
      const lines = bySale.get(row.sale_id);
      if (lines) lines.push(row);
      else bySale.set(row.sale_id, [row]);
    }
  }
  return bySale;
}

/* ------------------------------------------------------------------ */
/* Handlers                                                           */
/* ------------------------------------------------------------------ */

async function handleDaily(db: DatabaseHandle, url: URL): Promise<Response> {
  const parsedDate = parseDateParam(url.searchParams.get('date'));
  if (!parsedDate.ok) {
    return fail('VALIDATION_ERROR', 400, 'date must be a YYYY-MM-DD date');
  }
  const today = await storeToday(db);
  const date = parsedDate.value ?? today;
  const timeZone = await storeTimezone(db);
  return json(await fetchDaily(db, date, timeZone));
}

async function handleProfit(db: DatabaseHandle, url: URL): Promise<Response> {
  const range = await resolveRange(db, url);
  if (!range.ok) return range.response;
  const timeZone = await storeTimezone(db);
  return json(await fetchProfit(db, range.range.from, range.range.to, timeZone));
}

async function handleTopSellers(db: DatabaseHandle, url: URL): Promise<Response> {
  const range = await resolveRange(db, url);
  if (!range.ok) return range.response;
  const limit = parseLimit(url.searchParams.get('limit'));
  if (!limit.ok) {
    return fail('VALIDATION_ERROR', 400, 'limit must be an integer');
  }
  const timeZone = await storeTimezone(db);
  return json(
    await fetchTopSellers(db, range.range.from, range.range.to, timeZone, limit.value),
  );
}

async function handleReconciliation(db: DatabaseHandle, url: URL): Promise<Response> {
  const raw = url.searchParams.get('shiftId');
  let shiftId: number | null = null;
  if (raw !== null && raw.trim() !== '') {
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return fail('VALIDATION_ERROR', 400, 'shiftId must be a positive integer');
    }
    shiftId = parsed;
  }

  const result = await fetchReconciliation(db, shiftId);
  if (!result.ok) {
    return fail(result.code, 404, result.message, result.details);
  }
  return json(result.report);
}

async function handlePurchases(db: DatabaseHandle, url: URL): Promise<Response> {
  const range = await resolveRange(db, url);
  if (!range.ok) return range.response;
  const timeZone = await storeTimezone(db);
  return json(await fetchPurchases(db, range.range.from, range.range.to, timeZone));
}

async function handleOverview(db: DatabaseHandle, url: URL): Promise<Response> {
  const raw = url.searchParams.get('days');
  let days = 7;
  if (raw !== null && raw.trim() !== '') {
    const trimmed = raw.trim();
    const value = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value)) {
      return fail('VALIDATION_ERROR', 400, 'days must be a non-negative integer');
    }
    days = value;
  }
  const timeZone = await storeTimezone(db);
  const today = await storeToday(db);
  return json(await fetchReportOverview(db, days, today, timeZone));
}

async function handleDashboard(db: DatabaseHandle): Promise<Response> {
  const today = await storeToday(db);
  return json(await fetchDashboardReport(db, today));
}

async function resolveDeadStockDays(
  db: DatabaseHandle,
  url: URL,
): Promise<{ ok: true; days: number } | { ok: false; response: Response }> {
  const raw = url.searchParams.get('days');
  if (raw === null || raw.trim() === '') {
    return { ok: true, days: await readIntSetting(db, 'dead_stock_days', 60, 1, 3650) };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'days must be an integer between 1 and 3650'),
    };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > 3650) {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'days must be an integer between 1 and 3650'),
    };
  }
  return { ok: true, days: value };
}

async function handleReorder(db: DatabaseHandle): Promise<Response> {
  const today = await storeToday(db);
  return json(await fetchReorder(db, today));
}

async function handleDeadStock(db: DatabaseHandle, url: URL): Promise<Response> {
  const resolved = await resolveDeadStockDays(db, url);
  if (!resolved.ok) return resolved.response;
  const today = await storeToday(db);
  return json(await fetchDeadStock(db, resolved.days, today));
}

async function handleInventoryAge(db: DatabaseHandle): Promise<Response> {
  const [today, timeZone] = await Promise.all([storeToday(db), storeTimezone(db)]);
  return json(await fetchInventoryAge(db, today, timeZone));
}

const EXPORT_TYPES = [
  'daily',
  'profit',
  'top-sellers',
  'stock',
  'low-stock',
  'reconciliation',
  'purchases',
  'products',
  'customers',
  'sales',
  'inventory',
  'returns',
  'expenses',
  'reorder',
  'dead-stock',
  'inventory-age',
] as const;

type ExportType = (typeof EXPORT_TYPES)[number];

function isExportType(value: string): value is ExportType {
  return (EXPORT_TYPES as readonly string[]).includes(value);
}

interface CsvPayload {
  headers: string[];
  rows: (string | number | null)[][];
  filenamePart: string;
}

/** Format integer USD cents as a plain major-unit decimal string (`12.34`). */
function centsToDecimal(cents: number): string {
  const value = Number.isFinite(cents) ? Math.trunc(cents) : 0;
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** Optional `from`/`to` range for list exports (absent = all rows). */
function parseListRange(
  url: URL,
): { ok: true; from: string | null; to: string | null } | { ok: false; response: Response } {
  const from = parseDateParam(url.searchParams.get('from'));
  if (!from.ok) {
    return { ok: false, response: fail('VALIDATION_ERROR', 400, 'from must be a YYYY-MM-DD date') };
  }
  const to = parseDateParam(url.searchParams.get('to'));
  if (!to.ok) {
    return { ok: false, response: fail('VALIDATION_ERROR', 400, 'to must be a YYYY-MM-DD date') };
  }
  if (from.value !== null && to.value !== null && from.value > to.value) {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'from must not be after to', {
        from: from.value,
        to: to.value,
      }),
    };
  }
  return { ok: true, from: from.value, to: to.value };
}

function listRangeWhere(
  column: string,
  from: string | null,
  to: string | null,
): { sql: string; binds: unknown[] } {
  const conditions: string[] = [];
  const binds: unknown[] = [];
  if (from !== null) {
    conditions.push(`${column} >= ?`);
    binds.push(from);
  }
  if (to !== null) {
    conditions.push(`${column} <= ?`);
    binds.push(to);
  }
  return { sql: conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '', binds };
}

function refundStateOf(status: string, soldQty: number, refundedQty: number): SaleState {
  if (status === 'refunded' || (soldQty > 0 && refundedQty >= soldQty)) return 'refunded';
  if (refundedQty > 0) return 'partially_refunded';
  return 'completed';
}

/** Flatten a report into one single-table CSV (same rows as the endpoint). */
async function exportCsv(db: DatabaseHandle, url: URL, type: ExportType): Promise<Response> {
  let payload: CsvPayload;

  if (type === 'daily') {
    const parsedDate = parseDateParam(url.searchParams.get('date'));
    if (!parsedDate.ok) {
      return fail('VALIDATION_ERROR', 400, 'date must be a YYYY-MM-DD date');
    }
    const today = await storeToday(db);
    const date = parsedDate.value ?? today;
    const timeZone = await storeTimezone(db);
    const report = await fetchDaily(db, date, timeZone);
    payload = {
      headers: [
        'date',
        'paymentMethod',
        'paymentCurrency',
        'grossDueMinor',
        'refundsDueMinor',
        'netDueMinor',
        'grossUsdCents',
        'refundsUsdCents',
        'netUsdCents',
        'count',
      ],
      rows: report.buckets.map((bucket) => [
        report.date,
        bucket.paymentMethod,
        bucket.paymentCurrency,
        bucket.grossDueMinor,
        bucket.refundsDueMinor,
        bucket.netDueMinor,
        bucket.grossUsdCents,
        bucket.refundsUsdCents,
        bucket.netUsdCents,
        bucket.count,
      ]),
      filenamePart: report.date,
    };
  } else if (type === 'profit') {
    const range = await resolveRange(db, url);
    if (!range.ok) return range.response;
    const timeZone = await storeTimezone(db);
    const report = await fetchProfit(db, range.range.from, range.range.to, timeZone);
    payload = {
      headers: [
        'date',
        'netRevenueUsdCents',
        'costUsdCents',
        'grossProfitUsdCents',
        'expensesUsdCents',
        'profitUsdCents',
      ],
      rows: report.byDay.map((day) => [
        day.date,
        day.netRevenueUsdCents,
        day.costUsdCents,
        day.grossProfitUsdCents,
        day.expensesUsdCents,
        day.profitUsdCents,
      ]),
      filenamePart: `${report.from}_${report.to}`,
    };
  } else if (type === 'top-sellers') {
    const range = await resolveRange(db, url);
    if (!range.ok) return range.response;
    const limit = parseLimit(url.searchParams.get('limit'));
    if (!limit.ok) {
      return fail('VALIDATION_ERROR', 400, 'limit must be an integer');
    }
    const timeZone = await storeTimezone(db);
    const rows = await fetchTopSellers(
      db,
      range.range.from,
      range.range.to,
      timeZone,
      limit.value,
    );
    payload = {
      headers: ['productId', 'sku', 'nameEn', 'nameAr', 'qtySold', 'netUsdCents', 'profitUsdCents'],
      rows: rows.map((row) => [
        row.productId,
        row.sku,
        row.nameEn,
        row.nameAr,
        row.qtySold,
        row.netUsdCents,
        row.profitUsdCents,
      ]),
      filenamePart: `${range.range.from}_${range.range.to}`,
    };
  } else if (type === 'stock' || type === 'inventory' || type === 'low-stock') {
    const rows: (StockReportRow | LowStockReportRow)[] =
      type === 'low-stock' ? await fetchLowStock(db) : await fetchStock(db);
    const withReorder = type === 'low-stock';
    payload = {
      headers: [
        'productId',
        'sku',
        'nameEn',
        'nameAr',
        'categoryId',
        'binLabel',
        'onHand',
        ...(withReorder ? ['reorderPoint'] : []),
        'unit',
        'costUsdCents',
        'stockValueUsdCents',
        'status',
      ],
      rows: rows.map((row) => [
        row.productId,
        row.sku,
        row.nameEn,
        row.nameAr,
        row.categoryId,
        row.binLabel,
        row.onHand,
        ...('reorderPoint' in row ? [row.reorderPoint] : []),
        row.unit,
        row.costUsdCents,
        row.stockValueUsdCents,
        row.status,
      ]),
      filenamePart: await storeToday(db),
    };
  } else if (type === 'reconciliation') {
    const raw = url.searchParams.get('shiftId');
    let shiftId: number | null = null;
    if (raw !== null && raw.trim() !== '') {
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return fail('VALIDATION_ERROR', 400, 'shiftId must be a positive integer');
      }
      shiftId = parsed;
    }
    const result = await fetchReconciliation(db, shiftId);
    if (!result.ok) {
      return fail(result.code, 404, result.message, result.details);
    }
    const report = result.report;
    payload = {
      headers: [
        'shiftId',
        'businessDate',
        'status',
        'openedAt',
        'closedAt',
        'currency',
        'openingFloatMinor',
        'expectedCashMinor',
        'countedCashMinor',
        'varianceCashMinor',
        'expectedShamCashMinor',
        'countedShamCashMinor',
        'varianceShamCashMinor',
      ],
      rows: report.currencyTotals.map((total) => [
        report.shiftId,
        report.businessDate,
        report.status,
        report.openedAt,
        report.closedAt,
        total.currency,
        total.openingFloatMinor,
        total.expectedCashMinor,
        total.countedCashMinor,
        total.varianceCashMinor,
        total.expectedShamCashMinor,
        total.countedShamCashMinor,
        total.varianceShamCashMinor,
      ]),
      filenamePart: `shift-${report.shiftId}`,
    };
  } else if (type === 'products') {
    const { results } = await db
      .prepare(
        `SELECT p.id, p.sku, p.barcode, p.name_en, p.name_ar,
                c.name_en AS category_en, c.name_ar AS category_ar,
                p.unit, p.base_unit, p.on_hand, p.cost_usd_cents,
                p.sale_price_usd_cents, p.reorder_point, p.low_stock_threshold,
                p.active
           FROM products p
           LEFT JOIN categories c ON c.id = p.category_id
          ORDER BY p.id ASC`,
      )
      .bind()
      .all<{
        id: number;
        sku: string;
        barcode: string | null;
        name_en: string | null;
        name_ar: string | null;
        category_en: string | null;
        category_ar: string | null;
        unit: string;
        base_unit: string;
        on_hand: number;
        cost_usd_cents: number;
        sale_price_usd_cents: number;
        reorder_point: number;
        low_stock_threshold: number | null;
        active: number;
      }>();
    payload = {
      headers: [
        'id',
        'sku',
        'barcode',
        'nameEn',
        'nameAr',
        'category',
        'unit',
        'baseUnit',
        'onHand',
        'costUsd',
        'salePriceUsd',
        'reorderPoint',
        'lowStockThreshold',
        'active',
      ],
      rows: results.map((row) => [
        row.id,
        row.sku,
        row.barcode,
        row.name_en,
        row.name_ar,
        row.category_en ?? row.category_ar,
        row.unit,
        row.base_unit,
        row.on_hand,
        centsToDecimal(row.cost_usd_cents),
        centsToDecimal(row.sale_price_usd_cents),
        row.reorder_point,
        row.low_stock_threshold,
        row.active === 1 ? 1 : 0,
      ]),
      filenamePart: await storeToday(db),
    };
  } else if (type === 'customers') {
    const { results } = await db
      .prepare(
        `SELECT id, name, phone, email, address, notes, visits,
                total_spent_usd_cents, loyalty_points, credit_balance_usd_cents
           FROM customers
          ORDER BY name COLLATE NOCASE ASC, id ASC`,
      )
      .bind()
      .all<{
        id: number;
        name: string;
        phone: string | null;
        email: string | null;
        address: string | null;
        notes: string | null;
        visits: number;
        total_spent_usd_cents: number;
        loyalty_points: number;
        credit_balance_usd_cents: number;
      }>();
    payload = {
      headers: [
        'id',
        'name',
        'phone',
        'email',
        'address',
        'notes',
        'visits',
        'totalSpentUsd',
        'loyaltyPoints',
        'creditBalanceUsd',
      ],
      rows: results.map((row) => [
        row.id,
        row.name,
        row.phone,
        row.email,
        row.address,
        row.notes,
        row.visits,
        centsToDecimal(row.total_spent_usd_cents),
        row.loyalty_points,
        centsToDecimal(row.credit_balance_usd_cents),
      ]),
      filenamePart: await storeToday(db),
    };
  } else if (type === 'sales') {
    const range = parseListRange(url);
    if (!range.ok) return range.response;
    const where = listRangeWhere('s.business_date', range.from, range.to);
    const { results } = await db
      .prepare(
        `SELECT s.id, s.receipt_no, s.business_date, s.created_at, s.status,
                COALESCE(s.customer_name, c.name) AS customer_name,
                s.actor, s.payment_method, s.payment_currency, s.net_usd_cents,
                s.total_due_minor, s.tendered_minor, s.change_minor
           FROM sales s
           LEFT JOIN customers c ON c.id = s.customer_id${where.sql}
          ORDER BY s.id DESC`,
      )
      .bind(...where.binds)
      .all<{
        id: number;
        receipt_no: string;
        business_date: string;
        created_at: string;
        status: string;
        customer_name: string | null;
        actor: string | null;
        payment_method: string;
        payment_currency: string;
        net_usd_cents: number;
        total_due_minor: number;
        tendered_minor: number | null;
        change_minor: number | null;
      }>();

    const [soldResult, refundedResult, paymentsResult] = await Promise.all([
      db
        .prepare('SELECT sale_id, COALESCE(SUM(base_qty), 0) AS qty FROM sale_items GROUP BY sale_id')
        .bind()
        .all<{ sale_id: number; qty: number }>(),
      db
        .prepare(
          `SELECT r.sale_id AS sale_id, COALESCE(SUM(ri.qty), 0) AS qty
             FROM refund_items ri
             JOIN refunds r ON r.id = ri.refund_id
            GROUP BY r.sale_id`,
        )
        .bind()
        .all<{ sale_id: number; qty: number }>(),
      db
        .prepare('SELECT sale_id, method FROM sale_payments ORDER BY id ASC')
        .bind()
        .all<{ sale_id: number; method: string }>(),
    ]);
    const soldBySale = new Map(soldResult.results.map((row) => [row.sale_id, row.qty]));
    const refundedBySale = new Map(refundedResult.results.map((row) => [row.sale_id, row.qty]));
    const methodsBySale = new Map<number, string[]>();
    for (const row of paymentsResult.results) {
      const list = methodsBySale.get(row.sale_id);
      if (list) list.push(row.method);
      else methodsBySale.set(row.sale_id, [row.method]);
    }

    payload = {
      headers: [
        'id',
        'receiptNo',
        'businessDate',
        'createdAt',
        'status',
        'refundState',
        'customerName',
        'cashier',
        'paymentMethods',
        'currency',
        'netUsd',
        'totalDueMinor',
        'paid',
        'tendered',
        'change',
      ],
      rows: results.map((row) => {
        const methods = methodsBySale.get(row.id);
        const paymentMethods =
          methods && methods.length > 0
            ? [...new Set(methods)].join(',')
            : row.payment_method;
        return [
          row.id,
          row.receipt_no,
          row.business_date,
          row.created_at,
          row.status,
          refundStateOf(
            row.status,
            soldBySale.get(row.id) ?? 0,
            refundedBySale.get(row.id) ?? 0,
          ),
          row.customer_name,
          row.actor,
          paymentMethods,
          row.payment_currency,
          centsToDecimal(row.net_usd_cents),
          row.total_due_minor,
          row.total_due_minor,
          row.tendered_minor,
          row.change_minor,
        ];
      }),
      filenamePart: await storeToday(db),
    };
  } else if (type === 'returns') {
    const range = parseListRange(url);
    if (!range.ok) return range.response;
    const where = listRangeWhere('r.business_date', range.from, range.to);
    const { results } = await db
      .prepare(
        `SELECT r.id, r.sale_id, s.receipt_no, r.business_date,
                COALESCE(r.refund_method, r.payment_method) AS refund_method,
                r.net_usd_cents, r.total_due_minor, r.reason_text,
                (SELECT COUNT(*) FROM refund_items ri
                  WHERE ri.refund_id = r.id AND ri.restock = 1) AS restock_lines
           FROM refunds r
           JOIN sales s ON s.id = r.sale_id${where.sql}
          ORDER BY r.id DESC`,
      )
      .bind(...where.binds)
      .all<{
        id: number;
        sale_id: number;
        receipt_no: string;
        business_date: string;
        refund_method: string;
        net_usd_cents: number;
        total_due_minor: number;
        reason_text: string | null;
        restock_lines: number;
      }>();
    payload = {
      headers: [
        'id',
        'saleId',
        'receiptNo',
        'businessDate',
        'refundMethod',
        'netUsd',
        'totalDueMinor',
        'reasonText',
        'restockLines',
      ],
      rows: results.map((row) => [
        row.id,
        row.sale_id,
        row.receipt_no,
        row.business_date,
        row.refund_method,
        centsToDecimal(row.net_usd_cents),
        row.total_due_minor,
        row.reason_text,
        row.restock_lines,
      ]),
      filenamePart: await storeToday(db),
    };
  } else if (type === 'reorder') {
    const today = await storeToday(db);
    const report = await fetchReorder(db, today);
    payload = {
      headers: [
        'product',
        'sku',
        'name',
        'onHand',
        'sold30',
        'avgDaily',
        'daysLeft',
        'onOrder',
        'suggestedQty',
        'unitCost',
        'estimatedCost',
        'supplier',
      ],
      rows: report.rows.map((row) => [
        row.productId,
        row.sku,
        row.nameEn ?? row.nameAr,
        row.onHand,
        row.sold30,
        row.avgDaily,
        row.daysLeft,
        row.onOrder,
        row.suggestedQty,
        centsToDecimal(row.unitCostUsdCents),
        centsToDecimal(row.estimatedCostUsdCents),
        row.supplierName,
      ]),
      filenamePart: today,
    };
  } else if (type === 'dead-stock') {
    const resolved = await resolveDeadStockDays(db, url);
    if (!resolved.ok) return resolved.response;
    const today = await storeToday(db);
    const report = await fetchDeadStock(db, resolved.days, today);
    payload = {
      headers: [
        'product',
        'sku',
        'name',
        'onHand',
        'unitCost',
        'stockValue',
        'retailValue',
        'lastSoldDate',
        'daysSinceLastSale',
      ],
      rows: report.rows.map((row) => [
        row.productId,
        row.sku,
        row.nameEn ?? row.nameAr,
        row.onHand,
        centsToDecimal(row.unitCostUsdCents),
        centsToDecimal(row.stockValueUsdCents),
        centsToDecimal(row.retailValueUsdCents),
        row.lastSoldDate,
        row.daysSinceLastSale,
      ]),
      filenamePart: today,
    };
  } else if (type === 'inventory-age') {
    const [today, timeZone] = await Promise.all([storeToday(db), storeTimezone(db)]);
    const report = await fetchInventoryAge(db, today, timeZone);
    payload = {
      headers: [
        'product',
        'sku',
        'name',
        'onHand',
        'unitCost',
        'stockValue',
        'lastSoldDate',
        'ageDays',
        'bucket',
      ],
      rows: report.rows.map((row) => [
        row.productId,
        row.sku,
        row.nameEn ?? row.nameAr,
        row.onHand,
        centsToDecimal(row.unitCostUsdCents),
        centsToDecimal(row.stockValueUsdCents),
        row.lastSoldDate,
        row.ageDays,
        row.bucket,
      ]),
      filenamePart: today,
    };
  } else if (type === 'expenses') {
    const range = parseListRange(url);
    if (!range.ok) return range.response;
    const where = listRangeWhere('business_date', range.from, range.to);
    const { results } = await db
      .prepare(
        `SELECT id, business_date, category, note, currency, amount_minor,
                amount_usd_cents, payment_method, voided_at
           FROM expenses${where.sql}
          ORDER BY business_date DESC, id DESC`,
      )
      .bind(...where.binds)
      .all<{
        id: number;
        business_date: string;
        category: string;
        note: string | null;
        currency: string;
        amount_minor: number;
        amount_usd_cents: number;
        payment_method: string;
        voided_at: string | null;
      }>();
    payload = {
      headers: [
        'id',
        'businessDate',
        'category',
        'note',
        'currency',
        'amountMinor',
        'amountUsdCents',
        'paymentMethod',
        'voided',
      ],
      rows: results.map((row) => [
        row.id,
        row.business_date,
        row.category,
        row.note,
        row.currency,
        row.amount_minor,
        row.amount_usd_cents,
        row.payment_method,
        row.voided_at !== null ? 1 : 0,
      ]),
      filenamePart: await storeToday(db),
    };
  } else {
    const range = await resolveRange(db, url);
    if (!range.ok) return range.response;
    const timeZone = await storeTimezone(db);
    const rows = await fetchPurchases(db, range.range.from, range.range.to, timeZone);
    payload = {
      headers: [
        'id',
        'receivedAt',
        'supplierId',
        'supplierName',
        'invoiceRef',
        'totalCostUsdCents',
        'actor',
        'lineCount',
        'totalQty',
      ],
      rows: rows.map((row) => [
        row.id,
        row.receivedAt,
        row.supplierId,
        row.supplierName,
        row.invoiceRef,
        row.totalCostUsdCents,
        row.actor,
        row.lineCount,
        row.totalQty,
      ]),
      filenamePart: `${range.range.from}_${range.range.to}`,
    };
  }

  const csv = buildCsv(payload.headers, payload.rows);
  // UTF-8 BOM: Excel on Windows otherwise opens the CSV as ANSI and garbles Arabic.
  return new Response(`\uFEFF${csv}`, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="barhomnz-${type}-${payload.filenamePart}.csv"`,
      'cache-control': 'no-store',
    },
  });
}

/** Route dispatcher for every `/api/reports*` request (GET only). */
export async function onRequest(context: ReportsContext): Promise<Response> {
  const url = new URL(context.request.url);
  let path = url.pathname.replace(/\/+$/, '');
  if (path === '') path = '/';

  if (context.request.method.toUpperCase() !== 'GET') {
    return fail(
      'METHOD_NOT_ALLOWED',
      405,
      `Method ${context.request.method.toUpperCase()} not allowed`,
    );
  }

  const db = dbFromEnv(context.env);

  switch (path) {
    case '/api/reports/daily':
      return handleDaily(db, url);
    case '/api/reports/profit':
      return handleProfit(db, url);
    case '/api/reports/top-sellers':
      return handleTopSellers(db, url);
    case '/api/reports/stock':
      return json(await fetchStock(db));
    case '/api/reports/low-stock':
      return json(await fetchLowStock(db));
    case '/api/reports/reconciliation':
      return handleReconciliation(db, url);
    case '/api/reports/purchases':
      return handlePurchases(db, url);
    case '/api/reports/overview':
      return handleOverview(db, url);
    case '/api/reports/dashboard':
      return handleDashboard(db);
    case '/api/reports/reorder':
      return handleReorder(db);
    case '/api/reports/dead-stock':
      return handleDeadStock(db, url);
    case '/api/reports/inventory-age':
      return handleInventoryAge(db);
    case '/api/reports/export.csv': {
      const rawType = url.searchParams.get('type')?.trim() ?? '';
      if (!isExportType(rawType)) {
        return fail('VALIDATION_ERROR', 400, 'Unknown export type', {
          type: rawType,
          allowed: EXPORT_TYPES,
        });
      }
      return exportCsv(db, url, rawType);
    }
    default:
      return fail('NOT_FOUND', 404, 'Not found');
  }
}

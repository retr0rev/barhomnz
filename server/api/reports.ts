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
 * - `GET /api/reports/export.csv?type=…&<same params>` → `text/csv`
 */
import type { CurrencyCode, PaymentMethod, ShiftCurrencyTotalDto } from '../../shared/types';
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
  payment_currency: string;
  total_due_minor: number;
  net_usd_cents: number;
  receipt_snapshot: string | null;
}

const REFUND_WINDOW_SELECT = `
  SELECT id, sale_id, created_at, payment_method, payment_currency,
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

export interface DailyBucket {
  paymentMethod: PaymentMethod;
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

interface DailySalesRow {
  payment_method: string;
  payment_currency: string;
  count: number;
  gross_due_minor: number;
  gross_usd_cents: number;
}

const METHOD_RANK: Record<string, number> = { cash: 0, shamcash: 1 };

function currencyRank(currency: string): number {
  const index = (CURRENCY_ORDER as readonly string[]).indexOf(currency);
  return index === -1 ? CURRENCY_ORDER.length : index;
}

/** Daily report for one business date (all sale statuses count gross). */
export async function fetchDaily(
  db: DatabaseHandle,
  date: string,
  timeZone: string,
): Promise<DailyReport> {
  const salesResult = await db
    .prepare(
      `SELECT payment_method, payment_currency, COUNT(*) AS count,
              COALESCE(SUM(total_due_minor), 0) AS gross_due_minor,
              COALESCE(SUM(net_usd_cents), 0) AS gross_usd_cents
         FROM sales
        WHERE business_date = ?
        GROUP BY payment_method, payment_currency`,
    )
    .bind(date)
    .all<DailySalesRow>();

  const refunds = await fetchRefundsInRange(db, date, date, timeZone);

  const buckets = new Map<string, DailyBucket>();
  const keyOf = (method: string, currency: string): string => `${method}|${currency}`;
  const bucketFor = (method: string, currency: string): DailyBucket => {
    const key = keyOf(method, currency);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        paymentMethod: method as PaymentMethod,
        paymentCurrency: currency as CurrencyCode,
        grossDueMinor: 0,
        refundsDueMinor: 0,
        netDueMinor: 0,
        grossUsdCents: 0,
        refundsUsdCents: 0,
        netUsdCents: 0,
        count: 0,
      };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  for (const row of salesResult.results) {
    const bucket = bucketFor(row.payment_method, row.payment_currency);
    bucket.grossDueMinor += row.gross_due_minor;
    bucket.grossUsdCents += row.gross_usd_cents;
    bucket.count += row.count;
  }

  for (const refund of refunds) {
    const bucket = bucketFor(refund.payment_method, refund.payment_currency);
    bucket.refundsDueMinor += refund.total_due_minor;
    bucket.refundsUsdCents += refund.net_usd_cents;
  }

  const ordered = [...buckets.values()]
    .map((bucket) => ({
      ...bucket,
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

  const receiptCount = ordered.reduce((sum, bucket) => sum + bucket.count, 0);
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
}

const STOCK_SELECT = `
  SELECT id, sku, name_en, name_ar, category_id, bin_label, on_hand,
         reorder_point, unit, base_unit, cost_usd_cents
    FROM products
   WHERE active = 1`;

/** Spec §3 C14, exactly: out = 0, low = 0 < on_hand ≤ reorder, else in. */
export function stockStatus(onHand: number, reorderPoint: number): StockStatus {
  if (onHand === 0) return 'out';
  if (onHand <= reorderPoint) return 'low';
  return 'in';
}

function toStockRow(row: StockDbRow): StockReportRow {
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
    status: stockStatus(row.on_hand, row.reorder_point),
  };
}

/** Active products, ordered by SKU (case-insensitive). */
export async function fetchStock(db: DatabaseHandle): Promise<StockReportRow[]> {
  const { results } = await db
    .prepare(`${STOCK_SELECT} ORDER BY sku COLLATE NOCASE ASC, id ASC`)
    .all<StockDbRow>();
  return results.map(toStockRow);
}

/**
 * Low-stock/reorder list: `status` low or out (C14), out-of-stock first,
 * then `onHand` ascending, then SKU.
 */
export async function fetchLowStock(db: DatabaseHandle): Promise<LowStockReportRow[]> {
  const { results } = await db
    .prepare(`${STOCK_SELECT} ORDER BY sku COLLATE NOCASE ASC, id ASC`)
    .all<StockDbRow>();

  return results
    .map<LowStockReportRow>((row) => ({
      ...toStockRow(row),
      reorderPoint: row.reorder_point,
    }))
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
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/** Line cost columns for a set of sales, chunked under the 100-bind limit. */
async function loadLineCosts(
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
async function loadTopSellerLines(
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

const EXPORT_TYPES = [
  'daily',
  'profit',
  'top-sellers',
  'stock',
  'low-stock',
  'reconciliation',
  'purchases',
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
  } else if (type === 'stock' || type === 'low-stock') {
    const rows: (StockReportRow | LowStockReportRow)[] =
      type === 'stock' ? await fetchStock(db) : await fetchLowStock(db);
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
  return new Response(csv, {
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

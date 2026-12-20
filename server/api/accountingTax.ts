/**
 * Accounting — Tax report API (v5.0).
 *
 * Route (wired in server/routes.mjs by main):
 * - `GET /api/accounting/tax-report?from=&to=` → TaxReportDto
 *
 * Aggregates VAT from source documents (no ledger sync needed):
 * - Output sales tax: `SUM(sales.tax_usd_cents)` for sales with
 *   `business_date` in `[from, to]` minus `SUM(refunds.tax_usd_cents)` for
 *   refunds with `business_date` in `[from, to]` (refunds carry no void).
 * - Taxable sales base: `SUM(sales.net_usd_cents - sales.tax_usd_cents)`
 *   minus `SUM(refunds.net_usd_cents - refunds.tax_usd_cents)`.
 * - Input purchase tax: `SUM(purchases.tax_usd_cents)` for purchases whose
 *   UTC date `substr(received_at, 1, 10)` is in `[from, to]` — the same
 *   calendar date the purchases list/report filters use (`date(received_at)`).
 * - Taxable purchase base: `SUM(purchases.total_cost_usd_cents)` for taxed
 *   purchases (`tax_rate_bp > 0`) in the range.
 * - Purchase returns are pre-tax in this slice and are NOT deducted from
 *   input tax (documented in the response `note`).
 *
 * `netTaxUsdCents = salesTaxUsdCents - purchaseTaxUsdCents`: positive means
 * payable to the tax authority, negative means refundable / credit carryforward.
 *
 * Defaults: current month start .. today in the store timezone.
 */
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';

export interface AccountingTaxEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface AccountingTaxContext {
  request: Request;
  env: AccountingTaxEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export interface TaxReportMonthDto {
  /** `YYYY-MM` calendar month intersecting the requested range. */
  month: string;
  salesTaxUsdCents: number;
  purchaseTaxUsdCents: number;
  netUsdCents: number;
}

export interface TaxReportDto {
  from: string;
  to: string;
  salesTaxUsdCents: number;
  purchaseTaxUsdCents: number;
  /** salesTax − purchaseTax; positive = payable, negative = refundable. */
  netTaxUsdCents: number;
  salesTaxableUsdCents: number;
  purchaseTaxableUsdCents: number;
  /** Number of sales invoices (`sales` rows) in the range. */
  invoiceCount: number;
  /** One entry per calendar month from `from`'s month through `to`'s month. */
  monthly: TaxReportMonthDto[];
  /** Conventions applied by this report (UTC purchase date, pre-tax returns). */
  note: string;
}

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

function validationError(field: string, reason: string): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason });
}

function parseDateQueryParam(
  raw: string | null,
  field: string,
): { ok: true; value: string | null } | { ok: false; response: Response } {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!DATE_PATTERN.test(trimmed) || !isCalendarDate(trimmed)) {
    return {
      ok: false,
      response: validationError(field, `${field} must be a YYYY-MM-DD calendar date`),
    };
  }
  return { ok: true, value: trimmed };
}

/** All `YYYY-MM` months intersecting `[from, to]`, chronological. */
function monthsInRange(from: string, to: string): string[] {
  const endMonth = to.slice(0, 7);
  let year = Number(from.slice(0, 4));
  let month = Number(from.slice(5, 7));
  const months: string[] = [];
  for (;;) {
    const key = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
    months.push(key);
    if (key >= endMonth) break;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}

interface SalesRow {
  business_date: string;
  net_usd_cents: number;
  tax_usd_cents: number;
}

interface RefundRow {
  business_date: string;
  net_usd_cents: number;
  tax_usd_cents: number;
}

interface PurchaseTaxRow {
  business_date: string;
  tax_rate_bp: number;
  tax_usd_cents: number;
  total_cost_usd_cents: number;
}

interface MonthAccumulator {
  salesTaxUsdCents: number;
  purchaseTaxUsdCents: number;
}

const REPORT_NOTE =
  'Sales tax is output VAT on sales business dates minus refunds in the period. ' +
  'Purchase tax is input VAT on purchases by their UTC received date; ' +
  'purchase returns are recorded pre-tax and are not deducted from input VAT in this version.';

/** `GET /api/accounting/tax-report?from=&to=` */
export async function onRequestGet(context: AccountingTaxContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const timeZone = await storeTimezone(db);
  const today = businessDateInTz(new Date(), timeZone);

  const fromParsed = parseDateQueryParam(url.searchParams.get('from'), 'from');
  if (!fromParsed.ok) return fromParsed.response;
  const toParsed = parseDateQueryParam(url.searchParams.get('to'), 'to');
  if (!toParsed.ok) return toParsed.response;

  const from = fromParsed.value ?? `${today.slice(0, 7)}-01`;
  const to = toParsed.value ?? today;
  if (from > to) {
    return validationError('from', 'from must not be after to');
  }

  const [{ results: saleRows }, { results: refundRows }, { results: purchaseRows }] =
    await Promise.all([
      db
        .prepare(
          `SELECT business_date, net_usd_cents, tax_usd_cents
             FROM sales
            WHERE business_date >= ? AND business_date <= ?`,
        )
        .bind(from, to)
        .all<SalesRow>(),
      db
        .prepare(
          `SELECT business_date, net_usd_cents, tax_usd_cents
             FROM refunds
            WHERE business_date >= ? AND business_date <= ?`,
        )
        .bind(from, to)
        .all<RefundRow>(),
      db
        .prepare(
          `SELECT substr(received_at, 1, 10) AS business_date,
                  tax_rate_bp, tax_usd_cents, total_cost_usd_cents
             FROM purchases
            WHERE substr(received_at, 1, 10) >= ?
              AND substr(received_at, 1, 10) <= ?`,
        )
        .bind(from, to)
        .all<PurchaseTaxRow>(),
    ]);

  const months = monthsInRange(from, to);
  const monthlyMap = new Map<string, MonthAccumulator>();
  for (const month of months) {
    monthlyMap.set(month, { salesTaxUsdCents: 0, purchaseTaxUsdCents: 0 });
  }

  let salesTaxUsdCents = 0;
  let salesTaxableUsdCents = 0;
  for (const sale of saleRows) {
    const tax = Number(sale.tax_usd_cents) || 0;
    const net = Number(sale.net_usd_cents) || 0;
    salesTaxUsdCents += tax;
    salesTaxableUsdCents += net - tax;
    const bucket = monthlyMap.get(String(sale.business_date).slice(0, 7));
    if (bucket) bucket.salesTaxUsdCents += tax;
  }
  for (const refund of refundRows) {
    const tax = Number(refund.tax_usd_cents) || 0;
    const net = Number(refund.net_usd_cents) || 0;
    salesTaxUsdCents -= tax;
    salesTaxableUsdCents -= net - tax;
    const bucket = monthlyMap.get(String(refund.business_date).slice(0, 7));
    if (bucket) bucket.salesTaxUsdCents -= tax;
  }

  let purchaseTaxUsdCents = 0;
  let purchaseTaxableUsdCents = 0;
  for (const purchase of purchaseRows) {
    const tax = Number(purchase.tax_usd_cents) || 0;
    const rateBp = Number(purchase.tax_rate_bp) || 0;
    const base = Number(purchase.total_cost_usd_cents) || 0;
    purchaseTaxUsdCents += tax;
    if (rateBp > 0) purchaseTaxableUsdCents += base;
    const bucket = monthlyMap.get(String(purchase.business_date).slice(0, 7));
    if (bucket) bucket.purchaseTaxUsdCents += tax;
  }

  const monthly: TaxReportMonthDto[] = months.map((month) => {
    const bucket = monthlyMap.get(month) as MonthAccumulator;
    return {
      month,
      salesTaxUsdCents: bucket.salesTaxUsdCents,
      purchaseTaxUsdCents: bucket.purchaseTaxUsdCents,
      netUsdCents: bucket.salesTaxUsdCents - bucket.purchaseTaxUsdCents,
    };
  });

  const report: TaxReportDto = {
    from,
    to,
    salesTaxUsdCents,
    purchaseTaxUsdCents,
    netTaxUsdCents: salesTaxUsdCents - purchaseTaxUsdCents,
    salesTaxableUsdCents,
    purchaseTaxableUsdCents,
    invoiceCount: saleRows.length,
    monthly,
    note: REPORT_NOTE,
  };
  return json(report);
}

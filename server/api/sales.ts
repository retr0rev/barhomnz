/**
 * Sales API — server-authoritative checkout (Task 11, spec §7/§8.1).
 *
 * Routes (Routing: `sales.ts` serves `/api/sales` exactly,
 * `sales/[id].ts` re-exports {@link onRequestGet} for `/api/sales/:id`):
 *
 * - `POST /api/sales` — checkout. The client sends product IDs/quantities,
 *   a manually entered USD unit price per line, and payment inputs
 *   (`saleCreate`); the server reloads products and the pinned rate and
 *   recalculates every total via {@link priceSale}. Handler order:
 *   1. Idempotency: an existing `client_request_id` returns the original
 *      `SaleDto` with 200 and changes nothing.
 *   2. Open shift required, else `422 NO_OPEN_SHIFT`.
 *   3. Every product must exist, else `422 PRODUCT_NOT_FOUND`
 *      (details `{ productId }`).
 *   4. `business_date` = today in the store timezone; non-USD requires
 *      a rate revision effective **exactly** on it (spec §7/C1 — no
 *      silent stale-rate reuse), else `422 RATE_NOT_SET` (details
 *      `{ currency, businessDate, staleEffectiveDate }`, the latter the
 *      most recent earlier effective date or null). USD always uses a
 *      null rate.
 *   5. ShamCash requires a non-empty trimmed receipt number, else
 *      `400 SHAMCASH_NO_REQUIRED`.
 *   6. `priceSale` — pricing failures map to 422 (`INSUFFICIENT_STOCK`,
 *      `PRICE_NOT_ABOVE_COST`).
 *   7. Zero-total ShamCash → `422 ZERO_TOTAL_SHAMCASH` (zero-total cash
 *      is allowed).
 *   8. Duplicate ShamCash receipt # (global, trimmed exact match) →
 *      `409 DUPLICATE_SHAMCASH` with `details.earlier` and **no writes**,
 *      unless the retry carries `acknowledgeDuplicateShamcash`.
 *   9. Cash: `tenderedMinor ?? totalDue`; tendered below the due →
 *      `422 INSUFFICIENT_TENDER`; change = tendered − due. ShamCash
 *      stores tendered/change as NULL (sales CHECK).
 *   10. ONE `db.batch()` (transaction): sales row (all snapshot columns,
 *       receipt snapshot JSON), sale_items, per-line stock decrements
 *       (`products.on_hand -= qty`; the `on_hand >= 0` CHECK is the race
 *       backstop — a violation aborts the whole batch), and one
 *       `inventory_movements` row per line (`type='sale'`). A unique
 *       violation on `client_request_id` means a concurrent retry won:
 *       the original DTO is returned with 200 (stock moved exactly
 *       once).
 *
 *   `receipt_no`: the canonical value needs the sale's own AUTOINCREMENT
 *   id, which does not exist when the INSERT is prepared. The batch
 *   therefore inserts a unique pending value (`BH-PENDING-<key>` plus a
 *   marker inside the snapshot JSON) and a **final statement in the same
 *   batch** rewrites both to `BH-<yyyymmdd>-<id>` now that the row (and
 *   its id) exist — still atomic, never a MAX(id)+1 guess.
 *
 * - `GET /api/sales?from=&to=&shiftId=` — `SaleDto[]` newest first
 *   (full DTOs with lines); `from`/`to` are `YYYY-MM-DD` inclusive
 *   filters on `business_date`.
 * - `GET /api/sales/:id` — one `SaleDto`, or `404 SALE_NOT_FOUND`.
 */
import {
  allocateByLargestRemainder,
  convertUsdCentsToPaymentMinor,
  netUsdCentsFromPaymentMinor,
} from '../../shared/money';
import type {
  CurrencyCode,
  FxRate,
  PaymentMethod,
  ReceiptDto,
  ReceiptPaymentDto,
  SaleDto,
  SaleLineDto,
  SalePaymentDto,
  SalePaymentMethod,
  SaleState,
  SaleStatus,
  SaleSupplierOffsetDto,
} from '../../shared/types';
import type { AppliedPromotion, PromotionRule } from '../../shared/promotions';
import { saleCreateV2 } from '../../shared/v2-sales';
import { parseBody } from '../../shared/validation';
import {
  hasLinkedSupplierColumn,
  hasOffsetSaleColumn,
  loadOffsetsForSale,
  planSupplierOffsets,
  resolveCustomerSupplier,
  type PlannedSupplierOffset,
} from './_lib/supplierOffset';
import type { Actor } from './_lib/auth';
import { writeAudit, type AuditEntry } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { loadProductFactors, factorForUnit } from './_lib/units';
import type { ProductUnit } from '../../shared/types';
import {
  PricingError,
  priceSale,
  priceSaleWithFinalTotal,
  type PricedSale,
} from './_lib/pricing';
import { verifyManagerApproval } from './_lib/permissions';
import { businessDateInTz, businessTimeInTz, storeTimezone } from './_lib/shiftMath';
import { periodLockGuard } from './_lib/accountingExtras';
import { postSource } from '../accounting/posting';

export interface SalesEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface SalesContext {
  request: Request;
  env: SalesEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

interface SaleRow {
  id: number;
  receipt_no: string;
  shift_id: number;
  business_date: string;
  status: SaleStatus;
  subtotal_usd_cents: number;
  discount_usd_cents: number;
  net_usd_cents: number;
  payment_method: PaymentMethod;
  payment_currency: CurrencyCode;
  rate_id: number | null;
  rate_units_per_usd: string | null;
  converted_subtotal_minor: number;
  discount_payment_minor: number;
  discount_currency: CurrencyCode;
  total_due_minor: number;
  tendered_minor: number | null;
  change_minor: number | null;
  shamcash_receipt_no: string | null;
  duplicate_acknowledged: number;
  receipt_snapshot: string;
  client_request_id: string;
  actor: string | null;
  created_at: string;
  customer_id: number | null;
  customer_name: string | null;
  note: string | null;
  tax_usd_cents: number;
  tax_payment_minor: number;
  tax_inclusive: number;
  points_earned: number;
  points_redeemed: number;
  points_paid_usd_cents: number;
  promo_discount_usd_cents: number | null;
  promo_discount_payment_minor: number | null;
  promotions_snapshot: string | null;
  sold_base_qty: number;
  refunded_base_qty: number;
}

interface SaleItemRow {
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
  promo_discount_payment_minor: number | null;
  promo_discount_usd_cents: number | null;
}

interface SalePaymentRow {
  id: number;
  sale_id: number;
  method: SalePaymentMethod;
  amount_payment_minor: number;
  tendered_payment_minor: number | null;
  change_payment_minor: number | null;
  usd_cents: number;
  points: number;
  reference: string | null;
  shamcash_receipt_no: string | null;
  currency: string | null;
  rate_id: number | null;
  rate_units_per_usd: string | null;
  applied_invoice_minor: number | null;
  tendered_invoice_minor: number | null;
  change_invoice_minor: number | null;
}

interface CustomerRow {
  id: number;
  name: string;
  loyalty_points: number;
  credit_balance_usd_cents: number;
  credit_limit_usd_cents: number | null;
  linked_supplier_id?: number | null;
}

interface ProductRow {
  id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  cost_usd_cents: number;
  on_hand: number;
  unit: string;
  base_unit: string;
  tax_rate_bp: number | null;
  category_id: number | null;
}

interface PromotionRow {
  id: number;
  name: string;
  type: PromotionRule['type'];
  target_type: PromotionRule['targetType'];
  product_id: number | null;
  category_id: number | null;
  percent_bp: number;
  amount_usd_cents: number;
  min_qty: number;
  buy_qty: number;
  get_qty: number;
  active: number;
  starts_at: number | null;
  ends_at: number | null;
}

interface RateRow {
  id: number;
  currency: FxRate['currency'];
  effective_date: string;
  units_per_usd: string;
}

interface ShopSettings {
  shopNameEn: string;
  shopNameAr: string;
  shopPhone: string | null;
  /** Flat legacy address (`ReceiptDto.shopAddress`): EN line, else AR. */
  shopAddress: string | null;
  shopAddressEn: string | null;
  shopAddressAr: string | null;
  /** v2 settings snapshotted into receipt + pricing/loyalty. */
  taxRateBp: number;
  taxInclusive: boolean;
  loyaltyEarnRate: number;
  loyaltyPointValueUsdCents: number;
  cashierName: string | null;
  taxNumber: string | null;
  receiptFooter: string | null;
}

/**
 * Shop header frozen into every receipt snapshot under `shop` (keys are
 * the `settings` table keys). `shared/types.ts` carries this shape as
 * its exported `ShopSnapshot` type (mirrored by the local interface
 * below): both `ReceiptDto.shop`
 * and `SaleDto.shop` are `ShopSnapshot | undefined`, alongside the flat
 * `shopNameEn`/`shopNameAr`/`shopPhone`/`shopAddress` fields — so both
 * shapes are stored: flat for the typed DTO fields, `shop` for
 * renderers reading the raw snapshot JSON.
 */
interface ShopSnapshot {
  shop_name_en: string;
  shop_name_ar: string;
  shop_phone: string | null;
  shop_address_en: string | null;
  shop_address_ar: string | null;
}

const SALE_SELECT = `
  SELECT id, receipt_no, shift_id, business_date, status,
         subtotal_usd_cents, discount_usd_cents, net_usd_cents,
         payment_method, payment_currency, rate_id, rate_units_per_usd,
         converted_subtotal_minor, discount_payment_minor, discount_currency,
         total_due_minor, tendered_minor, change_minor, shamcash_receipt_no,
         duplicate_acknowledged, receipt_snapshot, client_request_id, actor, created_at,
         customer_id, customer_name, note, tax_usd_cents, tax_payment_minor,
         tax_inclusive, points_earned, points_redeemed, points_paid_usd_cents,
         promo_discount_usd_cents, promo_discount_payment_minor, promotions_snapshot,
         (SELECT COALESCE(SUM(si.base_qty), 0)
            FROM sale_items si WHERE si.sale_id = sales.id) AS sold_base_qty,
         (SELECT COALESCE(SUM(ri.qty), 0)
            FROM refund_items ri
            JOIN refunds r ON r.id = ri.refund_id
           WHERE r.sale_id = sales.id) AS refunded_base_qty
    FROM sales`;

const SALE_ITEM_SELECT = `
  SELECT id, sale_id, product_id, sku, name_en, name_ar, unit, unit_factor,
         qty, base_qty,
         unit_price_usd_cents, unit_price_minor, line_total_minor,
         net_line_total_minor, unit_cost_usd_cents, gross_line_total_usd_cents,
         allocated_discount_usd_cents, net_line_total_usd_cents, profit_usd_cents,
         tax_rate_bp, tax_usd_cents, tax_payment_minor, net_ex_tax_usd_cents,
         promo_discount_payment_minor, promo_discount_usd_cents
    FROM sale_items`;

const SALE_PAYMENT_SELECT = `
  SELECT id, sale_id, method, amount_payment_minor, tendered_payment_minor,
         change_payment_minor, usd_cents, points, reference, shamcash_receipt_no,
         currency, rate_id, rate_units_per_usd, applied_invoice_minor,
         tendered_invoice_minor, change_invoice_minor
    FROM sale_payments`;

/** Marker inside the pending receipt snapshot, replaced by the final
 *  receipt number in the same batch (see the module doc). Plain ASCII
 *  so JSON encoding never alters it. */
const PENDING_RECEIPT_MARKER = '__BH_PENDING_RECEIPT_NO__';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** UTC ISO timestamp with second precision (`YYYY-MM-DDTHH:MM:SSZ`). */
function utcTimestamp(instant: Date): string {
  return instant.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Trim free text; empty/missing becomes `null` (DTO form). */
function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Parse an optional `YYYY-MM-DD` query param; `undefined` means absent. */
function parseDateParam(
  raw: string | null,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw.trim() === '') return { ok: true, value: null };
  const value = raw.trim();
  if (!DATE_PATTERN.test(value) || !isCalendarDate(value)) {
    return { ok: false };
  }
  return { ok: true, value };
}

/**
 * Payment-currency shares of one ticket: allocate the converted subtotal
 * across line grosses (USD cents), then allocate the payment-currency
 * discount across those converted shares — both by largest remainder, so
 * the parts sum exactly to `convertedSubtotalMinor` / `discountPaymentMinor`
 * and the nets sum exactly to the ticket `totalDueMinor` (SaleLineDto
 * contract). Deterministic from the stored grosses, so DTOs rebuilt on
 * read match the values used for the receipt snapshot at sale time.
 */
function paymentAllocations(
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

type SaleLineDtoV3 = SaleLineDto & {
  promoDiscountMinor: number;
  promoDiscountUsdCents: number;
};

interface SalePaymentDtoV3 extends SalePaymentDto {
  currency: CurrencyCode;
  rateId: number | null;
  rateUnitsPerUsd: string | null;
  appliedInvoiceMinor: number;
  tenderedInvoiceMinor: number | null;
  changeInvoiceMinor: number | null;
}

interface SaleDtoV3 extends Omit<SaleDto, 'lines' | 'payments'> {
  lines: SaleLineDtoV3[];
  payments: SalePaymentDtoV3[];
  promoDiscountUsdCents: number;
  promoDiscountPaymentMinor: number;
  appliedPromotions: AppliedPromotion[];
}

function toLineDto(
  row: SaleItemRow,
  payment: { allocatedDiscountPaymentMinor: number; netLineTotalMinor: number },
  taxInclusive: boolean,
): SaleLineDtoV3 {
  const lineTotalMinor =
    row.line_total_minor ??
    payment.netLineTotalMinor + payment.allocatedDiscountPaymentMinor;
  const netLineTotalMinor = row.net_line_total_minor ?? payment.netLineTotalMinor;
  const taxPaymentMinor = row.tax_payment_minor ?? 0;
  // Discount share: gross − net + exclusive tax (net_line_total_minor is the
  // charged net: net incl. tax when exclusive, tax-inclusive net otherwise).
  const allocatedDiscountPaymentMinor =
    lineTotalMinor - netLineTotalMinor + (taxInclusive ? 0 : taxPaymentMinor);
  return {
    id: row.id,
    productId: row.product_id,
    sku: row.sku,
    nameEn: normalizeText(row.name_en),
    nameAr: normalizeText(row.name_ar),
    unit: (row.unit === 'piece' ||
    row.unit === 'dozen' ||
    row.unit === 'set' ||
    row.unit === 'pack' ||
    row.unit === 'kg' ||
    row.unit === 'carton'
      ? row.unit
      : 'piece') as ProductUnit,
    unitFactor: row.unit_factor,
    baseQty: row.base_qty,
    qty: row.qty,
    unitPriceMinor:
      row.unit_price_minor ??
      (row.qty > 0 ? Math.floor(lineTotalMinor / row.qty) : 0),
    lineTotalMinor,
    unitPriceUsdCents: row.unit_price_usd_cents,
    unitCostUsdCents: row.unit_cost_usd_cents,
    grossLineTotalUsdCents: row.gross_line_total_usd_cents,
    allocatedDiscountUsdCents: row.allocated_discount_usd_cents,
    netLineTotalUsdCents: row.net_line_total_usd_cents,
    profitUsdCents: row.profit_usd_cents,
    allocatedDiscountPaymentMinor,
    netLineTotalMinor,
    taxRateBp: row.tax_rate_bp ?? 0,
    taxUsdCents: row.tax_usd_cents ?? 0,
    taxPaymentMinor,
    netExTaxUsdCents: row.net_ex_tax_usd_cents ?? row.net_line_total_usd_cents,
    promoDiscountMinor: row.promo_discount_payment_minor ?? 0,
    promoDiscountUsdCents: row.promo_discount_usd_cents ?? 0,
  };
}

function saleRefundState(
  row: Pick<SaleRow, 'status' | 'sold_base_qty' | 'refunded_base_qty'>,
): SaleState {
  const sold = row.sold_base_qty ?? 0;
  const refunded = row.refunded_base_qty ?? 0;
  if (row.status === 'refunded' || (sold > 0 && refunded >= sold)) return 'refunded';
  if (refunded > 0) return 'partially_refunded';
  return 'completed';
}

function parsePromotionsSnapshot(raw: string | null | undefined): AppliedPromotion[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return [];
    const list = (parsed as { appliedPromotions?: unknown }).appliedPromotions;
    if (!Array.isArray(list)) return [];
    return list
      .filter((entry): entry is Record<string, unknown> =>
        typeof entry === 'object' && entry !== null,
      )
      .map((entry) => ({
        promotionId:
          typeof entry.promotionId === 'number' && Number.isFinite(entry.promotionId)
            ? Math.trunc(entry.promotionId)
            : 0,
        name: typeof entry.name === 'string' ? entry.name : '',
        type: typeof entry.type === 'string' ? entry.type : '',
        discountMinor:
          typeof entry.discountMinor === 'number' && Number.isFinite(entry.discountMinor)
            ? Math.trunc(entry.discountMinor)
            : 0,
      }));
  } catch {
    return [];
  }
}

function toPaymentDto(row: SalePaymentRow, sale: SaleRow): SalePaymentDtoV3 {
  // Legacy `sale_payments` rows (new columns all NULL) belong to the sale's
  // own currency/rate and applied the full row amount on the invoice.
  const legacyRow = row.currency === null || row.currency === undefined;
  const currency = (legacyRow ? sale.payment_currency : row.currency) as CurrencyCode;
  return {
    id: row.id,
    saleId: row.sale_id,
    method: row.method,
    amountMinor: row.amount_payment_minor,
    tenderedMinor: row.tendered_payment_minor,
    changeMinor: row.change_payment_minor,
    usdCents: row.usd_cents,
    points: row.points,
    reference: normalizeText(row.reference),
    shamcashReceiptNo: normalizeText(row.shamcash_receipt_no),
    currency,
    rateId: legacyRow ? sale.rate_id : (row.rate_id ?? null),
    rateUnitsPerUsd: legacyRow ? sale.rate_units_per_usd : (row.rate_units_per_usd ?? null),
    appliedInvoiceMinor: row.applied_invoice_minor ?? row.amount_payment_minor,
    tenderedInvoiceMinor:
      row.tendered_invoice_minor ??
      (legacyRow ? (row.tendered_payment_minor ?? null) : null),
    changeInvoiceMinor:
      row.change_invoice_minor ?? (legacyRow ? (row.change_payment_minor ?? null) : null),
  };
}

/** Legacy rows without `sale_payments` synthesize one payment row. */
function legacyPaymentFallback(row: SaleRow): SalePaymentDtoV3 {
  return {
    id: 0,
    saleId: row.id,
    method: row.payment_method,
    amountMinor: row.total_due_minor,
    tenderedMinor: row.tendered_minor,
    changeMinor: row.change_minor,
    usdCents: row.net_usd_cents,
    points: 0,
    reference: null,
    shamcashReceiptNo: row.shamcash_receipt_no,
    currency: row.payment_currency,
    rateId: row.rate_id,
    rateUnitsPerUsd: row.rate_units_per_usd,
    appliedInvoiceMinor: row.total_due_minor,
    tenderedInvoiceMinor: row.tendered_minor,
    changeInvoiceMinor: row.change_minor,
  };
}

function toDto(
  row: SaleRow,
  items: SaleItemRow[],
  paymentRows: SalePaymentRow[],
): SaleDtoV3 {
  const allocations = paymentAllocations(
    items.map((item) => item.gross_line_total_usd_cents),
    row.converted_subtotal_minor,
    row.discount_payment_minor,
  );
  const taxInclusive = row.tax_inclusive === 1;
  const lines = items.map((item, index) =>
    toLineDto(item, allocations[index], taxInclusive),
  );
  const payments =
    paymentRows.length > 0
      ? paymentRows.map((paymentRow) => toPaymentDto(paymentRow, row))
      : [legacyPaymentFallback(row)];
  // `SaleDto.shop` (shared/types.ts `ShopSnapshot`) carries the frozen
  // snapshot `shop` object, attached here at runtime (see ShopSnapshot).
  const dto: SaleDtoV3 & { shop?: ShopSnapshot } = {
    id: row.id,
    receiptNo: row.receipt_no,
    shiftId: row.shift_id,
    businessDate: row.business_date,
    createdAt: row.created_at,
    status: row.status,
    subtotalUsdCents: row.subtotal_usd_cents,
    discountUsdCents: row.discount_usd_cents,
    netUsdCents: row.net_usd_cents,
    paymentMethod: row.payment_method,
    paymentCurrency: row.payment_currency,
    rateId: row.rate_id,
    rateUnitsPerUsd: row.rate_units_per_usd,
    convertedSubtotalMinor: row.converted_subtotal_minor,
    discountPaymentMinor: row.discount_payment_minor,
    discountCurrency: row.discount_currency,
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
    taxInclusive,
    pointsEarned: row.points_earned ?? 0,
    pointsRedeemed: row.points_redeemed ?? 0,
    pointsPaidUsdCents: row.points_paid_usd_cents ?? 0,
    refundState: saleRefundState(row),
    cashier: snapshotCashier(row) ?? normalizeText(row.actor),
    payments,
    promoDiscountUsdCents: row.promo_discount_usd_cents ?? 0,
    promoDiscountPaymentMinor: row.promo_discount_payment_minor ?? 0,
    appliedPromotions: parsePromotionsSnapshot(row.promotions_snapshot),
  };
  const shop = snapshotShop(row);
  if (shop !== null) {
    dto.shop = shop;
  }
  return dto;
}

/** Load sale_payments rows for a set of sales, chunked ≤90 ids per query. */
async function loadPayments(
  db: DatabaseHandle,
  saleIds: number[],
): Promise<Map<number, SalePaymentRow[]>> {
  const bySale = new Map<number, SalePaymentRow[]>();
  for (let index = 0; index < saleIds.length; index += 90) {
    const chunk = saleIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(`${SALE_PAYMENT_SELECT} WHERE sale_id IN (${placeholders}) ORDER BY id ASC`)
      .bind(...chunk)
      .all<SalePaymentRow>();
    for (const row of results) {
      const payments = bySale.get(row.sale_id);
      if (payments) payments.push(row);
      else bySale.set(row.sale_id, [row]);
    }
  }
  return bySale;
}

/**
 * Load the line rows for a set of sale ids, chunked under the 100-bind
 * 100-bind limit (≤90 ids per query, mirroring reports.ts). Each sale
 * lands in exactly one chunk, so its lines keep `id ASC` order and the
 * caller's sale order is preserved by the outer result ordering.
 */
async function loadItems(
  db: DatabaseHandle,
  saleIds: number[],
): Promise<Map<number, SaleItemRow[]>> {
  const bySale = new Map<number, SaleItemRow[]>();
  for (let index = 0; index < saleIds.length; index += 90) {
    const chunk = saleIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(`${SALE_ITEM_SELECT} WHERE sale_id IN (${placeholders}) ORDER BY id ASC`)
      .bind(...chunk)
      .all<SaleItemRow>();

    for (const row of results) {
      const lines = bySale.get(row.sale_id);
      if (lines) {
        lines.push(row);
      } else {
        bySale.set(row.sale_id, [row]);
      }
    }
  }
  return bySale;
}

async function loadSaleDto(db: DatabaseHandle, row: SaleRow): Promise<SaleDtoV3> {
  const [items, payments, supplierOffsets] = await Promise.all([
    loadItems(db, [row.id]),
    loadPayments(db, [row.id]),
    loadOffsetsForSale(db, row.id),
  ]);
  const dto = toDto(row, items.get(row.id) ?? [], payments.get(row.id) ?? []);
  if (supplierOffsets.length > 0) {
    (dto as SaleDtoV3 & { supplierOffsets?: SaleSupplierOffsetDto[] }).supplierOffsets =
      supplierOffsets;
  }
  return dto;
}

/**
 * Load the promotion rules for sale pricing (active rows only; the shared
 * engine still filters by the time window via `isPromotionActiveNow`).
 * Missing table (very old test fixtures) degrades to no promotions.
 */
async function loadPromotionRules(db: DatabaseHandle): Promise<PromotionRule[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT id, name, type, target_type, product_id, category_id,
                percent_bp, amount_usd_cents, min_qty, buy_qty, get_qty,
                active, starts_at, ends_at
           FROM promotions
          WHERE active = 1
          ORDER BY id ASC`,
      )
      .bind()
      .all<PromotionRow>();
    return results.map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      targetType: row.target_type,
      productId: row.product_id ?? null,
      categoryId: row.category_id ?? null,
      percentBp: row.percent_bp,
      amountUsdCents: row.amount_usd_cents,
      minQty: row.min_qty,
      buyQty: row.buy_qty,
      getQty: row.get_qty,
      active: row.active === 1,
      startsAt: row.starts_at ?? null,
      endsAt: row.ends_at ?? null,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return [];
    throw error;
  }
}

/** Fetch one sale (with lines + payments) by id, or null. */
async function fetchSaleById(db: DatabaseHandle, id: number): Promise<SaleDtoV3 | null> {
  const row = await db.prepare(`${SALE_SELECT} WHERE id = ?`).bind(id).first<SaleRow>();
  if (!row) return null;
  return loadSaleDto(db, row);
}

/** Fetch one sale (with lines + payments) by idempotency key, or null. */
async function fetchByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<SaleDtoV3 | null> {
  const row = await db
    .prepare(`${SALE_SELECT} WHERE client_request_id = ?`)
    .bind(clientRequestId)
    .first<SaleRow>();
  if (!row) return null;
  return loadSaleDto(db, row);
}

/**
 * Latest revision of one currency effective **exactly** on `date`, or
 * null (C1: a revision from an earlier day is never silently reused —
 * callers surface {@link staleEffectiveDate} in the error instead).
 * Among that date's revisions the newest wins
 * (`created_at DESC, id DESC`).
 */
async function latestRate(
  db: DatabaseHandle,
  currency: FxRate['currency'],
  date: string,
): Promise<FxRate | null> {
  const row = await db
    .prepare(
      `SELECT id, currency, effective_date, units_per_usd
         FROM exchange_rates
        WHERE currency = ? AND effective_date = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .bind(currency, date)
    .first<RateRow>();
  if (!row) return null;
  return {
    id: row.id,
    currency: row.currency,
    effectiveDate: row.effective_date,
    unitsPerUsd: row.units_per_usd,
  };
}

/**
 * Most recent `effective_date` strictly before `date` for one currency,
 * or null when no earlier revision exists. Diagnostic only — carried in
 * `RATE_NOT_SET` details so the owner can see how stale the last rate
 * is; the stale revision itself is never applied to a sale.
 */
async function staleEffectiveDate(
  db: DatabaseHandle,
  currency: FxRate['currency'],
  date: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT effective_date
         FROM exchange_rates
        WHERE currency = ? AND effective_date < ?
        ORDER BY effective_date DESC, created_at DESC, id DESC
        LIMIT 1`,
    )
    .bind(currency, date)
    .first<Pick<RateRow, 'effective_date'>>();
  return row?.effective_date ?? null;
}

/**
 * Shop header lines for the receipt snapshot, from `settings`.
 *
 * The migration seeds a single legacy `shop_address`, while the Settings
 * API writes `shop_address_en` / `shop_address_ar` (upsert-created).
 * Resolution: the dedicated per-language keys win; the legacy
 * `shop_address` is the fallback for `shop_address_en` only (it was the
 * single-language address before the split), never for `_ar`.
 */
function parseSettingInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const text = (raw ?? '').trim();
  if (!/^-?\d+$/.test(text)) return fallback;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) return fallback;
  return value;
}

async function loadShopSettings(db: DatabaseHandle): Promise<ShopSettings> {
  const { results } = await db
    .prepare(
      `SELECT key, value FROM settings
        WHERE key IN ('shop_name_en', 'shop_name_ar', 'shop_phone',
                      'shop_address_en', 'shop_address_ar', 'shop_address',
                      'tax_rate_bp', 'tax_inclusive', 'loyalty_earn_rate',
                      'loyalty_point_value_usd_cents', 'cashier_name',
                      'tax_number', 'receipt_footer')`,
    )
    .bind()
    .all<{ key: string; value: string }>();
  const byKey = new Map(results.map((row) => [row.key, row.value ?? '']));
  const addressEn =
    normalizeText(byKey.get('shop_address_en')) ?? normalizeText(byKey.get('shop_address'));
  const addressAr = normalizeText(byKey.get('shop_address_ar'));
  return {
    shopNameEn: normalizeText(byKey.get('shop_name_en')) ?? 'Barhomnz',
    shopNameAr: normalizeText(byKey.get('shop_name_ar')) ?? 'برهومنز',
    shopPhone: normalizeText(byKey.get('shop_phone')),
    shopAddress: addressEn ?? addressAr,
    shopAddressEn: addressEn,
    shopAddressAr: addressAr,
    taxRateBp: parseSettingInt(byKey.get('tax_rate_bp'), 0, 0, 10000),
    taxInclusive: byKey.get('tax_inclusive') === '1',
    loyaltyEarnRate: parseSettingInt(byKey.get('loyalty_earn_rate'), 1, 0, 1000),
    loyaltyPointValueUsdCents: parseSettingInt(
      byKey.get('loyalty_point_value_usd_cents'),
      1,
      0,
      100000,
    ),
    cashierName: normalizeText(byKey.get('cashier_name')),
    taxNumber: normalizeText(byKey.get('tax_number')),
    receiptFooter: normalizeText(byKey.get('receipt_footer')),
  };
}

/** Cashier name frozen in a sale's receipt snapshot, if present. */
function snapshotCashier(row: SaleRow): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.receipt_snapshot);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const cashier = (parsed as Record<string, unknown>).cashier;
  return typeof cashier === 'string' ? normalizeText(cashier) : null;
}

/**
 * The `shop` header object frozen in a sale's receipt snapshot.
 *
 * Snapshots written before the `shop` object existed fall back to the
 * flat `ReceiptDto` shop fields (address → `shop_address_en`, AR address
 * null), so DTOs for older sales still carry a complete `shop`.
 * Returns null only when the snapshot JSON is unparseable.
 */
function snapshotShop(row: SaleRow): ShopSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.receipt_snapshot);
  } catch {
    return null;
  }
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
}

/**
 * Resolve the `:id` route segment. Prefers the route `params.id`
 * (dynamic-route file) and falls back to the last URL path segment so
 * the same handler works however it was routed.
 */
function resourceId(context: SalesContext): number | null {
  const candidate =
    context.params?.id ??
    new URL(context.request.url).pathname.split('/').filter(Boolean).pop();
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

function isCheckConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /CHECK constraint failed/i.test(message);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** Subtract whole calendar days from a `YYYY-MM-DD` date string. */
function subtractDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const ms = Date.UTC(year, month - 1, day) - days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Active AR ledger balance (debit − credit, USD cents) for one customer,
 * matching `party_id = customer.id` or untagged lines carrying the exact
 * customer name — the same rule the customers API uses.
 */
async function activeArBalanceForCustomer(
  db: DatabaseHandle,
  customer: { id: number; name: string },
): Promise<number> {
  try {
    const result = await db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_usd_cents - l.credit_usd_cents), 0) AS balance
           FROM journal_lines l
           JOIN journal_entries e ON e.id = l.entry_id
           JOIN accounts a ON a.id = l.account_id
          WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
            AND a.system_key = 'ar'
            AND (l.party_id = ?
                 OR (l.party_id IS NULL
                     AND lower(trim(COALESCE(l.party_name, ''))) = lower(trim(?))))`,
      )
      .bind(customer.id, customer.name)
      .first<{ balance: number }>();
    return Number(result?.balance ?? 0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return 0;
    throw error;
  }
}

export async function onRequestGet(context: SalesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  // `GET /api/sales/:id` (also reached via the sales/[id].ts shim).
  const byIdMatch = /^\/api\/sales\/([^/]+)$/.exec(path);
  if (byIdMatch) {
    const id = resourceId(context);
    if (id === null) {
      return fail('SALE_NOT_FOUND', 404, 'Sale not found');
    }
    const dto = await fetchSaleById(db, id);
    if (!dto) {
      return fail('SALE_NOT_FOUND', 404, 'Sale not found', { saleId: id });
    }
    return json(dto);
  }

  if (path !== '/api/sales') {
    return fail('NOT_FOUND', 404, 'Not found');
  }

  const conditions: string[] = [];
  const binds: unknown[] = [];

  const from = parseDateParam(url.searchParams.get('from'));
  if (!from.ok) {
    return fail('VALIDATION_ERROR', 400, 'from must be a YYYY-MM-DD date');
  }
  if (from.value !== null) {
    conditions.push('business_date >= ?');
    binds.push(from.value);
  }

  const to = parseDateParam(url.searchParams.get('to'));
  if (!to.ok) {
    return fail('VALIDATION_ERROR', 400, 'to must be a YYYY-MM-DD date');
  }
  if (to.value !== null) {
    conditions.push('business_date <= ?');
    binds.push(to.value);
  }

  const shiftIdRaw = url.searchParams.get('shiftId');
  if (shiftIdRaw !== null && shiftIdRaw.trim() !== '') {
    const shiftId = Number(shiftIdRaw);
    if (!Number.isSafeInteger(shiftId) || shiftId <= 0) {
      return fail('VALIDATION_ERROR', 400, 'shiftId must be a positive integer');
    }
    conditions.push('shift_id = ?');
    binds.push(shiftId);
  }

  const customerIdRaw = url.searchParams.get('customerId');
  if (customerIdRaw !== null && customerIdRaw.trim() !== '') {
    const customerId = Number(customerIdRaw);
    if (!Number.isSafeInteger(customerId) || customerId <= 0) {
      return fail('VALIDATION_ERROR', 400, 'customerId must be a positive integer');
    }
    conditions.push('customer_id = ?');
    binds.push(customerId);
  }

  const queryRaw = url.searchParams.get('query')?.trim() ?? '';
  if (queryRaw !== '') {
    const pattern = `%${escapeLike(queryRaw)}%`;
    conditions.push(
      `(receipt_no LIKE ? ESCAPE '\\' OR customer_name LIKE ? ESCAPE '\\'
        OR actor LIKE ? ESCAPE '\\'
        OR json_extract(receipt_snapshot, '$.cashier') LIKE ? ESCAPE '\\')`,
    );
    binds.push(pattern, pattern, pattern, pattern);
  }

  const statusRaw = url.searchParams.get('status');
  let statusFilter: SaleState | null = null;
  if (statusRaw !== null && statusRaw.trim() !== '') {
    const value = statusRaw.trim();
    if (value !== 'completed' && value !== 'partially_refunded' && value !== 'refunded') {
      return fail(
        'VALIDATION_ERROR',
        400,
        'status must be completed, partially_refunded or refunded',
      );
    }
    statusFilter = value;
  }

  const daysRaw = url.searchParams.get('days');
  if (daysRaw !== null && daysRaw.trim() !== '') {
    const days = Number(daysRaw);
    if (!Number.isSafeInteger(days) || days < 0) {
      return fail('VALIDATION_ERROR', 400, 'days must be a non-negative integer');
    }
    if (days > 0) {
      const today = businessDateInTz(new Date(), await storeTimezone(db));
      conditions.push('business_date >= ?');
      binds.push(subtractDays(today, days - 1));
    }
  }

  const limitRaw = url.searchParams.get('limit');
  let limit = 500;
  if (limitRaw !== null && limitRaw.trim() !== '') {
    const parsedLimit = Number(limitRaw);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
      return fail('VALIDATION_ERROR', 400, 'limit must be a positive integer');
    }
    limit = Math.min(parsedLimit, 2000);
  }

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`${SALE_SELECT}${where} ORDER BY id DESC`)
    .bind(...binds)
    .all<SaleRow>();

  const filtered =
    statusFilter === null
      ? results.slice(0, limit)
      : results.filter((row) => saleRefundState(row) === statusFilter).slice(0, limit);

  const [itemsBySale, paymentsBySale] = await Promise.all([
    loadItems(
      db,
      filtered.map((row) => row.id),
    ),
    loadPayments(
      db,
      filtered.map((row) => row.id),
    ),
  ]);

  return json(
    filtered.map((row) =>
      toDto(row, itemsBySale.get(row.id) ?? [], paymentsBySale.get(row.id) ?? []),
    ),
  );
}

export async function onRequestPost(context: SalesContext): Promise<Response> {
  const parsed = await parseBody(saleCreateV2, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  const requestId = data.clientRequestId;

  // 1. Idempotency first: a replayed request returns the original DTO
  //    and never touches stock again.
  const replay = await fetchByClientRequestId(db, requestId);
  if (replay) {
    return json(replay, 200);
  }

  // 1b. The sale's business date (store today) must fall in an open period.
  const tz = await storeTimezone(db);
  const now = new Date();
  const businessDate = businessDateInTz(now, tz);
  const locked = await periodLockGuard(db, businessDate);
  if (locked) return locked;

  // 2. An open shift is required for every sale (§8.1).
  const openShift = await db
    .prepare("SELECT id FROM shifts WHERE status = 'open' LIMIT 1")
    .bind()
    .first<{ id: number }>();
  if (!openShift) {
    return fail('NO_OPEN_SHIFT', 422, 'No shift is open');
  }

  // 3. Reload products from the DB (never trust client prices/stock).
  // Chunked ≤90 ids per query (the 100-bind parameter limit, review I5).
  const uniqueProductIds = [...new Set(data.lines.map((line) => line.productId))];
  const productsById = new Map<number, ProductRow>();
  for (let index = 0; index < uniqueProductIds.length; index += 90) {
    const chunk = uniqueProductIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results: productRows } = await db
      .prepare(
        `SELECT id, sku, name_en, name_ar, cost_usd_cents, on_hand, unit, base_unit,
                tax_rate_bp, category_id
           FROM products
          WHERE id IN (${placeholders})`,
      )
      .bind(...chunk)
      .all<ProductRow>();
    for (const row of productRows) {
      productsById.set(row.id, row);
    }
  }

  for (const line of data.lines) {
    if (!productsById.has(line.productId)) {
      return fail('PRODUCT_NOT_FOUND', 422, 'One or more products were not found', {
        productId: line.productId,
      });
    }
  }

  const { byProduct: factorMap } = await loadProductFactors(db, uniqueProductIds);
  const resolvedLines = data.lines.map((line) => {
    const product = productsById.get(line.productId) as ProductRow;
    const baseUnit = product.base_unit === 'kg' ? 'kg' : 'piece';
    const requestedUnit = (line.unit ?? product.unit) as ProductUnit;
    const factor = factorForUnit(
      baseUnit,
      requestedUnit,
      factorMap.get(product.id) ?? {},
    );
    return { line, product, unit: requestedUnit, factor };
  });
  const invalidUnit = resolvedLines.find((entry) => entry.factor === null);
  if (invalidUnit) {
    return fail('INVALID_UNIT', 422, 'Unit is not allowed for this product', {
      productId: invalidUnit.product.id,
      unit: invalidUnit.unit,
    });
  }

  // 4. Pinned rate for the business date resolved above. One `now`/`tz`
  // pair feeds the business date, the snapshot local time (M4) and
  // `createdAt`, so the three can never straddle midnight.
  let rate: FxRate | null = null;
  if (data.paymentCurrency !== 'USD') {
    rate = await latestRate(db, data.paymentCurrency, businessDate);
    if (!rate) {
      return fail('RATE_NOT_SET', 422, 'No exchange rate is set for this currency', {
        currency: data.paymentCurrency,
        businessDate,
        staleEffectiveDate: await staleEffectiveDate(db, data.paymentCurrency, businessDate),
      });
    }
  }

  // 5. ShamCash receipt requirements (§8.1), trimmed exact. Legacy
  //    requests validate the invoice-level receipt before pricing; split
  //    payments validate every ShamCash row the same way.
  const hasPayments = data.payments !== undefined;
  const legacyMethod: PaymentMethod | null = data.paymentMethod ?? null;
  let shamcashReceiptNo: string | null = null;
  if (!hasPayments) {
    if (legacyMethod === null) {
      return fail('VALIDATION_ERROR', 400, 'paymentMethod is required');
    }
    shamcashReceiptNo =
      legacyMethod === 'shamcash' ? (data.shamcashReceiptNo?.trim() ?? '') : null;
    if (legacyMethod === 'shamcash' && shamcashReceiptNo === '') {
      return fail('SHAMCASH_NO_REQUIRED', 400, 'ShamCash receipt number is required');
    }
  } else {
    for (const payment of data.payments ?? []) {
      if (payment.method === 'shamcash') {
        const receipt = payment.shamcashReceiptNo?.trim() ?? '';
        if (receipt === '') {
          return fail('SHAMCASH_NO_REQUIRED', 400, 'ShamCash receipt number is required');
        }
      }
    }
  }

  const settings = await loadShopSettings(db);

  // 6. Price the ticket authoritatively from the DB snapshots (promotion
  //    engine + discount allocation + per-line tax inclusive/exclusive +
  //    USD accounting). When `finalTotalMinor` is provided (quick/notebook
  //    sale), distribute the final customer total proportionally across lines.
  const isDirectFinalTotal = data.finalTotalMinor !== undefined;
  let priced: PricedSale;
  try {
    if (isDirectFinalTotal) {
      priced = priceSaleWithFinalTotal({
        lines: resolvedLines.map(({ line, product, unit, factor }) => ({
          productId: product.id,
          sku: product.sku,
          nameEn: product.name_en,
          nameAr: product.name_ar,
          qty: line.qty,
          unit,
          unitFactor: factor as number,
          unitCostUsdCents: product.cost_usd_cents,
          onHand: product.on_hand,
          taxRateBp: product.tax_rate_bp ?? null,
          categoryId: product.category_id ?? null,
        })),
        finalTotalMinor: data.finalTotalMinor as number,
        paymentCurrency: data.paymentCurrency,
        rate,
        taxRateBp: settings.taxRateBp,
        taxInclusive: settings.taxInclusive,
      });
    } else {
      const promotionRules = await loadPromotionRules(db);
      priced = priceSale({
        lines: resolvedLines.map(({ line, product, unit, factor }) => ({
          productId: product.id,
          sku: product.sku,
          nameEn: product.name_en,
          nameAr: product.name_ar,
          qty: line.qty,
          unit,
          unitFactor: factor as number,
          unitPriceMinor:
            line.unitPriceMinor ??
            (data.paymentCurrency === 'USD'
              ? (line.unitPriceUsdCents as number)
              : convertUsdCentsToPaymentMinor(
                  line.unitPriceUsdCents as number,
                  rate,
                  data.paymentCurrency,
                )),
          unitCostUsdCents: product.cost_usd_cents,
          onHand: product.on_hand,
          taxRateBp: product.tax_rate_bp ?? null,
          categoryId: product.category_id ?? null,
        })),
        paymentCurrency: data.paymentCurrency,
        rate,
        discountTotalMinor: data.discountTotalMinor,
        promotions: promotionRules,
        taxRateBp: settings.taxRateBp,
        taxInclusive: settings.taxInclusive,
      });
    }
  } catch (err) {
    if (err instanceof PricingError) {
      return fail(err.code, 422, err.message, err.details);
    }
    throw err;
  }

  // 6b. Cashier discount limit. Only the manual discount counts (promotion
  //     discounts are fixed rules, never an override; direct final-total
  //     rounding residuals are not manual discounts). Owner/manager roles
  //     are unlimited; legacy actors without a role (unit tests, old
  //     sessions) and actors without a numeric limit skip the check.
  const actor = context.data?.actor;
  const manualDiscountPaymentMinor =
    priced.discountPaymentMinor - priced.promoDiscountPaymentMinor;
  const grossTotalMinor = priced.lines.reduce((sum, line) => sum + line.lineTotalMinor, 0);
  const manualDiscountPercent =
    grossTotalMinor > 0
      ? Math.round((manualDiscountPaymentMinor * 10000) / grossTotalMinor) / 100
      : 0;
  let approverUsername: string | null = null;
  if (
    !isDirectFinalTotal &&
    actor &&
    typeof actor.role === 'string' &&
    actor.role !== 'owner' &&
    actor.role !== 'manager' &&
    typeof actor.maxDiscountPercent === 'number' &&
    Number.isFinite(actor.maxDiscountPercent)
  ) {
    const limitPercent = actor.maxDiscountPercent;
    if (
      manualDiscountPaymentMinor > 0 &&
      manualDiscountPaymentMinor * 100 > limitPercent * grossTotalMinor
    ) {
      const approval = await verifyManagerApproval(db, data.managerApproval);
      if (!approval.ok) {
        return fail(
          approval.code,
          403,
          approval.code === 'APPROVAL_REQUIRED'
            ? 'Manager approval is required for this discount'
            : 'Invalid manager approval',
          { limitPercent, required: true },
        );
      }
      approverUsername = approval.approver.username;
    }
  }

  // 7. A zero-total ticket is never ShamCash (§8.1).
  if (!hasPayments) {
    if (priced.totalDueMinor === 0 && legacyMethod === 'shamcash') {
      return fail('ZERO_TOTAL_SHAMCASH', 422, 'A zero-total ShamCash sale is not allowed');
    }
  } else if (
    priced.totalDueMinor === 0 &&
    (data.payments ?? []).some((payment) => payment.method === 'shamcash')
  ) {
    return fail('ZERO_TOTAL_SHAMCASH', 422, 'A zero-total ShamCash sale is not allowed');
  }

  // 8. Duplicate ShamCash receipt # (global, trimmed exact string —
  //    deliberately no unique constraint, spec C7/§11): warn with the
  //    earlier sale's details and write nothing until the retry
  //    acknowledges it.
  const shamcashReceipts: string[] = [];
  if (!hasPayments) {
    if (legacyMethod === 'shamcash' && shamcashReceiptNo) {
      shamcashReceipts.push(shamcashReceiptNo);
    }
  } else {
    for (const payment of data.payments ?? []) {
      if (payment.method === 'shamcash') {
        const receipt = payment.shamcashReceiptNo?.trim() ?? '';
        if (receipt) shamcashReceipts.push(receipt);
      }
    }
  }
  let duplicateAcknowledged = 0;
  for (const receipt of shamcashReceipts) {
    const earlier = await db
      .prepare(
        `SELECT id, receipt_no, business_date, payment_currency, total_due_minor
           FROM sales
          WHERE shamcash_receipt_no = ?
          ORDER BY id ASC
          LIMIT 1`,
      )
      .bind(receipt)
      .first<{
        id: number;
        receipt_no: string;
        business_date: string;
        payment_currency: CurrencyCode;
        total_due_minor: number;
      }>();
    if (earlier) {
      if (!data.acknowledgeDuplicateShamcash) {
        return fail(
          'DUPLICATE_SHAMCASH',
          409,
          'A sale with this ShamCash receipt number already exists',
          {
            earlier: {
              saleId: earlier.id,
              receiptNo: earlier.receipt_no,
              businessDate: earlier.business_date,
              paymentCurrency: earlier.payment_currency,
              totalDueMinor: earlier.total_due_minor,
            },
          },
        );
      }
      duplicateAcknowledged = 1;
    }
  }

  // 9. Optional customer (required for credit/points), then resolve the
  //    effective payment rows and validate the tender arithmetic.
  let customer: CustomerRow | null = null;
  if (data.customerId !== undefined && data.customerId !== null) {
    const hasLinked = await hasLinkedSupplierColumn(db);
    customer = await db
      .prepare(
        `SELECT id, name, loyalty_points, credit_balance_usd_cents,
                credit_limit_usd_cents,
                ${hasLinked ? 'linked_supplier_id' : 'NULL AS linked_supplier_id'}
           FROM customers WHERE id = ?`,
      )
      .bind(data.customerId)
      .first<CustomerRow>();
    if (!customer) {
      return fail('CUSTOMER_NOT_FOUND', 422, 'Customer not found', {
        customerId: data.customerId,
      });
    }
  }

  interface ResolvedPayment {
    method: SalePaymentMethod;
    /** Applied amount in the row currency (`sale_payments.amount_payment_minor`). */
    appliedMinor: number;
    tenderedMinor: number | null;
    changeMinor: number | null;
    usdCents: number;
    points: number;
    reference: string | null;
    shamcashReceiptNo: string | null;
    /** v3 per-row currency + pinned rate + invoice-currency amounts. */
    currency: CurrencyCode;
    rateId: number | null;
    rateUnitsPerUsd: string | null;
    appliedInvoiceMinor: number;
    tenderedInvoiceMinor: number | null;
    changeInvoiceMinor: number | null;
  }

  const paymentCurrency = data.paymentCurrency;
  const saleRate: FxRate | null = paymentCurrency === 'USD' ? null : rate;
  const paymentRowsInput = (data.payments ?? []).map((payment) => ({
    payment,
    currency: (payment.currency ?? paymentCurrency) as CurrencyCode,
  }));
  // Cross-currency split: any row in a currency other than the invoice's
  // payment currency takes the dedicated conversion branch below. When
  // every row matches the invoice currency the v2 logic runs unchanged.
  const crossCurrency =
    hasPayments && paymentRowsInput.some((entry) => entry.currency !== paymentCurrency);

  let resolvedPayments: ResolvedPayment[] = [];
  let legacyTenderedMinor: number | null = null;
  let legacyChangeMinor: number | null = null;

  if (!hasPayments) {
    const method = legacyMethod as PaymentMethod;
    if (method === 'cash') {
      const tendered = data.tenderedMinor ?? priced.totalDueMinor;
      if (tendered < priced.totalDueMinor) {
        return fail('INSUFFICIENT_TENDER', 422, 'Tendered amount is less than the total due', {
          tenderedMinor: tendered,
          totalDueMinor: priced.totalDueMinor,
        });
      }
      legacyTenderedMinor = tendered;
      legacyChangeMinor = tendered - priced.totalDueMinor;
      resolvedPayments = [
        {
          method: 'cash',
          appliedMinor: priced.totalDueMinor,
          tenderedMinor: tendered,
          changeMinor: legacyChangeMinor,
          usdCents: netUsdCentsFromPaymentMinor(
            priced.totalDueMinor,
            rate,
            data.paymentCurrency,
          ),
          points: 0,
          reference: null,
          shamcashReceiptNo: null,
          currency: paymentCurrency,
          rateId: saleRate?.id ?? null,
          rateUnitsPerUsd: saleRate?.unitsPerUsd ?? null,
          appliedInvoiceMinor: priced.totalDueMinor,
          tenderedInvoiceMinor: tendered,
          changeInvoiceMinor: legacyChangeMinor,
        },
      ];
    } else {
      resolvedPayments = [
        {
          method: 'shamcash',
          appliedMinor: priced.totalDueMinor,
          tenderedMinor: null,
          changeMinor: null,
          usdCents: netUsdCentsFromPaymentMinor(
            priced.totalDueMinor,
            rate,
            data.paymentCurrency,
          ),
          points: 0,
          reference: null,
          shamcashReceiptNo: shamcashReceiptNo,
          currency: paymentCurrency,
          rateId: saleRate?.id ?? null,
          rateUnitsPerUsd: saleRate?.unitsPerUsd ?? null,
          appliedInvoiceMinor: priced.totalDueMinor,
          tenderedInvoiceMinor: null,
          changeInvoiceMinor: null,
        },
      ];
    }
  } else if (!crossCurrency) {
    const pointValue = settings.loyaltyPointValueUsdCents;
    interface DraftPayment {
      method: SalePaymentMethod;
      /** Cash tendered; non-cash applied; points rows store 0 here. */
      amountMinor: number;
      appliedMinor: number;
      usdCents: number;
      points: number;
      reference: string | null;
      shamcashReceiptNo: string | null;
    }
    const drafts: DraftPayment[] = [];
    let totalPointsRedeemed = 0;

    for (const [index, payment] of (data.payments ?? []).entries()) {
      const reference = normalizeText(payment.reference);
      if (payment.method === 'points') {
        if (!customer) {
          return fail('CUSTOMER_REQUIRED', 422, 'A customer is required for points payments', {
            index,
            method: 'points',
          });
        }
        const points = payment.points ?? 0;
        if (!Number.isSafeInteger(points) || points <= 0) {
          return fail('INVALID_PAYMENT', 422, 'points must be a positive integer', {
            index,
            method: 'points',
          });
        }
        totalPointsRedeemed += points;
        const pointsUsd = points * pointValue;
        if (!Number.isSafeInteger(pointsUsd)) {
          return fail('INVALID_PAYMENT', 422, 'points value exceeds the safe integer range', {
            index,
            method: 'points',
          });
        }
        const appliedMinor = convertUsdCentsToPaymentMinor(
          pointsUsd,
          rate,
          data.paymentCurrency,
        );
        drafts.push({
          method: 'points',
          amountMinor: 0,
          appliedMinor,
          usdCents: pointsUsd,
          points,
          reference,
          shamcashReceiptNo: null,
        });
        continue;
      }

      if (payment.method === 'credit' && !customer) {
        return fail('CUSTOMER_REQUIRED', 422, 'A customer is required for store credit', {
          index,
          method: 'credit',
        });
      }
      const amount = payment.amountMinor;
      if (
        amount === undefined ||
        !Number.isSafeInteger(amount) ||
        amount <= 0
      ) {
        return fail('INVALID_PAYMENT', 422, 'amountMinor must be a positive integer', {
          index,
          method: payment.method,
        });
      }
      if (payment.method === 'cash') {
        drafts.push({
          method: 'cash',
          amountMinor: amount,
          appliedMinor: 0,
          usdCents: 0,
          points: 0,
          reference,
          shamcashReceiptNo: null,
        });
        continue;
      }
      const shamcashReceiptNoForRow =
        payment.method === 'shamcash' ? (payment.shamcashReceiptNo?.trim() ?? '') : null;
      if (payment.method === 'shamcash' && !shamcashReceiptNoForRow) {
        return fail('SHAMCASH_NO_REQUIRED', 400, 'ShamCash receipt number is required');
      }
      drafts.push({
        method: payment.method,
        amountMinor: amount,
        appliedMinor: amount,
        usdCents: netUsdCentsFromPaymentMinor(amount, rate, data.paymentCurrency),
        points: 0,
        reference,
        shamcashReceiptNo: shamcashReceiptNoForRow,
      });
    }

    if (totalPointsRedeemed > 0) {
      if (!customer) {
        return fail('CUSTOMER_REQUIRED', 422, 'A customer is required for points payments');
      }
      if (totalPointsRedeemed > customer.loyalty_points) {
        return fail('INVALID_PAYMENT', 422, 'Not enough loyalty points', {
          availablePoints: customer.loyalty_points,
          requestedPoints: totalPointsRedeemed,
        });
      }
    }

    const nonChangeApplied = drafts.reduce(
      (sum, draft) => (draft.method === 'cash' ? sum : sum + draft.appliedMinor),
      0,
    );
    if (nonChangeApplied > priced.totalDueMinor) {
      return fail(
        'NON_CASH_EXCEEDS_TOTAL',
        422,
        'غير النقدي يتجاوز إجمالي الفاتورة',
        {
          reason: 'INVALID_PAYMENT',
          nonChangeApplied,
          totalDueMinor: priced.totalDueMinor,
        },
      );
    }
    const cashTendered = drafts.reduce(
      (sum, draft) => (draft.method === 'cash' ? sum + draft.amountMinor : sum),
      0,
    );
    const paidTotal = nonChangeApplied + cashTendered;
    if (paidTotal < priced.totalDueMinor) {
      return fail('INSUFFICIENT_PAYMENT', 422, 'Paid amount is less than the total due', {
        remainingMinor: priced.totalDueMinor - paidTotal,
      });
    }

    // Distribute the cash applied share across cash rows in order; each
    // row's change is its tendered minus its applied share.
    let remainingCashApplied = priced.totalDueMinor - nonChangeApplied;
    resolvedPayments = drafts.map((draft) => {
      if (draft.method === 'cash') {
        const tendered = draft.amountMinor;
        const applied = Math.min(remainingCashApplied, tendered);
        remainingCashApplied -= applied;
        const change = tendered - applied;
        return {
          method: 'cash',
          appliedMinor: applied,
          tenderedMinor: tendered,
          changeMinor: change,
          usdCents: netUsdCentsFromPaymentMinor(applied, rate, data.paymentCurrency),
          points: 0,
          reference: draft.reference,
          shamcashReceiptNo: null,
          currency: paymentCurrency,
          rateId: saleRate?.id ?? null,
          rateUnitsPerUsd: saleRate?.unitsPerUsd ?? null,
          appliedInvoiceMinor: applied,
          tenderedInvoiceMinor: tendered,
          changeInvoiceMinor: change,
        };
      }
      return {
        method: draft.method,
        appliedMinor: draft.appliedMinor,
        tenderedMinor: null,
        changeMinor: null,
        usdCents: draft.usdCents,
        points: draft.points,
        reference: draft.reference,
        shamcashReceiptNo: draft.shamcashReceiptNo,
        currency: paymentCurrency,
        rateId: saleRate?.id ?? null,
        rateUnitsPerUsd: saleRate?.unitsPerUsd ?? null,
        appliedInvoiceMinor: draft.appliedMinor,
        tenderedInvoiceMinor: null,
        changeInvoiceMinor: null,
      };
    });
  } else {
    // Cross-currency split payments (feature 9): each row is tendered in its
    // own currency, converted through USD into the invoice payment currency
    // at the pinned rates, and the applied/change shares are stored in both
    // the row currency and the invoice currency.
    const rateCache = new Map<CurrencyCode, FxRate | null>();
    rateCache.set('USD', null);
    if (paymentCurrency !== 'USD') rateCache.set(paymentCurrency, saleRate);

    interface CrossCurrencyRow {
      index: number;
      method: 'cash' | 'shamcash' | 'card' | 'wallet';
      currency: CurrencyCode;
      rate: FxRate | null;
      amount: number;
      usdCents: number;
      invoiceMinor: number;
      reference: string | null;
      shamcashReceiptNo: string | null;
    }
    const rows: CrossCurrencyRow[] = [];
    for (const [index, entry] of paymentRowsInput.entries()) {
      const payment = entry.payment;
      if (
        payment.method !== 'cash' &&
        payment.method !== 'shamcash' &&
        payment.method !== 'card' &&
        payment.method !== 'wallet'
      ) {
        return fail(
          'INVALID_PAYMENT',
          422,
          'This payment method is not allowed in a cross-currency sale',
          { index, method: payment.method },
        );
      }
      const amount = payment.amountMinor;
      if (amount === undefined || !Number.isSafeInteger(amount) || amount <= 0) {
        return fail('INVALID_PAYMENT', 422, 'amountMinor must be a positive integer', {
          index,
          method: payment.method,
        });
      }
      const rowCur = entry.currency;
      let rowRate: FxRate | null = null;
      if (rowCur !== 'USD') {
        if (rateCache.has(rowCur)) {
          rowRate = rateCache.get(rowCur) ?? null;
        } else {
          rowRate = await latestRate(db, rowCur as FxRate['currency'], businessDate);
          if (!rowRate) {
            return fail('RATE_NOT_SET', 422, 'No exchange rate is set for this currency', {
              currency: rowCur,
              businessDate,
              staleEffectiveDate: await staleEffectiveDate(
                db,
                rowCur as FxRate['currency'],
                businessDate,
              ),
            });
          }
          rateCache.set(rowCur, rowRate);
        }
        if (!rowRate) {
          return fail('RATE_NOT_SET', 422, 'No exchange rate is set for this currency', {
            currency: rowCur,
            businessDate,
            staleEffectiveDate: await staleEffectiveDate(
              db,
              rowCur as FxRate['currency'],
              businessDate,
            ),
          });
        }
      }
      const shamcashReceiptNoForRow =
        payment.method === 'shamcash' ? (payment.shamcashReceiptNo?.trim() ?? '') : null;
      if (payment.method === 'shamcash' && !shamcashReceiptNoForRow) {
        return fail('SHAMCASH_NO_REQUIRED', 400, 'ShamCash receipt number is required');
      }
      const usdCents = netUsdCentsFromPaymentMinor(amount, rowRate, rowCur);
      const invoiceMinor = convertUsdCentsToPaymentMinor(
        usdCents,
        saleRate,
        paymentCurrency,
      );
      rows.push({
        index,
        method: payment.method,
        currency: rowCur,
        rate: rowRate,
        amount,
        usdCents,
        invoiceMinor,
        reference: normalizeText(payment.reference),
        shamcashReceiptNo: shamcashReceiptNoForRow,
      });
    }

    const nonCashInvoice = rows.reduce(
      (sum, row) => (row.method === 'cash' ? sum : sum + row.invoiceMinor),
      0,
    );
    if (nonCashInvoice > priced.totalDueMinor) {
      return fail(
        'NON_CASH_EXCEEDS_TOTAL',
        422,
        'غير النقدي يتجاوز إجمالي الفاتورة',
        {
          reason: 'INVALID_PAYMENT',
          nonChangeApplied: nonCashInvoice,
          totalDueMinor: priced.totalDueMinor,
        },
      );
    }
    const cashNeededInvoice = priced.totalDueMinor - nonCashInvoice;
    const cashTenderedInvoice = rows.reduce(
      (sum, row) => (row.method === 'cash' ? sum + row.invoiceMinor : sum),
      0,
    );
    if (cashTenderedInvoice < cashNeededInvoice) {
      return fail('INSUFFICIENT_PAYMENT', 422, 'Paid amount is less than the total due', {
        remainingMinor: cashNeededInvoice - cashTenderedInvoice,
      });
    }

    let remainingCashNeeded = cashNeededInvoice;
    resolvedPayments = rows.map((row) => {
      const rateId = row.rate?.id ?? null;
      const rateUnitsPerUsd = row.rate?.unitsPerUsd ?? null;
      if (row.method === 'cash') {
        const share = Math.min(row.invoiceMinor, remainingCashNeeded);
        remainingCashNeeded -= share;
        let rowAppliedMinor: number;
        if (share === row.invoiceMinor) {
          // Whole row consumed: keep the exact tendered row-currency amount.
          rowAppliedMinor = row.amount;
        } else {
          const usdShare = netUsdCentsFromPaymentMinor(
            share,
            saleRate,
            paymentCurrency,
          );
          rowAppliedMinor = Math.min(
            row.amount,
            convertUsdCentsToPaymentMinor(usdShare, row.rate, row.currency),
          );
        }
        const changeMinor = row.amount - rowAppliedMinor;
        return {
          method: 'cash',
          appliedMinor: rowAppliedMinor,
          tenderedMinor: row.amount,
          changeMinor,
          usdCents: netUsdCentsFromPaymentMinor(rowAppliedMinor, row.rate, row.currency),
          points: 0,
          reference: row.reference,
          shamcashReceiptNo: null,
          currency: row.currency,
          rateId,
          rateUnitsPerUsd,
          appliedInvoiceMinor: share,
          tenderedInvoiceMinor: row.invoiceMinor,
          changeInvoiceMinor: row.invoiceMinor - share,
        };
      }
      return {
        method: row.method,
        appliedMinor: row.amount,
        tenderedMinor: null,
        changeMinor: null,
        usdCents: row.usdCents,
        points: 0,
        reference: row.reference,
        shamcashReceiptNo: row.shamcashReceiptNo,
        currency: row.currency,
        rateId,
        rateUnitsPerUsd,
        appliedInvoiceMinor: row.invoiceMinor,
        tenderedInvoiceMinor: null,
        changeInvoiceMinor: null,
      };
    });
  }

  // Legacy `sales` columns: identical values for a single cash/ShamCash
  // payment; otherwise represent the sale as cash with exact tender.
  let storedPaymentMethod: PaymentMethod = 'cash';
  let storedTenderedMinor: number | null = null;
  let storedChangeMinor: number | null = null;
  let storedShamcashReceiptNo: string | null = null;
  if (!hasPayments) {
    storedPaymentMethod = legacyMethod as PaymentMethod;
    if (storedPaymentMethod === 'cash') {
      storedTenderedMinor = legacyTenderedMinor;
      storedChangeMinor = legacyChangeMinor;
    } else {
      storedShamcashReceiptNo = shamcashReceiptNo;
    }
  } else if (crossCurrency) {
    // Rows may be tendered in several currencies, so the single-currency
    // legacy columns cannot mirror one row: represent the sale as cash in
    // the invoice payment currency with exact tender.
    storedPaymentMethod = 'cash';
    storedTenderedMinor = priced.totalDueMinor;
    storedChangeMinor = 0;
    storedShamcashReceiptNo =
      resolvedPayments.find(
        (payment) => payment.method === 'shamcash' && payment.shamcashReceiptNo,
      )?.shamcashReceiptNo ?? null;
  } else if (
    resolvedPayments.length === 1 &&
    (resolvedPayments[0].method === 'cash' || resolvedPayments[0].method === 'shamcash')
  ) {
    const single = resolvedPayments[0];
    storedPaymentMethod = single.method === 'cash' ? 'cash' : 'shamcash';
    if (single.method === 'cash') {
      storedTenderedMinor = single.tenderedMinor;
      storedChangeMinor = single.changeMinor;
    } else {
      storedShamcashReceiptNo = single.shamcashReceiptNo;
    }
  } else {
    storedPaymentMethod = 'cash';
    storedTenderedMinor = priced.totalDueMinor;
    storedChangeMinor = 0;
    storedShamcashReceiptNo =
      resolvedPayments.find(
        (payment) => payment.method === 'shamcash' && payment.shamcashReceiptNo,
      )?.shamcashReceiptNo ?? null;
  }

  // Loyalty points: earn on the net (minus points-paid value), redeem the
  // points rows, and charge credit payments to the customer balance.
  const baseTotal = priced.netUsdCents;
  const pointsPaidBase = resolvedPayments.reduce(
    (sum, payment) =>
      payment.method === 'points'
        ? sum + payment.points * settings.loyaltyPointValueUsdCents
        : sum,
    0,
  );
  const pointsRedeemed = resolvedPayments.reduce(
    (sum, payment) => (payment.method === 'points' ? sum + payment.points : sum),
    0,
  );
  let pointsEarned = 0;
  if (customer) {
    const earnBase = baseTotal - pointsPaidBase;
    if (earnBase > 0 && settings.loyaltyEarnRate > 0) {
      pointsEarned = Number(
        (BigInt(earnBase) * BigInt(settings.loyaltyEarnRate)) / 100n,
      );
    }
  }
  const pointsPaidUsdCents = pointsPaidBase;
  const creditAppliedUsdCents = resolvedPayments.reduce(
    (sum, payment) => (payment.method === 'credit' ? sum + payment.usdCents : sum),
    0,
  );

  // Customer <-> Supplier contra-offset: when selling on credit to a customer
  // who is also a supplier (explicitly linked or matching an active supplier's
  // name), deduct up to `creditAppliedUsdCents` from their unpaid purchase
  // invoice(s) unless explicitly disabled (`supplierOffset.enabled === false`).
  let plannedSupplierOffsets: PlannedSupplierOffset[] = [];
  let totalSupplierOffsetUsdCents = 0;
  const offsetDisabled = data.supplierOffset?.enabled === false;
  const offsetExplicitlyRequested = data.supplierOffset?.enabled === true;
  const supportsOffset = await hasOffsetSaleColumn(db);
  if (customer && supportsOffset && !offsetDisabled && (creditAppliedUsdCents > 0 || offsetExplicitlyRequested)) {
    const resolvedSupplier = await resolveCustomerSupplier(
      db,
      customer,
      data.supplierOffset?.supplierId ?? null,
    );
    if (!resolvedSupplier) {
      if (offsetExplicitlyRequested) {
        return fail(
          'SUPPLIER_NOT_FOUND',
          422,
          'Customer is not linked to a supplier for purchase offset',
          { customerId: customer.id },
        );
      }
    } else if (creditAppliedUsdCents > 0) {
      const plan = await planSupplierOffsets(db, {
        supplierId: resolvedSupplier.supplierId,
        maxOffsetUsdCents: creditAppliedUsdCents,
        purchaseId: data.supplierOffset?.purchaseId ?? null,
      });
      if (!plan.ok) {
        return fail(plan.code, 422, plan.message, plan.details);
      }
      plannedSupplierOffsets = plan.allocations;
      totalSupplierOffsetUsdCents = plan.totalOffsetUsdCents;
    }
  }

  const netCreditIncreaseUsdCents = creditAppliedUsdCents - totalSupplierOffsetUsdCents;

  // Credit limit enforcement: a non-null limit above zero caps the customer's
  // AR ledger balance after this credit sale (net of any supplier purchase
  // contra-offset); limit 0 or null means unlimited.
  if (customer && netCreditIncreaseUsdCents > 0) {
    const rawLimit = customer.credit_limit_usd_cents;
    const creditLimitUsdCents =
      rawLimit === null || rawLimit === undefined ? null : Number(rawLimit);
    if (creditLimitUsdCents !== null && creditLimitUsdCents > 0) {
      const currentBalanceUsdCents = await activeArBalanceForCustomer(db, customer);
      const newBalanceUsdCents = currentBalanceUsdCents + netCreditIncreaseUsdCents;
      if (newBalanceUsdCents > creditLimitUsdCents) {
        return fail(
          'CREDIT_LIMIT_EXCEEDED',
          422,
          'This credit sale exceeds the customer credit limit',
          {
            creditLimitUsdCents,
            currentBalanceUsdCents,
            newBalanceUsdCents,
            customerId: customer.id,
          },
        );
      }
    }
  }

  const customerName = customer ? normalizeText(customer.name) : null;
  const note = normalizeText(data.note);
  const actorEmail = context.data?.actor?.email ?? null;
  const cashier = normalizeText(data.cashier) ?? settings.cashierName ?? actorEmail;

  // Receipt snapshot (ReceiptDto shape) frozen at sale time. The receipt
  // number is the pending marker for now — the final batch statement
  // rewrites it to the canonical `BH-<yyyymmdd>-<saleId>` in both the
  // column and this JSON (see the module doc).
  const createdAt = utcTimestamp(now);
  const shop = settings;
  type ReceiptPaymentDtoV3 = ReceiptPaymentDto & {
    currency: CurrencyCode;
    rateId: number | null;
    rateUnitsPerUsd: string | null;
    appliedInvoiceMinor: number;
    tenderedInvoiceMinor: number | null;
    changeInvoiceMinor: number | null;
  };
  const receiptPayments: ReceiptPaymentDtoV3[] = resolvedPayments.map((payment) => ({
    method: payment.method,
    amountMinor: payment.appliedMinor,
    tenderedMinor: payment.tenderedMinor,
    changeMinor: payment.changeMinor,
    usdCents: payment.usdCents,
    points: payment.points,
    reference: payment.reference,
    shamcashReceiptNo: payment.shamcashReceiptNo,
    currency: payment.currency,
    rateId: payment.rateId,
    rateUnitsPerUsd: payment.rateUnitsPerUsd,
    appliedInvoiceMinor: payment.appliedInvoiceMinor,
    tenderedInvoiceMinor: payment.tenderedInvoiceMinor,
    changeInvoiceMinor: payment.changeInvoiceMinor,
  }));
  // Flat fields keep the typed ReceiptDto shape; `shop` additionally
  // freezes the raw settings keys (see ShopSnapshot) for renderers
  // reading the stored snapshot JSON directly. `businessTime`/
  // `timeZone` (M4) freeze the local wall-clock time (and the zone it
  // was taken in) beside the UTC `createdAt`/`businessDate`.
  const receiptSnapshot: ReceiptDto & {
    shop: ShopSnapshot;
    businessTime: string;
    timeZone: string;
    promoDiscountPaymentMinor: number;
    promoDiscountUsdCents: number;
    appliedPromotions: Array<{ name: string; discountMinor: number }>;
    approvedBy?: string | null;
  } = {
    shopNameEn: shop.shopNameEn,
    shopNameAr: shop.shopNameAr,
    shopPhone: shop.shopPhone,
    shopAddress: shop.shopAddress,
    shop: {
      shop_name_en: shop.shopNameEn,
      shop_name_ar: shop.shopNameAr,
      shop_phone: shop.shopPhone,
      shop_address_en: shop.shopAddressEn,
      shop_address_ar: shop.shopAddressAr,
    },
    receiptNo: PENDING_RECEIPT_MARKER,
    businessDate,
    businessTime: businessTimeInTz(now, tz),
    timeZone: tz,
    createdAt,
    currency: data.paymentCurrency,
    paymentMethod: storedPaymentMethod,
    items: priced.lines.map((line) => ({
      nameEn: normalizeText(line.nameEn),
      nameAr: normalizeText(line.nameAr),
      sku: line.sku,
      qty: line.qty,
      unit: line.unit as ProductUnit,
      lineTotalMinor: line.chargedMinor,
      taxUsdCents: line.taxUsdCents,
      taxPaymentMinor: line.taxPaymentMinor,
    })),
    subtotalUsdCents: priced.subtotalUsdCents,
    netUsdCents: priced.netUsdCents,
    convertedSubtotalMinor: priced.convertedSubtotalMinor,
    discountPaymentMinor: priced.discountPaymentMinor,
    promoDiscountPaymentMinor: priced.promoDiscountPaymentMinor,
    promoDiscountUsdCents: priced.promoDiscountUsdCents,
    appliedPromotions: priced.appliedPromotions.map((promotion) => ({
      name: promotion.name,
      discountMinor: promotion.discountMinor,
    })),
    totalDueMinor: priced.totalDueMinor,
    rateUnitsPerUsd: rate?.unitsPerUsd ?? null,
    tenderedMinor: storedTenderedMinor,
    changeMinor: storedChangeMinor,
    shamcashReceiptNo: storedShamcashReceiptNo,
    taxUsdCents: priced.taxUsdCents,
    taxPaymentMinor: priced.taxPaymentMinor,
    taxInclusive: priced.taxInclusive,
    customerName,
    note,
    pointsEarned,
    pointsRedeemed,
    payments: receiptPayments,
    taxNumber: settings.taxNumber,
    receiptFooter: settings.receiptFooter,
    cashier,
  };
  if (approverUsername !== null) {
    receiptSnapshot.approvedBy = approverUsername;
  }

  const promotionsSnapshot = JSON.stringify({
    appliedPromotions: priced.appliedPromotions,
    lines: priced.lines
      .map((line, index) => ({
        index,
        promotionId: line.promotionId,
        name: line.promotionName,
        discountMinor: line.promoDiscountMinor,
      }))
      .filter((line) => line.promotionId !== null),
  });

  const pendingReceiptNo = `BH-PENDING-${requestId}`;

  // 10. One transaction: sale + items + stock + ledger.
  const statements: PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO sales
           (receipt_no, shift_id, business_date, status,
            subtotal_usd_cents, discount_usd_cents, net_usd_cents,
            payment_method, payment_currency, rate_id, rate_units_per_usd,
            converted_subtotal_minor, discount_payment_minor, discount_currency,
            total_due_minor, tendered_minor, change_minor, shamcash_receipt_no,
            duplicate_acknowledged, receipt_snapshot, client_request_id, actor,
            created_at,
            customer_id, customer_name, note, tax_usd_cents, tax_payment_minor,
            tax_inclusive, points_earned, points_redeemed, points_paid_usd_cents,
            promo_discount_usd_cents, promo_discount_payment_minor, promotions_snapshot)
         VALUES (?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        pendingReceiptNo,
        openShift.id,
        businessDate,
        priced.subtotalUsdCents,
        priced.discountUsdCents,
        priced.netUsdCents,
        storedPaymentMethod,
        data.paymentCurrency,
        rate?.id ?? null,
        rate?.unitsPerUsd ?? null,
        priced.convertedSubtotalMinor,
        priced.discountPaymentMinor,
        data.paymentCurrency,
        priced.totalDueMinor,
        storedTenderedMinor,
        storedChangeMinor,
        storedShamcashReceiptNo,
        duplicateAcknowledged,
        JSON.stringify(receiptSnapshot),
        requestId,
        actorEmail,
        createdAt,
        customer?.id ?? null,
        customerName,
        note,
        priced.taxUsdCents,
        priced.taxPaymentMinor,
        priced.taxInclusive ? 1 : 0,
        pointsEarned,
        pointsRedeemed,
        pointsPaidUsdCents,
        priced.promoDiscountUsdCents,
        priced.promoDiscountPaymentMinor,
        promotionsSnapshot,
      ),
  ];

  priced.lines.forEach((line) => {
    statements.push(
      db
        .prepare(
          `INSERT INTO sale_items
             (sale_id, product_id, sku, name_en, name_ar, unit, unit_factor,
              qty, base_qty, unit_price_usd_cents, unit_price_minor,
              line_total_minor, net_line_total_minor, unit_cost_usd_cents,
              gross_line_total_usd_cents, allocated_discount_usd_cents,
              net_line_total_usd_cents, profit_usd_cents,
              tax_rate_bp, tax_usd_cents, tax_payment_minor, net_ex_tax_usd_cents,
              promo_discount_payment_minor, promo_discount_usd_cents)
           VALUES ((SELECT id FROM sales WHERE client_request_id = ?),
                   ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                   ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          requestId,
          line.productId,
          line.sku,
          line.nameEn,
          line.nameAr,
          line.unit,
          line.unitFactor,
          line.qty,
          line.baseQty,
          line.unitPriceUsdCents,
          line.unitPriceMinor,
          line.lineTotalMinor,
          line.netLineTotalMinor,
          line.unitCostUsdCents,
          line.grossUsdCents,
          line.discountUsdCents,
          line.netUsdCents,
          line.profitUsdCents,
          line.taxRateBp,
          line.taxUsdCents,
          line.taxPaymentMinor,
          line.netExTaxUsdCents,
          line.promoDiscountMinor,
          line.promoDiscountUsdCents,
        ),
    );
  });

  for (const payment of resolvedPayments) {
    statements.push(
      db
        .prepare(
          `INSERT INTO sale_payments
             (sale_id, method, amount_payment_minor, tendered_payment_minor,
              change_payment_minor, usd_cents, points, reference,
              shamcash_receipt_no, created_at,
              currency, rate_id, rate_units_per_usd, applied_invoice_minor,
              tendered_invoice_minor, change_invoice_minor)
           VALUES ((SELECT id FROM sales WHERE client_request_id = ?),
                   ?, ?, ?, ?, ?, ?, ?, ?, ?,
                   ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          requestId,
          payment.method,
          payment.appliedMinor,
          payment.tenderedMinor,
          payment.changeMinor,
          payment.usdCents,
          payment.points,
          payment.reference,
          payment.shamcashReceiptNo,
          createdAt,
          payment.currency,
          payment.rateId,
          payment.rateUnitsPerUsd,
          payment.appliedInvoiceMinor,
          payment.tenderedInvoiceMinor,
          payment.changeInvoiceMinor,
        ),
    );
  }

  // The `on_hand >= 0` CHECK is the race backstop: a decrement that
  // would drive stock negative fails the CHECK and rolls back the whole
  // batch (including the sale row) — no partial sale can survive.
  for (const line of priced.lines) {
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET on_hand = on_hand - ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(line.baseQty, line.productId),
    );
  }

  for (const line of priced.lines) {
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reference_type, reference_id, actor)
           VALUES (?, ?, 'sale', 'sale',
                   (SELECT id FROM sales WHERE client_request_id = ?), ?)`,
        )
        .bind(line.productId, -line.baseQty, requestId, actorEmail),
    );
  }

  if (customer) {
    statements.push(
      db
        .prepare(
          `UPDATE customers
              SET loyalty_points = loyalty_points + ?,
                  total_spent_usd_cents = total_spent_usd_cents + ?,
                  visits = visits + 1,
                  credit_balance_usd_cents = credit_balance_usd_cents + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(
          pointsEarned - pointsRedeemed,
          priced.netUsdCents,
          netCreditIncreaseUsdCents,
          customer.id,
        ),
    );
  }

  // Final receipt number + snapshot fix-up. The sale row (and its id)
  // exists by now within this same batch, so the canonical
  // `BH-<yyyymmdd>-<id>` needs no sequence guess.
  statements.push(
    db
      .prepare(
        `UPDATE sales
            SET receipt_no = 'BH-' || replace(business_date, '-', '') || '-' || id,
                receipt_snapshot = replace(
                  receipt_snapshot, ?,
                  'BH-' || replace(business_date, '-', '') || '-' || id)
          WHERE client_request_id = ?`,
      )
      .bind(PENDING_RECEIPT_MARKER, requestId),
  );

  // Contra supplier-purchase offset rows: inserted in the SAME atomic batch
  // after `receipt_no` is finalized, with `shift_id = NULL` so physical cash
  // drawers are never touched.
  for (const offset of plannedSupplierOffsets) {
    statements.push(
      db
        .prepare(
          `INSERT INTO supplier_payments
             (supplier_id, purchase_id, amount_usd_cents, method, reference, note,
              paid_at, actor, client_request_id, shift_id, offset_sale_id)
           VALUES (
             ?, ?, ?, 'cash',
             (SELECT receipt_no FROM sales WHERE client_request_id = ?),
             'مقاصة فاتورة بيع ' || (SELECT receipt_no FROM sales WHERE client_request_id = ?),
             ?, ?, ?, NULL,
             (SELECT id FROM sales WHERE client_request_id = ?)
           )`,
        )
        .bind(
          offset.supplierId,
          offset.purchaseId,
          offset.amountUsdCents,
          requestId,
          requestId,
          createdAt,
          actorEmail,
          `sale-offset:${requestId}:${offset.purchaseId}`,
          requestId,
        ),
    );
  }

  try {
    await db.batch(statements);
  } catch (err) {
    // Race backstop: a concurrent request with the same key won the
    // unique constraint — return its original row, not an error.
    if (isUniqueConstraintError(err)) {
      const original = await fetchByClientRequestId(db, requestId);
      if (original) {
        return json(original, 200);
      }
    }
    // Lost the stock race between the pre-check and the batch: the
    // on_hand CHECK aborted the transaction. Name the product that is
    // now short (cumulative across its lines), if any.
    if (isCheckConstraintError(err)) {
      const cumulative = new Map<number, number>();
      for (const line of priced.lines) {
        cumulative.set(line.productId, (cumulative.get(line.productId) ?? 0) + line.baseQty);
      }
      // Re-read fresh stock: the pre-batch snapshot passed pricing, so
      // only a concurrent sale can have made a product short by now.
      for (const [productId, qty] of cumulative) {
        const fresh = await db
          .prepare('SELECT on_hand FROM products WHERE id = ?')
          .bind(productId)
          .first<{ on_hand: number }>();
        if (fresh && qty > fresh.on_hand) {
          return fail('INSUFFICIENT_STOCK', 422, 'Insufficient stock', { productId });
        }
      }
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to post sale');
  }

  const created = await fetchByClientRequestId(db, requestId);
  if (!created) {
    return fail('INTERNAL_ERROR', 500, 'Failed to post sale');
  }

  // Accounting hook: post the sale journal entry and any contra supplier
  // purchase offset entries; accounting failures must never break the sale
  // itself (sync/backfill can heal a missed entry).
  try {
    await postSource(db, 'sale', created.id);
  } catch (err) {
    console.error('accounting post failed (sale)', created.id, err);
  }

  const createdOffsets =
    (created as SaleDtoV3 & { supplierOffsets?: SaleSupplierOffsetDto[] }).supplierOffsets ?? [];
  for (const offset of createdOffsets) {
    try {
      await postSource(db, 'supplier_payment', offset.supplierPaymentId);
    } catch (err) {
      console.error('accounting post failed (sale supplier_offset)', offset.supplierPaymentId, err);
    }
  }

  const auditEntry: AuditEntry = {
    action: 'sale.create',
    entityType: 'sale',
    entityId: created.id,
    summary: `فاتورة ${created.receiptNo} بقيمة ${created.totalDueMinor} ${created.paymentCurrency}`,
    metadata: {
      receiptNo: created.receiptNo,
      totalDueMinor: created.totalDueMinor,
      paymentCurrency: created.paymentCurrency,
      discountPaymentMinor: created.discountPaymentMinor,
      discountPercent: manualDiscountPercent,
      promoDiscountPaymentMinor: priced.promoDiscountPaymentMinor,
      promoDiscountUsdCents: priced.promoDiscountUsdCents,
      appliedPromotions: priced.appliedPromotions,
      approvedBy: approverUsername,
      cashier: created.cashier ?? null,
      payments: created.payments.map((payment) => ({
        method: payment.method,
        currency: payment.currency,
        amountMinor: payment.amountMinor,
        appliedInvoiceMinor: payment.appliedInvoiceMinor,
        tenderedMinor: payment.tenderedMinor,
        changeMinor: payment.changeMinor,
        usdCents: payment.usdCents,
      })),
    },
  };
  try {
    await writeAudit(db, context.data?.actor ?? null, auditEntry);
  } catch (err) {
    console.error('sale audit failed', err);
  }
  return json(created, 201);
}

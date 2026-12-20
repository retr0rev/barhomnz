/**
 * Refunds API — full-sale reversal (Task 14, spec §8.4/§11).
 *
 * Route: `POST /api/sales/:id/refunds`, served by
 * the thin shim `sales/[id]/refunds.ts` which re-exports
 * {@link onRequestPost}. The id is read from `context.params.id` and
 * falls back to the second-to-last URL segment, the same pattern as
 * `products/[id]/adjust.ts`.
 *
 * Payload (`refundCreate`): `{ clientRequestId, shamcashSentConfirmed?,
 * externalRef? }`. Handler order:
 *
 * 1. Idempotency: an existing `refunds.client_request_id` returns the
 *    original `RefundDto` with 200 and changes nothing.
 * 2. The sale must exist, else `404 SALE_NOT_FOUND`.
 * 3. One reversal per sale (`refunds.sale_id` UNIQUE): an existing refund
 *    row (or a sale already `status='refunded'`) is
 *    `409 ALREADY_REFUNDED` with `details.refundId` when known.
 * 4. An open shift is required, else `422 NO_OPEN_SHIFT`. The refund is
 *    booked to the **currently open** shift even when the sale belonged
 *    to an earlier shift (§8.2/§8.4), so its amount leaves today's
 *    bucket in the original method/currency/rate.
 * 5. A ShamCash original requires `shamcashSentConfirmed === true`, else
 *    `422 SHAMCASH_REFUND_NOT_CONFIRMED` (owner confirmation only — the
 *    app cannot verify the external transfer, spec §11).
 * 6. Sale lines are reloaded (product ids/qtys for restock, frozen
 *    names/SKU/grosses for the receipt snapshot).
 * 7. ONE `db.batch()` (transaction):
 *    - `refunds` row — reversal totals copied verbatim from the sale
 *      (subtotal/discount/net USD, payment method/currency, pinned rate
 *      id + TEXT snapshot, converted subtotal, discount minors, total
 *      due), `shift_id` = current open shift, `external_ref`,
 *      `shamcash_sent_confirmed` (1 only for a confirmed ShamCash
 *      original), receipt snapshot JSON, actor;
 *    - per line `products.on_hand += qty`;
 *    - per line `inventory_movements` (`type='refund'`, `qty_delta=+qty`,
 *      `reference_type='refund'`,
 *      `reference_id=(SELECT id FROM refunds WHERE client_request_id=?)`);
 *    - `UPDATE sales SET status='refunded' WHERE id=? AND status='completed'`
 *      (guarded; `'completed'` is the SQL enum value).
 *    The UNIQUE constraints (`sale_id`, `client_request_id`) are the race
 *    backstops: a unique violation re-selects the stored refund (by key,
 *    then by sale) and returns it with 200 — stock moves exactly once.
 *
 * The refund receipt snapshot freezes the original receipt number and the
 * shop header read directly from `settings`, plus the original lines in
 * payment-currency minor units and the reversal totals. Shape:
 *
 * ```
 * { kind: 'refund', isRefund: true, originalReceiptNo, receiptNo,
 *   businessDate, createdAt, currency, paymentMethod,
 *   shopNameEn, shopNameAr, shopPhone, shopAddress,
 *   shop: { shop_name_en, shop_name_ar, shop_phone,
 *           shop_address_en, shop_address_ar },
 *   items: [{ nameEn, nameAr, sku, qty, lineTotalMinor }],
 *   subtotalUsdCents, convertedSubtotalMinor, discountPaymentMinor,
 *   totalDueMinor, rateUnitsPerUsd, tenderedMinor: null,
 *   changeMinor: null, shamcashReceiptNo, externalRef }
 * ```
 *
 * `RefundDto` (camelCase, returned with 201 on create / 200 on replay):
 *
 * ```
 * { id, saleId, shiftId, businessDate, createdAt,
 *   subtotalUsdCents, discountUsdCents, netUsdCents,
 *   paymentMethod, paymentCurrency, rateId, rateUnitsPerUsd,
 *   convertedSubtotalMinor, discountPaymentMinor, totalDueMinor,
 *   externalRef, shamcashSentConfirmed, actor, clientRequestId,
 *   receiptSnapshot }
 * ```
 *
 * `RefundDto` is defined in `shared/types.ts` (alongside `SaleDto` and
 * `ReceiptDto`); the interface below mirrors that canonical shape and
 * is exported from this module for the sales-history UI (Task 12) to
 * consume.
 */
import { allocateByLargestRemainder } from '../../shared/money';
import type {
  CurrencyCode,
  PaymentMethod,
  ReceiptItemDto,
  RefundMethod,
  ReturnReason,
  SaleStatus,
} from '../../shared/types';
import { refundCreateV2 } from '../../shared/v2-sales';
import { parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { hasPermission, verifyManagerApproval } from './_lib/permissions';
import {
  computeReturnLines,
  ReturnError,
  returnWindowAllowed,
  returnWindowDays,
  type PriorReturnItem,
  type ReturnSaleItem,
} from './_lib/returns';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import { periodLockGuard } from './_lib/accountingExtras';
import { postSource } from '../accounting/posting';

export interface RefundsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface RefundsContext {
  request: Request;
  env: RefundsEnv;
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
  total_due_minor: number;
  shamcash_receipt_no: string | null;
  customer_id: number | null;
  points_earned: number;
}

interface SaleItemRow {
  id: number;
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  unit: string;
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
  net_ex_tax_usd_cents: number | null;
  tax_usd_cents: number;
  tax_payment_minor: number;
}

interface RefundRow {
  id: number;
  sale_id: number;
  shift_id: number;
  business_date: string;
  subtotal_usd_cents: number;
  discount_usd_cents: number;
  net_usd_cents: number;
  payment_method: PaymentMethod;
  payment_currency: CurrencyCode;
  rate_id: number | null;
  rate_units_per_usd: string | null;
  converted_subtotal_minor: number;
  discount_payment_minor: number;
  total_due_minor: number;
  external_ref: string | null;
  shamcash_sent_confirmed: number;
  reason: ReturnReason | null;
  note: string | null;
  receipt_snapshot: string;
  client_request_id: string;
  actor: string | null;
  created_at: string;
  refund_method: RefundMethod | null;
  reason_text: string | null;
  tax_usd_cents: number;
  tax_payment_minor: number;
  points_reversed: number;
  credit_usd_cents: number;
}

interface RefundItemRow {
  refund_id: number;
  sale_item_id: number;
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  qty: number;
  unit_price_usd_cents: number;
  unit_cost_usd_cents: number;
  refund_usd_cents: number;
  refund_payment_minor: number;
  cost_usd_cents: number;
  restock: number;
  reason: string | null;
  tax_usd_cents: number;
  tax_payment_minor: number;
}

/** One returned line as exposed to the client. */
export interface RefundItemDto {
  saleItemId: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qty: number;
  unitPriceUsdCents: number;
  unitCostUsdCents: number;
  refundUsdCents: number;
  refundPaymentMinor: number;
  costUsdCents: number;
  restock: boolean;
  reason: string | null;
  taxUsdCents: number;
  taxPaymentMinor: number;
}

/** Shop header frozen into the refund receipt snapshot (settings keys). */
interface ShopSnapshot {
  shop_name_en: string;
  shop_name_ar: string;
  shop_phone: string | null;
  shop_address_en: string | null;
  shop_address_ar: string | null;
}

interface ShopSettings {
  shopNameEn: string;
  shopNameAr: string;
  shopPhone: string | null;
  /** Flat legacy address (`ReceiptDto.shopAddress`): EN line, else AR. */
  shopAddress: string | null;
  shopAddressEn: string | null;
  shopAddressAr: string | null;
}

/** Immutable refund receipt snapshot stored in `refunds.receipt_snapshot`. */
export interface RefundReceiptSnapshot {
  kind: 'refund';
  isRefund: true;
  originalReceiptNo: string;
  /** Same as `originalReceiptNo`; lets a ReceiptDto renderer show the
   *  reversal as "refund of <receipt no>" without a separate lookup. */
  receiptNo: string;
  businessDate: string;
  createdAt: string;
  currency: CurrencyCode;
  paymentMethod: PaymentMethod;
  shopNameEn: string;
  shopNameAr: string;
  shopPhone: string | null;
  shopAddress: string | null;
  shop: ShopSnapshot;
  items: ReceiptItemDto[];
  subtotalUsdCents: number;
  convertedSubtotalMinor: number;
  discountPaymentMinor: number;
  totalDueMinor: number;
  rateUnitsPerUsd: string | null;
  tenderedMinor: null;
  changeMinor: null;
  shamcashReceiptNo: string | null;
  externalRef: string | null;
  /** v2 additions (absent on legacy snapshots). */
  refundMethod?: RefundMethod;
  taxUsdCents?: number;
  taxPaymentMinor?: number;
  cashier?: string | null;
  /** v3: manager/owner username that approved a cashier refund. */
  approvedBy?: string | null;
}

/**
 * Full refund as returned by the API. Mirrors the `refunds` row with
 * camelCase names; `businessDate` is the refund's own business date (the
 * refund is a separate negative transaction, dated when it was issued)
 * and therefore has no dedicated SQL column — it is frozen in the
 * snapshot and recomputed from `created_at` as a fallback.
 */
export interface RefundDto {
  id: number;
  saleId: number;
  shiftId: number;
  /** Business date of the refund in the store timezone, `YYYY-MM-DD`. */
  businessDate: string;
  /** UTC ISO timestamp. */
  createdAt: string;
  subtotalUsdCents: number;
  discountUsdCents: number;
  netUsdCents: number;
  paymentMethod: PaymentMethod;
  paymentCurrency: CurrencyCode;
  rateId: number | null;
  rateUnitsPerUsd: string | null;
  convertedSubtotalMinor: number;
  discountPaymentMinor: number;
  totalDueMinor: number;
  externalRef: string | null;
  reason: ReturnReason | null;
  note: string | null;
  shamcashSentConfirmed: boolean;
  actor: string | null;
  clientRequestId: string;
  receiptSnapshot: RefundReceiptSnapshot | null;
  items: RefundItemDto[];
  /** v2 additions (legacy rows report effective refundMethod + zeros). */
  refundMethod: RefundMethod;
  reasonText: string | null;
  taxUsdCents: number;
  taxPaymentMinor: number;
  pointsReversed: number;
  creditUsdCents: number;
}

const SALE_SELECT = `
  SELECT id, receipt_no, shift_id, business_date, status,
         subtotal_usd_cents, discount_usd_cents, net_usd_cents,
         payment_method, payment_currency, rate_id, rate_units_per_usd,
         converted_subtotal_minor, discount_payment_minor, total_due_minor,
         shamcash_receipt_no, customer_id, points_earned
    FROM sales`;

const SALE_ITEM_SELECT = `
  SELECT id, product_id, sku, name_en, name_ar, unit, qty, base_qty,
         unit_price_usd_cents, unit_price_minor, line_total_minor,
         net_line_total_minor, unit_cost_usd_cents, gross_line_total_usd_cents,
         allocated_discount_usd_cents, net_line_total_usd_cents,
         net_ex_tax_usd_cents, tax_usd_cents, tax_payment_minor
    FROM sale_items`;

const REFUND_SELECT = `
  SELECT id, sale_id, shift_id, business_date, subtotal_usd_cents,
         discount_usd_cents, net_usd_cents, payment_method, payment_currency,
         rate_id, rate_units_per_usd, converted_subtotal_minor,
         discount_payment_minor, total_due_minor, external_ref,
         shamcash_sent_confirmed, reason, note, receipt_snapshot,
         client_request_id, actor, created_at,
         refund_method, reason_text, tax_usd_cents, tax_payment_minor,
         points_reversed, credit_usd_cents
    FROM refunds`;

const REFUND_ITEM_SELECT = `
  SELECT refund_id, sale_item_id, product_id, sku, name_en, name_ar, qty,
         unit_price_usd_cents, unit_cost_usd_cents, refund_usd_cents,
         refund_payment_minor, cost_usd_cents, restock, reason,
         tax_usd_cents, tax_payment_minor
    FROM refund_items`;

/** UTC ISO timestamp with second precision (`YYYY-MM-DDTHH:MM:SSZ`). */
function utcTimestamp(instant: Date): string {
  return instant.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Trim free text; empty/missing becomes `null` (DTO + DB form). */
function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

/** Half-up `round(numerator / denominator)` for non-negative BigInts. */
function roundDivHalfUp(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) return 0;
  return Number((numerator * 2n + denominator) / (2n * denominator));
}

/**
 * Resolve the `:id` of `/api/sales/:id/refunds`. Prefers the route
 * `params.id` and falls back to the second-to-last URL segment (the last
 * segment is `'refunds'`), mirroring `products/[id]/adjust.ts`.
 */
function resourceId(context: RefundsContext): number | null {
  const segments = new URL(context.request.url).pathname.split('/').filter(Boolean);
  const candidate = context.params?.id ?? segments[segments.length - 2];
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Payment-currency shares of the original ticket, rebuilt deterministically
 * from the stored line grosses (same largest-remainder allocation as the
 * sales route), so refund receipt lines sum exactly to the ticket
 * `totalDueMinor` and match the original sale DTO.
 */
function paymentAllocations(
  lineGrossTotalsUsdCents: number[],
  convertedSubtotalMinor: number,
  discountPaymentMinor: number,
): Array<{ netLineTotalMinor: number }> {
  if (lineGrossTotalsUsdCents.length === 0) return [];
  const convertedShares = allocateByLargestRemainder(
    lineGrossTotalsUsdCents,
    convertedSubtotalMinor,
  );
  const discountShares =
    discountPaymentMinor > 0
      ? allocateByLargestRemainder(convertedShares, discountPaymentMinor)
      : convertedShares.map(() => 0);
  return convertedShares.map((share, index) => ({
    netLineTotalMinor: share - discountShares[index],
  }));
}

/**
 * Shop header lines for the receipt snapshot, read directly from the
 * `settings` table. Mirrors the sales route resolution: dedicated
 * per-language address keys win; the legacy single `shop_address` row is
 * the fallback for the EN line only.
 */
async function loadShopSettings(db: DatabaseHandle): Promise<ShopSettings> {
  const { results } = await db
    .prepare(
      `SELECT key, value FROM settings
        WHERE key IN ('shop_name_en', 'shop_name_ar', 'shop_phone',
                      'shop_address_en', 'shop_address_ar', 'shop_address')`,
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
  };
}

function parseRefundSnapshot(raw: string): RefundReceiptSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    return parsed as RefundReceiptSnapshot;
  } catch {
    return null;
  }
}

async function fetchRefundRowByKey(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<RefundRow | null> {
  return db
    .prepare(`${REFUND_SELECT} WHERE client_request_id = ?`)
    .bind(clientRequestId)
    .first<RefundRow>();
}

async function loadRefundItems(
  db: DatabaseHandle,
  refundIds: number[],
): Promise<Map<number, RefundItemRow[]>> {
  const byRefund = new Map<number, RefundItemRow[]>();
  for (let index = 0; index < refundIds.length; index += 90) {
    const chunk = refundIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(`${REFUND_ITEM_SELECT} WHERE refund_id IN (${placeholders}) ORDER BY id ASC`)
      .bind(...chunk)
      .all<RefundItemRow>();
    for (const row of results) {
      const list = byRefund.get(row.refund_id);
      if (list) list.push(row);
      else byRefund.set(row.refund_id, [row]);
    }
  }
  return byRefund;
}

function toRefundItemDto(row: RefundItemRow): RefundItemDto {
  return {
    saleItemId: row.sale_item_id,
    productId: row.product_id,
    sku: row.sku,
    nameEn: normalizeText(row.name_en),
    nameAr: normalizeText(row.name_ar),
    qty: row.qty,
    unitPriceUsdCents: row.unit_price_usd_cents,
    unitCostUsdCents: row.unit_cost_usd_cents,
    refundUsdCents: row.refund_usd_cents,
    refundPaymentMinor: row.refund_payment_minor,
    costUsdCents: row.cost_usd_cents,
    restock: row.restock === 1,
    reason: normalizeText(row.reason),
    taxUsdCents: row.tax_usd_cents ?? 0,
    taxPaymentMinor: row.tax_payment_minor ?? 0,
  };
}

function refundDtoFrom(
  row: RefundRow,
  items: RefundItemRow[],
  fallbackBusinessDate: string,
): RefundDto {
  const snapshot = parseRefundSnapshot(row.receipt_snapshot);
  let businessDate = row.business_date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
    businessDate = snapshot?.businessDate ?? fallbackBusinessDate;
  }
  return {
    id: row.id,
    saleId: row.sale_id,
    shiftId: row.shift_id,
    businessDate,
    createdAt: row.created_at,
    subtotalUsdCents: row.subtotal_usd_cents,
    discountUsdCents: row.discount_usd_cents,
    netUsdCents: row.net_usd_cents,
    paymentMethod: row.payment_method,
    paymentCurrency: row.payment_currency,
    rateId: row.rate_id,
    rateUnitsPerUsd: row.rate_units_per_usd,
    convertedSubtotalMinor: row.converted_subtotal_minor,
    discountPaymentMinor: row.discount_payment_minor,
    totalDueMinor: row.total_due_minor,
    externalRef: row.external_ref,
    reason: row.reason,
    note: row.note,
    shamcashSentConfirmed: row.shamcash_sent_confirmed === 1,
    actor: row.actor,
    clientRequestId: row.client_request_id,
    receiptSnapshot: snapshot,
    items: items.map(toRefundItemDto),
    refundMethod: (row.refund_method ?? row.payment_method) as RefundMethod,
    reasonText: normalizeText(row.reason_text),
    taxUsdCents: row.tax_usd_cents ?? 0,
    taxPaymentMinor: row.tax_payment_minor ?? 0,
    pointsReversed: row.points_reversed ?? 0,
    creditUsdCents: row.credit_usd_cents ?? 0,
  };
}

async function loadRefundDto(db: DatabaseHandle, row: RefundRow): Promise<RefundDto> {
  const items = await loadRefundItems(db, [row.id]);
  const fallback = businessDateInTz(new Date(row.created_at), await storeTimezone(db));
  return refundDtoFrom(row, items.get(row.id) ?? [], fallback);
}

async function readReturnWindowDays(db: DatabaseHandle): Promise<number> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'return_window_days'")
    .bind()
    .first<{ value: string }>();
  return returnWindowDays(row?.value);
}

async function loadPriorReturns(
  db: DatabaseHandle,
  saleItemIds: number[],
): Promise<PriorReturnItem[]> {
  const result: PriorReturnItem[] = [];
  for (let index = 0; index < saleItemIds.length; index += 90) {
    const chunk = saleItemIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT sale_item_id,
                COALESCE(SUM(qty), 0) AS qty,
                COALESCE(SUM(refund_usd_cents), 0) AS refund_usd_cents,
                COALESCE(SUM(refund_payment_minor), 0) AS refund_payment_minor,
                COALESCE(SUM(tax_usd_cents), 0) AS tax_usd_cents,
                COALESCE(SUM(tax_payment_minor), 0) AS tax_payment_minor
           FROM refund_items
          WHERE sale_item_id IN (${placeholders})
          GROUP BY sale_item_id`,
      )
      .bind(...chunk)
      .all<{
        sale_item_id: number;
        qty: number;
        refund_usd_cents: number;
        refund_payment_minor: number;
        tax_usd_cents: number;
        tax_payment_minor: number;
      }>();
    for (const row of results) {
      result.push({
        saleItemId: row.sale_item_id,
        qty: row.qty,
        refundUsdCents: row.refund_usd_cents,
        refundPaymentMinor: row.refund_payment_minor,
        taxUsdCents: row.tax_usd_cents,
        taxPaymentMinor: row.tax_payment_minor,
      });
    }
  }
  return result;
}

/**
 * `POST /api/sales/:id/refunds` — partial or full customer return (1.4).
 * Lines default to every remaining returnable unit for legacy callers.
 */
export async function onRequestPost(context: RefundsContext): Promise<Response> {
  const parsed = await parseBody(refundCreateV2, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const saleId = resourceId(context);
  if (saleId === null) {
    return fail('SALE_NOT_FOUND', 404, 'Sale not found');
  }

  const db = dbFromEnv(context.env);

  // 1. Idempotency first: a replayed request returns the original refund
  //    DTO and never restocks again — but only for the sale it was
  //    issued against.
  const replay = await fetchRefundRowByKey(db, data.clientRequestId);
  if (replay) {
    if (replay.sale_id !== saleId) {
      return fail(
        'IDEMPOTENCY_CONFLICT',
        409,
        'clientRequestId was already used for a different sale',
        { saleId: replay.sale_id },
      );
    }
    return json(await loadRefundDto(db, replay), 200);
  }

  // 1b. Refund authorization: actors whose role lacks `refunds_manage`
  //     (cashiers) must present a valid manager/owner approval PIN. Legacy
  //     actors without a role and owner/manager roles pass without approval.
  const actor = context.data?.actor;
  let approverUsername: string | null = null;
  if (
    actor &&
    typeof actor.role === 'string' &&
    !hasPermission(actor, 'refunds_manage')
  ) {
    const approval = await verifyManagerApproval(db, data.managerApproval);
    if (!approval.ok) {
      return fail(
        approval.code,
        403,
        approval.code === 'APPROVAL_REQUIRED'
          ? 'Manager approval is required for refunds'
          : 'Invalid manager approval',
        { required: true },
      );
    }
    approverUsername = approval.approver.username;
  }

  // 2. The sale being returned must exist and not be fully refunded.
  const sale = await db
    .prepare(`${SALE_SELECT} WHERE id = ?`)
    .bind(saleId)
    .first<SaleRow>();
  if (!sale) {
    return fail('SALE_NOT_FOUND', 404, 'Sale not found', { saleId });
  }
  if (sale.status !== 'completed') {
    return fail('ALREADY_REFUNDED', 409, 'This sale has already been refunded', { saleId });
  }
  // Legacy TL sales stay readable/printable, but refunding one would create
  // a new TL operation; Turkish Lira is retired for new writes.
  if (sale.payment_currency === 'TL') {
    return fail('UNSUPPORTED_CURRENCY', 422, 'Turkish Lira is no longer supported', {
      currency: 'TL',
    });
  }

  const now = new Date();
  const timeZone = await storeTimezone(db);
  const businessDate = businessDateInTz(now, timeZone);
  const locked = await periodLockGuard(db, businessDate);
  if (locked) return locked;

  // 3. Return window policy (0 = unlimited).
  const windowDays = await readReturnWindowDays(db);
  if (!returnWindowAllowed(sale.business_date, businessDate, windowDays)) {
    return fail('RETURN_WINDOW_EXPIRED', 422, 'The return window for this sale has expired', {
      saleDate: sale.business_date,
      today: businessDate,
      windowDays,
    });
  }

  // 4. Returns are booked to the CURRENTLY open shift even when the sale
  //    happened days ago.
  const openShift = await db
    .prepare("SELECT id FROM shifts WHERE status = 'open' LIMIT 1")
    .bind()
    .first<{ id: number }>();
  if (!openShift) {
    return fail('NO_OPEN_SHIFT', 422, 'No shift is open');
  }

  // 5. Effective refund method: explicit refundMethod ?? legacy sale
  //    method. Store credit needs a customer; ShamCash needs the owner's
  //    transfer confirmation.
  const effectiveMethod: RefundMethod = data.refundMethod ?? sale.payment_method;
  const storedPaymentMethod: PaymentMethod =
    effectiveMethod === 'cash' || effectiveMethod === 'shamcash'
      ? effectiveMethod
      : sale.payment_method;

  let customerId: number | null = sale.customer_id;
  if (customerId !== null) {
    const customerRow = await db
      .prepare('SELECT id FROM customers WHERE id = ?')
      .bind(customerId)
      .first<{ id: number }>();
    if (!customerRow) customerId = null;
  }
  if (effectiveMethod === 'credit' && customerId === null) {
    return fail('CUSTOMER_REQUIRED', 422, 'A customer is required for a store credit refund', {
      saleId,
    });
  }
  if (effectiveMethod === 'shamcash' && data.shamcashSentConfirmed !== true) {
    return fail(
      'SHAMCASH_REFUND_NOT_CONFIRMED',
      422,
      'Confirm the ShamCash transfer was sent before refunding',
    );
  }

  // 6. Load frozen sale lines + prior returns and compute the lines.
  const { results: saleItems } = await db
    .prepare(`${SALE_ITEM_SELECT} WHERE sale_id = ? ORDER BY id ASC`)
    .bind(saleId)
    .all<SaleItemRow>();
  const itemAllocations = paymentAllocations(
    saleItems.map((item) => item.gross_line_total_usd_cents),
    sale.converted_subtotal_minor,
    sale.discount_payment_minor,
  );
  const returnSaleItems: ReturnSaleItem[] = saleItems.map((item, index) => ({
    id: item.id,
    productId: item.product_id,
    sku: item.sku,
    nameEn: item.name_en,
    nameAr: item.name_ar,
    qty: item.base_qty,
    unitPriceUsdCents: item.unit_price_usd_cents,
    unitCostUsdCents: item.unit_cost_usd_cents,
    // Refund USD amounts are tax-inclusive (reports subtract the tax share):
    // ex-tax net + tax, which equals the legacy net when tax is zero.
    netLineTotalUsdCents:
      (item.net_ex_tax_usd_cents ?? item.net_line_total_usd_cents) +
      (item.tax_usd_cents ?? 0),
    netLineTotalMinor:
      item.net_line_total_minor ?? itemAllocations[index]?.netLineTotalMinor ?? 0,
    taxUsdCents: item.tax_usd_cents ?? 0,
    taxPaymentMinor: item.tax_payment_minor ?? 0,
  }));
  const prior = await loadPriorReturns(
    db,
    returnSaleItems.map((item) => item.id),
  );
  const defaultRestock = data.restock ?? true;
  let requestedLines: Array<{ saleItemId: number; qty: number; restock: boolean }> | undefined;
  if (data.lines) {
    requestedLines = [];
    for (const line of data.lines) {
      let saleItemId = line.saleItemId;
      if (saleItemId === undefined && line.productId !== undefined) {
        const matches = returnSaleItems.filter((item) => item.productId === line.productId);
        if (matches.length !== 1) {
          return fail(
            'INVALID_RETURN_LINES',
            422,
            'productId matches zero or several sale lines; use saleItemId',
            { productId: line.productId },
          );
        }
        saleItemId = matches[0].id;
      }
      if (saleItemId === undefined) {
        return fail('INVALID_RETURN_LINES', 422, 'saleItemId is required');
      }
      requestedLines.push({
        saleItemId,
        qty: line.qty,
        restock: line.restock ?? defaultRestock,
      });
    }
  }

  let computed: ReturnType<typeof computeReturnLines>;
  try {
    computed = computeReturnLines(returnSaleItems, prior, requestedLines, defaultRestock);
  } catch (error) {
    if (error instanceof ReturnError) {
      const status = error.code === 'ALREADY_REFUNDED' ? 409 : 422;
      return fail(error.code, status, error.message, error.details);
    }
    throw error;
  }
  if (computed.lines.length === 0) {
    return fail('ALREADY_REFUNDED', 409, 'There is nothing left to return', { saleId });
  }

  // 7. Points reversal and store-credit refund bookkeeping.
  let pointsReversed = 0;
  if (sale.points_earned > 0 && customerId !== null && sale.net_usd_cents > 0) {
    const priorTotals = await db
      .prepare(
        `SELECT COALESCE(SUM(net_usd_cents), 0) AS net_usd_cents,
                COALESCE(SUM(points_reversed), 0) AS points_reversed
           FROM refunds WHERE sale_id = ?`,
      )
      .bind(sale.id)
      .first<{ net_usd_cents: number; points_reversed: number }>();
    const cumRefundUsd =
      Number(priorTotals?.net_usd_cents ?? 0) + computed.refundUsdCents;
    const priorPointsReversed = Number(priorTotals?.points_reversed ?? 0);
    const targetCum = roundDivHalfUp(
      BigInt(sale.points_earned) * BigInt(cumRefundUsd),
      BigInt(sale.net_usd_cents),
    );
    pointsReversed = Math.max(0, targetCum - priorPointsReversed);
    if (!Number.isSafeInteger(pointsReversed)) {
      return fail('INTERNAL_ERROR', 500, 'Failed to compute points reversal');
    }
  }
  const creditUsdCents = effectiveMethod === 'credit' ? computed.refundUsdCents : 0;

  const createdAt = utcTimestamp(now);
  const shop = await loadShopSettings(db);
  const externalRef = normalizeText(data.externalRef);
  const reason = data.reason ?? null;
  const reasonText = normalizeText(data.reasonText);
  const note = normalizeText(data.note);
  const shamcashSentConfirmed =
    effectiveMethod === 'shamcash' && data.shamcashSentConfirmed === true;
  const actorEmail = context.data?.actor?.email ?? null;
  const cashier = normalizeText(data.cashier) ?? actorEmail;
  const requestId = data.clientRequestId;

  const receiptSnapshot: RefundReceiptSnapshot = {
    kind: 'refund',
    isRefund: true,
    originalReceiptNo: sale.receipt_no,
    receiptNo: sale.receipt_no,
    businessDate,
    createdAt,
    currency: sale.payment_currency,
    paymentMethod: storedPaymentMethod,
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
    items: computed.lines.map((line) => ({
      nameEn: normalizeText(line.nameEn),
      nameAr: normalizeText(line.nameAr),
      sku: line.sku,
      qty: line.qty,
      unit:
        saleItems.find((item) => item.id === line.saleItemId)?.unit === 'kg'
          ? ('kg' as const)
          : ('piece' as const),
      lineTotalMinor: line.refundPaymentMinor,
      taxUsdCents: line.taxUsdCents,
      taxPaymentMinor: line.taxPaymentMinor,
    })),
    subtotalUsdCents: computed.refundUsdCents,
    convertedSubtotalMinor: computed.refundPaymentMinor,
    discountPaymentMinor: 0,
    totalDueMinor: computed.refundPaymentMinor,
    rateUnitsPerUsd: sale.rate_units_per_usd,
    tenderedMinor: null,
    changeMinor: null,
    shamcashReceiptNo:
      storedPaymentMethod === 'shamcash' ? sale.shamcash_receipt_no : null,
    externalRef,
    refundMethod: effectiveMethod,
    taxUsdCents: computed.taxUsdCents,
    taxPaymentMinor: computed.taxPaymentMinor,
    cashier,
  };
  if (approverUsername !== null) {
    receiptSnapshot.approvedBy = approverUsername;
  }

  // 8. One transaction: refund header + line details + optional restock
  //    ledger + customer points/credit + sale status (only when every
  //    unit has been returned).
  const statements: PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO refunds
           (sale_id, shift_id, business_date, subtotal_usd_cents,
            discount_usd_cents, net_usd_cents, payment_method, payment_currency,
            rate_id, rate_units_per_usd, converted_subtotal_minor,
            discount_payment_minor, total_due_minor, external_ref,
            shamcash_sent_confirmed, reason, note, receipt_snapshot,
            client_request_id, actor, created_at,
            refund_method, reason_text, tax_usd_cents, tax_payment_minor,
            points_reversed, credit_usd_cents)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        sale.id,
        openShift.id,
        businessDate,
        computed.refundUsdCents,
        computed.refundUsdCents,
        storedPaymentMethod,
        sale.payment_currency,
        sale.rate_id,
        sale.rate_units_per_usd,
        computed.refundPaymentMinor,
        computed.refundPaymentMinor,
        externalRef,
        shamcashSentConfirmed ? 1 : 0,
        reason,
        note,
        JSON.stringify(receiptSnapshot),
        requestId,
        actorEmail,
        createdAt,
        effectiveMethod,
        reasonText,
        computed.taxUsdCents,
        computed.taxPaymentMinor,
        pointsReversed,
        creditUsdCents,
      ),
  ];

  for (const line of computed.lines) {
    statements.push(
      db
        .prepare(
          `INSERT INTO refund_items
             (refund_id, sale_item_id, product_id, sku, name_en, name_ar, qty,
              unit_price_usd_cents, unit_cost_usd_cents, refund_usd_cents,
              refund_payment_minor, cost_usd_cents, restock, reason,
              tax_usd_cents, tax_payment_minor)
           VALUES ((SELECT id FROM refunds WHERE client_request_id = ?),
                   ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          requestId,
          line.saleItemId,
          line.productId,
          line.sku,
          line.nameEn,
          line.nameAr,
          line.qty,
          line.unitPriceUsdCents,
          line.unitCostUsdCents,
          line.refundUsdCents,
          line.refundPaymentMinor,
          line.costUsdCents,
          line.restock ? 1 : 0,
          reason,
          line.taxUsdCents,
          line.taxPaymentMinor,
        ),
    );
  }

  if (customerId !== null && pointsReversed > 0) {
    statements.push(
      db
        .prepare(
          `UPDATE customers
              SET loyalty_points = MAX(0, loyalty_points - ?),
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(pointsReversed, customerId),
    );
  }
  if (customerId !== null && creditUsdCents > 0) {
    statements.push(
      db
        .prepare(
          `UPDATE customers
              SET credit_balance_usd_cents = credit_balance_usd_cents + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(creditUsdCents, customerId),
    );
  }

  for (const line of computed.lines) {
    if (!line.restock) continue;
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET on_hand = on_hand + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(line.qty, line.productId),
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reference_type, reference_id, actor)
           VALUES (?, ?, 'refund', 'refund',
                   (SELECT id FROM refunds WHERE client_request_id = ?), ?)`,
        )
        .bind(line.productId, line.qty, requestId, actorEmail),
    );
  }

  if (computed.fullyReturned) {
    statements.push(
      db
        .prepare(
          `UPDATE sales
              SET status = 'refunded'
            WHERE id = ? AND status = 'completed'`,
        )
        .bind(sale.id),
    );
  }

  try {
    await db.batch(statements);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const original = await fetchRefundRowByKey(db, requestId);
      if (original && original.sale_id === saleId) {
        return json(await loadRefundDto(db, original), 200);
      }
      if (original) {
        return fail(
          'IDEMPOTENCY_CONFLICT',
          409,
          'clientRequestId was already used for a different sale',
          { saleId: original.sale_id },
        );
      }
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to post refund');
  }

  const created = await fetchRefundRowByKey(db, requestId);
  if (!created) {
    return fail('INTERNAL_ERROR', 500, 'Failed to post refund');
  }
  const refundDto = await loadRefundDto(db, created);
  // Accounting hook: post the refund journal entry; never fail the refund.
  try {
    await postSource(db, 'refund', created.id);
  } catch (err) {
    console.error('accounting post failed (refund)', created.id, err);
  }
  try {
    await writeAudit(db, context.data?.actor ?? null, {
      action: 'sale.refund',
      entityType: 'refund',
      entityId: created.id,
      summary: `مرتجع ${sale.receipt_no} بقيمة ${computed.refundPaymentMinor} ${sale.payment_currency}`,
      metadata: {
        saleId: sale.id,
        saleReceiptNo: sale.receipt_no,
        refundId: created.id,
        refundMethod: effectiveMethod,
        paymentMethod: storedPaymentMethod,
        paymentCurrency: sale.payment_currency,
        refundUsdCents: computed.refundUsdCents,
        refundPaymentMinor: computed.refundPaymentMinor,
        taxUsdCents: computed.taxUsdCents,
        taxPaymentMinor: computed.taxPaymentMinor,
        approvedBy: approverUsername,
      },
    });
  } catch (err) {
    console.error('refund audit failed', err);
  }
  return json(refundDto, 201);
}

/** `GET /api/returns?from=&to=&saleId=` — return documents with items. */
export async function onRequestGetList(context: RefundsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const conditions: string[] = [];
  const binds: unknown[] = [];

  for (const key of ['from', 'to'] as const) {
    const raw = url.searchParams.get(key);
    if (raw === null || raw.trim() === '') continue;
    const value = raw.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return fail('VALIDATION_ERROR', 400, `${key} must be a YYYY-MM-DD date`);
    }
    conditions.push(key === 'from' ? 'business_date >= ?' : 'business_date <= ?');
    binds.push(value);
  }
  const saleIdRaw = url.searchParams.get('saleId');
  if (saleIdRaw !== null && saleIdRaw.trim() !== '') {
    const saleId = Number(saleIdRaw);
    if (!Number.isSafeInteger(saleId) || saleId <= 0) {
      return fail('VALIDATION_ERROR', 400, 'saleId must be a positive integer');
    }
    conditions.push('sale_id = ?');
    binds.push(saleId);
  }

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`${REFUND_SELECT}${where} ORDER BY created_at DESC, id DESC`)
    .bind(...binds)
    .all<RefundRow>();
  const itemsByRefund = await loadRefundItems(
    db,
    results.map((row) => row.id),
  );
  const timeZone = await storeTimezone(db);
  const dto = results.map((row) =>
    refundDtoFrom(
      row,
      itemsByRefund.get(row.id) ?? [],
      businessDateInTz(new Date(row.created_at), timeZone),
    ),
  );
  return json(dto);
}

/// <reference types="@cloudflare/workers-types" />
/**
 * Refunds API — full-sale reversal (Task 14, spec §8.4/§11).
 *
 * Route (Pages file routing): `POST /api/sales/:id/refunds`, served by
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
  SaleStatus,
} from '../../shared/types';
import { parseBody, refundCreate } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';

export interface RefundsEnv {
  DB: D1Database;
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
}

interface SaleItemRow {
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  qty: number;
  gross_line_total_usd_cents: number;
}

interface RefundRow {
  id: number;
  sale_id: number;
  shift_id: number;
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
  receipt_snapshot: string;
  client_request_id: string;
  actor: string | null;
  created_at: string;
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
  shamcashSentConfirmed: boolean;
  actor: string | null;
  clientRequestId: string;
  receiptSnapshot: RefundReceiptSnapshot | null;
}

const SALE_SELECT = `
  SELECT id, receipt_no, shift_id, business_date, status,
         subtotal_usd_cents, discount_usd_cents, net_usd_cents,
         payment_method, payment_currency, rate_id, rate_units_per_usd,
         converted_subtotal_minor, discount_payment_minor, total_due_minor,
         shamcash_receipt_no
    FROM sales`;

const SALE_ITEM_SELECT = `
  SELECT product_id, sku, name_en, name_ar, qty,
         gross_line_total_usd_cents
    FROM sale_items`;

const REFUND_SELECT = `
  SELECT id, sale_id, shift_id, subtotal_usd_cents, discount_usd_cents,
         net_usd_cents, payment_method, payment_currency, rate_id,
         rate_units_per_usd, converted_subtotal_minor,
         discount_payment_minor, total_due_minor, external_ref,
         shamcash_sent_confirmed, receipt_snapshot, client_request_id,
         actor, created_at
    FROM refunds`;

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

/**
 * Resolve the `:id` of `/api/sales/:id/refunds`. Prefers the Pages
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

function refundReceiptItems(items: SaleItemRow[], sale: SaleRow): ReceiptItemDto[] {
  const allocations = paymentAllocations(
    items.map((item) => item.gross_line_total_usd_cents),
    sale.converted_subtotal_minor,
    sale.discount_payment_minor,
  );
  return items.map((item, index) => ({
    nameEn: normalizeText(item.name_en),
    nameAr: normalizeText(item.name_ar),
    sku: item.sku,
    qty: item.qty,
    lineTotalMinor: allocations[index].netLineTotalMinor,
  }));
}

/**
 * Shop header lines for the receipt snapshot, read directly from the
 * `settings` table. Mirrors the sales route resolution: dedicated
 * per-language address keys win; the legacy single `shop_address` row is
 * the fallback for the EN line only.
 */
async function loadShopSettings(db: D1Database): Promise<ShopSettings> {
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

function buildReceiptSnapshot(input: {
  sale: SaleRow;
  shop: ShopSettings;
  items: ReceiptItemDto[];
  businessDate: string;
  createdAt: string;
  externalRef: string | null;
}): RefundReceiptSnapshot {
  const { sale, shop, items, businessDate, createdAt, externalRef } = input;
  return {
    kind: 'refund',
    isRefund: true,
    originalReceiptNo: sale.receipt_no,
    receiptNo: sale.receipt_no,
    businessDate,
    createdAt,
    currency: sale.payment_currency,
    paymentMethod: sale.payment_method,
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
    items,
    subtotalUsdCents: sale.subtotal_usd_cents,
    convertedSubtotalMinor: sale.converted_subtotal_minor,
    discountPaymentMinor: sale.discount_payment_minor,
    totalDueMinor: sale.total_due_minor,
    rateUnitsPerUsd: sale.rate_units_per_usd,
    tenderedMinor: null,
    changeMinor: null,
    shamcashReceiptNo:
      sale.payment_method === 'shamcash' ? sale.shamcash_receipt_no : null,
    externalRef,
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
  db: D1Database,
  clientRequestId: string,
): Promise<RefundRow | null> {
  return db
    .prepare(`${REFUND_SELECT} WHERE client_request_id = ?`)
    .bind(clientRequestId)
    .first<RefundRow>();
}

async function fetchRefundRowBySaleId(
  db: D1Database,
  saleId: number,
): Promise<RefundRow | null> {
  return db.prepare(`${REFUND_SELECT} WHERE sale_id = ?`).bind(saleId).first<RefundRow>();
}

async function loadRefundDto(db: D1Database, row: RefundRow): Promise<RefundDto> {
  const snapshot = parseRefundSnapshot(row.receipt_snapshot);
  let businessDate = snapshot?.businessDate ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
    // Older/corrupt snapshots: derive the business date from the row's
    // timestamp in the store timezone (never UTC).
    businessDate = businessDateInTz(new Date(row.created_at), await storeTimezone(db));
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
    shamcashSentConfirmed: row.shamcash_sent_confirmed === 1,
    actor: row.actor,
    clientRequestId: row.client_request_id,
    receiptSnapshot: snapshot,
  };
}

/**
 * `POST /api/sales/:id/refunds` — full-sale reversal. See the module doc
 * for the step order and error codes.
 */
export async function onRequestPost(context: RefundsContext): Promise<Response> {
  const parsed = await parseBody(refundCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const saleId = resourceId(context);
  if (saleId === null) {
    return fail('SALE_NOT_FOUND', 404, 'Sale not found');
  }

  const db = dbFromEnv(context.env);

  // 1. Idempotency first: a replayed request returns the original refund
  //    DTO and never restocks again — but only for the sale it was
  //    issued against. The same key presented for a different sale is a
  //    conflict, never a silent replay of another sale's refund (M7).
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

  // 2. The sale being reversed must exist.
  const sale = await db
    .prepare(`${SALE_SELECT} WHERE id = ?`)
    .bind(saleId)
    .first<SaleRow>();
  if (!sale) {
    return fail('SALE_NOT_FOUND', 404, 'Sale not found', { saleId });
  }

  // 3. One reversal per sale (refunds.sale_id UNIQUE).
  const existing = await fetchRefundRowBySaleId(db, saleId);
  if (existing) {
    return fail('ALREADY_REFUNDED', 409, 'This sale has already been refunded', {
      refundId: existing.id,
      saleId,
    });
  }
  if (sale.status !== 'completed') {
    return fail('ALREADY_REFUNDED', 409, 'This sale has already been refunded', { saleId });
  }

  // 4. Refunds are issued against the CURRENTLY open shift (§8.2/§8.4),
  //    even when the sale was rung up in an earlier shift.
  const openShift = await db
    .prepare("SELECT id FROM shifts WHERE status = 'open' LIMIT 1")
    .bind()
    .first<{ id: number }>();
  if (!openShift) {
    return fail('NO_OPEN_SHIFT', 422, 'No shift is open');
  }

  // 5. ShamCash reversals are external transfers: the owner must confirm
  //    the money was sent (spec §11 — recorded, never verifiable).
  if (
    sale.payment_method === 'shamcash' &&
    data.shamcashSentConfirmed !== true
  ) {
    return fail(
      'SHAMCASH_REFUND_NOT_CONFIRMED',
      422,
      'Confirm the ShamCash transfer was sent before refunding',
    );
  }

  // 6. Reload the frozen sale lines (restock qty + receipt snapshot).
  const { results: saleItems } = await db
    .prepare(`${SALE_ITEM_SELECT} WHERE sale_id = ? ORDER BY id ASC`)
    .bind(saleId)
    .all<SaleItemRow>();

  const now = new Date();
  const createdAt = utcTimestamp(now);
  const shop = await loadShopSettings(db);
  const businessDate = businessDateInTz(now, await storeTimezone(db));
  const externalRef = normalizeText(data.externalRef);
  // Only a ShamCash original can carry a "sent" confirmation.
  const shamcashSentConfirmed =
    sale.payment_method === 'shamcash' && data.shamcashSentConfirmed === true;
  const actorEmail = context.data?.actor?.email ?? null;
  const requestId = data.clientRequestId;

  const receiptSnapshot = buildReceiptSnapshot({
    sale,
    shop,
    items: refundReceiptItems(saleItems, sale),
    businessDate,
    createdAt,
    externalRef,
  });

  // 7. One transaction: refund row + restock + ledger + sale status.
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO refunds
           (sale_id, shift_id, subtotal_usd_cents, discount_usd_cents,
            net_usd_cents, payment_method, payment_currency, rate_id,
            rate_units_per_usd, converted_subtotal_minor,
            discount_payment_minor, total_due_minor, external_ref,
            shamcash_sent_confirmed, receipt_snapshot, client_request_id,
            actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        sale.id,
        openShift.id,
        sale.subtotal_usd_cents,
        sale.discount_usd_cents,
        sale.net_usd_cents,
        sale.payment_method,
        sale.payment_currency,
        sale.rate_id,
        sale.rate_units_per_usd,
        sale.converted_subtotal_minor,
        sale.discount_payment_minor,
        sale.total_due_minor,
        externalRef,
        shamcashSentConfirmed ? 1 : 0,
        JSON.stringify(receiptSnapshot),
        requestId,
        actorEmail,
        createdAt,
      ),
  ];

  for (const item of saleItems) {
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET on_hand = on_hand + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(item.qty, item.product_id),
    );
  }

  for (const item of saleItems) {
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reference_type, reference_id, actor)
           VALUES (?, ?, 'refund', 'refund',
                   (SELECT id FROM refunds WHERE client_request_id = ?), ?)`,
        )
        .bind(item.product_id, item.qty, requestId, actorEmail),
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE sales
            SET status = 'refunded'
          WHERE id = ? AND status = 'completed'`,
      )
      .bind(sale.id),
  );

  try {
    await db.batch(statements);
  } catch (err) {
    // Race backstop: the UNIQUE constraints on (sale_id) and
    // (client_request_id) reject a concurrent duplicate — the stored
    // refund is the original result, so return it with 200 (stock and
    // the sale status moved exactly once).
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
      const forSale = await fetchRefundRowBySaleId(db, saleId);
      if (forSale) {
        return json(await loadRefundDto(db, forSale), 200);
      }
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to post refund');
  }

  const created = await fetchRefundRowByKey(db, requestId);
  if (!created) {
    return fail('INTERNAL_ERROR', 500, 'Failed to post refund');
  }
  return json(await loadRefundDto(db, created), 201);
}

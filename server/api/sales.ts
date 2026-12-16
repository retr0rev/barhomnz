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
import { allocateByLargestRemainder, convertUsdCentsToPaymentMinor } from '../../shared/money';
import type {
  CurrencyCode,
  FxRate,
  PaymentMethod,
  ReceiptDto,
  SaleDto,
  SaleLineDto,
  SaleStatus,
} from '../../shared/types';
import { parseBody, saleCreate } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { loadProductFactors, factorForUnit } from './_lib/units';
import type { ProductUnit } from '../../shared/types';
import { PricingError, priceSale, type PricedSale } from './_lib/pricing';
import { businessDateInTz, businessTimeInTz, storeTimezone } from './_lib/shiftMath';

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
  created_at: string;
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
         duplicate_acknowledged, receipt_snapshot, client_request_id, created_at
    FROM sales`;

const SALE_ITEM_SELECT = `
  SELECT id, sale_id, product_id, sku, name_en, name_ar, unit, unit_factor,
         qty, base_qty,
         unit_price_usd_cents, unit_price_minor, line_total_minor,
         net_line_total_minor, unit_cost_usd_cents, gross_line_total_usd_cents,
         allocated_discount_usd_cents, net_line_total_usd_cents, profit_usd_cents
    FROM sale_items`;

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

function toLineDto(
  row: SaleItemRow,
  payment: { allocatedDiscountPaymentMinor: number; netLineTotalMinor: number },
): SaleLineDto {
  const lineTotalMinor =
    row.line_total_minor ??
    payment.netLineTotalMinor + payment.allocatedDiscountPaymentMinor;
  const netLineTotalMinor = row.net_line_total_minor ?? payment.netLineTotalMinor;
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
    allocatedDiscountPaymentMinor: lineTotalMinor - netLineTotalMinor,
    netLineTotalMinor,
  };
}

function toDto(row: SaleRow, items: SaleItemRow[]): SaleDto {
  const payments = paymentAllocations(
    items.map((item) => item.gross_line_total_usd_cents),
    row.converted_subtotal_minor,
    row.discount_payment_minor,
  );
  const lines = items.map((item, index) => toLineDto(item, payments[index]));
  // `SaleDto.shop` (shared/types.ts `ShopSnapshot`) carries the frozen
  // snapshot `shop` object, attached here at runtime (see ShopSnapshot).
  const dto: SaleDto & { shop?: ShopSnapshot } = {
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
  };
  const shop = snapshotShop(row);
  if (shop !== null) {
    dto.shop = shop;
  }
  return dto;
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

/** Fetch one sale (with lines) by id, or null. */
async function fetchSaleById(db: DatabaseHandle, id: number): Promise<SaleDto | null> {
  const row = await db.prepare(`${SALE_SELECT} WHERE id = ?`).bind(id).first<SaleRow>();
  if (!row) return null;
  const items = await loadItems(db, [row.id]);
  return toDto(row, items.get(row.id) ?? []);
}

/** Fetch one sale (with lines) by idempotency key, or null. */
async function fetchByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<SaleDto | null> {
  const row = await db
    .prepare(`${SALE_SELECT} WHERE client_request_id = ?`)
    .bind(clientRequestId)
    .first<SaleRow>();
  if (!row) return null;
  const items = await loadItems(db, [row.id]);
  return toDto(row, items.get(row.id) ?? []);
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

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`${SALE_SELECT}${where} ORDER BY id DESC`)
    .bind(...binds)
    .all<SaleRow>();

  const itemsBySale = await loadItems(
    db,
    results.map((row) => row.id),
  );

  return json(results.map((row) => toDto(row, itemsBySale.get(row.id) ?? [])));
}

export async function onRequestPost(context: SalesContext): Promise<Response> {
  const parsed = await parseBody(saleCreate, context.request);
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
        `SELECT id, sku, name_en, name_ar, cost_usd_cents, on_hand, unit, base_unit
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

  // 4. Business date (per transaction, store tz) + pinned rate. One
  // `now`/`tz` pair feeds the business date, the snapshot local time
  // (M4) and `createdAt`, so the three can never straddle midnight.
  const tz = await storeTimezone(db);
  const now = new Date();
  const businessDate = businessDateInTz(now, tz);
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

  // 5. ShamCash requires its receipt number (§8.1), trimmed exact.
  const shamcashReceiptNo =
    data.paymentMethod === 'shamcash' ? (data.shamcashReceiptNo?.trim() ?? '') : null;
  if (data.paymentMethod === 'shamcash' && shamcashReceiptNo === '') {
    return fail('SHAMCASH_NO_REQUIRED', 400, 'ShamCash receipt number is required');
  }

  // 6. Price the ticket authoritatively from the DB snapshots.
  let priced: PricedSale;
  try {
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
        })),
      paymentCurrency: data.paymentCurrency,
      rate,
    });
  } catch (err) {
    if (err instanceof PricingError) {
      return fail(err.code, 422, err.message, err.details);
    }
    throw err;
  }

  // 7. A zero-total ticket is cash-only (§8.1).
  if (priced.totalDueMinor === 0 && data.paymentMethod === 'shamcash') {
    return fail('ZERO_TOTAL_SHAMCASH', 422, 'A zero-total ShamCash sale is not allowed');
  }

  // 8. Duplicate ShamCash receipt # (global, trimmed exact string —
  //    deliberately no unique constraint, spec C7/§11): warn with the
  //    earlier sale's details and write nothing until the retry
  //    acknowledges it.
  let duplicateAcknowledged = 0;
  if (data.paymentMethod === 'shamcash' && shamcashReceiptNo) {
    const earlier = await db
      .prepare(
        `SELECT id, receipt_no, business_date, payment_currency, total_due_minor
           FROM sales
          WHERE shamcash_receipt_no = ?
          ORDER BY id ASC
          LIMIT 1`,
      )
      .bind(shamcashReceiptNo)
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

  // 9. Cash tender/change in the payment currency; ShamCash is exact
  //    amount due with NULL tendered/change (sales CHECK).
  let tenderedMinor: number | null = null;
  let changeMinor: number | null = null;
  if (data.paymentMethod === 'cash') {
    const tendered = data.tenderedMinor ?? priced.totalDueMinor;
    if (tendered < priced.totalDueMinor) {
      return fail('INSUFFICIENT_TENDER', 422, 'Tendered amount is less than the total due', {
        tenderedMinor: tendered,
        totalDueMinor: priced.totalDueMinor,
      });
    }
    tenderedMinor = tendered;
    changeMinor = tendered - priced.totalDueMinor;
  }

  // Receipt snapshot (ReceiptDto shape) frozen at sale time. The receipt
  // number is the pending marker for now — the final batch statement
  // rewrites it to the canonical `BH-<yyyymmdd>-<saleId>` in both the
  // column and this JSON (see the module doc).
  const createdAt = utcTimestamp(now);
  const shop = await loadShopSettings(db);
  // Flat fields keep the typed ReceiptDto shape; `shop` additionally
  // freezes the raw settings keys (see ShopSnapshot) for renderers
  // reading the stored snapshot JSON directly. `businessTime`/
  // `timeZone` (M4) freeze the local wall-clock time (and the zone it
  // was taken in) beside the UTC `createdAt`/`businessDate`.
  const receiptSnapshot: ReceiptDto & {
    shop: ShopSnapshot;
    businessTime: string;
    timeZone: string;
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
    paymentMethod: data.paymentMethod,
    items: priced.lines.map((line) => ({
      nameEn: normalizeText(line.nameEn),
      nameAr: normalizeText(line.nameAr),
      sku: line.sku,
      qty: line.qty,
      unit: line.unit as ProductUnit,
      lineTotalMinor: line.lineTotalMinor,
    })),
    subtotalUsdCents: priced.subtotalUsdCents,
    netUsdCents: priced.netUsdCents,
    convertedSubtotalMinor: priced.convertedSubtotalMinor,
    discountPaymentMinor: priced.discountPaymentMinor,
    totalDueMinor: priced.totalDueMinor,
    rateUnitsPerUsd: rate?.unitsPerUsd ?? null,
    tenderedMinor,
    changeMinor,
    shamcashReceiptNo: data.paymentMethod === 'shamcash' ? shamcashReceiptNo : null,
  };

  const actorEmail = context.data?.actor?.email ?? null;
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
            created_at)
         VALUES (?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        pendingReceiptNo,
        openShift.id,
        businessDate,
        priced.subtotalUsdCents,
        priced.discountUsdCents,
        priced.netUsdCents,
        data.paymentMethod,
        data.paymentCurrency,
        rate?.id ?? null,
        rate?.unitsPerUsd ?? null,
        priced.convertedSubtotalMinor,
        priced.discountPaymentMinor,
        data.paymentCurrency,
        priced.totalDueMinor,
        tenderedMinor,
        changeMinor,
        data.paymentMethod === 'shamcash' ? shamcashReceiptNo : null,
        duplicateAcknowledged,
        JSON.stringify(receiptSnapshot),
        requestId,
        actorEmail,
        createdAt,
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
              net_line_total_usd_cents, profit_usd_cents)
           VALUES ((SELECT id FROM sales WHERE client_request_id = ?),
                   ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          line.lineTotalMinor,
          line.unitCostUsdCents,
          line.grossUsdCents,
          line.discountUsdCents,
          line.netUsdCents,
          line.profitUsdCents,
        ),
    );
  });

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
  return json(created, 201);
}

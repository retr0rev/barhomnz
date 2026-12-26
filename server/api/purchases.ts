/**
 * Purchases (receiving) API — Task 8 backend, spec §8.3.
 *
 * - `POST /api/purchases` — product-first receiving. Validated by the
 *   shared `purchaseCreate` schema; the server sets `received_at` and
 *   computes every line/ticket total from the request (`totalCostUsdCents
 *   = Σ qty × unitCostUsdCents`).
 *
 *   Order of operations:
 *   1. Idempotency: an existing `client_request_id` returns the original
 *      purchase DTO with 200 and changes nothing.
 *   2. Validation: supplier must exist (`404 SUPPLIER_NOT_FOUND`) and
 *      every product must exist (`422 PRODUCT_NOT_FOUND`, details
 *      `{ productId }`) — both BEFORE any write.
 *   3. ONE `db.batch()` (transaction): purchases row, purchase_items
 *      rows, per-line `products.on_hand += qty` with
 *      `cost_usd_cents := unitCostUsdCents` (latest cost wins — no
 *      weighted average in v1, spec §8.3), and one
 *      `inventory_movements` row per line (`type='purchase'`,
 *      `qty_delta=+qty`, `reference_type='purchase'`,
 *      `reference_id=<purchase id>`, actor = authenticated email).
 *   4. The `purchases.client_request_id` UNIQUE constraint is the race
 *      backstop: a concurrent duplicate insert is caught and the
 *      original row is returned with 200, so stock moves exactly once.
 *
 * - `GET /api/purchases?supplierId=&from=&to=` — newest-first list with
 *   line rows and the supplier name joined. `from`/`to` are
 *   `YYYY-MM-DD` filters on `date(received_at)`, inclusive.
 *
 * DTO (camelCase):
 * `{ id, supplierId, supplierName, invoiceRef, note, receivedAt,
 *    totalCostUsdCents, taxRateBp, taxUsdCents, totalDueUsdCents,
 *    actor, clientRequestId, createdAt,
 *    lines: [{ productId, sku, nameEn, nameAr, qty,
 *              unitCostUsdCents, lineTotalUsdCents }] }`
 *
 * v5.0 input VAT: `taxRateBp` (0..10000 basis points, omitted = 0) is sent on
 * create/update. The server stores `tax_usd_cents` = half-up(base × rateBp /
 * 10000) where `base` is the pre-landed, pre-tax item subtotal
 * (`total_cost_usd_cents`). `totalDueUsdCents = totalCostUsdCents +
 * taxUsdCents` is the supplier payable; landed cost stays separate
 * (inventory / accrued liabilities) and is never part of the supplier
 * balance. Purchase returns remain pre-tax, so the balance is
 * `max(totalDue − returns − paid, 0)`.
 */
import { allocateByLargestRemainder } from '../../shared/money';
import type { ProductUnit } from '../../shared/types';
import { parseBody, purchaseDelete } from '../../shared/validation';
import { purchaseCreateV3, purchaseUpdateV3 } from '../../shared/v3-purchasing';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { baseCostCeil, factorForUnit, loadProductFactors } from './_lib/units';
import { computePurchaseStockDeltas, resolveReceivedAt } from './_lib/purchases';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import { periodLockGuard } from './_lib/accountingExtras';
import { postSource, repostSource, reverseSource, withTransaction } from '../accounting/posting';

export interface PurchasesEnv {
  DB: DatabaseHandle;
}

export interface PurchasesContext {
  request: Request;
  env: PurchasesEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

interface PurchaseRow {
  id: number;
  supplier_id: number;
  supplier_name: string;
  invoice_ref: string | null;
  received_at: string;
  total_cost_usd_cents: number;
  note: string | null;
  actor: string | null;
  client_request_id: string;
  created_at: string;
  updated_at: string | null;
  updated_by: string | null;
  paid_usd_cents: number;
  landed_cost_usd_cents: number;
  landed_cost_method: string;
  landed_cost_note: string | null;
  returns_total_usd_cents: number;
  tax_rate_bp: number;
  tax_usd_cents: number;
}

interface PurchaseItemRow {
  id: number;
  purchase_id: number;
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  unit: string;
  unit_factor: number;
  qty: number;
  base_qty: number;
  unit_cost_usd_cents: number;
  line_total_usd_cents: number;
  landed_cost_usd_cents: number;
}

export interface PurchaseLineDto {
  /** purchase_items.id — needed by purchase returns (`lines[].purchaseItemId`). */
  id: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  unit: string;
  unitFactor: number;
  qty: number;
  baseQty: number;
  unitCostUsdCents: number;
  lineTotalUsdCents: number;
  landedCostUsdCents: number;
  effectiveLineTotalUsdCents: number;
}

export interface PurchaseDto {
  id: number;
  supplierId: number;
  supplierName: string;
  invoiceRef: string | null;
  note: string | null;
  receivedAt: string;
  totalCostUsdCents: number;
  actor: string | null;
  clientRequestId: string;
  createdAt: string;
  updatedAt: string | null;
  updatedBy: string | null;
  paidUsdCents: number;
  balanceUsdCents: number;
  paymentStatus: 'unpaid' | 'partial' | 'paid';
  landedCostUsdCents: number;
  landedCostMethod: 'value' | 'qty';
  landedCostNote: string | null;
  returnsTotalUsdCents: number;
  /** v5.0 purchase input VAT rate in basis points (0..10000). */
  taxRateBp: number;
  /** v5.0 input VAT amount in USD cents (computed on the item subtotal). */
  taxUsdCents: number;
  /**
   * Supplier payable for this invoice: item subtotal + input VAT. Landed cost
   * is tracked separately (inventory / accrued liabilities) and is not part
   * of the supplier balance.
   */
  totalDueUsdCents: number;
  lines: PurchaseLineDto[];
}

const PURCHASE_SELECT = `
  SELECT p.id, p.supplier_id, s.name AS supplier_name, p.invoice_ref,
         p.received_at, p.total_cost_usd_cents, p.note, p.actor,
         p.client_request_id, p.created_at, p.updated_at, p.updated_by,
         p.landed_cost_usd_cents, p.landed_cost_method, p.landed_cost_note,
         p.tax_rate_bp, p.tax_usd_cents,
         COALESCE((
           SELECT SUM(sp.amount_usd_cents) FROM supplier_payments sp
            WHERE sp.purchase_id = p.id AND sp.voided_at IS NULL
         ), 0) AS paid_usd_cents,
         COALESCE((
           SELECT SUM(pr.total_usd_cents) FROM purchase_returns pr
            WHERE pr.purchase_id = p.id
         ), 0) AS returns_total_usd_cents
    FROM purchases p
    JOIN suppliers s ON s.id = p.supplier_id`;

const PURCHASE_ITEM_SELECT = `
  SELECT pi.id, pi.purchase_id, pi.product_id, pr.sku, pr.name_en, pr.name_ar,
         pi.unit, pi.unit_factor, pi.qty, pi.base_qty,
         pi.unit_cost_usd_cents, pi.line_total_usd_cents,
         pi.landed_cost_usd_cents
    FROM purchase_items pi
    JOIN products pr ON pr.id = pi.product_id`;

function toLineDto(row: PurchaseItemRow): PurchaseLineDto {
  const landedCostUsdCents = row.landed_cost_usd_cents ?? 0;
  return {
    id: row.id,
    productId: row.product_id,
    sku: row.sku,
    nameEn: row.name_en?.trim() ? row.name_en : null,
    nameAr: row.name_ar?.trim() ? row.name_ar : null,
    unit: row.unit,
    unitFactor: row.unit_factor,
    qty: row.qty,
    baseQty: row.base_qty,
    unitCostUsdCents: row.unit_cost_usd_cents,
    lineTotalUsdCents: row.line_total_usd_cents,
    landedCostUsdCents,
    effectiveLineTotalUsdCents: row.line_total_usd_cents + landedCostUsdCents,
  };
}

function toDto(row: PurchaseRow, items: PurchaseItemRow[]): PurchaseDto {
  const paidUsdCents = row.paid_usd_cents ?? 0;
  const returnsTotalUsdCents = row.returns_total_usd_cents ?? 0;
  const taxRateBp = row.tax_rate_bp ?? 0;
  const taxUsdCents = row.tax_usd_cents ?? 0;
  const totalDueUsdCents = row.total_cost_usd_cents + taxUsdCents;
  // Returns are recorded pre-tax (unchanged semantics), so the payable
  // balance subtracts them from the tax-inclusive invoice total.
  const balanceUsdCents = Math.max(
    totalDueUsdCents - returnsTotalUsdCents - paidUsdCents,
    0,
  );
  const paymentStatus: 'unpaid' | 'partial' | 'paid' =
    balanceUsdCents <= 0 ? 'paid' : paidUsdCents <= 0 ? 'unpaid' : 'partial';
  return {
    id: row.id,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    invoiceRef: row.invoice_ref?.trim() ? row.invoice_ref : null,
    note: row.note?.trim() ? row.note : null,
    receivedAt: row.received_at,
    totalCostUsdCents: row.total_cost_usd_cents,
    actor: row.actor,
    clientRequestId: row.client_request_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    paidUsdCents,
    balanceUsdCents,
    paymentStatus,
    landedCostUsdCents: row.landed_cost_usd_cents ?? 0,
    landedCostMethod: row.landed_cost_method === 'qty' ? 'qty' : 'value',
    landedCostNote: row.landed_cost_note?.trim() ? row.landed_cost_note : null,
    returnsTotalUsdCents,
    taxRateBp,
    taxUsdCents,
    totalDueUsdCents,
    lines: items.map(toLineDto),
  };
}

/**
 * Input VAT for a purchase, in USD cents: half-up rounding of
 * `base × rateBp / 10000`, where `base` is the pre-landed, pre-tax item
 * subtotal (`Σ qty × unitCostUsdCents`). Integer math only.
 */
export function computePurchaseTaxUsdCents(baseUsdCents: number, rateBp: number): number {
  if (!Number.isSafeInteger(baseUsdCents) || baseUsdCents <= 0) return 0;
  if (!Number.isSafeInteger(rateBp) || rateBp <= 0) return 0;
  const numerator = baseUsdCents * rateBp;
  const tax = Number.isSafeInteger(numerator)
    ? Math.floor((numerator + 5000) / 10000)
    : Number((BigInt(baseUsdCents) * BigInt(rateBp) + 5000n) / 10000n);
  return Number.isSafeInteger(tax) ? tax : Number.NaN;
}

/** Trim free text; empty/missing becomes `null` (DTO + DB form). */
function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/**
 * Load the line rows for a set of purchase ids, chunked under the 100-bind
 * 100-bind limit (≤90 ids per query, mirroring reports.ts). Each
 * purchase lands in exactly one chunk, so its lines keep `pi.id ASC`
 * order and the caller's purchase order is preserved by the outer
 * result ordering.
 */
async function loadItems(
  db: DatabaseHandle,
  purchaseIds: number[],
): Promise<Map<number, PurchaseItemRow[]>> {
  const byPurchase = new Map<number, PurchaseItemRow[]>();
  for (let index = 0; index < purchaseIds.length; index += 90) {
    const chunk = purchaseIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(`${PURCHASE_ITEM_SELECT} WHERE pi.purchase_id IN (${placeholders}) ORDER BY pi.id ASC`)
      .bind(...chunk)
      .all<PurchaseItemRow>();

    for (const row of results) {
      const lines = byPurchase.get(row.purchase_id);
      if (lines) {
        lines.push(row);
      } else {
        byPurchase.set(row.purchase_id, [row]);
      }
    }
  }
  return byPurchase;
}

/** Fetch one purchase (with lines) by idempotency key, or null. */
async function fetchByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<PurchaseDto | null> {
  const row = await db
    .prepare(`${PURCHASE_SELECT} WHERE p.client_request_id = ?`)
    .bind(clientRequestId)
    .first<PurchaseRow>();
  if (!row) return null;
  const items = await loadItems(db, [row.id]);
  return toDto(row, items.get(row.id) ?? []);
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !isCalendarDate(value)) {
    return { ok: false };
  }
  return { ok: true, value };
}

/** Parse the `:id` route segment (params.id or the last URL segment). */
function resourceId(context: PurchasesContext): number | null {
  const segments = new URL(context.request.url).pathname.split('/').filter(Boolean);
  const candidate = context.params?.id ?? segments[segments.length - 1];
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Fetch one purchase with lines by id, or null when absent. */
async function fetchPurchaseById(
  db: DatabaseHandle,
  id: number,
): Promise<PurchaseDto | null> {
  const row = await db
    .prepare(`${PURCHASE_SELECT} WHERE p.id = ?`)
    .bind(id)
    .first<PurchaseRow>();
  if (!row) return null;
  const items = await loadItems(db, [id]);
  return toDto(row, items.get(id) ?? []);
}

/** Snapshot of a purchase for the edit audit log. */
function purchaseSnapshot(
  purchase: PurchaseDto,
): Record<string, unknown> {
  return {
    id: purchase.id,
    supplierId: purchase.supplierId,
    supplierName: purchase.supplierName,
    invoiceRef: purchase.invoiceRef,
    note: purchase.note,
    receivedAt: purchase.receivedAt,
    totalCostUsdCents: purchase.totalCostUsdCents,
    taxRateBp: purchase.taxRateBp,
    taxUsdCents: purchase.taxUsdCents,
    totalDueUsdCents: purchase.totalDueUsdCents,
    landedCostUsdCents: purchase.landedCostUsdCents,
    landedCostMethod: purchase.landedCostMethod,
    landedCostNote: purchase.landedCostNote,
    lines: purchase.lines.map((line) => ({
      productId: line.productId,
      sku: line.sku,
      unit: line.unit,
      unitFactor: line.unitFactor,
      qty: line.qty,
      baseQty: line.baseQty,
      unitCostUsdCents: line.unitCostUsdCents,
      lineTotalUsdCents: line.lineTotalUsdCents,
      landedCostUsdCents: line.landedCostUsdCents,
    })),
  };
}

interface ResolvedPurchaseLine {
  productId: number;
  unit: ProductUnit;
  unitFactor: number;
  qty: number;
  baseQty: number;
  unitCostUsdCents: number;
  lineTotalUsdCents: number;
}

interface ResolvedLandedCost {
  amountUsdCents: number;
  method: 'value' | 'qty';
  note: string | null;
}

interface LandedCostFields {
  amountUsdCents?: number;
  method?: 'value' | 'qty';
  note?: string | null;
}

/** Normalize the optional landed-cost payload (omitted = amount 0). */
function resolveLandedCost(input: LandedCostFields | undefined): ResolvedLandedCost {
  return {
    amountUsdCents: input?.amountUsdCents ?? 0,
    method: input?.method === 'qty' ? 'qty' : 'value',
    note: normalizeText(input?.note),
  };
}

/**
 * Allocate the landed cost across lines by largest remainder, so the shares
 * always sum exactly to `amountUsdCents`. Weights are base quantities for
 * `method === 'qty'`, otherwise line goods totals; if the chosen weights sum
 * to zero the base quantities are used instead, and if those are still zero
 * the whole amount lands on the first line.
 */
function allocateLandedCost(
  lines: ReadonlyArray<{ lineTotalUsdCents: number; baseQty: number }>,
  amountUsdCents: number,
  method: 'value' | 'qty',
): number[] {
  if (lines.length === 0) return [];
  if (amountUsdCents <= 0) return lines.map(() => 0);
  const sum = (weights: number[]): number => weights.reduce((total, weight) => total + weight, 0);
  let weights =
    method === 'qty'
      ? lines.map((line) => line.baseQty)
      : lines.map((line) => line.lineTotalUsdCents);
  if (sum(weights) === 0) weights = lines.map((line) => line.baseQty);
  if (sum(weights) === 0) {
    return lines.map((_, index) => (index === 0 ? amountUsdCents : 0));
  }
  return allocateByLargestRemainder(weights, amountUsdCents);
}

/** Validate products/units and compute base quantities and totals (1.5). */
async function resolvePurchaseLines(
  db: DatabaseHandle,
  lines: Array<{ productId: number; qty: number; unit?: ProductUnit; unitCostUsdCents: number }>,
): Promise<
  | { ok: true; lines: ResolvedPurchaseLine[]; totalCostUsdCents: number }
  | { ok: false; response: Response }
> {
  const productIds = [...new Set(lines.map((line) => line.productId))];
  const placeholders = productIds.map(() => '?').join(', ');
  const { results } = await db
    .prepare(`SELECT id, unit, base_unit FROM products WHERE id IN (${placeholders})`)
    .bind(...productIds)
    .all<{ id: number; unit: string; base_unit: string }>();
  const byId = new Map(results.map((row) => [row.id, row]));
  const missing = productIds.find((productId) => !byId.has(productId));
  if (missing !== undefined) {
    return {
      ok: false,
      response: fail('PRODUCT_NOT_FOUND', 422, 'One or more products were not found', {
        productId: missing,
      }),
    };
  }

  const { byProduct } = await loadProductFactors(db, productIds);
  const resolved: ResolvedPurchaseLine[] = [];
  let totalCostUsdCents = 0;
  for (const line of lines) {
    const product = byId.get(line.productId) as { id: number; unit: string; base_unit: string };
    const baseUnit = product.base_unit === 'kg' ? 'kg' : 'piece';
    const unit = (line.unit ?? product.unit) as ProductUnit;
    const factor = factorForUnit(baseUnit, unit, byProduct.get(product.id) ?? {});
    if (factor === null) {
      return {
        ok: false,
        response: fail('INVALID_UNIT', 422, 'Unit is not allowed for this product', {
          productId: product.id,
          unit,
        }),
      };
    }
    const baseQty = line.qty * factor;
    const lineTotal = line.qty * line.unitCostUsdCents;
    if (!Number.isSafeInteger(baseQty)) {
      return {
        ok: false,
        response: fail('VALIDATION_ERROR', 422, 'Base quantity is too large', {
          productId: product.id,
        }),
      };
    }
    if (!Number.isSafeInteger(lineTotal)) {
      return {
        ok: false,
        response: fail('VALIDATION_ERROR', 422, 'Line total is too large'),
      };
    }
    resolved.push({
      productId: product.id,
      unit,
      unitFactor: factor,
      qty: line.qty,
      baseQty,
      unitCostUsdCents: line.unitCostUsdCents,
      lineTotalUsdCents: lineTotal,
    });
    totalCostUsdCents += lineTotal;
  }
  if (!Number.isSafeInteger(totalCostUsdCents)) {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 422, 'Purchase total is too large'),
    };
  }
  return { ok: true, lines: resolved, totalCostUsdCents };
}

/**
 * `PATCH /api/purchases/:id` — full target-state edit (1.4/1.5). Stock moves
 * by the per-product difference in base units, ledger rows are appended, product cost
 * is re-derived from each product's latest remaining purchase, and the
 * before/after snapshots are kept in `purchase_edits`.
 */
export async function onRequestPatch(context: PurchasesContext): Promise<Response> {
  const parsed = await parseBody(purchaseUpdateV3, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const id = resourceId(context);
  if (id === null) return fail('PURCHASE_NOT_FOUND', 404, 'Purchase not found');

  const db = dbFromEnv(context.env);

  // Idempotency: a replay of this edit key returns the current DTO.
  const replay = await db
    .prepare('SELECT purchase_id, kind FROM purchase_edits WHERE client_request_id = ?')
    .bind(data.clientRequestId)
    .first<{ purchase_id: number; kind: string }>();
  if (replay) {
    if (replay.purchase_id !== id || replay.kind !== 'edit') {
      return fail('IDEMPOTENCY_CONFLICT', 409, 'clientRequestId was already used', {
        purchaseId: replay.purchase_id,
      });
    }
    const current = await fetchPurchaseById(db, id);
    if (!current) return fail('PURCHASE_NOT_FOUND', 404, 'Purchase not found');
    return json(current, 200);
  }

  const existing = await fetchPurchaseById(db, id);
  if (!existing) return fail('PURCHASE_NOT_FOUND', 404, 'Purchase not found', { purchaseId: id });

  // Effective receipt date (new) and the original invoice date must both be
  // in an open period; check before any business row is written.
  const now = new Date();
  const timeZone = await storeTimezone(db);
  const receivedAt = resolveReceivedAt(timeZone, now, data.receivedDate, existing.receivedAt);
  const originalInstant = new Date(existing.receivedAt);
  const originalLocalDate = Number.isNaN(originalInstant.getTime())
    ? null
    : businessDateInTz(originalInstant, timeZone);
  const nextLocalDate = data.receivedDate ?? businessDateInTz(now, timeZone);
  for (const date of new Set([originalLocalDate, nextLocalDate, receivedAt.slice(0, 10)])) {
    const locked = await periodLockGuard(db, date);
    if (locked) return locked;
  }

  const returnsCountRow = await db
    .prepare('SELECT COUNT(*) AS n FROM purchase_returns WHERE purchase_id = ?')
    .bind(id)
    .first<{ n: number }>();
  const returnsCount = returnsCountRow?.n ?? 0;
  if (returnsCount > 0) {
    return fail(
      'PURCHASE_HAS_RETURNS',
      422,
      'This invoice has purchase returns and cannot be edited',
      { purchaseId: id, returnCount: returnsCount },
    );
  }

  const voucherCountRow = await db
    .prepare('SELECT COUNT(*) AS n FROM supplier_payments WHERE purchase_id = ?')
    .bind(id)
    .first<{ n: number }>();
  const voucherCount = voucherCountRow?.n ?? 0;
  if (data.supplierId !== existing.supplierId && voucherCount > 0) {
    return fail(
      'SUPPLIER_CHANGE_BLOCKED',
      409,
      'Cannot change the supplier of an invoice with payment vouchers',
      { supplierId: existing.supplierId },
    );
  }

  const supplier = await db
    .prepare('SELECT id FROM suppliers WHERE id = ?')
    .bind(data.supplierId)
    .first<{ id: number }>();
  if (!supplier) {
    return fail('SUPPLIER_NOT_FOUND', 404, 'Supplier not found', { supplierId: data.supplierId });
  }

  const resolvedInput = await resolvePurchaseLines(db, data.lines);
  if (!resolvedInput.ok) return resolvedInput.response;
  const resolvedLines = resolvedInput.lines;
  const totalCostUsdCents = resolvedInput.totalCostUsdCents;
  const taxRateBp = data.taxRateBp ?? 0;
  const taxUsdCents = computePurchaseTaxUsdCents(totalCostUsdCents, taxRateBp);
  const totalDueUsdCents = totalCostUsdCents + taxUsdCents;
  if (!Number.isSafeInteger(taxUsdCents) || !Number.isSafeInteger(totalDueUsdCents)) {
    return fail('VALIDATION_ERROR', 422, 'Purchase tax is too large');
  }
  const landedCost = resolveLandedCost(data.landedCost);
  const landedShares = allocateLandedCost(
    resolvedLines,
    landedCost.amountUsdCents,
    landedCost.method,
  );
  const landedByLine = resolvedLines.map((line, index) => ({
    ...line,
    landedCostUsdCents: landedShares[index] ?? 0,
  }));

  if (totalDueUsdCents < existing.paidUsdCents) {
    return fail('PAID_EXCEEDS_TOTAL', 422, 'Paid amount exceeds the new invoice total', {
      paidUsdCents: existing.paidUsdCents,
      totalUsdCents: totalDueUsdCents,
    });
  }

  const oldLines = existing.lines.map((line) => ({
    productId: line.productId,
    qty: line.baseQty,
  }));
  const newLines = resolvedLines.map((line) => ({ productId: line.productId, qty: line.baseQty }));
  const deltas = computePurchaseStockDeltas(oldLines, newLines);

  const affectedIds = [
    ...new Set([...oldLines.map((line) => line.productId), ...newLines.map((line) => line.productId)]),
  ];
  const affectedPlaceholders = affectedIds.map(() => '?').join(', ');
  const { results: stockRows } = await db
    .prepare(`SELECT id, on_hand FROM products WHERE id IN (${affectedPlaceholders})`)
    .bind(...affectedIds)
    .all<{ id: number; on_hand: number }>();
  const stockById = new Map(stockRows.map((row) => [row.id, row.on_hand]));
  for (const change of deltas) {
    const available = stockById.get(change.productId) ?? 0;
    if (change.delta < 0 && available + change.delta < 0) {
      return fail('INSUFFICIENT_STOCK', 422, 'Not enough stock to reduce this line', {
        productId: change.productId,
        available,
        needed: -change.delta,
      });
    }
  }

  const actorEmail = context.data?.actor?.email ?? null;
  const updatedAt = now.toISOString();
  const invoiceRef = normalizeText(data.invoiceRef);
  const note = normalizeText(data.note);

  const statements: PreparedStatement[] = [
    db
      .prepare(
        `UPDATE purchases
            SET supplier_id = ?, invoice_ref = ?, note = ?, received_at = ?,
                total_cost_usd_cents = ?, updated_at = ?, updated_by = ?,
                landed_cost_usd_cents = ?, landed_cost_method = ?, landed_cost_note = ?,
                tax_rate_bp = ?, tax_usd_cents = ?
          WHERE id = ?`,
      )
      .bind(
        data.supplierId,
        invoiceRef,
        note,
        receivedAt,
        totalCostUsdCents,
        updatedAt,
        actorEmail,
        landedCost.amountUsdCents,
        landedCost.method,
        landedCost.note,
        taxRateBp,
        taxUsdCents,
        id,
      ),
    db.prepare('DELETE FROM purchase_items WHERE purchase_id = ?').bind(id),
  ];

  landedByLine.forEach((line) => {
    statements.push(
      db
        .prepare(
          `INSERT INTO purchase_items
             (purchase_id, product_id, unit, unit_factor, qty, base_qty,
              unit_cost_usd_cents, line_total_usd_cents, landed_cost_usd_cents)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          line.productId,
          line.unit,
          line.unitFactor,
          line.qty,
          line.baseQty,
          line.unitCostUsdCents,
          line.lineTotalUsdCents,
          line.landedCostUsdCents,
        ),
    );
  });

  for (const change of deltas) {
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET on_hand = on_hand + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(change.delta, change.productId),
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reference_type, reference_id, actor)
           VALUES (?, ?, 'purchase', 'purchase_edit', ?, ?)`,
        )
        .bind(change.productId, change.delta, id, actorEmail),
    );
  }

  for (const productId of affectedIds) {
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET cost_usd_cents = COALESCE((
                    SELECT CAST((pi.line_total_usd_cents + pi.landed_cost_usd_cents + pi.base_qty - 1) / pi.base_qty AS INTEGER)
                      FROM purchase_items pi
                      JOIN purchases p ON p.id = pi.purchase_id
                     WHERE pi.product_id = products.id
                     ORDER BY p.received_at DESC, p.id DESC, pi.id DESC
                     LIMIT 1
                  ), cost_usd_cents),
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(productId),
    );
  }

  const beforeSnapshot = purchaseSnapshot(existing);
  const afterSnapshot = {
    id,
    supplierId: data.supplierId,
    invoiceRef,
    note,
    receivedAt,
    totalCostUsdCents,
    taxRateBp,
    taxUsdCents,
    totalDueUsdCents,
    landedCostUsdCents: landedCost.amountUsdCents,
    landedCostMethod: landedCost.method,
    landedCostNote: landedCost.note,
    lines: landedByLine.map((line) => ({
      productId: line.productId,
      unit: line.unit,
      unitFactor: line.unitFactor,
      qty: line.qty,
      baseQty: line.baseQty,
      unitCostUsdCents: line.unitCostUsdCents,
      lineTotalUsdCents: line.lineTotalUsdCents,
      landedCostUsdCents: line.landedCostUsdCents,
    })),
  };
  statements.push(
    db
      .prepare(
        `INSERT INTO purchase_edits
           (purchase_id, supplier_id, kind, before_json, after_json, actor, client_request_id)
         VALUES (?, ?, 'edit', ?, ?, ?, ?)`,
      )
      .bind(
        id,
        data.supplierId,
        JSON.stringify(beforeSnapshot),
        JSON.stringify(afterSnapshot),
        actorEmail,
        data.clientRequestId,
      ),
  );

  try {
    await withTransaction(db, async () => {
      for (const statement of statements) await statement.run();
      // Repost inside the same transaction: a failed replacement entry must
      // roll back the edited purchase instead of leaving the old GL entry.
      await repostSource(db, 'purchase', id);
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unique/i.test(message)) {
      const stored = await db
        .prepare('SELECT purchase_id FROM purchase_edits WHERE client_request_id = ?')
        .bind(data.clientRequestId)
        .first<{ purchase_id: number }>();
      if (stored?.purchase_id === id) {
        const current = await fetchPurchaseById(db, id);
        if (current) return json(current, 200);
      }
      return fail('IDEMPOTENCY_CONFLICT', 409, 'clientRequestId was already used');
    }
    if (/on_hand/i.test(message) || /CHECK constraint/i.test(message)) {
      return fail('INSUFFICIENT_STOCK', 422, 'Stock cannot go below zero');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update purchase');
  }

  const updated = await fetchPurchaseById(db, id);
  if (!updated) return fail('INTERNAL_ERROR', 500, 'Failed to update purchase');
  return json(updated, 200);
}

/**
 * `DELETE /api/purchases/:id` — void a mistaken invoice (1.4). Blocked
 * while stock would go negative or active supplier payments exist.
 */
export async function onRequestDelete(context: PurchasesContext): Promise<Response> {
  const parsed = await parseBody(purchaseDelete, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const id = resourceId(context);
  if (id === null) return fail('PURCHASE_NOT_FOUND', 404, 'Purchase not found');

  const db = dbFromEnv(context.env);

  const replay = await db
    .prepare('SELECT purchase_id, kind FROM purchase_edits WHERE client_request_id = ?')
    .bind(data.clientRequestId)
    .first<{ purchase_id: number; kind: string }>();
  if (replay) {
    if (replay.purchase_id !== id || replay.kind !== 'delete') {
      return fail('IDEMPOTENCY_CONFLICT', 409, 'clientRequestId was already used', {
        purchaseId: replay.purchase_id,
      });
    }
    return json({ id, deleted: true }, 200);
  }

  const existing = await fetchPurchaseById(db, id);
  if (!existing) return fail('PURCHASE_NOT_FOUND', 404, 'Purchase not found', { purchaseId: id });

  // The original invoice date must be open before voiding/reversing it.
  const originalInstant = new Date(existing.receivedAt);
  const originalLocalDate = Number.isNaN(originalInstant.getTime())
    ? null
    : businessDateInTz(originalInstant, await storeTimezone(db));
  for (const date of new Set([originalLocalDate, existing.receivedAt.slice(0, 10)])) {
    const locked = await periodLockGuard(db, date);
    if (locked) return locked;
  }

  const returnsCountRow = await db
    .prepare('SELECT COUNT(*) AS n FROM purchase_returns WHERE purchase_id = ?')
    .bind(id)
    .first<{ n: number }>();
  const returnsCount = returnsCountRow?.n ?? 0;
  if (returnsCount > 0) {
    return fail(
      'PURCHASE_HAS_RETURNS',
      409,
      'This invoice has purchase returns and cannot be deleted',
      { purchaseId: id, returnCount: returnsCount },
    );
  }

  const voucherCountRow = await db
    .prepare('SELECT COUNT(*) AS n FROM supplier_payments WHERE purchase_id = ?')
    .bind(id)
    .first<{ n: number }>();
  if ((voucherCountRow?.n ?? 0) > 0) {
    return fail('PURCHASE_HAS_PAYMENTS', 409, 'This invoice has payment vouchers and cannot be deleted', {
      paymentCount: voucherCountRow?.n ?? 0,
    });
  }

  const oldLines = existing.lines.map((line) => ({
    productId: line.productId,
    qty: line.baseQty,
  }));
  const deltas = computePurchaseStockDeltas(oldLines, []);
  const productIds = deltas.map((change) => change.productId);
  const placeholders = productIds.map(() => '?').join(', ');
  const { results: stockRows } = await db
    .prepare(`SELECT id, on_hand FROM products WHERE id IN (${placeholders})`)
    .bind(...productIds)
    .all<{ id: number; on_hand: number }>();
  const stockById = new Map(stockRows.map((row) => [row.id, row.on_hand]));
  for (const change of deltas) {
    const available = stockById.get(change.productId) ?? 0;
    if (available + change.delta < 0) {
      return fail('INSUFFICIENT_STOCK', 422, 'Not enough stock to void this invoice', {
        productId: change.productId,
        available,
        needed: -change.delta,
      });
    }
  }

  const actorEmail = context.data?.actor?.email ?? null;
  const statements: PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO purchase_edits
           (purchase_id, supplier_id, kind, before_json, after_json, actor, client_request_id)
         VALUES (?, ?, 'delete', ?, NULL, ?, ?)`,
      )
      .bind(
        id,
        existing.supplierId,
        JSON.stringify(purchaseSnapshot(existing)),
        actorEmail,
        data.clientRequestId,
      ),
    db.prepare('DELETE FROM purchase_items WHERE purchase_id = ?').bind(id),
    db.prepare('DELETE FROM purchases WHERE id = ?').bind(id),
  ];

  for (const change of deltas) {
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET on_hand = on_hand + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(change.delta, change.productId),
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reference_type, reference_id, actor)
           VALUES (?, ?, 'purchase', 'purchase_delete', ?, ?)`,
        )
        .bind(change.productId, change.delta, id, actorEmail),
    );
  }

  for (const productId of productIds) {
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET cost_usd_cents = COALESCE((
                    SELECT CAST((pi.line_total_usd_cents + pi.landed_cost_usd_cents + pi.base_qty - 1) / pi.base_qty AS INTEGER)
                      FROM purchase_items pi
                      JOIN purchases p ON p.id = pi.purchase_id
                     WHERE pi.product_id = products.id
                     ORDER BY p.received_at DESC, p.id DESC, pi.id DESC
                     LIMIT 1
                  ), cost_usd_cents),
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(productId),
    );
  }

  try {
    await withTransaction(db, async () => {
      for (const statement of statements) await statement.run();
      // Delete, stock rollback and GL reversal are one atomic operation.
      await reverseSource(db, 'purchase', id);
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unique/i.test(message)) {
      const stored = await db
        .prepare('SELECT purchase_id FROM purchase_edits WHERE client_request_id = ?')
        .bind(data.clientRequestId)
        .first<{ purchase_id: number }>();
      if (stored?.purchase_id === id) return json({ id, deleted: true }, 200);
      return fail('IDEMPOTENCY_CONFLICT', 409, 'clientRequestId was already used');
    }
    if (/on_hand/i.test(message) || /CHECK constraint/i.test(message)) {
      return fail('INSUFFICIENT_STOCK', 422, 'Stock cannot go below zero');
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete purchase');
  }

  return json({ id, deleted: true }, 200);
}

export async function onRequestGet(context: PurchasesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const conditions: string[] = [];
  const binds: unknown[] = [];

  const supplierIdRaw = url.searchParams.get('supplierId');
  if (supplierIdRaw !== null && supplierIdRaw.trim() !== '') {
    const supplierId = Number(supplierIdRaw);
    if (!Number.isSafeInteger(supplierId) || supplierId <= 0) {
      return fail('VALIDATION_ERROR', 400, 'supplierId must be a positive integer');
    }
    conditions.push('p.supplier_id = ?');
    binds.push(supplierId);
  }

  const from = parseDateParam(url.searchParams.get('from'));
  if (!from.ok) {
    return fail('VALIDATION_ERROR', 400, 'from must be a YYYY-MM-DD date');
  }
  if (from.value !== null) {
    conditions.push('date(p.received_at) >= ?');
    binds.push(from.value);
  }

  const to = parseDateParam(url.searchParams.get('to'));
  if (!to.ok) {
    return fail('VALIDATION_ERROR', 400, 'to must be a YYYY-MM-DD date');
  }
  if (to.value !== null) {
    conditions.push('date(p.received_at) <= ?');
    binds.push(to.value);
  }

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`${PURCHASE_SELECT}${where} ORDER BY p.received_at DESC, p.id DESC`)
    .bind(...binds)
    .all<PurchaseRow>();

  const itemsByPurchase = await loadItems(
    db,
    results.map((row) => row.id),
  );

  return json(results.map((row) => toDto(row, itemsByPurchase.get(row.id) ?? [])));
}

export async function onRequestPost(context: PurchasesContext): Promise<Response> {
  const parsed = await parseBody(purchaseCreateV3, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);

  // 1. Idempotency first: a replayed request returns the original DTO
  //    and never touches stock again.
  const replay = await fetchByClientRequestId(db, data.clientRequestId);
  if (replay) {
    return json(replay, 200);
  }

  // 1b. The receipt date (store-local and UTC posting date) must be open.
  const timeZone = await storeTimezone(db);
  const now = new Date();
  const receivedAt = resolveReceivedAt(timeZone, now, data.receivedDate);
  const localDate = data.receivedDate ?? businessDateInTz(now, timeZone);
  for (const date of new Set([localDate, receivedAt.slice(0, 10)])) {
    const locked = await periodLockGuard(db, date);
    if (locked) return locked;
  }

  // 2. Validate supplier + products before any write.
  const supplier = await db
    .prepare('SELECT id FROM suppliers WHERE id = ?')
    .bind(data.supplierId)
    .first<{ id: number }>();
  if (!supplier) {
    return fail('SUPPLIER_NOT_FOUND', 404, 'Supplier not found', {
      supplierId: data.supplierId,
    });
  }

  const resolvedInput = await resolvePurchaseLines(db, data.lines);
  if (!resolvedInput.ok) return resolvedInput.response;
  const resolvedLines = resolvedInput.lines;
  const totalCostUsdCents = resolvedInput.totalCostUsdCents;
  const taxRateBp = data.taxRateBp ?? 0;
  const taxUsdCents = computePurchaseTaxUsdCents(totalCostUsdCents, taxRateBp);
  const totalDueUsdCents = totalCostUsdCents + taxUsdCents;
  if (!Number.isSafeInteger(taxUsdCents) || !Number.isSafeInteger(totalDueUsdCents)) {
    return fail('VALIDATION_ERROR', 422, 'Purchase tax is too large');
  }
  const landedCost = resolveLandedCost(data.landedCost);
  const landedShares = allocateLandedCost(
    resolvedLines,
    landedCost.amountUsdCents,
    landedCost.method,
  );
  const landedByLine = resolvedLines.map((line, index) => ({
    ...line,
    landedCostUsdCents: landedShares[index] ?? 0,
  }));

  const invoiceRef = normalizeText(data.invoiceRef);
  const note = normalizeText(data.note);
  const actorEmail = context.data.actor?.email ?? null;
  const requestId = data.clientRequestId;

  // 3. One transaction: history + stock + ledger.
  const statements: PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO purchases
           (supplier_id, invoice_ref, received_at, total_cost_usd_cents,
            note, actor, client_request_id,
            landed_cost_usd_cents, landed_cost_method, landed_cost_note,
            tax_rate_bp, tax_usd_cents)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        data.supplierId,
        invoiceRef,
        receivedAt,
        totalCostUsdCents,
        note,
        actorEmail,
        requestId,
        landedCost.amountUsdCents,
        landedCost.method,
        landedCost.note,
        taxRateBp,
        taxUsdCents,
      ),
  ];

  landedByLine.forEach((line) => {
    statements.push(
      db
        .prepare(
          `INSERT INTO purchase_items
             (purchase_id, product_id, unit, unit_factor, qty, base_qty,
              unit_cost_usd_cents, line_total_usd_cents, landed_cost_usd_cents)
           VALUES ((SELECT id FROM purchases WHERE client_request_id = ?),
                   ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          requestId,
          line.productId,
          line.unit,
          line.unitFactor,
          line.qty,
          line.baseQty,
          line.unitCostUsdCents,
          line.lineTotalUsdCents,
          line.landedCostUsdCents,
        ),
    );
  });

  // Latest received cost per base unit wins (spec §8.3); quantities add to
  // the cache in base units. Landed cost is part of the effective line total.
  for (const line of landedByLine) {
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET on_hand = on_hand + ?, cost_usd_cents = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(
          line.baseQty,
          baseCostCeil(line.lineTotalUsdCents + line.landedCostUsdCents, line.baseQty),
          line.productId,
        ),
    );
  }

  for (const line of landedByLine) {
    statements.push(
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reference_type, reference_id, actor)
           VALUES (?, ?, 'purchase', 'purchase',
                   (SELECT id FROM purchases WHERE client_request_id = ?), ?)`,
        )
        .bind(line.productId, line.baseQty, requestId, actorEmail),
    );
  }

  try {
    await db.batch(statements);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Race backstop: a concurrent request with the same key won the
    // unique constraint — return its original row, not an error.
    if (/unique/i.test(message)) {
      const original = await fetchByClientRequestId(db, requestId);
      if (original) {
        return json(original, 200);
      }
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to post purchase');
  }

  const created = await fetchByClientRequestId(db, requestId);
  if (!created) {
    return fail('INTERNAL_ERROR', 500, 'Failed to post purchase');
  }
  // Accounting hook: post the purchase journal entry; never fail the purchase.
  try {
    await postSource(db, 'purchase', created.id);
  } catch (err) {
    console.error('accounting post failed (purchase)', created.id, err);
  }
  return json(created, 201);
}

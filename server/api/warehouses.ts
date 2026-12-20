/**
 * Warehouses & internal transfers API (v5.0 advanced suite, feature 5).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET    /api/warehouses?includeInactive=1` → `WarehouseDto[]`
 * - `POST   /api/warehouses` → 201 `WarehouseDto`
 * - `PATCH  /api/warehouses/:id` → `WarehouseDto`
 * - `DELETE /api/warehouses/:id` → `{ deleted }`
 * - `GET    /api/warehouses/stock?warehouseId=&q=&includeZero=` →
 *   `{ warehouses, rows }`
 * - `GET    /api/warehouses/transfers?from=&to=&warehouseId=&limit=&offset=`
 *   → `{ transfers, total, limit, offset }`
 * - `GET    /api/warehouses/transfers/:id` → `TransferDto`
 * - `POST   /api/warehouses/transfers` → 201 `TransferDto` (replay by
 *   `clientRequestId` → 200)
 *
 * `warehouse_stock` stores ONLY non-default allocations. The default
 * warehouse balance is always the residual
 * `products.on_hand − Σ(non-default warehouse_stock.qty)`, so POS and
 * purchases keep operating from the main warehouse while branches are
 * managed purely by transfers. Transfers never touch `products.on_hand`
 * or the accounting ledger.
 *
 * Every exported handler also disambiguates by HTTP method + pathname, so
 * the route table may map several endpoints to the same dispatcher
 * (`onRequestGet`, `onRequestPost`, …) or use the named aliases
 * (`onRequestList`, `onRequestStock`, `onRequestTransfers`, …).
 */
import { z } from 'zod';
import { parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';

export interface WarehousesEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface WarehousesContext {
  request: Request;
  env: WarehousesEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export interface WarehouseDto {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string;
  address: string | null;
  active: boolean;
  isDefault: boolean;
}

export interface WarehouseStockRowDto {
  productId: number;
  sku: string;
  nameAr: string | null;
  nameEn: string | null;
  unit: string;
  baseUnit: string;
  costUsdCents: number;
  onHand: number;
  mainQty: number;
  byWarehouse: Record<string, number>;
  selectedQty?: number;
}

export interface WarehouseStockResponse {
  warehouses: WarehouseDto[];
  rows: WarehouseStockRowDto[];
}

export interface TransferItemDto {
  id: number;
  productId: number;
  sku: string;
  nameAr: string | null;
  nameEn: string | null;
  qty: number;
}

export interface TransferDto {
  id: number;
  transferNo: string;
  transferDate: string;
  fromWarehouseId: number;
  fromWarehouseCode: string;
  fromWarehouseNameAr: string;
  fromWarehouseNameEn: string;
  toWarehouseId: number;
  toWarehouseCode: string;
  toWarehouseNameAr: string;
  toWarehouseNameEn: string;
  note: string | null;
  actor: string | null;
  createdAt: string;
  items: TransferItemDto[];
}

export interface TransferListResponse {
  transfers: TransferDto[];
  total: number;
  limit: number;
  offset: number;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 120;
const MAX_ADDRESS = 240;
const MAX_NOTE = 500;
const MAX_TRANSFER_ITEMS = 300;
const MAX_TRANSFER_QTY = 1_000_000_000;

function validationError(field: string, reason: string, extra?: Record<string, unknown>): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason, ...(extra ?? {}) });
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

function trimmedOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

function pathSegments(context: WarehousesContext): string[] {
  return new URL(context.request.url).pathname
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
}

function parsePositiveIntParam(
  raw: string | null,
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false };
  return { ok: true, value: parsed };
}

function parseNonNegativeIntParam(
  raw: string | null,
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return { ok: false };
  return { ok: true, value: parsed };
}

function parseDateParam(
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

function resourceId(context: WarehousesContext): number | null {
  const segments = pathSegments(context);
  const candidate = context.params?.id ?? segments[segments.length - 1];
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function isUniqueConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /unique constraint failed/i.test(message);
}

function isWarehouseCodeConflict(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /unique/i.test(message) && /warehouses\.code|idx_warehouses_code_nocase/i.test(message);
}

/* ------------------------------------------------------------------ */
/* Warehouse rows + DTO                                                */
/* ------------------------------------------------------------------ */

interface WarehouseRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  address: string | null;
  active: number;
  is_default: number;
}

const WAREHOUSE_SELECT =
  'SELECT id, code, name_ar, name_en, address, active, is_default FROM warehouses';

function toWarehouseDto(row: WarehouseRow): WarehouseDto {
  return {
    id: Number(row.id),
    code: row.code,
    nameAr: row.name_ar,
    nameEn: row.name_en,
    address: trimmedOrNull(row.address),
    active: row.active === 1,
    isDefault: row.is_default === 1,
  };
}

async function fetchWarehouse(db: DatabaseHandle, id: number): Promise<WarehouseRow | null> {
  return db.prepare(`${WAREHOUSE_SELECT} WHERE id = ?`).bind(id).first<WarehouseRow>();
}

async function listWarehouseRows(
  db: DatabaseHandle,
  includeInactive: boolean,
): Promise<WarehouseRow[]> {
  const order = 'ORDER BY is_default DESC, code COLLATE NOCASE ASC, id ASC';
  const { results } = includeInactive
    ? await db.prepare(`${WAREHOUSE_SELECT} ${order}`).bind().all<WarehouseRow>()
    : await db
        .prepare(`${WAREHOUSE_SELECT} WHERE active = 1 ${order}`)
        .bind()
        .all<WarehouseRow>();
  return results;
}

async function codeTaken(
  db: DatabaseHandle,
  code: string,
  excludeId: number | null,
): Promise<boolean> {
  const row =
    excludeId === null
      ? await db
          .prepare('SELECT id FROM warehouses WHERE code = ? COLLATE NOCASE')
          .bind(code)
          .first<{ id: number }>()
      : await db
          .prepare('SELECT id FROM warehouses WHERE code = ? COLLATE NOCASE AND id <> ?')
          .bind(code, excludeId)
          .first<{ id: number }>();
  return row !== null;
}

/* ------------------------------------------------------------------ */
/* Body schemas                                                        */
/* ------------------------------------------------------------------ */

const warehouseCreateSchema = z.object({
  code: z.string(),
  nameAr: z.string(),
  nameEn: z.string(),
  address: z.string().nullable().optional(),
  active: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

const warehousePatchSchema = z.object({
  code: z.string().optional(),
  nameAr: z.string().optional(),
  nameEn: z.string().optional(),
  address: z.string().nullable().optional(),
  active: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

const transferCreateSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(160),
  transferDate: z.string(),
  fromWarehouseId: z.number().int(),
  toWarehouseId: z.number().int(),
  note: z.string().nullable().optional(),
  items: z
    .array(
      z.object({
        productId: z.number().int(),
        qty: z.number().int(),
      }),
    )
    .min(1),
});

function validateRequiredText(
  value: string,
  field: string,
  max: number,
): { ok: true; value: string } | { ok: false; response: Response } {
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) {
    return {
      ok: false,
      response: validationError(field, `${field} must be 1..${max} characters`),
    };
  }
  return { ok: true, value: trimmed };
}

function validateOptionalAddress(
  value: string | null | undefined,
): { ok: true; value: string | null } | { ok: false; response: Response } {
  if (value === null || value === undefined) return { ok: true, value: null };
  const trimmed = value.trim();
  if (trimmed.length > MAX_ADDRESS) {
    return {
      ok: false,
      response: validationError('address', `address must be at most ${MAX_ADDRESS} characters`),
    };
  }
  return { ok: true, value: trimmed.length > 0 ? trimmed : null };
}

/* ------------------------------------------------------------------ */
/* GET /api/warehouses                                                 */
/* ------------------------------------------------------------------ */

export async function onRequestList(context: WarehousesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const raw = (url.searchParams.get('includeInactive') ?? '').trim().toLowerCase();
  const includeInactive = raw === '1' || raw === 'true';
  const rows = await listWarehouseRows(db, includeInactive);
  return json(rows.map(toWarehouseDto));
}

/* ------------------------------------------------------------------ */
/* POST /api/warehouses                                                */
/* ------------------------------------------------------------------ */

export async function onRequestCreate(context: WarehousesContext): Promise<Response> {
  const parsed = await parseBody(warehouseCreateSchema, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  if (data.isDefault === true) {
    return validationError('isDefault', 'The default warehouse is fixed and cannot be created');
  }

  const code = validateRequiredText(data.code, 'code', MAX_TEXT);
  if (!code.ok) return code.response;
  const nameAr = validateRequiredText(data.nameAr, 'nameAr', MAX_TEXT);
  if (!nameAr.ok) return nameAr.response;
  const nameEn = validateRequiredText(data.nameEn, 'nameEn', MAX_TEXT);
  if (!nameEn.ok) return nameEn.response;
  const address = validateOptionalAddress(data.address);
  if (!address.ok) return address.response;

  const db = dbFromEnv(context.env);
  if (await codeTaken(db, code.value, null)) {
    return fail('WAREHOUSE_CODE_TAKEN', 409, 'A warehouse with this code already exists', {
      code: code.value,
    });
  }

  const active = data.active === false ? 0 : 1;
  let id: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO warehouses (code, name_ar, name_en, address, active, is_default)
         VALUES (?, ?, ?, ?, ?, 0)`,
      )
      .bind(code.value, nameAr.value, nameEn.value, address.value, active)
      .run();
    id = Number(result.meta.last_row_id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      const row = await db
        .prepare('SELECT id FROM warehouses WHERE code = ? COLLATE NOCASE')
        .bind(code.value)
        .first<{ id: number }>();
      if (!row) return fail('INTERNAL_ERROR', 500, 'Failed to create warehouse');
      id = row.id;
    }
  } catch (err) {
    if (isWarehouseCodeConflict(err)) {
      return fail('WAREHOUSE_CODE_TAKEN', 409, 'A warehouse with this code already exists', {
        code: code.value,
      });
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create warehouse');
  }

  const row = await fetchWarehouse(db, id);
  if (!row) return fail('INTERNAL_ERROR', 500, 'Failed to create warehouse');
  return json(toWarehouseDto(row), 201);
}

/* ------------------------------------------------------------------ */
/* PATCH /api/warehouses/:id                                           */
/* ------------------------------------------------------------------ */

export async function onRequestUpdate(context: WarehousesContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) return fail('WAREHOUSE_NOT_FOUND', 404, 'Warehouse not found');

  const db = dbFromEnv(context.env);
  const existing = await fetchWarehouse(db, id);
  if (!existing) return fail('WAREHOUSE_NOT_FOUND', 404, 'Warehouse not found', { warehouseId: id });

  const parsed = await parseBody(warehousePatchSchema, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const isDefault = existing.is_default === 1;
  if (data.isDefault !== undefined && data.isDefault !== isDefault) {
    return validationError('isDefault', 'isDefault cannot be changed');
  }
  if (isDefault && data.active === false) {
    return fail(
      'DEFAULT_WAREHOUSE_PROTECTED',
      422,
      'The default warehouse cannot be deactivated',
      { warehouseId: id },
    );
  }

  const code =
    data.code === undefined
      ? ({ ok: true, value: existing.code } as const)
      : validateRequiredText(data.code, 'code', MAX_TEXT);
  if (!code.ok) return code.response;
  const nameAr =
    data.nameAr === undefined
      ? ({ ok: true, value: existing.name_ar } as const)
      : validateRequiredText(data.nameAr, 'nameAr', MAX_TEXT);
  if (!nameAr.ok) return nameAr.response;
  const nameEn =
    data.nameEn === undefined
      ? ({ ok: true, value: existing.name_en } as const)
      : validateRequiredText(data.nameEn, 'nameEn', MAX_TEXT);
  if (!nameEn.ok) return nameEn.response;
  let addressValue: string | null;
  if (data.address === undefined) {
    addressValue = trimmedOrNull(existing.address);
  } else {
    const address = validateOptionalAddress(data.address);
    if (!address.ok) return address.response;
    addressValue = address.value;
  }
  const active = data.active === undefined ? existing.active : data.active ? 1 : 0;

  if (code.value.toLowerCase() !== existing.code.toLowerCase()) {
    if (await codeTaken(db, code.value, id)) {
      return fail('WAREHOUSE_CODE_TAKEN', 409, 'A warehouse with this code already exists', {
        code: code.value,
      });
    }
  }

  try {
    await db
      .prepare(
        `UPDATE warehouses
            SET code = ?, name_ar = ?, name_en = ?, address = ?, active = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(code.value, nameAr.value, nameEn.value, addressValue, active, id)
      .run();
  } catch (err) {
    if (isWarehouseCodeConflict(err)) {
      return fail('WAREHOUSE_CODE_TAKEN', 409, 'A warehouse with this code already exists', {
        code: code.value,
      });
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update warehouse');
  }

  const row = await fetchWarehouse(db, id);
  if (!row) return fail('WAREHOUSE_NOT_FOUND', 404, 'Warehouse not found', { warehouseId: id });
  return json(toWarehouseDto(row));
}

/* ------------------------------------------------------------------ */
/* DELETE /api/warehouses/:id                                          */
/* ------------------------------------------------------------------ */

export async function onRequestDelete(context: WarehousesContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) return fail('WAREHOUSE_NOT_FOUND', 404, 'Warehouse not found');

  const db = dbFromEnv(context.env);
  const existing = await fetchWarehouse(db, id);
  if (!existing) return fail('WAREHOUSE_NOT_FOUND', 404, 'Warehouse not found', { warehouseId: id });

  if (existing.is_default === 1) {
    return fail(
      'DEFAULT_WAREHOUSE_PROTECTED',
      422,
      'The default warehouse cannot be deleted',
      { warehouseId: id },
    );
  }

  const stockRow = await db
    .prepare(
      'SELECT COALESCE(SUM(qty), 0) AS qty FROM warehouse_stock WHERE warehouse_id = ? AND qty > 0',
    )
    .bind(id)
    .first<{ qty: number }>();
  const transferRow = await db
    .prepare(
      'SELECT COUNT(*) AS n FROM warehouse_transfers WHERE from_warehouse_id = ? OR to_warehouse_id = ?',
    )
    .bind(id, id)
    .first<{ n: number }>();
  const stockQty = Number(stockRow?.qty ?? 0);
  const transferCount = Number(transferRow?.n ?? 0);
  if (stockQty > 0 || transferCount > 0) {
    return fail(
      'WAREHOUSE_IN_USE',
      409,
      'This warehouse still holds stock or is referenced by transfers, so it cannot be deleted. Archive it instead.',
      { stockQty, transferCount },
    );
  }

  try {
    await db.prepare('DELETE FROM warehouses WHERE id = ?').bind(id).run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete warehouse');
  }

  return json({ deleted: id });
}

/* ------------------------------------------------------------------ */
/* GET /api/warehouses/stock                                           */
/* ------------------------------------------------------------------ */

interface StockProductRow {
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  unit: string;
  base_unit: string | null;
  cost_usd_cents: number;
  on_hand: number;
}

interface StockAllocationRow {
  product_id: number;
  warehouse_id: number;
  qty: number;
}

async function warehouseStockResponse(
  db: DatabaseHandle,
  url: URL,
): Promise<{ ok: true; body: WarehouseStockResponse } | { ok: false; response: Response }> {
  const warehouseParsed = parsePositiveIntParam(url.searchParams.get('warehouseId'));
  if (!warehouseParsed.ok) {
    return {
      ok: false,
      response: validationError('warehouseId', 'warehouseId must be a positive integer'),
    };
  }
  const warehouseId = warehouseParsed.value;

  let selectedRow: WarehouseRow | null = null;
  if (warehouseId !== null) {
    selectedRow = await fetchWarehouse(db, warehouseId);
    if (!selectedRow) {
      return {
        ok: false,
        response: fail('WAREHOUSE_NOT_FOUND', 404, 'Warehouse not found', { warehouseId }),
      };
    }
    if (selectedRow.active !== 1) {
      return {
        ok: false,
        response: validationError('warehouseId', 'warehouse is inactive', { warehouseId }),
      };
    }
  }

  const includeZeroRaw = (url.searchParams.get('includeZero') ?? '').trim().toLowerCase();
  // Default true: management view lists every active product.
  const includeZero = !(includeZeroRaw === '0' || includeZeroRaw === 'false');

  const q = url.searchParams.get('q')?.trim() ?? '';
  const qLower = q.toLowerCase();

  const { results: warehouseRows } = await db
    .prepare(`${WAREHOUSE_SELECT} ORDER BY is_default DESC, active DESC, code COLLATE NOCASE ASC, id ASC`)
    .bind()
    .all<WarehouseRow>();
  const warehouses = warehouseRows.map(toWarehouseDto);
  const nonDefaultIds = warehouseRows.filter((w) => w.is_default !== 1).map((w) => Number(w.id));

  const { results: productRows } = await db
    .prepare(
      `SELECT p.id AS product_id, p.sku, p.name_en, p.name_ar, p.unit, p.base_unit,
              p.cost_usd_cents, p.on_hand
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.active = 1
        ORDER BY COALESCE(c.sort_order, 0) ASC, c.id ASC,
                 p.sku COLLATE NOCASE ASC, p.id ASC`,
    )
    .bind()
    .all<StockProductRow>();

  const { results: allocationRows } = await db
    .prepare(
      `SELECT ws.product_id, ws.warehouse_id, ws.qty
         FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id
        WHERE w.is_default = 0`,
    )
    .bind()
    .all<StockAllocationRow>();

  const allocationsByProduct = new Map<number, Map<number, number>>();
  for (const row of allocationRows) {
    const productId = Number(row.product_id);
    const whId = Number(row.warehouse_id);
    const qty = Number(row.qty ?? 0);
    if (!Number.isSafeInteger(qty)) continue;
    let map = allocationsByProduct.get(productId);
    if (!map) {
      map = new Map();
      allocationsByProduct.set(productId, map);
    }
    map.set(whId, (map.get(whId) ?? 0) + qty);
  }

  const rows: WarehouseStockRowDto[] = [];
  for (const product of productRows) {
    const productId = Number(product.product_id);
    if (qLower.length > 0) {
      const haystacks = [product.sku ?? '', product.name_en ?? '', product.name_ar ?? ''];
      if (!haystacks.some((value) => value.toLowerCase().includes(qLower))) continue;
    }
    const onHand = Number(product.on_hand ?? 0);
    const productAllocations = allocationsByProduct.get(productId);
    const byWarehouse: Record<string, number> = {};
    let allocatedNonDefault = 0;
    for (const whId of nonDefaultIds) {
      const qty = productAllocations?.get(whId) ?? 0;
      byWarehouse[String(whId)] = qty;
      allocatedNonDefault += qty;
    }
    // Include rows for any non-default warehouse not in the list above
    // (e.g. an old row pointing at a deleted warehouse — defensive only).
    if (productAllocations) {
      for (const [whId, qty] of productAllocations) {
        if (!(String(whId) in byWarehouse)) {
          byWarehouse[String(whId)] = qty;
        }
      }
    }
    const mainQty = onHand - allocatedNonDefault;
    const anyBranchQty = Object.values(byWarehouse).some((qty) => qty !== 0);
    if (!includeZero && onHand === 0 && !anyBranchQty) continue;

    const row: WarehouseStockRowDto = {
      productId,
      sku: product.sku,
      nameAr: trimmedOrNull(product.name_ar),
      nameEn: trimmedOrNull(product.name_en),
      unit: product.unit,
      baseUnit: product.base_unit ?? 'piece',
      costUsdCents: Number(product.cost_usd_cents ?? 0),
      onHand,
      mainQty,
      byWarehouse,
    };
    if (selectedRow !== null) {
      row.selectedQty =
        selectedRow.is_default === 1 ? mainQty : byWarehouse[String(selectedRow.id)] ?? 0;
    }
    rows.push(row);
  }

  return { ok: true, body: { warehouses, rows } };
}

export async function onRequestStock(context: WarehousesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const result = await warehouseStockResponse(db, url);
  if (!result.ok) return result.response;
  return json(result.body);
}

/* ------------------------------------------------------------------ */
/* Transfers: rows + DTO                                               */
/* ------------------------------------------------------------------ */

interface TransferRow {
  id: number;
  transfer_no: string;
  transfer_date: string;
  from_warehouse_id: number;
  to_warehouse_id: number;
  note: string | null;
  actor: string | null;
  created_at: string;
  from_code: string;
  from_name_ar: string;
  from_name_en: string;
  to_code: string;
  to_name_ar: string;
  to_name_en: string;
}

interface TransferItemRow {
  id: number;
  transfer_id: number;
  product_id: number;
  qty: number;
  sku: string;
  name_ar: string | null;
  name_en: string | null;
}

const TRANSFER_SELECT = `
  SELECT t.id, t.transfer_no, t.transfer_date, t.from_warehouse_id, t.to_warehouse_id,
         t.note, t.actor, t.created_at,
         fw.code AS from_code, fw.name_ar AS from_name_ar, fw.name_en AS from_name_en,
         tw.code AS to_code, tw.name_ar AS to_name_ar, tw.name_en AS to_name_en
    FROM warehouse_transfers t
    JOIN warehouses fw ON fw.id = t.from_warehouse_id
    JOIN warehouses tw ON tw.id = t.to_warehouse_id`;

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

async function loadTransferItems(
  db: DatabaseHandle,
  transferIds: number[],
): Promise<Map<number, TransferItemDto[]>> {
  const map = new Map<number, TransferItemDto[]>();
  if (transferIds.length === 0) return map;
  const { results } = await db
    .prepare(
      `SELECT wi.id, wi.transfer_id, wi.product_id, wi.qty,
              p.sku, p.name_ar, p.name_en
         FROM warehouse_transfer_items wi
         JOIN products p ON p.id = wi.product_id
        WHERE wi.transfer_id IN (${placeholders(transferIds.length)})
        ORDER BY wi.id ASC`,
    )
    .bind(...transferIds)
    .all<TransferItemRow>();
  for (const row of results) {
    const transferId = Number(row.transfer_id);
    const list = map.get(transferId) ?? [];
    list.push({
      id: Number(row.id),
      productId: Number(row.product_id),
      sku: row.sku,
      nameAr: trimmedOrNull(row.name_ar),
      nameEn: trimmedOrNull(row.name_en),
      qty: Number(row.qty),
    });
    map.set(transferId, list);
  }
  return map;
}

function toTransferDto(row: TransferRow, items: TransferItemDto[]): TransferDto {
  return {
    id: Number(row.id),
    transferNo: row.transfer_no,
    transferDate: row.transfer_date,
    fromWarehouseId: Number(row.from_warehouse_id),
    fromWarehouseCode: row.from_code,
    fromWarehouseNameAr: row.from_name_ar,
    fromWarehouseNameEn: row.from_name_en,
    toWarehouseId: Number(row.to_warehouse_id),
    toWarehouseCode: row.to_code,
    toWarehouseNameAr: row.to_name_ar,
    toWarehouseNameEn: row.to_name_en,
    note: trimmedOrNull(row.note),
    actor: trimmedOrNull(row.actor),
    createdAt: row.created_at,
    items,
  };
}

async function fetchTransferDto(
  db: DatabaseHandle,
  where: { id?: number; clientRequestId?: string },
): Promise<TransferDto | null> {
  const row =
    where.id !== undefined
      ? await db
          .prepare(`${TRANSFER_SELECT} WHERE t.id = ?`)
          .bind(where.id)
          .first<TransferRow>()
      : await db
          .prepare(`${TRANSFER_SELECT} WHERE t.client_request_id = ?`)
          .bind(where.clientRequestId)
          .first<TransferRow>();
  if (!row) return null;
  const items = await loadTransferItems(db, [Number(row.id)]);
  return toTransferDto(row, items.get(Number(row.id)) ?? []);
}

/* ------------------------------------------------------------------ */
/* GET /api/warehouses/transfers                                       */
/* ------------------------------------------------------------------ */

export async function onRequestTransfers(context: WarehousesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const fromParsed = parseDateParam(url.searchParams.get('from'), 'from');
  if (!fromParsed.ok) return fromParsed.response;
  const toParsed = parseDateParam(url.searchParams.get('to'), 'to');
  if (!toParsed.ok) return toParsed.response;
  if (fromParsed.value !== null && toParsed.value !== null && fromParsed.value > toParsed.value) {
    return validationError('from', 'from must not be after to');
  }

  const warehouseParsed = parsePositiveIntParam(url.searchParams.get('warehouseId'));
  if (!warehouseParsed.ok) {
    return validationError('warehouseId', 'warehouseId must be a positive integer');
  }
  const limitParsed = parsePositiveIntParam(url.searchParams.get('limit'));
  if (!limitParsed.ok) {
    return validationError('limit', 'limit must be a positive integer');
  }
  const offsetParsed = parseNonNegativeIntParam(url.searchParams.get('offset'));
  if (!offsetParsed.ok) {
    return validationError('offset', 'offset must be a non-negative integer');
  }
  const limit = Math.min(limitParsed.value ?? 50, 200);
  const offset = offsetParsed.value ?? 0;

  const conditions: string[] = [];
  const binds: unknown[] = [];
  if (fromParsed.value !== null) {
    conditions.push('t.transfer_date >= ?');
    binds.push(fromParsed.value);
  }
  if (toParsed.value !== null) {
    conditions.push('t.transfer_date <= ?');
    binds.push(toParsed.value);
  }
  if (warehouseParsed.value !== null) {
    conditions.push('(t.from_warehouse_id = ? OR t.to_warehouse_id = ?)');
    binds.push(warehouseParsed.value, warehouseParsed.value);
  }
  const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS n FROM warehouse_transfers t${where}`)
    .bind(...binds)
    .first<{ n: number }>();
  const total = Number(countRow?.n ?? 0);

  const { results } = await db
    .prepare(
      `${TRANSFER_SELECT}${where}
       ORDER BY t.transfer_date DESC, t.id DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...binds, limit, offset)
    .all<TransferRow>();

  const itemsByTransfer = await loadTransferItems(
    db,
    results.map((row) => Number(row.id)),
  );
  const transfers = results.map((row) =>
    toTransferDto(row, itemsByTransfer.get(Number(row.id)) ?? []),
  );

  const body: TransferListResponse = { transfers, total, limit, offset };
  return json(body);
}

/* ------------------------------------------------------------------ */
/* GET /api/warehouses/transfers/:id                                   */
/* ------------------------------------------------------------------ */

function transferResourceId(context: WarehousesContext): number | null {
  if (context.params?.id !== undefined) {
    const id = Number(context.params.id);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }
  const segments = pathSegments(context);
  const idx = segments.indexOf('transfers');
  if (idx < 0) return null;
  const candidate = segments[idx + 1];
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export async function onRequestGetTransfer(context: WarehousesContext): Promise<Response> {
  const id = transferResourceId(context);
  if (id === null) return fail('TRANSFER_NOT_FOUND', 404, 'Transfer not found');
  const db = dbFromEnv(context.env);
  const dto = await fetchTransferDto(db, { id });
  if (!dto) return fail('TRANSFER_NOT_FOUND', 404, 'Transfer not found', { transferId: id });
  return json(dto);
}

/* ------------------------------------------------------------------ */
/* POST /api/warehouses/transfers                                      */
/* ------------------------------------------------------------------ */

interface ProductAvailabilityRow {
  id: number;
  sku: string;
  name_ar: string | null;
  name_en: string | null;
  on_hand: number;
}

async function computeAvailableQty(
  db: DatabaseHandle,
  sourceWarehouse: WarehouseRow,
  defaultWarehouseId: number,
  productIds: number[],
): Promise<Map<number, number>> {
  const available = new Map<number, number>();
  if (productIds.length === 0) return available;
  const sourceIsDefault = sourceWarehouse.is_default === 1 || Number(sourceWarehouse.id) === defaultWarehouseId;

  const { results: products } = await db
    .prepare(
      `SELECT id, on_hand FROM products WHERE id IN (${placeholders(productIds.length)})`,
    )
    .bind(...productIds)
    .all<{ id: number; on_hand: number }>();
  const onHandById = new Map<number, number>();
  for (const row of products) onHandById.set(Number(row.id), Number(row.on_hand ?? 0));

  if (sourceIsDefault) {
    const { results: allocRows } = await db
      .prepare(
        `SELECT ws.product_id, COALESCE(SUM(ws.qty), 0) AS allocated
           FROM warehouse_stock ws
           JOIN warehouses w ON w.id = ws.warehouse_id
          WHERE w.is_default = 0 AND ws.product_id IN (${placeholders(productIds.length)})
          GROUP BY ws.product_id`,
      )
      .bind(...productIds)
      .all<{ product_id: number; allocated: number }>();
    const allocatedByProduct = new Map<number, number>();
    for (const row of allocRows) {
      allocatedByProduct.set(Number(row.product_id), Number(row.allocated ?? 0));
    }
    for (const productId of productIds) {
      available.set(productId, (onHandById.get(productId) ?? 0) - (allocatedByProduct.get(productId) ?? 0));
    }
  } else {
    const { results: stockRows } = await db
      .prepare(
        `SELECT product_id, qty FROM warehouse_stock
          WHERE warehouse_id = ? AND product_id IN (${placeholders(productIds.length)})`,
      )
      .bind(Number(sourceWarehouse.id), ...productIds)
      .all<{ product_id: number; qty: number }>();
    for (const productId of productIds) available.set(productId, 0);
    for (const row of stockRows) {
      available.set(Number(row.product_id), Number(row.qty ?? 0));
    }
  }
  return available;
}

async function nextTransferNo(
  db: DatabaseHandle,
  transferDate: string,
  startSeq: number,
): Promise<{ transferNo: string; seq: number }> {
  const datePart = transferDate.replace(/-/g, '');
  let seq = startSeq;
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const transferNo = `WT-${datePart}-${String(seq).padStart(6, '0')}`;
    const exists = await db
      .prepare('SELECT 1 AS x FROM warehouse_transfers WHERE transfer_no = ?')
      .bind(transferNo)
      .first<{ x: number }>();
    if (!exists) return { transferNo, seq };
    seq += 1;
  }
  // Extremely unlikely; fall back to the requested sequence and let the
  // unique index decide (batch retry handles the collision).
  return { transferNo: `WT-${datePart}-${String(startSeq).padStart(6, '0')}`, seq: startSeq };
}

export async function onRequestCreateTransfer(context: WarehousesContext): Promise<Response> {
  const parsed = await parseBody(transferCreateSchema, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  const clientRequestId = data.clientRequestId;

  /* 1. Idempotent replay: same key → existing DTO (200), no stock change. */
  const replay = await fetchTransferDto(db, { clientRequestId });
  if (replay) return json(replay, 200);

  /* 2. Date + header validation. */
  const transferDate = data.transferDate.trim();
  if (!DATE_PATTERN.test(transferDate) || !isCalendarDate(transferDate)) {
    return validationError('transferDate', 'transferDate must be a YYYY-MM-DD calendar date');
  }
  const today = businessDateInTz(new Date(), await storeTimezone(db));
  if (transferDate > today) {
    return validationError('transferDate', 'transferDate must not be in the future');
  }

  const fromId = data.fromWarehouseId;
  const toId = data.toWarehouseId;
  if (!Number.isSafeInteger(fromId) || fromId <= 0) {
    return validationError('fromWarehouseId', 'fromWarehouseId must be a positive integer');
  }
  if (!Number.isSafeInteger(toId) || toId <= 0) {
    return validationError('toWarehouseId', 'toWarehouseId must be a positive integer');
  }
  if (fromId === toId) {
    return validationError('toWarehouseId', 'fromWarehouseId and toWarehouseId must differ');
  }

  const fromWarehouse = await fetchWarehouse(db, fromId);
  if (!fromWarehouse) {
    return fail('WAREHOUSE_NOT_FOUND', 404, 'Source warehouse not found', { warehouseId: fromId });
  }
  const toWarehouse = await fetchWarehouse(db, toId);
  if (!toWarehouse) {
    return fail('WAREHOUSE_NOT_FOUND', 404, 'Destination warehouse not found', { warehouseId: toId });
  }
  if (fromWarehouse.active !== 1) {
    return validationError('fromWarehouseId', 'source warehouse is inactive', { warehouseId: fromId });
  }
  if (toWarehouse.active !== 1) {
    return validationError('toWarehouseId', 'destination warehouse is inactive', { warehouseId: toId });
  }

  const note = trimmedOrNull(data.note);
  if (note !== null && note.length > MAX_NOTE) {
    return validationError('note', `note must be at most ${MAX_NOTE} characters`);
  }

  /* 3. Items validation. */
  if (data.items.length === 0 || data.items.length > MAX_TRANSFER_ITEMS) {
    return validationError('items', `items must contain 1..${MAX_TRANSFER_ITEMS} lines`);
  }
  const seenProducts = new Set<number>();
  const items: Array<{ productId: number; qty: number }> = [];
  for (const line of data.items) {
    if (!Number.isSafeInteger(line.productId) || line.productId <= 0) {
      return validationError('items', 'productId must be a positive integer');
    }
    if (!Number.isSafeInteger(line.qty) || line.qty <= 0 || line.qty > MAX_TRANSFER_QTY) {
      return validationError('items', 'qty must be a positive safe integer', {
        productId: line.productId,
      });
    }
    if (seenProducts.has(line.productId)) {
      return validationError('items', 'Each product may appear only once', {
        productId: line.productId,
      });
    }
    seenProducts.add(line.productId);
    items.push({ productId: line.productId, qty: line.qty });
  }
  const productIds = items.map((line) => line.productId);

  const { results: productRows } = await db
    .prepare(
      `SELECT id, sku, name_ar, name_en, on_hand
         FROM products
        WHERE id IN (${placeholders(productIds.length)})`,
    )
    .bind(...productIds)
    .all<ProductAvailabilityRow>();
  const productById = new Map<number, ProductAvailabilityRow>();
  for (const row of productRows) productById.set(Number(row.id), row);
  for (const productId of productIds) {
    if (!productById.has(productId)) {
      return validationError('items', 'Product not found', { productId });
    }
  }

  /* 4. Availability check per product. */
  const defaultRow = await db
    .prepare('SELECT id FROM warehouses WHERE is_default = 1')
    .bind()
    .first<{ id: number }>();
  if (!defaultRow) return fail('INTERNAL_ERROR', 500, 'Default warehouse is missing');
  const defaultWarehouseId = Number(defaultRow.id);

  const availableByProduct = await computeAvailableQty(db, fromWarehouse, defaultWarehouseId, productIds);
  for (const line of items) {
    const availableQty = availableByProduct.get(line.productId) ?? 0;
    if (availableQty < line.qty) {
      return fail(
        'INSUFFICIENT_WAREHOUSE_STOCK',
        422,
        'Insufficient stock in the source warehouse',
        { productId: line.productId, availableQty, requestedQty: line.qty },
      );
    }
  }

  /* 5. Numbering: WT-YYYYMMDD-000001 per transfer date (count + 1). */
  const countRow = await db
    .prepare('SELECT COUNT(*) AS n FROM warehouse_transfers WHERE transfer_date = ?')
    .bind(transferDate)
    .first<{ n: number }>();
  let seq = Number(countRow?.n ?? 0) + 1;

  const fromIsDefault = fromWarehouse.is_default === 1 || fromId === defaultWarehouseId;
  const toIsDefault = toWarehouse.is_default === 1 || toId === defaultWarehouseId;
  const actorEmail = context.data?.actor?.email ?? null;

  let createdId: number | null = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const { transferNo, seq: usedSeq } = await nextTransferNo(db, transferDate, seq);
    seq = usedSeq + 1;
    const statements: PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO warehouse_transfers
             (transfer_no, transfer_date, from_warehouse_id, to_warehouse_id,
              note, actor, client_request_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(transferNo, transferDate, fromId, toId, note, actorEmail, clientRequestId),
      ...items.map((line) =>
        db
          .prepare(
            `INSERT INTO warehouse_transfer_items (transfer_id, product_id, qty)
             VALUES ((SELECT id FROM warehouse_transfers WHERE client_request_id = ?), ?, ?)`,
          )
          .bind(clientRequestId, line.productId, line.qty),
      ),
    ];

    if (!fromIsDefault) {
      for (const line of items) {
        statements.push(
          db
            .prepare(
              `UPDATE warehouse_stock
                  SET qty = qty - ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
                WHERE product_id = ? AND warehouse_id = ?`,
            )
            .bind(line.qty, line.productId, fromId),
        );
        statements.push(
          db
            .prepare(
              'DELETE FROM warehouse_stock WHERE product_id = ? AND warehouse_id = ? AND qty <= 0',
            )
            .bind(line.productId, fromId),
        );
      }
    }
    if (!toIsDefault) {
      for (const line of items) {
        statements.push(
          db
            .prepare(
              `INSERT INTO warehouse_stock (product_id, warehouse_id, qty)
               VALUES (?, ?, ?)
               ON CONFLICT(product_id, warehouse_id)
               DO UPDATE SET qty = warehouse_stock.qty + excluded.qty,
                             updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`,
            )
            .bind(line.productId, toId, line.qty),
        );
      }
    }

    try {
      const results = await db.batch(statements);
      createdId = Number(results[0]?.meta?.last_row_id ?? 0);
      if (!Number.isSafeInteger(createdId) || createdId <= 0) {
        const row = await db
          .prepare('SELECT id FROM warehouse_transfers WHERE client_request_id = ?')
          .bind(clientRequestId)
          .first<{ id: number }>();
        createdId = row ? Number(row.id) : null;
      }
      break;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Concurrent retry with the same key won the unique index → replay.
      if (isUniqueConstraintError(err) && /client_request_id/i.test(message)) {
        const winner = await fetchTransferDto(db, { clientRequestId });
        if (winner) return json(winner, 200);
      }
      // Numbering race → try the next sequence number.
      if (isUniqueConstraintError(err) && /transfer_no/i.test(message)) {
        continue;
      }
      if (/check constraint/i.test(message)) {
        // Race backstop: a concurrent transfer drained the source warehouse.
        const fresh = await computeAvailableQty(db, fromWarehouse, defaultWarehouseId, productIds);
        for (const line of items) {
          const availableQty = fresh.get(line.productId) ?? 0;
          if (availableQty < line.qty) {
            return fail(
              'INSUFFICIENT_WAREHOUSE_STOCK',
              422,
              'Insufficient stock in the source warehouse',
              { productId: line.productId, availableQty, requestedQty: line.qty },
            );
          }
        }
        return fail('INTERNAL_ERROR', 500, 'Failed to create transfer');
      }
      console.error(err);
      return fail('INTERNAL_ERROR', 500, 'Failed to create transfer');
    }
  }

  if (createdId === null) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create transfer');
  }
  const dto = await fetchTransferDto(db, { id: createdId });
  if (!dto) return fail('INTERNAL_ERROR', 500, 'Failed to create transfer');
  return json(dto, 201);
}

/* ------------------------------------------------------------------ */
/* Method + pathname dispatchers                                       */
/* ------------------------------------------------------------------ */

export async function onRequestGet(context: WarehousesContext): Promise<Response> {
  const segments = pathSegments(context);
  const third = segments[2];
  if (third === 'stock') return onRequestStock(context);
  if (third === 'transfers') {
    const hasId =
      context.params?.id !== undefined ||
      segments.length > 3;
    return hasId ? onRequestGetTransfer(context) : onRequestTransfers(context);
  }
  return onRequestList(context);
}

export async function onRequestPost(context: WarehousesContext): Promise<Response> {
  const segments = pathSegments(context);
  if (segments[2] === 'transfers') return onRequestCreateTransfer(context);
  return onRequestCreate(context);
}

export async function onRequestPatch(context: WarehousesContext): Promise<Response> {
  return onRequestUpdate(context);
}

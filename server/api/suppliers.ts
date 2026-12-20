/**
 * Suppliers API (Task 8 backend).
 *
 * - `GET /api/suppliers` — active suppliers only, unless
 *   `?includeInactive=1` is given.
 * - `POST /api/suppliers` — validated by the shared `supplierCreate`
 *   schema; returns the created DTO with 201.
 * - `PATCH /api/suppliers/:id` — partial `name`/`phone`/`notes`/`active`
 *   update. Archiving is `active: false`; there is deliberately no DELETE
 *   handler (purchases reference suppliers forever).
 *
 * - `DELETE /api/suppliers/:id` — hard delete when the supplier is not
 *   referenced by any purchase or purchase order; otherwise
 *   `409 SUPPLIER_IN_USE`.
 *
 * DTO (camelCase): `{ id, name, phone, notes, active, email, address }`
 * with empty free text normalized to `null` and `active` as a boolean.
 */
import { parseBody } from '../../shared/validation';
import { supplierCreateV2, supplierPatchV2 } from '../../shared/v2-catalog';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface SuppliersEnv {
  DB: DatabaseHandle;
}

export interface SuppliersContext {
  request: Request;
  env: SuppliersEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

interface SupplierRow {
  id: number;
  name: string;
  phone: string | null;
  notes: string | null;
  active: number;
  email: string | null;
  address: string | null;
  payment_term_days: number;
}

export interface SupplierDto {
  id: number;
  name: string;
  phone: string | null;
  notes: string | null;
  active: boolean;
  email: string | null;
  address: string | null;
  paymentTermDays: number;
}

const SUPPLIER_SELECT =
  'SELECT id, name, phone, notes, active, email, address, payment_term_days FROM suppliers';

function toDto(row: SupplierRow): SupplierDto {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone?.trim() ? row.phone : null,
    notes: row.notes?.trim() ? row.notes : null,
    active: row.active === 1,
    email: row.email?.trim() ? row.email : null,
    address: row.address?.trim() ? row.address : null,
    paymentTermDays: Number(row.payment_term_days ?? 0),
  };
}

/** Trim free text; empty/missing becomes `null` (DTO + DB form). */
function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/**
 * Resolve the `:id` route segment. Prefers the route `params.id`
 * (dynamic-route file) and falls back to the last URL path segment so
 * the same handler works however it was routed.
 */
function resourceId(context: SuppliersContext): number | null {
  const candidate =
    context.params?.id ??
    new URL(context.request.url).pathname.split('/').filter(Boolean).pop();
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function fetchSupplier(db: DatabaseHandle, id: number): Promise<SupplierRow | null> {
  return db.prepare(`${SUPPLIER_SELECT} WHERE id = ?`).bind(id).first<SupplierRow>();
}

export async function onRequestGet(context: SuppliersContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const includeInactive = url.searchParams.get('includeInactive') === '1';

  const { results } = includeInactive
    ? await db.prepare(`${SUPPLIER_SELECT} ORDER BY name COLLATE NOCASE ASC`).all<SupplierRow>()
    : await db
        .prepare(`${SUPPLIER_SELECT} WHERE active = 1 ORDER BY name COLLATE NOCASE ASC`)
        .all<SupplierRow>();

  return json(results.map(toDto));
}

export async function onRequestPost(context: SuppliersContext): Promise<Response> {
  const parsed = await parseBody(supplierCreateV2, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  let id: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO suppliers
           (name, phone, notes, active, email, address, payment_term_days)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        data.name.trim(),
        normalizeText(data.phone),
        normalizeText(data.notes),
        data.active === false ? 0 : 1,
        normalizeText(data.email),
        normalizeText(data.address),
        data.paymentTermDays ?? 0,
      )
      .run();
    id = Number(result.meta.last_row_id);
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create supplier');
  }

  const row = await fetchSupplier(db, id);
  if (!row) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create supplier');
  }
  return json(toDto(row), 201);
}

export async function onRequestPatch(context: SuppliersContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('NOT_FOUND', 404, 'Supplier not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchSupplier(db, id);
  if (!existing) {
    return fail('NOT_FOUND', 404, 'Supplier not found');
  }

  const parsed = await parseBody(supplierPatchV2, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const name = data.name === undefined ? existing.name : data.name.trim();
  if (!name) {
    return fail('VALIDATION_ERROR', 422, 'Supplier name is required');
  }
  const phone = data.phone === undefined ? normalizeText(existing.phone) : normalizeText(data.phone);
  const notes = data.notes === undefined ? normalizeText(existing.notes) : normalizeText(data.notes);
  const email = data.email === undefined ? normalizeText(existing.email) : normalizeText(data.email);
  const address =
    data.address === undefined ? normalizeText(existing.address) : normalizeText(data.address);
  const active = data.active === undefined ? existing.active : data.active ? 1 : 0;
  const paymentTermDays =
    data.paymentTermDays === undefined ? existing.payment_term_days : data.paymentTermDays;

  let row: SupplierRow | null;
  try {
    await db
      .prepare(
        `UPDATE suppliers
            SET name = ?, phone = ?, notes = ?, active = ?, email = ?, address = ?,
                payment_term_days = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(name, phone, notes, active, email, address, paymentTermDays, id)
      .run();
    row = await fetchSupplier(db, id);
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update supplier');
  }

  if (!row) {
    return fail('NOT_FOUND', 404, 'Supplier not found');
  }
  return json(toDto(row));
}

/**
 * `DELETE /api/suppliers/:id` — hard delete only when no purchase or
 * purchase order references the supplier. Purchases keep the supplier FK
 * forever, so referenced suppliers must be archived (`active: false`).
 */
export async function onRequestDelete(context: SuppliersContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('NOT_FOUND', 404, 'Supplier not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchSupplier(db, id);
  if (!existing) {
    return fail('NOT_FOUND', 404, 'Supplier not found');
  }

  const purchaseCountRow = await db
    .prepare('SELECT COUNT(*) AS n FROM purchases WHERE supplier_id = ?')
    .bind(id)
    .first<{ n: number }>();
  const orderCountRow = await db
    .prepare('SELECT COUNT(*) AS n FROM purchase_orders WHERE supplier_id = ?')
    .bind(id)
    .first<{ n: number }>();

  const purchases = Number(purchaseCountRow?.n ?? 0);
  const purchaseOrders = Number(orderCountRow?.n ?? 0);
  if (purchases > 0 || purchaseOrders > 0) {
    return fail(
      'SUPPLIER_IN_USE',
      409,
      'This supplier is referenced by purchases or purchase orders, so it cannot be deleted. Archive it instead.',
      { purchases, purchaseOrders },
    );
  }

  try {
    await db.prepare('DELETE FROM suppliers WHERE id = ?').bind(id).run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete supplier');
  }

  return json({ deleted: id });
}

/// <reference types="@cloudflare/workers-types" />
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
 * DTO (camelCase): `{ id, name, phone, notes, active }` with empty
 * phone/notes normalized to `null` and `active` as a boolean.
 */
import { z } from 'zod';
import { parseBody, supplierCreate } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface SuppliersEnv {
  DB: D1Database;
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
}

export interface SupplierDto {
  id: number;
  name: string;
  phone: string | null;
  notes: string | null;
  active: boolean;
}

/** Partial update payload for `PATCH /api/suppliers/:id`. */
const supplierPatch = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  phone: z.string().trim().max(50).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  active: z.boolean().optional(),
});

const SUPPLIER_SELECT = 'SELECT id, name, phone, notes, active FROM suppliers';

function toDto(row: SupplierRow): SupplierDto {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone?.trim() ? row.phone : null,
    notes: row.notes?.trim() ? row.notes : null,
    active: row.active === 1,
  };
}

/** Trim free text; empty/missing becomes `null` (DTO + DB form). */
function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/**
 * Resolve the `:id` route segment. Prefers the Pages `params.id`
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

async function fetchSupplier(db: D1Database, id: number): Promise<SupplierRow | null> {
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
  const parsed = await parseBody(supplierCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  let id: number;
  try {
    const result = await db
      .prepare('INSERT INTO suppliers (name, phone, notes, active) VALUES (?, ?, ?, ?)')
      .bind(
        data.name.trim(),
        normalizeText(data.phone),
        normalizeText(data.notes),
        data.active === false ? 0 : 1,
      )
      .run();
    id = Number(result.meta.last_row_id);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create supplier', { message });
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

  const parsed = await parseBody(supplierPatch, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const name = data.name === undefined ? existing.name : data.name.trim();
  if (!name) {
    return fail('VALIDATION_ERROR', 422, 'Supplier name is required');
  }
  const phone = data.phone === undefined ? normalizeText(existing.phone) : normalizeText(data.phone);
  const notes = data.notes === undefined ? normalizeText(existing.notes) : normalizeText(data.notes);
  const active = data.active === undefined ? existing.active : data.active ? 1 : 0;

  let row: SupplierRow | null;
  try {
    await db
      .prepare(
        `UPDATE suppliers
            SET name = ?, phone = ?, notes = ?, active = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(name, phone, notes, active, id)
      .run();
    row = await fetchSupplier(db, id);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update supplier', { message });
  }

  if (!row) {
    return fail('NOT_FOUND', 404, 'Supplier not found');
  }
  return json(toDto(row));
}

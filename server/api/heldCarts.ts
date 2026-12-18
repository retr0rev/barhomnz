/**
 * Held carts API (v2) — parked POS carts.
 *
 * - `GET /api/held-carts` → `HeldCartDto[]` newest first.
 * - `POST /api/held-carts` → 201 `HeldCartDto`; snapshots the customer's
 *   name when `customerId` is given (`422 CUSTOMER_NOT_FOUND` otherwise).
 * - `DELETE /api/held-carts/:id` → `{ deleted: id }` (idempotent: missing
 *   rows still return 200).
 */
import type { HeldCartDto } from '../../shared/types';
import { parseBody } from '../../shared/validation';
import { heldCartCreate } from '../../shared/v2-catalog';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface HeldCartsEnv {
  DB: DatabaseHandle;
}

export interface HeldCartsContext {
  request: Request;
  env: HeldCartsEnv;
  params?: Record<string, string>;
  data: { actor?: Actor } & Record<string, unknown>;
}

interface HeldCartRow {
  id: number;
  label: string;
  customer_id: number | null;
  customer_name: string | null;
  payload: string;
  total_minor: number;
  currency: string;
  item_count: number;
  created_at: string;
}

const HELD_CART_SELECT = `
  SELECT id, label, customer_id, customer_name, payload, total_minor,
         currency, item_count, created_at
    FROM held_carts`;

function toDto(row: HeldCartRow): HeldCartDto {
  return {
    id: row.id,
    label: row.label,
    customerId: row.customer_id,
    customerName: row.customer_name?.trim() ? row.customer_name : null,
    payload: row.payload,
    totalMinor: row.total_minor,
    currency: row.currency as HeldCartDto['currency'],
    itemCount: row.item_count,
    createdAt: row.created_at,
  };
}

/** Resolve the `:id` segment from params or the URL path. */
function resourceId(context: HeldCartsContext): number | null {
  const fromParams = context.params?.id;
  const fromRest = context.params?.rest?.split('/').filter(Boolean)[0];
  const segments = new URL(context.request.url).pathname.split('/').filter(Boolean);
  const candidate = fromParams ?? fromRest ?? segments[segments.length - 1];
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export async function onRequestGet(context: HeldCartsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  try {
    const { results } = await db
      .prepare(`${HELD_CART_SELECT} ORDER BY created_at DESC, id DESC`)
      .bind()
      .all<HeldCartRow>();
    return json(results.map(toDto));
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to load held carts');
  }
}

export async function onRequestPost(context: HeldCartsContext): Promise<Response> {
  const parsed = await parseBody(heldCartCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  const customerId = data.customerId ?? null;
  let customerName: string | null = null;
  if (customerId !== null) {
    try {
      const customer = await db
        .prepare('SELECT id, name FROM customers WHERE id = ?')
        .bind(customerId)
        .first<{ id: number; name: string }>();
      if (!customer) {
        return fail('CUSTOMER_NOT_FOUND', 422, 'Customer not found', { customerId });
      }
      customerName = customer.name;
    } catch (err) {
      console.error(err);
      return fail('INTERNAL_ERROR', 500, 'Failed to create held cart');
    }
  }

  const actorEmail = context.data?.actor?.email ?? null;
  let id: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO held_carts
           (label, customer_id, customer_name, payload, total_minor,
            currency, item_count, actor)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        data.label,
        customerId,
        customerName,
        data.payload,
        data.totalMinor,
        data.currency,
        data.itemCount,
        actorEmail,
      )
      .run();
    id = Number(result.meta.last_row_id);
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create held cart');
  }

  const row = await db
    .prepare(`${HELD_CART_SELECT} WHERE id = ?`)
    .bind(id)
    .first<HeldCartRow>();
  if (!row) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create held cart');
  }
  return json(toDto(row), 201);
}

export async function onRequestDelete(context: HeldCartsContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('NOT_FOUND', 404, 'Held cart not found');
  }

  const db = dbFromEnv(context.env);
  try {
    await db.prepare('DELETE FROM held_carts WHERE id = ?').bind(id).run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete held cart');
  }
  return json({ deleted: id });
}

/**
 * Customers API (Barhomnz 2.0, docs/v2/API.md).
 *
 * Routes (wired by server/routes.mjs):
 *
 * - `GET /api/customers?query=` → `CustomerDto[]` ordered by name NOCASE.
 *   `query` filters name/phone/email with a LIKE (wildcards escaped).
 * - `POST /api/customers` → `201 CustomerDto`.
 * - `PATCH /api/customers/:id` → partial `name`/`phone`/`email`/`address`/
 *   `notes` update; `404 CUSTOMER_NOT_FOUND` when missing.
 * - `DELETE /api/customers/:id` → `409 CUSTOMER_HAS_DEBT` when the balance
 *   is positive, else hard delete (sales/held_carts customer_id become NULL,
 *   debt payments cascade) → `{ deleted: id }`.
 * - `POST /api/customers/:id/collect-debt` → debt collection payment:
 *   validates `amountUsdCents > 0`, `NO_DEBT` when the balance is already
 *   zero, `DEBT_EXCEEDS_BALANCE` when the payment exceeds the balance;
 *   inserts `debt_payments`, decrements `credit_balance_usd_cents`, and
 *   returns the updated `CustomerDto`. A replay of the same optional
 *   `clientRequestId` returns the current customer without double posting.
 *   Deliberately does not touch the shift drawer (Raseed behavior).
 */
import type { CustomerDto } from '../../shared/types';
import { collectDebt, customerCreate, customerUpdate } from '../../shared/v2-sales';
import { parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';

export interface CustomersEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface CustomersContext {
  request: Request;
  env: CustomersEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

interface CustomerRow {
  id: number;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
  loyalty_points: number;
  credit_balance_usd_cents: number;
  total_spent_usd_cents: number;
  visits: number;
  created_at: string;
  updated_at: string;
}

const CUSTOMER_COLUMNS = `
  id, name, phone, email, address, notes, loyalty_points,
  credit_balance_usd_cents, total_spent_usd_cents, visits,
  created_at, updated_at`;

const CUSTOMER_SELECT = `SELECT ${CUSTOMER_COLUMNS} FROM customers`;

/** Trim free text; empty/missing becomes `null` (DTO + DB form). */
function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

function toDto(row: CustomerRow): CustomerDto {
  return {
    id: row.id,
    name: row.name,
    phone: normalizeText(row.phone),
    email: normalizeText(row.email),
    address: normalizeText(row.address),
    notes: normalizeText(row.notes),
    loyaltyPoints: row.loyalty_points,
    creditBalanceUsdCents: row.credit_balance_usd_cents,
    totalSpentUsdCents: row.total_spent_usd_cents,
    visits: row.visits,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

/**
 * Resolve the `:id` route segment. Prefers `context.params.id`; for the
 * `collect-debt` sub-route (`/api/customers/:id/collect-debt`) it falls
 * back to the second-to-last URL segment, otherwise to the last segment.
 */
function resourceId(context: CustomersContext, subRoute?: string): number | null {
  const segments = new URL(context.request.url).pathname.split('/').filter(Boolean);
  const fallback =
    subRoute === undefined ? segments[segments.length - 1] : segments[segments.length - 2];
  const candidate = context.params?.id ?? fallback;
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function fetchCustomer(db: DatabaseHandle, id: number): Promise<CustomerRow | null> {
  return db
    .prepare(`${CUSTOMER_SELECT} WHERE id = ?`)
    .bind(id)
    .first<CustomerRow>();
}

/** `GET /api/customers?query=` */
export async function onRequestGet(context: CustomersContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);
  const query = url.searchParams.get('query')?.trim() ?? '';

  let rows: CustomerRow[];
  if (query === '') {
    const { results } = await db
      .prepare(`${CUSTOMER_SELECT} ORDER BY name COLLATE NOCASE ASC, id ASC`)
      .all<CustomerRow>();
    rows = results;
  } else {
    const pattern = `%${escapeLike(query)}%`;
    const { results } = await db
      .prepare(
        `${CUSTOMER_SELECT}
          WHERE name LIKE ? ESCAPE '\\'
             OR phone LIKE ? ESCAPE '\\'
             OR email LIKE ? ESCAPE '\\'
          ORDER BY name COLLATE NOCASE ASC, id ASC`,
      )
      .bind(pattern, pattern, pattern)
      .all<CustomerRow>();
    rows = results;
  }

  return json(rows.map(toDto));
}

/** `POST /api/customers` */
export async function onRequestPost(context: CustomersContext): Promise<Response> {
  const parsed = await parseBody(customerCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  let id: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO customers (name, phone, email, address, notes)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(
        data.name.trim(),
        normalizeText(data.phone),
        normalizeText(data.email),
        normalizeText(data.address),
        normalizeText(data.notes),
      )
      .run();
    id = Number(result.meta.last_row_id);
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create customer');
  }

  const row = await fetchCustomer(db, id);
  if (!row) {
    return fail('INTERNAL_ERROR', 500, 'Failed to create customer');
  }
  return json(toDto(row), 201);
}

/** `PATCH /api/customers/:id` */
export async function onRequestPatch(context: CustomersContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchCustomer(db, id);
  if (!existing) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
  }

  const parsed = await parseBody(customerUpdate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const name = data.name === undefined ? existing.name : data.name.trim();
  const phone = data.phone === undefined ? existing.phone : normalizeText(data.phone);
  const email = data.email === undefined ? existing.email : normalizeText(data.email);
  const address = data.address === undefined ? existing.address : normalizeText(data.address);
  const notes = data.notes === undefined ? existing.notes : normalizeText(data.notes);

  let row: CustomerRow | null;
  try {
    await db
      .prepare(
        `UPDATE customers
            SET name = ?, phone = ?, email = ?, address = ?, notes = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(name, phone, email, address, notes, id)
      .run();
    row = await fetchCustomer(db, id);
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update customer');
  }

  if (!row) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
  }
  return json(toDto(row));
}

/** `DELETE /api/customers/:id` */
export async function onRequestDelete(context: CustomersContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchCustomer(db, id);
  if (!existing) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
  }
  if (existing.credit_balance_usd_cents > 0) {
    return fail('CUSTOMER_HAS_DEBT', 409, 'Cannot delete a customer with an outstanding balance', {
      customerId: id,
      creditBalanceUsdCents: existing.credit_balance_usd_cents,
    });
  }

  try {
    await db.prepare('DELETE FROM customers WHERE id = ?').bind(id).run();
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to delete customer');
  }
  return json({ deleted: id });
}

/** `POST /api/customers/:id/collect-debt` */
export async function onRequestCollectDebt(context: CustomersContext): Promise<Response> {
  const id = resourceId(context, 'collect-debt');
  if (id === null) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found');
  }

  const parsed = await parseBody(collectDebt, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  const existing = await fetchCustomer(db, id);
  if (!existing) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
  }

  // Replay of the same optional idempotency key returns the current
  // customer without posting another payment (even if the balance is now 0).
  const requestId = data.clientRequestId ?? null;
  if (requestId !== null) {
    const prior = await db
      .prepare('SELECT customer_id FROM debt_payments WHERE client_request_id = ?')
      .bind(requestId)
      .first<{ customer_id: number }>();
    if (prior) {
      if (prior.customer_id !== id) {
        return fail(
          'IDEMPOTENCY_CONFLICT',
          409,
          'clientRequestId was already used for a different customer',
          { customerId: prior.customer_id },
        );
      }
      const current = await fetchCustomer(db, id);
      if (!current) {
        return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
      }
      return json(toDto(current));
    }
  }

  if (existing.credit_balance_usd_cents <= 0) {
    return fail('NO_DEBT', 422, 'This customer has no outstanding balance', { customerId: id });
  }
  if (data.amountUsdCents > existing.credit_balance_usd_cents) {
    return fail('DEBT_EXCEEDS_BALANCE', 422, 'Payment exceeds the outstanding balance', {
      customerId: id,
      amountUsdCents: data.amountUsdCents,
      creditBalanceUsdCents: existing.credit_balance_usd_cents,
    });
  }

  const actorEmail = context.data?.actor?.email ?? null;
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO debt_payments
             (customer_id, amount_usd_cents, method, note, actor,
              client_request_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          data.amountUsdCents,
          data.method,
          normalizeText(data.note),
          actorEmail,
          requestId,
          now,
        ),
      db
        .prepare(
          `UPDATE customers
              SET credit_balance_usd_cents = credit_balance_usd_cents - ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(data.amountUsdCents, id),
    ]);
  } catch (err) {
    if (requestId !== null && isUniqueConstraintError(err)) {
      const current = await fetchCustomer(db, id);
      if (current) return json(toDto(current));
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to collect debt');
  }

  const updated = await fetchCustomer(db, id);
  if (!updated) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
  }
  return json(toDto(updated));
}

/**
 * Customers API (Barhomnz 2.0, docs/v2/API.md; v4.1 ledger additions).
 *
 * Routes (wired by server/routes.mjs):
 *
 * - `GET /api/customers?query=` → `CustomerDto[]` ordered by name NOCASE.
 *   `query` filters name/phone/email with a LIKE (wildcards escaped).
 *   Each DTO carries additive `ledgerBalanceUsdCents` and
 *   `hasLedgerActivity` computed from active AR journal lines matching
 *   `party_id = customer.id` or (untagged lines) the customer name.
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
 *   v4.1: when the `vouchers` table exists (migration 0020) the collection
 *   also creates an active USD receipt voucher (RV-YYYYMMDD-NNNNNN) and
 *   posts the balanced journal entry (Dr payment account / Cr AR with the
 *   customer party tag) in the same transaction. Cash/ShamCash collections
 *   attach the currently open shift when one exists; card/wallet do not.
 */
import type { CustomerDto } from '../../shared/types';
import { collectDebt, customerCreate, customerUpdate } from '../../shared/v2-sales';
import { parseBody } from '../../shared/validation';
import { createJournalEntry } from '../accounting/posting';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import {
  hasLinkedSupplierColumn,
  loadCustomerSupplierLinkMap,
  loadUnpaidPurchasesForSupplier,
  resolveCustomerSupplier,
} from './_lib/supplierOffset';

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
  credit_limit_usd_cents: number | null;
  payment_term_days: number;
  linked_supplier_id?: number | null;
  created_at: string;
  updated_at: string;
}

interface CustomerBaseDto extends CustomerDto {
  creditLimitUsdCents: number | null;
  paymentTermDays: number;
  linkedSupplierId: number | null;
  matchedSupplierId: number | null;
  matchedSupplierName: string | null;
  supplierUnpaidUsdCents: number;
}

interface CustomerDtoWithLedger extends CustomerBaseDto {
  ledgerBalanceUsdCents: number;
  hasLedgerActivity: boolean;
}

function customerSelect(hasLinkedSupplier: boolean): string {
  const linkedExpr = hasLinkedSupplier
    ? 'linked_supplier_id'
    : 'NULL AS linked_supplier_id';
  return `SELECT id, name, phone, email, address, notes, loyalty_points,
  credit_balance_usd_cents, total_spent_usd_cents, visits,
  credit_limit_usd_cents, payment_term_days, ${linkedExpr},
  created_at, updated_at FROM customers`;
}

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

function toBaseDto(
  row: CustomerRow,
  supplierLink?: {
    linkedSupplierId: number | null;
    matchedSupplierId: number | null;
    matchedSupplierName: string | null;
    supplierUnpaidUsdCents: number;
  },
): CustomerBaseDto {
  const limit = row.credit_limit_usd_cents;
  const linkedId =
    supplierLink !== undefined
      ? supplierLink.linkedSupplierId
      : row.linked_supplier_id === null || row.linked_supplier_id === undefined
        ? null
        : Number(row.linked_supplier_id);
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
    creditLimitUsdCents:
      limit === null || limit === undefined ? null : Number(limit),
    paymentTermDays: Number(row.payment_term_days ?? 0),
    linkedSupplierId: linkedId,
    matchedSupplierId: supplierLink?.matchedSupplierId ?? null,
    matchedSupplierName: supplierLink?.matchedSupplierName ?? null,
    supplierUnpaidUsdCents: supplierLink?.supplierUnpaidUsdCents ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

/* ------------------------------------------------------------------ */
/* Ledger (AR) balances                                               */
/* ------------------------------------------------------------------ */

function nameKey(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

interface LedgerAggregateRow {
  party_id: number | null;
  party_key: string;
  balance: number;
  line_count: number;
}

interface LedgerAggregate {
  byId: Map<number, { balance: number; count: number }>;
  byName: Map<string, { balance: number; count: number }>;
}

async function loadArLedgerAggregates(db: DatabaseHandle): Promise<LedgerAggregate> {
  const aggregate: LedgerAggregate = { byId: new Map(), byName: new Map() };
  try {
    const { results } = await db
      .prepare(
        `SELECT l.party_id AS party_id,
                lower(trim(COALESCE(l.party_name, ''))) AS party_key,
                COALESCE(SUM(l.debit_usd_cents - l.credit_usd_cents), 0) AS balance,
                COUNT(*) AS line_count
           FROM journal_lines l
           JOIN journal_entries e ON e.id = l.entry_id
           JOIN accounts a ON a.id = l.account_id
          WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
            AND a.system_key = 'ar'
          GROUP BY l.party_id, lower(trim(COALESCE(l.party_name, '')))`,
      )
      .bind()
      .all<LedgerAggregateRow>();
    for (const row of results) {
      const entry = {
        balance: Number(row.balance ?? 0),
        count: Number(row.line_count ?? 0),
      };
      if (row.party_id !== null && row.party_id !== undefined) {
        const id = Number(row.party_id);
        const existing = aggregate.byId.get(id);
        if (existing) {
          existing.balance += entry.balance;
          existing.count += entry.count;
        } else {
          aggregate.byId.set(id, entry);
        }
      } else {
        const key = row.party_key ?? '';
        const existing = aggregate.byName.get(key);
        if (existing) {
          existing.balance += entry.balance;
          existing.count += entry.count;
        } else {
          aggregate.byName.set(key, entry);
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such table/i.test(message)) throw error;
  }
  return aggregate;
}

function ledgerFromAggregate(
  aggregate: LedgerAggregate,
  row: { id: number; name: string },
): { ledgerBalanceUsdCents: number; hasLedgerActivity: boolean } {
  const byId = aggregate.byId.get(row.id);
  const byName = aggregate.byName.get(nameKey(row.name));
  const balance = (byId?.balance ?? 0) + (byName?.balance ?? 0);
  const count = (byId?.count ?? 0) + (byName?.count ?? 0);
  return { ledgerBalanceUsdCents: balance, hasLedgerActivity: count > 0 };
}

async function ledgerForCustomer(
  db: DatabaseHandle,
  row: { id: number; name: string },
): Promise<{ ledgerBalanceUsdCents: number; hasLedgerActivity: boolean }> {
  try {
    const result = await db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_usd_cents - l.credit_usd_cents), 0) AS balance,
                COUNT(*) AS line_count
           FROM journal_lines l
           JOIN journal_entries e ON e.id = l.entry_id
           JOIN accounts a ON a.id = l.account_id
          WHERE e.voided_by_entry_id IS NULL AND e.reverses_entry_id IS NULL
            AND a.system_key = 'ar'
            AND (l.party_id = ?
                 OR (l.party_id IS NULL
                     AND lower(trim(COALESCE(l.party_name, ''))) = lower(trim(?))))`,
      )
      .bind(row.id, row.name)
      .first<{ balance: number; line_count: number }>();
    return {
      ledgerBalanceUsdCents: Number(result?.balance ?? 0),
      hasLedgerActivity: Number(result?.line_count ?? 0) > 0,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such table/i.test(message)) throw error;
    return { ledgerBalanceUsdCents: 0, hasLedgerActivity: false };
  }
}

async function toDto(db: DatabaseHandle, row: CustomerRow): Promise<CustomerDtoWithLedger> {
  const [ledger, linkMap] = await Promise.all([
    ledgerForCustomer(db, row),
    loadCustomerSupplierLinkMap(db, [row]),
  ]);
  return { ...toBaseDto(row, linkMap.get(row.id)), ...ledger };
}

/**
 * Resolve the `:id` route segment. Prefers `context.params.id`; for sub-routes
 * (`/api/customers/:id/collect-debt`, `/api/customers/:id/supplier-purchases`)
 * it falls back to the second-to-last URL segment, otherwise to the last segment.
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
  const hasLinked = await hasLinkedSupplierColumn(db);
  return db
    .prepare(`${customerSelect(hasLinked)} WHERE id = ?`)
    .bind(id)
    .first<CustomerRow>();
}

/** `GET /api/customers?query=` */
export async function onRequestGet(context: CustomersContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const hasLinked = await hasLinkedSupplierColumn(db);
  const select = customerSelect(hasLinked);
  const url = new URL(context.request.url);
  const query = url.searchParams.get('query')?.trim() ?? '';

  let rows: CustomerRow[];
  if (query === '') {
    const { results } = await db
      .prepare(`${select} ORDER BY name COLLATE NOCASE ASC, id ASC`)
      .all<CustomerRow>();
    rows = results;
  } else {
    const pattern = `%${escapeLike(query)}%`;
    const { results } = await db
      .prepare(
        `${select}
          WHERE name LIKE ? ESCAPE '\\'
             OR phone LIKE ? ESCAPE '\\'
             OR email LIKE ? ESCAPE '\\'
          ORDER BY name COLLATE NOCASE ASC, id ASC`,
      )
      .bind(pattern, pattern, pattern)
      .all<CustomerRow>();
    rows = results;
  }

  const [aggregate, linkMap] = await Promise.all([
    loadArLedgerAggregates(db),
    loadCustomerSupplierLinkMap(db, rows),
  ]);
  return json(
    rows.map((row) => ({
      ...toBaseDto(row, linkMap.get(row.id)),
      ...ledgerFromAggregate(aggregate, row),
    })),
  );
}

/** `GET /api/customers/:id/supplier-purchases` — unpaid purchase invoices for the matched supplier. */
export async function onRequestSupplierPurchases(
  context: CustomersContext,
): Promise<Response> {
  const id = resourceId(context, 'supplier-purchases');
  if (id === null) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found');
  }

  const db = dbFromEnv(context.env);
  const customer = await fetchCustomer(db, id);
  if (!customer) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
  }

  const resolved = await resolveCustomerSupplier(db, customer);
  if (!resolved) {
    return json({
      supplierId: null,
      supplierName: null,
      linkedExplicitly: false,
      totalUnpaidUsdCents: 0,
      purchases: [],
    });
  }

  const purchases = await loadUnpaidPurchasesForSupplier(db, resolved.supplierId);
  const totalUnpaidUsdCents = purchases.reduce((sum, p) => sum + p.balanceUsdCents, 0);
  return json({
    supplierId: resolved.supplierId,
    supplierName: resolved.supplierName,
    linkedExplicitly: resolved.linkedExplicitly,
    totalUnpaidUsdCents,
    purchases,
  });
}

/** `POST /api/customers` */
export async function onRequestPost(context: CustomersContext): Promise<Response> {
  const parsed = await parseBody(customerCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  const hasLinked = await hasLinkedSupplierColumn(db);
  const linkedSupplierId = data.linkedSupplierId ?? null;
  if (linkedSupplierId !== null) {
    const supplier = await db
      .prepare('SELECT id FROM suppliers WHERE id = ?')
      .bind(linkedSupplierId)
      .first<{ id: number }>();
    if (!supplier) {
      return fail('SUPPLIER_NOT_FOUND', 422, 'Linked supplier not found', {
        supplierId: linkedSupplierId,
      });
    }
  }

  let id: number;
  try {
    const result = hasLinked
      ? await db
          .prepare(
            `INSERT INTO customers
               (name, phone, email, address, notes, credit_limit_usd_cents, payment_term_days, linked_supplier_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            data.name.trim(),
            normalizeText(data.phone),
            normalizeText(data.email),
            normalizeText(data.address),
            normalizeText(data.notes),
            data.creditLimitUsdCents ?? null,
            data.paymentTermDays ?? 0,
            linkedSupplierId,
          )
          .run()
      : await db
          .prepare(
            `INSERT INTO customers
               (name, phone, email, address, notes, credit_limit_usd_cents, payment_term_days)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            data.name.trim(),
            normalizeText(data.phone),
            normalizeText(data.email),
            normalizeText(data.address),
            normalizeText(data.notes),
            data.creditLimitUsdCents ?? null,
            data.paymentTermDays ?? 0,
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
  return json(await toDto(db, row), 201);
}

/** `PATCH /api/customers/:id` */
export async function onRequestPatch(context: CustomersContext): Promise<Response> {
  const id = resourceId(context);
  if (id === null) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found');
  }

  const db = dbFromEnv(context.env);
  const hasLinked = await hasLinkedSupplierColumn(db);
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
  const creditLimitUsdCents =
    data.creditLimitUsdCents === undefined
      ? existing.credit_limit_usd_cents
      : data.creditLimitUsdCents;
  const paymentTermDays =
    data.paymentTermDays === undefined ? existing.payment_term_days : data.paymentTermDays;
  const linkedSupplierId =
    data.linkedSupplierId === undefined
      ? (existing.linked_supplier_id ?? null)
      : data.linkedSupplierId;

  if (linkedSupplierId !== null) {
    const supplier = await db
      .prepare('SELECT id FROM suppliers WHERE id = ?')
      .bind(linkedSupplierId)
      .first<{ id: number }>();
    if (!supplier) {
      return fail('SUPPLIER_NOT_FOUND', 422, 'Linked supplier not found', {
        supplierId: linkedSupplierId,
      });
    }
  }

  let row: CustomerRow | null;
  try {
    if (hasLinked) {
      await db
        .prepare(
          `UPDATE customers
              SET name = ?, phone = ?, email = ?, address = ?, notes = ?,
                  credit_limit_usd_cents = ?, payment_term_days = ?, linked_supplier_id = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(
          name,
          phone,
          email,
          address,
          notes,
          creditLimitUsdCents,
          paymentTermDays,
          linkedSupplierId,
          id,
        )
        .run();
    } else {
      await db
        .prepare(
          `UPDATE customers
              SET name = ?, phone = ?, email = ?, address = ?, notes = ?,
                  credit_limit_usd_cents = ?, payment_term_days = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(
          name,
          phone,
          email,
          address,
          notes,
          creditLimitUsdCents,
          paymentTermDays,
          id,
        )
        .run();
    }
    row = await fetchCustomer(db, id);
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to update customer');
  }

  if (!row) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
  }
  return json(await toDto(db, row));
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

/* ------------------------------------------------------------------ */
/* Legacy debt collection with receipt voucher + journal integration  */
/* ------------------------------------------------------------------ */

const DEBT_METHOD_ACCOUNT: Record<string, string> = {
  cash: 'cash',
  shamcash: 'shamcash',
  card: 'bank',
  wallet: 'wallet',
};

async function hasVouchersTable(db: DatabaseHandle): Promise<boolean> {
  try {
    const row = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vouchers'")
      .bind()
      .first<{ name: string }>();
    return Boolean(row);
  } catch {
    return false;
  }
}

async function accountIdForSystemKey(
  db: DatabaseHandle,
  key: string,
): Promise<number | null> {
  try {
    const row = await db
      .prepare('SELECT id FROM accounts WHERE system_key = ?')
      .bind(key)
      .first<{ id: number }>();
    return row ? Number(row.id) : null;
  } catch {
    return null;
  }
}

async function nextReceiptVoucherNo(db: DatabaseHandle, date: string): Promise<string> {
  const prefix = `RV-${date.replace(/-/g, '')}-`;
  const row = await db
    .prepare(
      'SELECT voucher_no FROM vouchers WHERE voucher_no LIKE ? ORDER BY voucher_no DESC LIMIT 1',
    )
    .bind(`${prefix}%`)
    .first<{ voucher_no: string }>();
  let next = 1;
  if (row?.voucher_no && row.voucher_no.startsWith(prefix)) {
    const parsed = Number(row.voucher_no.slice(prefix.length));
    if (Number.isSafeInteger(parsed) && parsed > 0) next = parsed + 1;
  }
  return `${prefix}${String(next).padStart(6, '0')}`;
}

async function openShiftId(db: DatabaseHandle): Promise<number | null> {
  try {
    const row = await db
      .prepare("SELECT id FROM shifts WHERE status = 'open' LIMIT 1")
      .bind()
      .first<{ id: number }>();
    return row ? Number(row.id) : null;
  } catch {
    return null;
  }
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
      return json(await toDto(db, current));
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
  const note = normalizeText(data.note);

  const insertDebtPayment = () =>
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
        note,
        actorEmail,
        requestId,
        now,
      );

  const decrementBalance = () =>
    db
      .prepare(
        `UPDATE customers
            SET credit_balance_usd_cents = credit_balance_usd_cents - ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE id = ?`,
      )
      .bind(data.amountUsdCents, id);

  const hasVouchers = await hasVouchersTable(db);
  const arAccountId = hasVouchers ? await accountIdForSystemKey(db, 'ar') : null;
  const paymentAccountKey = DEBT_METHOD_ACCOUNT[data.method];
  const paymentAccountId =
    hasVouchers && paymentAccountKey
      ? await accountIdForSystemKey(db, paymentAccountKey)
      : null;
  const canUseVoucherPath =
    hasVouchers &&
    arAccountId !== null &&
    paymentAccountId !== null &&
    typeof db.exec === 'function';

  if (!canUseVoucherPath) {
    // Pre-0020 database (no vouchers table / missing accounts): keep the
    // legacy behaviour of recording the collection without a journal entry.
    try {
      await db.batch([insertDebtPayment(), decrementBalance()]);
    } catch (err) {
      if (requestId !== null && isUniqueConstraintError(err)) {
        const current = await fetchCustomer(db, id);
        if (current) return json(await toDto(db, current));
      }
      console.error(err);
      return fail('INTERNAL_ERROR', 500, 'Failed to collect debt');
    }
    const updated = await fetchCustomer(db, id);
    if (!updated) {
      return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
    }
    return json(await toDto(db, updated));
  }

  const date = businessDateInTz(new Date(), await storeTimezone(db));
  const shiftId =
    data.method === 'cash' || data.method === 'shamcash' ? await openShiftId(db) : null;

  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const voucherNo = await nextReceiptVoucherNo(db, date);
    let voucherId = 0;
    try {
      await db.exec('BEGIN IMMEDIATE');
      try {
        await insertDebtPayment().run();
        const voucherResult = await db
          .prepare(
            `INSERT INTO vouchers
               (voucher_no, kind, voucher_date, party_type, party_id, party_name,
                contra_account_id, method, currency, rate_id, rate_units_per_usd,
                amount_minor, amount_usd_cents, shift_id, reference, description,
                note, status, client_request_id, created_by, created_at)
             VALUES (?, 'receipt', ?, 'customer', ?, ?, ?, ?, 'USD', NULL, NULL,
                     ?, ?, ?, NULL, ?, ?, 'active', ?, ?, ?)`,
          )
          .bind(
            voucherNo,
            date,
            id,
            existing.name,
            arAccountId,
            data.method,
            data.amountUsdCents,
            data.amountUsdCents,
            shiftId,
            `سند قبض — تحصيل دين ${existing.name}`,
            note,
            requestId,
            actorEmail,
            now,
          )
          .run();
        voucherId = Number(voucherResult.meta.last_row_id);
        if (!Number.isSafeInteger(voucherId) || voucherId <= 0) {
          throw new Error('Failed to insert receipt voucher');
        }
        await decrementBalance().run();
        await createJournalEntry(db, {
          entryDate: date,
          description: `سند قبض ${voucherNo} — ${existing.name}`,
          note,
          sourceType: 'receipt_voucher',
          sourceId: voucherId,
          sourceRef: voucherNo,
          createdBy: actorEmail,
          lines: [
            {
              accountId: paymentAccountId,
              debitUsdCents: data.amountUsdCents,
              memo: `سند قبض ${voucherNo}`,
            },
            {
              accountId: arAccountId,
              creditUsdCents: data.amountUsdCents,
              memo: `تحصيل دين — ${existing.name}`,
              partyType: 'customer',
              partyId: id,
              partyName: existing.name,
            },
          ],
        });
        await db.exec('COMMIT');
        // A retry that succeeds must clear the earlier attempt's failure;
        // otherwise the loop exits with lastError set and reports a 500.
        lastError = null;
      } catch (innerError) {
        try {
          await db.exec('ROLLBACK');
        } catch {
          // Rollback failure must not mask the original error.
        }
        throw innerError;
      }
      break;
    } catch (err) {
      lastError = err;
      if (requestId !== null && isUniqueConstraintError(err)) {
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
          if (current) return json(await toDto(db, current));
        }
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      // Voucher-number race: recompute the next number and retry.
      if (/UNIQUE constraint failed: vouchers\.voucher_no/i.test(message) && attempt < 2) {
        continue;
      }
      console.error(err);
      return fail('INTERNAL_ERROR', 500, 'Failed to collect debt');
    }
  }
  if (lastError !== null) {
    console.error(lastError);
    return fail('INTERNAL_ERROR', 500, 'Failed to collect debt');
  }

  const updated = await fetchCustomer(db, id);
  if (!updated) {
    return fail('CUSTOMER_NOT_FOUND', 404, 'Customer not found', { customerId: id });
  }
  return json(await toDto(db, updated));
}

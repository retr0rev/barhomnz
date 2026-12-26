/**
 * Drawer expenses (1.5).
 *
 * An expense is paid from the currently open shift's drawer (cash or
 * ShamCash) in USD or SYP (new writes; legacy TL rows stay readable). The entered currency amount drives that
 * currency's reconciliation bucket in `shiftMath`; the USD value derived at
 * the pinned daily rate feeds the profit report. Product stock and product
 * cost are never touched.
 *
 * Routes:
 * - `GET /api/expenses?from=&to=&category=&currency=&method=` — newest first
 *   (includes voided rows; callers filter by `voidedAt` for totals).
 * - `POST /api/expenses` — idempotent create, requires an open shift.
 * - `DELETE /api/expenses/:id` — soft void (idempotent per request key),
 *   blocked once the owning shift is closed.
 */
import { netUsdCentsFromPaymentMinor } from '../../shared/money';
import type { CurrencyCode, ExpenseCategory, ExpenseDto, FxRate, PaymentMethod } from '../../shared/types';
import {
  CURRENCY_CODES,
  EXPENSE_CATEGORIES,
  PAYMENT_METHODS,
  expenseCreate,
  expenseVoid,
  parseBody,
} from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { periodLockGuard } from './_lib/accountingExtras';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import { postSource, reverseSource, withTransaction } from '../accounting/posting';

export interface ExpensesEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface ExpensesContext {
  request: Request;
  env: ExpensesEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

interface ExpenseRow {
  id: number;
  shift_id: number;
  business_date: string;
  category: string;
  note: string | null;
  amount_minor: number;
  currency: string;
  rate_id: number | null;
  rate_units_per_usd: string | null;
  amount_usd_cents: number;
  payment_method: string;
  actor: string | null;
  client_request_id: string;
  voided_at: string | null;
  voided_by: string | null;
  void_reason: string | null;
  void_client_request_id: string | null;
  created_at: string;
}

interface RateRow {
  id: number;
  currency: FxRate['currency'];
  effective_date: string;
  units_per_usd: string;
}

const EXPENSE_SELECT = `
  SELECT id, shift_id, business_date, category, note, amount_minor,
         currency, rate_id, rate_units_per_usd, amount_usd_cents,
         payment_method, actor, client_request_id, voided_at, voided_by,
         void_reason, void_client_request_id, created_at
    FROM expenses`;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function utcTimestamp(instant: Date): string {
  return instant.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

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

function parseDateParam(
  raw: string | null,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw.trim() === '') return { ok: true, value: null };
  const value = raw.trim();
  if (!DATE_PATTERN.test(value) || !isCalendarDate(value)) return { ok: false };
  return { ok: true, value };
}

function toDto(row: ExpenseRow): ExpenseDto {
  return {
    id: row.id,
    shiftId: row.shift_id,
    businessDate: row.business_date,
    category: row.category as ExpenseCategory,
    note: normalizeText(row.note),
    amountMinor: row.amount_minor,
    currency: row.currency as CurrencyCode,
    rateId: row.rate_id,
    rateUnitsPerUsd: row.rate_units_per_usd,
    amountUsdCents: row.amount_usd_cents,
    paymentMethod: row.payment_method as PaymentMethod,
    actor: row.actor,
    clientRequestId: row.client_request_id,
    voidedAt: row.voided_at,
    voidedBy: row.voided_by,
    voidReason: normalizeText(row.void_reason),
    createdAt: row.created_at,
  };
}

async function fetchExpenseRow(db: DatabaseHandle, id: number): Promise<ExpenseRow | null> {
  return db.prepare(`${EXPENSE_SELECT} WHERE id = ?`).bind(id).first<ExpenseRow>();
}

async function fetchByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<ExpenseRow | null> {
  return db
    .prepare(`${EXPENSE_SELECT} WHERE client_request_id = ?`)
    .bind(clientRequestId)
    .first<ExpenseRow>();
}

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
    .first<{ effective_date: string }>();
  return row?.effective_date ?? null;
}

function expenseIdFromRequest(context: ExpensesContext): number | null {
  const url = new URL(context.request.url);
  const candidate =
    context.params?.id ??
    url.pathname.replace(/\/+$/, '').split('/').filter(Boolean).pop();
  if (candidate === undefined) return null;
  const id = Number(candidate);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** `GET /api/expenses` */
export async function onRequestGet(context: ExpensesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const from = parseDateParam(url.searchParams.get('from'));
  if (!from.ok) return fail('VALIDATION_ERROR', 400, 'from must be a YYYY-MM-DD date');
  const to = parseDateParam(url.searchParams.get('to'));
  if (!to.ok) return fail('VALIDATION_ERROR', 400, 'to must be a YYYY-MM-DD date');

  const conditions: string[] = [];
  const binds: unknown[] = [];
  if (from.value !== null) {
    conditions.push('business_date >= ?');
    binds.push(from.value);
  }
  if (to.value !== null) {
    conditions.push('business_date <= ?');
    binds.push(to.value);
  }

  const category = url.searchParams.get('category');
  if (category !== null && category.trim() !== '') {
    if (!(EXPENSE_CATEGORIES as readonly string[]).includes(category)) {
      return fail('VALIDATION_ERROR', 400, 'Unknown expense category');
    }
    conditions.push('category = ?');
    binds.push(category);
  }
  const currency = url.searchParams.get('currency');
  if (currency !== null && currency.trim() !== '') {
    if (!(CURRENCY_CODES as readonly string[]).includes(currency)) {
      return fail('VALIDATION_ERROR', 400, 'Unknown currency');
    }
    conditions.push('currency = ?');
    binds.push(currency);
  }
  const method = url.searchParams.get('method');
  if (method !== null && method.trim() !== '') {
    if (!(PAYMENT_METHODS as readonly string[]).includes(method)) {
      return fail('VALIDATION_ERROR', 400, 'Unknown payment method');
    }
    conditions.push('payment_method = ?');
    binds.push(method);
  }

  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`${EXPENSE_SELECT}${where} ORDER BY business_date DESC, id DESC`)
    .bind(...binds)
    .all<ExpenseRow>();
  return json(results.map(toDto));
}

/** `POST /api/expenses` */
export async function onRequestPost(context: ExpensesContext): Promise<Response> {
  const parsed = await parseBody(expenseCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);

  // Idempotency first: retries return the original expense and change nothing.
  const replay = await fetchByClientRequestId(db, data.clientRequestId);
  if (replay) return json(toDto(replay), 200);

  // Expense business date (store today) must be in an open period.
  const tz = await storeTimezone(db);
  const now = new Date();
  const businessDate = businessDateInTz(now, tz);
  const locked = await periodLockGuard(db, businessDate);
  if (locked) return locked;

  const openShift = await db
    .prepare("SELECT id FROM shifts WHERE status = 'open' LIMIT 1")
    .bind()
    .first<{ id: number }>();
  if (!openShift) {
    return fail('NO_OPEN_SHIFT', 422, 'No shift is open');
  }

  let rate: FxRate | null = null;
  if (data.currency !== 'USD') {
    rate = await latestRate(db, data.currency, businessDate);
    if (!rate) {
      return fail('RATE_NOT_SET', 422, 'No exchange rate is set for this currency', {
        currency: data.currency,
        businessDate,
        staleEffectiveDate: await staleEffectiveDate(db, data.currency, businessDate),
      });
    }
  }

  const amountUsdCents = netUsdCentsFromPaymentMinor(
    data.amountMinor,
    rate,
    data.currency,
  );
  if (!Number.isSafeInteger(amountUsdCents) || amountUsdCents <= 0) {
    return fail('AMOUNT_TOO_SMALL', 422, 'The expense amount is too small to record', {
      amountMinor: data.amountMinor,
      currency: data.currency,
    });
  }

  const createdAt = utcTimestamp(now);
  const actor = context.data?.actor?.email ?? null;
  const note = normalizeText(data.note);

  try {
    const result = await db
      .prepare(
        `INSERT INTO expenses
           (shift_id, business_date, category, note, amount_minor, currency,
            rate_id, rate_units_per_usd, amount_usd_cents, payment_method,
            actor, client_request_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        openShift.id,
        businessDate,
        data.category,
        note,
        data.amountMinor,
        data.currency,
        rate?.id ?? null,
        rate?.unitsPerUsd ?? null,
        amountUsdCents,
        data.paymentMethod,
        actor,
        data.clientRequestId,
        createdAt,
      )
      .run();
    const row = await fetchExpenseRow(db, Number(result.meta.last_row_id));
    if (!row) return fail('INTERNAL_ERROR', 500, 'Failed to record expense');
    // Accounting hook: post the expense journal entry; never fail the expense.
    try {
      await postSource(db, 'expense', row.id);
    } catch (err) {
      console.error('accounting post failed (expense)', row.id, err);
    }
    return json(toDto(row), 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unique/i.test(message)) {
      const original = await fetchByClientRequestId(db, data.clientRequestId);
      if (original) return json(toDto(original), 200);
    }
    console.error(error);
    return fail('INTERNAL_ERROR', 500, 'Failed to record expense');
  }
}

/** `DELETE /api/expenses/:id` — soft void. */
export async function onRequestDelete(context: ExpensesContext): Promise<Response> {
  const id = expenseIdFromRequest(context);
  if (id === null) return fail('EXPENSE_NOT_FOUND', 404, 'Expense not found');

  const parsed = await parseBody(expenseVoid, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;

  const db = dbFromEnv(context.env);
  const row = await fetchExpenseRow(db, id);
  if (!row) return fail('EXPENSE_NOT_FOUND', 404, 'Expense not found', { expenseId: id });

  // Replaying the same void request returns the same result.
  if (row.void_client_request_id === data.clientRequestId) {
    return json(toDto(row), 200);
  }
  const reuse = await db
    .prepare('SELECT id FROM expenses WHERE void_client_request_id = ?')
    .bind(data.clientRequestId)
    .first<{ id: number }>();
  if (reuse) {
    return fail('IDEMPOTENCY_CONFLICT', 409, 'clientRequestId was already used', {
      expenseId: reuse.id,
    });
  }
  if (row.voided_at !== null) {
    return fail('ALREADY_VOIDED', 409, 'This expense was already voided', {
      expenseId: id,
      voidedAt: row.voided_at,
    });
  }

  // The original expense business date must be open before voiding it.
  const locked = await periodLockGuard(db, row.business_date);
  if (locked) return locked;

  const shift = await db
    .prepare('SELECT status FROM shifts WHERE id = ?')
    .bind(row.shift_id)
    .first<{ status: string }>();
  if (shift?.status !== 'open') {
    return fail(
      'EXPENSE_SHIFT_CLOSED',
      409,
      'Expenses of a closed shift cannot be voided',
      { expenseId: id, shiftId: row.shift_id },
    );
  }

  const voidedAt = utcTimestamp(new Date());
  const actor = context.data?.actor?.email ?? null;
  let result;
  try {
    result = await withTransaction(db, async () => {
      const update = await db
        .prepare(
          `UPDATE expenses
              SET voided_at = ?, voided_by = ?, void_reason = ?,
                  void_client_request_id = ?
            WHERE id = ? AND voided_at IS NULL`,
        )
        .bind(
          voidedAt,
          actor,
          normalizeText(data.reason),
          data.clientRequestId,
          id,
        )
        .run();
      // Keep the void and its GL reversal atomic. If the reversal fails the
      // UPDATE rolls back instead of returning 200 with a stale expense entry.
      if (Number(update.meta.changes) === 1) {
        await reverseSource(db, 'expense', id);
      }
      return update;
    });
  } catch (err) {
    console.error('accounting reverse failed (expense)', id, err);
    return fail('INTERNAL_ERROR', 500, 'Failed to void expense');
  }

  const updated = await fetchExpenseRow(db, id);
  if (!updated) return fail('EXPENSE_NOT_FOUND', 404, 'Expense not found', { expenseId: id });
  if (result.meta.changes !== 1) {
    if (updated.void_client_request_id === data.clientRequestId) return json(toDto(updated), 200);
    return fail('ALREADY_VOIDED', 409, 'This expense was already voided', { expenseId: id });
  }
  return json(toDto(updated), 200);
}

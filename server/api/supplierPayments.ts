/**
 * Supplier payment vouchers (1.4).
 *
 * Each voucher settles part or all of one purchase invoice. Active
 * (non-voided) payments reduce the invoice balance; deleting a voucher is
 * a soft void that keeps the audit trail.
 *
 * v4.1 (migration 0020): `supplier_payments.shift_id` links a new payment to
 * the currently open shift when one exists, so cash/ShamCash supplier
 * payments reduce the expected drawer buckets in shift reconciliation
 * (see `_lib/shiftMath.ts`). Voided payments are always excluded from the
 * drawer math. The queries tolerate databases where the additive column
 * has not been migrated yet (shiftId is null).
 */
import { parseBody, supplierPaymentCreate } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { periodLockGuard } from './_lib/accountingExtras';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';
import { hasOffsetSaleColumn } from './_lib/supplierOffset';
import { postSource, reverseSource, withTransaction } from '../accounting/posting';

export interface SupplierPaymentsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface SupplierPaymentsContext {
  request: Request;
  env: SupplierPaymentsEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

interface PaymentRow {
  id: number;
  supplier_id: number;
  supplier_name: string;
  purchase_id: number;
  amount_usd_cents: number;
  method: string;
  reference: string | null;
  note: string | null;
  paid_at: string;
  actor: string | null;
  client_request_id: string;
  voided_at: string | null;
  created_at: string;
  shift_id: number | null;
  offset_sale_id?: number | null;
  offset_receipt_no?: string | null;
}

export interface SupplierPaymentDto {
  id: number;
  supplierId: number;
  supplierName: string;
  purchaseId: number;
  amountUsdCents: number;
  method: 'cash' | 'shamcash';
  reference: string | null;
  note: string | null;
  paidAt: string;
  actor: string | null;
  clientRequestId: string;
  voidedAt: string | null;
  createdAt: string;
  shiftId: number | null;
  offsetSaleId: number | null;
  offsetReceiptNo: string | null;
}

const supplierShiftColumnCache = new WeakMap<object, boolean>();

/** True when migration 0020 added `supplier_payments.shift_id`. */
async function hasShiftColumn(db: DatabaseHandle): Promise<boolean> {
  const key = db as object;
  const cached = supplierShiftColumnCache.get(key);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    const { results } = await db
      .prepare('PRAGMA table_info(supplier_payments)')
      .bind()
      .all<{ name: string }>();
    exists = results.some((row) => row.name === 'shift_id');
  } catch {
    exists = false;
  }
  supplierShiftColumnCache.set(key, exists);
  return exists;
}

function paymentSelect(hasShift: boolean, hasOffsetSale: boolean): string {
  const shiftExpr = hasShift ? 'sp.shift_id' : 'NULL AS shift_id';
  const offsetExpr = hasOffsetSale
    ? 'sp.offset_sale_id, os.receipt_no AS offset_receipt_no'
    : 'NULL AS offset_sale_id, NULL AS offset_receipt_no';
  const offsetJoin = hasOffsetSale ? 'LEFT JOIN sales os ON os.id = sp.offset_sale_id' : '';
  return `
  SELECT sp.id, sp.supplier_id, s.name AS supplier_name, sp.purchase_id,
         sp.amount_usd_cents, sp.method, sp.reference, sp.note, sp.paid_at,
         sp.actor, sp.client_request_id, sp.voided_at, sp.created_at,
         ${shiftExpr}, ${offsetExpr}
    FROM supplier_payments sp
    JOIN suppliers s ON s.id = sp.supplier_id
    ${offsetJoin}`;
}

function toDto(row: PaymentRow): SupplierPaymentDto {
  return {
    id: row.id,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    purchaseId: row.purchase_id,
    amountUsdCents: row.amount_usd_cents,
    method: row.method === 'shamcash' ? 'shamcash' : 'cash',
    reference: row.reference?.trim() ? row.reference : null,
    note: row.note?.trim() ? row.note : null,
    paidAt: row.paid_at,
    actor: row.actor,
    clientRequestId: row.client_request_id,
    voidedAt: row.voided_at,
    createdAt: row.created_at,
    shiftId: row.shift_id ?? null,
    offsetSaleId:
      row.offset_sale_id !== null && row.offset_sale_id !== undefined
        ? Number(row.offset_sale_id)
        : null,
    offsetReceiptNo: row.offset_receipt_no?.trim() ? row.offset_receipt_no.trim() : null,
  };
}

function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

async function fetchById(db: DatabaseHandle, id: number): Promise<SupplierPaymentDto | null> {
  const [hasShift, hasOffset] = await Promise.all([
    hasShiftColumn(db),
    hasOffsetSaleColumn(db),
  ]);
  const row = await db
    .prepare(`${paymentSelect(hasShift, hasOffset)} WHERE sp.id = ?`)
    .bind(id)
    .first<PaymentRow>();
  return row ? toDto(row) : null;
}

/** `GET /api/supplier-payments?purchaseId=&supplierId=` */
export async function onRequestGet(context: SupplierPaymentsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const [hasShift, hasOffset] = await Promise.all([
    hasShiftColumn(db),
    hasOffsetSaleColumn(db),
  ]);
  const url = new URL(context.request.url);
  const conditions: string[] = ['sp.voided_at IS NULL'];
  const binds: unknown[] = [];

  for (const [key, column] of [
    ['purchaseId', 'sp.purchase_id'],
    ['supplierId', 'sp.supplier_id'],
  ] as const) {
    const raw = url.searchParams.get(key);
    if (raw === null || raw.trim() === '') continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) {
      return fail('VALIDATION_ERROR', 400, `${key} must be a positive integer`);
    }
    conditions.push(`${column} = ?`);
    binds.push(value);
  }

  const { results } = await db
    .prepare(
      `${paymentSelect(hasShift, hasOffset)} WHERE ${conditions.join(' AND ')} ORDER BY sp.paid_at DESC, sp.id DESC`,
    )
    .bind(...binds)
    .all<PaymentRow>();
  return json(results.map(toDto));
}

/** `POST /api/supplier-payments` — record a (possibly partial) payment. */
export async function onRequestPost(context: SupplierPaymentsContext): Promise<Response> {
  const parsed = await parseBody(supplierPaymentCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;
  const db = dbFromEnv(context.env);
  const [hasShift, hasOffset] = await Promise.all([
    hasShiftColumn(db),
    hasOffsetSaleColumn(db),
  ]);
  const select = paymentSelect(hasShift, hasOffset);

  const replay = await db
    .prepare(`${select} WHERE sp.client_request_id = ?`)
    .bind(data.clientRequestId)
    .first<PaymentRow>();
  if (replay) {
    if (replay.purchase_id !== data.purchaseId) {
      return fail('IDEMPOTENCY_CONFLICT', 409, 'clientRequestId was already used', {
        purchaseId: replay.purchase_id,
      });
    }
    return json(toDto(replay), 200);
  }

  // Payment date (UTC posting date and store-local business date) must be open.
  const paymentNow = new Date();
  const paidAt = paymentNow.toISOString();
  const timeZone = await storeTimezone(db);
  for (const date of new Set([paidAt.slice(0, 10), businessDateInTz(paymentNow, timeZone)])) {
    const locked = await periodLockGuard(db, date);
    if (locked) return locked;
  }

  const purchase = await db
    .prepare(
      'SELECT id, supplier_id, total_cost_usd_cents, tax_usd_cents FROM purchases WHERE id = ?',
    )
    .bind(data.purchaseId)
    .first<{
      id: number;
      supplier_id: number;
      total_cost_usd_cents: number;
      tax_usd_cents: number;
    }>();
  if (!purchase) {
    return fail('PURCHASE_NOT_FOUND', 404, 'Purchase not found', { purchaseId: data.purchaseId });
  }

  const paidRow = await db
    .prepare(
      `SELECT COALESCE(SUM(amount_usd_cents), 0) AS paid
         FROM supplier_payments
        WHERE purchase_id = ? AND voided_at IS NULL`,
    )
    .bind(purchase.id)
    .first<{ paid: number }>();
  const paid = paidRow?.paid ?? 0;
  const returnsRow = await db
    .prepare(
      `SELECT COALESCE(SUM(total_usd_cents), 0) AS returned
         FROM purchase_returns
        WHERE purchase_id = ?`,
    )
    .bind(purchase.id)
    .first<{ returned: number }>();
  const returned = returnsRow?.returned ?? 0;
  // Supplier payable = item subtotal + input VAT (v5.0); returns stay pre-tax.
  const payableUsdCents = purchase.total_cost_usd_cents + (purchase.tax_usd_cents ?? 0);
  const remaining = Math.max(payableUsdCents - returned - paid, 0);
  if (data.amountUsdCents > remaining) {
    return fail('PAYMENT_EXCEEDS_BALANCE', 422, 'Payment exceeds the remaining balance', {
      remainingUsdCents: remaining,
      requestedUsdCents: data.amountUsdCents,
    });
  }

  const actorEmail = context.data?.actor?.email ?? null;

  // Attach the currently open shift for cash/ShamCash payments (v4.1) so the
  // expected drawer subtracts them. No open shift ? NULL (payment still valid).
  let shiftId: number | null = null;
  if (hasShift && (data.method === 'cash' || data.method === 'shamcash')) {
    const openShift = await db
      .prepare("SELECT id FROM shifts WHERE status = 'open' LIMIT 1")
      .bind()
      .first<{ id: number }>();
    shiftId = openShift ? Number(openShift.id) : null;
  }

  try {
    if (hasShift) {
      await db
        .prepare(
          `INSERT INTO supplier_payments
             (supplier_id, purchase_id, amount_usd_cents, method, reference, note,
              paid_at, actor, client_request_id, shift_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          purchase.supplier_id,
          purchase.id,
          data.amountUsdCents,
          data.method,
          normalizeText(data.reference),
          normalizeText(data.note),
          paidAt,
          actorEmail,
          data.clientRequestId,
          shiftId,
        )
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO supplier_payments
             (supplier_id, purchase_id, amount_usd_cents, method, reference, note,
              paid_at, actor, client_request_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          purchase.supplier_id,
          purchase.id,
          data.amountUsdCents,
          data.method,
          normalizeText(data.reference),
          normalizeText(data.note),
          paidAt,
          actorEmail,
          data.clientRequestId,
        )
        .run();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unique/i.test(message)) {
      const original = await db
        .prepare(`${select} WHERE sp.client_request_id = ?`)
        .bind(data.clientRequestId)
        .first<PaymentRow>();
      if (original) return json(toDto(original), 200);
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to record payment');
  }

  const created = await db
    .prepare(`${select} WHERE sp.client_request_id = ?`)
    .bind(data.clientRequestId)
    .first<PaymentRow>();
  if (!created) return fail('INTERNAL_ERROR', 500, 'Failed to record payment');
  // Accounting hook: post the supplier payment journal entry.
  try {
    await postSource(db, 'supplier_payment', created.id);
  } catch (err) {
    console.error('accounting post failed (supplier_payment)', created.id, err);
  }
  return json(toDto(created), 201);
}

/** `DELETE /api/supplier-payments/:id` — soft void (idempotent). */
export async function onRequestDelete(context: SupplierPaymentsContext): Promise<Response> {
  const segments = new URL(context.request.url).pathname.split('/').filter(Boolean);
  const candidate = context.params?.id ?? segments[segments.length - 1];
  const id = Number(candidate);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return fail('PAYMENT_NOT_FOUND', 404, 'Payment not found');
  }

  const db = dbFromEnv(context.env);
  const existing = await fetchById(db, id);
  if (!existing) return fail('PAYMENT_NOT_FOUND', 404, 'Payment not found', { paymentId: id });
  if (existing.voidedAt !== null) return json({ id, voided: true }, 200);

  // The original payment date must be open before voiding/reversing it.
  const paidInstant = new Date(existing.paidAt);
  const paidLocalDate = Number.isNaN(paidInstant.getTime())
    ? null
    : businessDateInTz(paidInstant, await storeTimezone(db));
  for (const date of new Set([existing.paidAt.slice(0, 10), paidLocalDate])) {
    const locked = await periodLockGuard(db, date);
    if (locked) return locked;
  }

  const actorEmail = context.data?.actor?.email ?? null;
  try {
    await withTransaction(db, async () => {
      const update = await db
        .prepare(
          `UPDATE supplier_payments
              SET voided_at = ?, voided_by = ?
            WHERE id = ? AND voided_at IS NULL`,
        )
        .bind(new Date().toISOString(), actorEmail, id)
        .run();
      // The payment status, any contra customer balance restoration, and its
      // GL reversal must commit together.
      if (Number(update.meta.changes) === 1) {
        if (existing.offsetSaleId !== null) {
          const saleRow = await db
            .prepare('SELECT customer_id FROM sales WHERE id = ?')
            .bind(existing.offsetSaleId)
            .first<{ customer_id: number | null }>();
          if (saleRow?.customer_id !== null && saleRow?.customer_id !== undefined) {
            await db
              .prepare(
                `UPDATE customers
                    SET credit_balance_usd_cents = credit_balance_usd_cents + ?,
                        updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
                  WHERE id = ?`,
              )
              .bind(existing.amountUsdCents, saleRow.customer_id)
              .run();
          }
        }
        await reverseSource(db, 'supplier_payment', id);
      }
    });
  } catch (err) {
    console.error('accounting reverse failed (supplier_payment)', id, err);
    return fail('INTERNAL_ERROR', 500, 'Failed to void supplier payment');
  }
  return json({ id, voided: true }, 200);
}

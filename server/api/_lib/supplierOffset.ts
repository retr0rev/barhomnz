/**
 * Customer <-> Supplier contra-offset helpers.
 *
 * When a customer is also a supplier (either via an explicit
 * `customers.linked_supplier_id` link or an automatic exact normalized-name
 * match against an active supplier), a credit sale can be automatically or
 * selectively deducted from one or more of that supplier's unpaid purchase
 * invoices.
 *
 * All queries gracefully tolerate pre-0023 databases (e.g. legacy migration
 * tests) by inspecting `PRAGMA table_info(...)` once per database handle.
 */
import type { SaleSupplierOffsetDto } from '../../../shared/types';

export interface ResolvedCustomerSupplier {
  supplierId: number;
  supplierName: string;
  linkedExplicitly: boolean;
}

export interface UnpaidSupplierPurchase {
  id: number;
  supplierId: number;
  supplierName: string;
  invoiceRef: string | null;
  receivedAt: string;
  totalDueUsdCents: number;
  paidUsdCents: number;
  returnsTotalUsdCents: number;
  balanceUsdCents: number;
}

export interface PlannedSupplierOffset {
  supplierId: number;
  supplierName: string;
  purchaseId: number;
  invoiceRef: string | null;
  amountUsdCents: number;
}

export type PlanSupplierOffsetResult =
  | {
      ok: true;
      allocations: PlannedSupplierOffset[];
      totalOffsetUsdCents: number;
    }
  | {
      ok: false;
      code: 'PURCHASE_NOT_FOUND' | 'PURCHASE_ALREADY_PAID' | 'SUPPLIER_MISMATCH';
      message: string;
      details?: Record<string, unknown>;
    };

export interface CustomerSupplierLinkInfo {
  linkedSupplierId: number | null;
  matchedSupplierId: number | null;
  matchedSupplierName: string | null;
  supplierUnpaidUsdCents: number;
}

const linkedSupplierColCache = new WeakMap<object, boolean>();
const offsetSaleColCache = new WeakMap<object, boolean>();

function normalizeKey(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/** True when migration 0023 added `customers.linked_supplier_id`. */
export async function hasLinkedSupplierColumn(db: DatabaseHandle): Promise<boolean> {
  const key = db as object;
  const cached = linkedSupplierColCache.get(key);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    const { results } = await db
      .prepare('PRAGMA table_info(customers)')
      .bind()
      .all<{ name: string }>();
    exists = results.some((row) => row.name === 'linked_supplier_id');
  } catch {
    exists = false;
  }
  linkedSupplierColCache.set(key, exists);
  return exists;
}

/** True when migration 0023 added `supplier_payments.offset_sale_id`. */
export async function hasOffsetSaleColumn(db: DatabaseHandle): Promise<boolean> {
  const key = db as object;
  const cached = offsetSaleColCache.get(key);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    const { results } = await db
      .prepare('PRAGMA table_info(supplier_payments)')
      .bind()
      .all<{ name: string }>();
    exists = results.some((row) => row.name === 'offset_sale_id');
  } catch {
    exists = false;
  }
  offsetSaleColCache.set(key, exists);
  return exists;
}

/**
 * Resolve the supplier record corresponding to a customer:
 * 1. Explicit `linked_supplier_id` if present and the supplier exists.
 * 2. Active supplier with the exact same normalized name.
 */
export async function resolveCustomerSupplier(
  db: DatabaseHandle,
  customer: { name: string; linked_supplier_id?: number | null },
  explicitSupplierId?: number | null,
): Promise<ResolvedCustomerSupplier | null> {
  const targetId = explicitSupplierId ?? customer.linked_supplier_id ?? null;
  if (targetId !== null && targetId !== undefined) {
    const row = await db
      .prepare('SELECT id, name FROM suppliers WHERE id = ?')
      .bind(targetId)
      .first<{ id: number; name: string }>();
    if (row) {
      return {
        supplierId: Number(row.id),
        supplierName: row.name,
        linkedExplicitly: true,
      };
    }
    if (explicitSupplierId !== undefined && explicitSupplierId !== null) {
      return null;
    }
  }

  const trimmed = customer.name.trim();
  if (!trimmed) return null;
  const matched = await db
    .prepare(
      `SELECT id, name
         FROM suppliers
        WHERE active = 1 AND lower(trim(name)) = lower(trim(?))
        ORDER BY id ASC
        LIMIT 1`,
    )
    .bind(trimmed)
    .first<{ id: number; name: string }>();
  if (!matched) return null;
  return {
    supplierId: Number(matched.id),
    supplierName: matched.name,
    linkedExplicitly: false,
  };
}

/**
 * Load all unpaid purchase invoices for a supplier, ordered oldest-first
 * (`received_at ASC, id ASC`) so automatic FIFO allocation settles the oldest
 * debt first.
 */
export async function loadUnpaidPurchasesForSupplier(
  db: DatabaseHandle,
  supplierId: number,
): Promise<UnpaidSupplierPurchase[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT p.id, p.supplier_id, s.name AS supplier_name, p.invoice_ref,
                p.received_at, p.total_cost_usd_cents,
                COALESCE(p.tax_usd_cents, 0) AS tax_usd_cents,
                COALESCE((
                  SELECT SUM(sp.amount_usd_cents) FROM supplier_payments sp
                   WHERE sp.purchase_id = p.id AND sp.voided_at IS NULL
                ), 0) AS paid_usd_cents,
                COALESCE((
                  SELECT SUM(pr.total_usd_cents) FROM purchase_returns pr
                   WHERE pr.purchase_id = p.id
                ), 0) AS returns_total_usd_cents
           FROM purchases p
           JOIN suppliers s ON s.id = p.supplier_id
          WHERE p.supplier_id = ?
          ORDER BY p.received_at ASC, p.id ASC`,
      )
      .bind(supplierId)
      .all<{
        id: number;
        supplier_id: number;
        supplier_name: string;
        invoice_ref: string | null;
        received_at: string;
        total_cost_usd_cents: number;
        tax_usd_cents: number;
        paid_usd_cents: number;
        returns_total_usd_cents: number;
      }>();

    const unpaid: UnpaidSupplierPurchase[] = [];
    for (const row of results) {
      const totalDueUsdCents =
        (Number(row.total_cost_usd_cents) || 0) + (Number(row.tax_usd_cents) || 0);
      const paidUsdCents = Number(row.paid_usd_cents) || 0;
      const returnsTotalUsdCents = Number(row.returns_total_usd_cents) || 0;
      const balanceUsdCents = Math.max(
        totalDueUsdCents - returnsTotalUsdCents - paidUsdCents,
        0,
      );
      if (balanceUsdCents > 0) {
        unpaid.push({
          id: Number(row.id),
          supplierId: Number(row.supplier_id),
          supplierName: row.supplier_name,
          invoiceRef: row.invoice_ref?.trim() ? row.invoice_ref.trim() : null,
          receivedAt: row.received_at,
          totalDueUsdCents,
          paidUsdCents,
          returnsTotalUsdCents,
          balanceUsdCents,
        });
      }
    }
    return unpaid;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table|no such column/i.test(message)) return [];
    throw error;
  }
}

/**
 * Plan how to allocate up to `maxOffsetUsdCents` against a supplier's unpaid
 * purchase invoices:
 * - When `purchaseId` is provided: validates that the invoice exists, belongs
 *   to `supplierId`, and still has a positive balance, then allocates up to
 *   that invoice's remaining balance.
 * - When `purchaseId` is omitted/null: allocates oldest-first across all unpaid
 *   purchase invoices for `supplierId`.
 */
export async function planSupplierOffsets(
  db: DatabaseHandle,
  params: {
    supplierId: number;
    maxOffsetUsdCents: number;
    purchaseId?: number | null;
  },
): Promise<PlanSupplierOffsetResult> {
  const { supplierId, maxOffsetUsdCents, purchaseId } = params;
  if (maxOffsetUsdCents <= 0) {
    return { ok: true, allocations: [], totalOffsetUsdCents: 0 };
  }

  const unpaid = await loadUnpaidPurchasesForSupplier(db, supplierId);

  if (purchaseId !== undefined && purchaseId !== null) {
    const target = unpaid.find((p) => p.id === purchaseId);
    if (!target) {
      // Distinguish between missing invoice, wrong supplier, and already paid.
      const row = await db
        .prepare('SELECT id, supplier_id FROM purchases WHERE id = ?')
        .bind(purchaseId)
        .first<{ id: number; supplier_id: number }>();
      if (!row) {
        return {
          ok: false,
          code: 'PURCHASE_NOT_FOUND',
          message: 'Purchase invoice not found',
          details: { purchaseId },
        };
      }
      if (Number(row.supplier_id) !== supplierId) {
        return {
          ok: false,
          code: 'SUPPLIER_MISMATCH',
          message: 'Purchase invoice does not belong to this supplier',
          details: { purchaseId, supplierId },
        };
      }
      return {
        ok: false,
        code: 'PURCHASE_ALREADY_PAID',
        message: 'Purchase invoice is already fully paid',
        details: { purchaseId },
      };
    }

    const applied = Math.min(maxOffsetUsdCents, target.balanceUsdCents);
    return {
      ok: true,
      allocations: [
        {
          supplierId: target.supplierId,
          supplierName: target.supplierName,
          purchaseId: target.id,
          invoiceRef: target.invoiceRef,
          amountUsdCents: applied,
        },
      ],
      totalOffsetUsdCents: applied,
    };
  }

  let remaining = maxOffsetUsdCents;
  const allocations: PlannedSupplierOffset[] = [];
  let totalOffsetUsdCents = 0;

  for (const purchase of unpaid) {
    if (remaining <= 0) break;
    const applied = Math.min(remaining, purchase.balanceUsdCents);
    if (applied <= 0) continue;
    allocations.push({
      supplierId: purchase.supplierId,
      supplierName: purchase.supplierName,
      purchaseId: purchase.id,
      invoiceRef: purchase.invoiceRef,
      amountUsdCents: applied,
    });
    totalOffsetUsdCents += applied;
    remaining -= applied;
  }

  return { ok: true, allocations, totalOffsetUsdCents };
}

/**
 * Batch-load supplier links, name-matches, and total unpaid purchase balances
 * for a list of customers (`GET /api/customers` and single-customer DTOs).
 */
export async function loadCustomerSupplierLinkMap(
  db: DatabaseHandle,
  customers: ReadonlyArray<{ id: number; name: string; linked_supplier_id?: number | null }>,
): Promise<Map<number, CustomerSupplierLinkInfo>> {
  const result = new Map<number, CustomerSupplierLinkInfo>();
  if (customers.length === 0) return result;

  const suppliersById = new Map<number, { id: number; name: string; active: number }>();
  const activeSuppliersByName = new Map<string, { id: number; name: string }>();

  try {
    const { results: supplierRows } = await db
      .prepare('SELECT id, name, active FROM suppliers ORDER BY id ASC')
      .bind()
      .all<{ id: number; name: string; active: number }>();
    for (const row of supplierRows) {
      const id = Number(row.id);
      suppliersById.set(id, { id, name: row.name, active: Number(row.active) });
      if (Number(row.active) === 1) {
        const key = normalizeKey(row.name);
        if (key && !activeSuppliersByName.has(key)) {
          activeSuppliersByName.set(key, { id, name: row.name });
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such table/i.test(message)) throw error;
    return result;
  }

  const matchedSupplierIds = new Set<number>();
  const provisional = new Map<
    number,
    { linkedSupplierId: number | null; supplier: { id: number; name: string } | null }
  >();

  for (const customer of customers) {
    const explicitId =
      customer.linked_supplier_id !== null && customer.linked_supplier_id !== undefined
        ? Number(customer.linked_supplier_id)
        : null;
    let matched: { id: number; name: string } | null = null;
    if (explicitId !== null) {
      const found = suppliersById.get(explicitId);
      if (found) matched = { id: found.id, name: found.name };
    }
    if (!matched) {
      const byName = activeSuppliersByName.get(normalizeKey(customer.name));
      if (byName) matched = byName;
    }
    if (matched) matchedSupplierIds.add(matched.id);
    provisional.set(customer.id, { linkedSupplierId: explicitId, supplier: matched });
  }

  // Sum unpaid balances per matched supplier in one query.
  const unpaidBySupplier = new Map<number, number>();
  if (matchedSupplierIds.size > 0) {
    const ids = [...matchedSupplierIds];
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const placeholders = chunk.map(() => '?').join(', ');
      try {
        const { results: purchaseRows } = await db
          .prepare(
            `SELECT p.supplier_id,
                    p.total_cost_usd_cents,
                    COALESCE(p.tax_usd_cents, 0) AS tax_usd_cents,
                    COALESCE((
                      SELECT SUM(sp.amount_usd_cents) FROM supplier_payments sp
                       WHERE sp.purchase_id = p.id AND sp.voided_at IS NULL
                    ), 0) AS paid_usd_cents,
                    COALESCE((
                      SELECT SUM(pr.total_usd_cents) FROM purchase_returns pr
                       WHERE pr.purchase_id = p.id
                    ), 0) AS returns_total_usd_cents
               FROM purchases p
              WHERE p.supplier_id IN (${placeholders})`,
          )
          .bind(...chunk)
          .all<{
            supplier_id: number;
            total_cost_usd_cents: number;
            tax_usd_cents: number;
            paid_usd_cents: number;
            returns_total_usd_cents: number;
          }>();
        for (const row of purchaseRows) {
          const totalDue =
            (Number(row.total_cost_usd_cents) || 0) + (Number(row.tax_usd_cents) || 0);
          const paid = Number(row.paid_usd_cents) || 0;
          const returns = Number(row.returns_total_usd_cents) || 0;
          const balance = Math.max(totalDue - returns - paid, 0);
          if (balance > 0) {
            const sid = Number(row.supplier_id);
            unpaidBySupplier.set(sid, (unpaidBySupplier.get(sid) ?? 0) + balance);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/no such table|no such column/i.test(message)) throw error;
      }
    }
  }

  for (const customer of customers) {
    const info = provisional.get(customer.id);
    const matched = info?.supplier ?? null;
    result.set(customer.id, {
      linkedSupplierId: info?.linkedSupplierId ?? null,
      matchedSupplierId: matched?.id ?? null,
      matchedSupplierName: matched?.name ?? null,
      supplierUnpaidUsdCents: matched ? (unpaidBySupplier.get(matched.id) ?? 0) : 0,
    });
  }

  return result;
}

/** Load recorded contra-offset payments attached to one sale. */
export async function loadOffsetsForSale(
  db: DatabaseHandle,
  saleId: number,
): Promise<SaleSupplierOffsetDto[]> {
  if (!(await hasOffsetSaleColumn(db))) return [];
  try {
    const { results } = await db
      .prepare(
        `SELECT sp.id AS supplier_payment_id,
                sp.supplier_id,
                s.name AS supplier_name,
                sp.purchase_id,
                p.invoice_ref,
                sp.amount_usd_cents
           FROM supplier_payments sp
           JOIN suppliers s ON s.id = sp.supplier_id
           JOIN purchases p ON p.id = sp.purchase_id
          WHERE sp.offset_sale_id = ? AND sp.voided_at IS NULL
          ORDER BY sp.id ASC`,
      )
      .bind(saleId)
      .all<{
        supplier_payment_id: number;
        supplier_id: number;
        supplier_name: string;
        purchase_id: number;
        invoice_ref: string | null;
        amount_usd_cents: number;
      }>();
    return results.map((row) => ({
      supplierPaymentId: Number(row.supplier_payment_id),
      supplierId: Number(row.supplier_id),
      supplierName: row.supplier_name,
      purchaseId: Number(row.purchase_id),
      invoiceRef: row.invoice_ref?.trim() ? row.invoice_ref.trim() : null,
      amountUsdCents: Number(row.amount_usd_cents) || 0,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table|no such column/i.test(message)) return [];
    throw error;
  }
}

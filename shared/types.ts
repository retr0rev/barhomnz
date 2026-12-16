/**
 * Shared domain types and DTOs for Barhomnz (Task 2).
 *
 * This module is imported by both the SPA and the Pages Functions so the
 * shapes crossing the wire can never drift. It holds types only, plus the
 * one authoritative `MINOR_DIGITS` constant — no runtime logic lives here
 * beyond that constant (money math is in `./money`).
 *
 * Money conventions (spec §7):
 * - USD amounts are integer cents (`*UsdCents` fields).
 * - Non-USD amounts are integer minor units of the payment currency
 *   (`*Minor` fields); SYP minor units are whole pounds (0 digits).
 * - FX rates are canonical decimal TEXT (`unitsPerUsd`), never floats.
 */

/** ISO-style currency codes supported by the shop. USD is the base. */
export type CurrencyCode = 'USD' | 'TL' | 'SYP';

/** Minor-unit fractional digits per currency (spec §7, global constraints). */
export const MINOR_DIGITS: Record<CurrencyCode, number> = {
  USD: 2,
  TL: 2,
  SYP: 0,
};

/** Payment methods accepted at checkout (C6: no split tenders in v1). */
export type PaymentMethod = 'cash' | 'shamcash';

/** Customer return reasons stored on a sales return (1.4). */
export const RETURN_REASONS = ['defective', 'wrong_item', 'changed_mind', 'other'] as const;
export type ReturnReason = (typeof RETURN_REASONS)[number];

/** Supplier payment status of a purchase invoice, derived from payments. */
export type PurchasePaymentStatus = 'unpaid' | 'partial' | 'paid';

/** Operating-expense buckets recorded from the drawer (1.5). */
export type ExpenseCategory =
  | 'rent'
  | 'salaries'
  | 'utilities'
  | 'transport'
  | 'maintenance'
  | 'supplies'
  | 'marketing'
  | 'other';

/** Sale lifecycle. A refund flips `completed` → `refunded` (amounts stay). */
export type SaleStatus = 'completed' | 'refunded';

/** Shift lifecycle (spec §6 `shifts.status`). */
export type ShiftStatus = 'open' | 'closed';

/** Product stock unit (C13). */
export type ProductUnit = 'piece' | 'dozen' | 'set' | 'pack' | 'kg' | 'carton';

/** Base unit inventory is tracked in: piece for count goods, kg for weight. */
export type BaseUnit = 'piece' | 'kg';

/** Secondary units whose factor is stored relative to the base unit. */
export type SecondaryUnit = 'dozen' | 'set' | 'pack' | 'carton';

/** Stock-ledger movement kinds (spec §6 `inventory_movements.type`). */
export type MovementType = 'sale' | 'refund' | 'purchase' | 'adjustment';

/** Mandatory reasons for manual stock adjustments (C16). */
export type AdjustmentReason =
  | 'count_correction'
  | 'damage'
  | 'loss'
  | 'return_to_supplier';

/**
 * One revision of a daily USD→TL/SYP rate (spec §6 `exchange_rates`).
 * Append-only: a later correction is a new revision, never an edit.
 * `unitsPerUsd` is the exact decimal string, e.g. `"38.50"` or `"14500"`.
 */
export interface FxRate {
  id: number;
  currency: 'TL' | 'SYP';
  /** Business date the rate is effective for, `YYYY-MM-DD` (store tz). */
  effectiveDate: string;
  /** Units of `currency` per 1 USD, canonical decimal TEXT. */
  unitsPerUsd: string;
}

/** One cart line as sent by the client in a sale request. */
export interface SaleRequestLine {
  productId: number;
  qty: number;
  /** Selling unit selected at checkout (1.5); defaults to the product unit. */
  unit?: ProductUnit;
  /**
   * Manually entered sale price for one selected unit, in minor units of
   * the payment currency (USD cents for USD). The server rejects a line
   * priced at or below the converted unit cost.
   */
  unitPriceMinor: number;
}

/**
 * Checkout payload (`POST /api/sales`).
 *
 * The client sends product IDs/quantities and payment inputs only; the
 * server reloads products/rates and recalculates every total (Task 11).
 * `clientRequestId` is mandatory on every financial/stock POST — a retry
 * with the same id returns the original result instead of double-posting.
 */
export interface SaleRequest {
  clientRequestId: string;
  lines: SaleRequestLine[];
  paymentMethod: PaymentMethod;
  paymentCurrency: CurrencyCode;
  /** Cash only: amount tendered, in payment-currency minor units. */
  tenderedMinor?: number | null;
  /** ShamCash only: receipt number, trimmed, leading zeros preserved. */
  shamcashReceiptNo?: string | null;
  /** Retry acknowledgement after a duplicate-ShamCash warning (C7). */
  acknowledgeDuplicateShamcash?: boolean;
}

/**
 * One priced line of a completed sale — an immutable snapshot taken at
 * sale time (names/SKU/prices/costs freeze so later catalog edits never
 * rewrite a receipt, spec §8.6).
 *
 * USD fields are integer cents. `allocatedDiscountPaymentMinor` /
 * `netLineTotalMinor` are the line's share of the ticket total in payment
 * minor units, allocated by largest remainder so they sum exactly to the
 * ticket `totalDueMinor` (receipts render from these).
 */
export interface SaleLineDto {
  /** `sale_items.id` — stable per-line identifier for returns. */
  id: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  /** Unit selected when selling (1.5); `qty` is in this unit. */
  unit: ProductUnit;
  /** How many base units one `unit` equals at sale time. */
  unitFactor: number;
  /** Stock/return quantity in base units (`qty × unitFactor`). */
  baseQty: number;
  /** Entered quantity in `unit`. */
  qty: number;
  /** Manual price per selected unit in payment-currency minor units. */
  unitPriceMinor: number;
  /** Gross line total in payment-currency minor units (`qty × unitPriceMinor`). */
  lineTotalMinor: number;
  /** USD reference price per selected unit (derived at the sale rate). */
  unitPriceUsdCents: number;
  unitCostUsdCents: number;
  grossLineTotalUsdCents: number;
  allocatedDiscountUsdCents: number;
  netLineTotalUsdCents: number;
  profitUsdCents: number;
  allocatedDiscountPaymentMinor: number;
  netLineTotalMinor: number;
}

/**
 * Shop header frozen into the receipt snapshot at sale time (settings keys
 * verbatim, snake_case as stored). Receipts render from this snapshot so
 * later settings edits never rewrite old receipts.
 */
export interface ShopSnapshot {
  shop_name_en: string;
  shop_name_ar: string;
  shop_phone: string | null;
  shop_address_en: string | null;
  shop_address_ar: string | null;
}

/**
 * A completed sale as returned by the API (receipt snapshot).
 *
 * `netUsdCents` is the canonical USD total derived back from
 * `totalDueMinor` at the sale rate (spec §7); it equals
 * `subtotalUsdCents - discountUsdCents` by definition. For USD payments
 * the rate fields are null and minor amounts equal the USD-cent amounts.
 * `warnings` carries non-blocking flags (e.g. `'BELOW_COST'`).
 */
export interface SaleDto {
  id: number;
  receiptNo: string;
  shiftId: number;
  /** Business date in store timezone, `YYYY-MM-DD`. */
  businessDate: string;
  /** UTC ISO timestamp. */
  createdAt: string;
  status: SaleStatus;
  subtotalUsdCents: number;
  discountUsdCents: number;
  netUsdCents: number;
  paymentMethod: PaymentMethod;
  paymentCurrency: CurrencyCode;
  /** Pinned rate revision; null iff `paymentCurrency` is USD. */
  rateId: number | null;
  /** Snapshot of `unitsPerUsd` TEXT at sale time; null iff USD. */
  rateUnitsPerUsd: string | null;
  /** Ticket subtotal converted once into payment minor units (half-up). */
  convertedSubtotalMinor: number;
  discountPaymentMinor: number;
  discountCurrency: CurrencyCode;
  /** `convertedSubtotalMinor - discountPaymentMinor`. */
  totalDueMinor: number;
  tenderedMinor: number | null;
  changeMinor: number | null;
  shamcashReceiptNo: string | null;
  duplicateAcknowledged: boolean;
  warnings?: string[];
  /** Shop header frozen into the receipt snapshot at sale time (Task 11). */
  shop?: ShopSnapshot;
  lines: SaleLineDto[];
}

/** One receipt line for print/PDF rendering (Task 4/13 shape). */
export interface ReceiptItemDto {
  nameEn: string | null;
  nameAr: string | null;
  sku: string;
  qty: number;
  /** Optional selling unit label code (e.g. dozen); omitted on legacy receipts. */
  unit?: ProductUnit | null;
  /**
   * Net line total in payment-currency minor units (after the allocated
   * share of the ticket discount); sums to `ReceiptDto.totalDueMinor`.
   */
  lineTotalMinor: number;
}

/**
 * Everything thermal-print and PDF receipts render from (Tasks 4/13).
 * Built from the immutable sale snapshot, so it renders identically
 * after later catalog edits. `isRefund` selects the refund variant.
 */
export interface ReceiptDto {
  shopNameEn: string;
  shopNameAr: string;
  shopPhone: string | null;
  shopAddress: string | null;
  receiptNo: string;
  /** Business date in store timezone, `YYYY-MM-DD`. */
  businessDate: string;
  /** UTC ISO timestamp. */
  createdAt: string;
  currency: CurrencyCode;
  paymentMethod: PaymentMethod;
  items: ReceiptItemDto[];
  subtotalUsdCents: number;
  convertedSubtotalMinor: number;
  discountPaymentMinor: number;
  totalDueMinor: number;
  /** Null for USD sales; shown as the rate line on non-USD receipts. */
  rateUnitsPerUsd: string | null;
  tenderedMinor: number | null;
  changeMinor: number | null;
  shamcashReceiptNo: string | null;
  isRefund?: boolean;
  /** Frozen shop header (preferred over the flat fields when present). */
  shop?: ShopSnapshot;
  shopAddressEn?: string | null;
  shopAddressAr?: string | null;
  /** Canonical USD net (derived at the sale rate); USD echo on receipts. */
  netUsdCents?: number;
  /** Set on refund receipts: receipt number of the original sale. */
  originalReceiptNo?: string | null;
  /** Store-local `HH:MM` at sale time (frozen in snapshot since review M4). */
  businessTime?: string;
  /** Store timezone the `businessTime`/`businessDate` are in, when frozen. */
  timeZone?: string;
}

/** Per-currency drawer/ShamCash buckets of a shift (spec §6/§8.2). */
export interface ShiftCurrencyTotalDto {
  currency: CurrencyCode;
  openingFloatMinor: number;
  expectedCashMinor: number | null;
  countedCashMinor: number | null;
  varianceCashMinor: number | null;
  expectedShamCashMinor: number | null;
  countedShamCashMinor: number | null;
  varianceShamCashMinor: number | null;
}

/**
 * A shift with its per-currency totals. Closing values in
 * `currencyTotals` stay null until the shift is closed (spec §6).
 */
export interface ShiftDto {
  id: number;
  /** Business date in store timezone, `YYYY-MM-DD`. */
  businessDate: string;
  status: ShiftStatus;
  /** UTC ISO timestamps; `closedAt` is null while open. */
  openedAt: string;
  closedAt: string | null;
  openedBy: string | null;
  closedBy: string | null;
  notes: string | null;
  currencyTotals: ShiftCurrencyTotalDto[];
}

/** Open-shift payload: explicit float per currency (0 is valid, §8.2). */
export interface ShiftOpenDto {
  floats: Record<CurrencyCode, number>;
  /** Defaults to the current business date server-side when omitted. */
  businessDate?: string;
}

/** Close-shift payload: physical counts per currency (§8.2). */
export interface ShiftCloseDto {
  countedCash: Record<CurrencyCode, number>;
  countedShamCash: Record<CurrencyCode, number>;
  notes?: string | null;
}

/** Inventory KPI header cards (Task 6 `GET /api/inventory/kpis`). */
export interface KpiDto {
  totalSkus: number;
  /** Active products with `0 < on_hand <= reorder_point` (C14). */
  lowStockCount: number;
  binsInUse: number;
  totalUnits: number;
  /** `Σ on_hand × current cost`, USD cents. */
  stockValueUsdCents: number;
}

/** Immutable refund receipt snapshot stored in `refunds.receipt_snapshot`. */
export interface RefundReceiptSnapshot {
  kind: 'refund';
  isRefund: true;
  originalReceiptNo: string;
  receiptNo: string;
  businessDate: string;
  createdAt: string;
  currency: CurrencyCode;
  paymentMethod: PaymentMethod;
  shopNameEn: string;
  shopNameAr: string;
  shopPhone: string | null;
  shopAddress: string | null;
  shop: ShopSnapshot;
  items: ReceiptItemDto[];
  subtotalUsdCents: number;
  convertedSubtotalMinor: number;
  discountPaymentMinor: number;
  totalDueMinor: number;
  rateUnitsPerUsd: string | null;
  tenderedMinor: null;
  changeMinor: null;
  shamcashReceiptNo: string | null;
  externalRef: string | null;
}

/**
 * Full refund as returned by the API (Task 14 route, canonical).
 * `businessDate` is the refund's own business date in the store timezone —
 * frozen in the snapshot (no dedicated SQL column).
 */
export interface RefundItemDto {
  saleItemId: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  qty: number;
  unitPriceUsdCents: number;
  unitCostUsdCents: number;
  refundUsdCents: number;
  refundPaymentMinor: number;
  costUsdCents: number;
  restock: boolean;
  reason: string | null;
}

export interface RefundDto {
  id: number;
  saleId: number;
  shiftId: number;
  businessDate: string;
  createdAt: string;
  subtotalUsdCents: number;
  discountUsdCents: number;
  netUsdCents: number;
  paymentMethod: PaymentMethod;
  paymentCurrency: CurrencyCode;
  rateId: number | null;
  rateUnitsPerUsd: string | null;
  convertedSubtotalMinor: number;
  discountPaymentMinor: number;
  totalDueMinor: number;
  externalRef: string | null;
  reason: ReturnReason | null;
  note: string | null;
  shamcashSentConfirmed: boolean;
  actor: string | null;
  clientRequestId: string;
  receiptSnapshot: RefundReceiptSnapshot | null;
  items: RefundItemDto[];
}

/**
 * One operating expense paid from a shift drawer (1.5). `amountMinor` is in
 * the entered currency (it moves that currency's cash/ShamCash bucket);
 * `amountUsdCents` is derived at the pinned rate for profit reporting.
 * Expenses never change stock or product cost. Voided rows stay in history.
 */
export interface ExpenseDto {
  id: number;
  shiftId: number;
  businessDate: string;
  category: ExpenseCategory;
  note: string | null;
  amountMinor: number;
  currency: CurrencyCode;
  rateId: number | null;
  rateUnitsPerUsd: string | null;
  amountUsdCents: number;
  paymentMethod: PaymentMethod;
  actor: string | null;
  clientRequestId: string;
  voidedAt: string | null;
  voidedBy: string | null;
  voidReason: string | null;
  createdAt: string;
}

/** Error envelope returned by every API failure (Task 3 helpers). */
export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

/** Alias kept for call-site readability (`ApiErrorBody` reads naturally). */
export type ApiErrorBody = ErrorEnvelope;

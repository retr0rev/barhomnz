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

/** v2 sale payment methods (split tenders, store credit, loyalty points). */
export type SalePaymentMethod = 'cash' | 'shamcash' | 'card' | 'wallet' | 'credit' | 'points';

/** v2 refund methods. */
export type RefundMethod = 'cash' | 'shamcash' | 'card' | 'wallet' | 'credit';

/** Methods accepted when collecting a customer debt. */
export type DebtPaymentMethod = 'cash' | 'shamcash' | 'card' | 'wallet';

/** Computed refund lifecycle of a sale (`refundState` on reads). */
export type SaleState = 'completed' | 'partially_refunded' | 'refunded';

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
  /** UTC ISO creation timestamp of the revision (v2; optional on legacy mocks). */
  createdAt?: string | null;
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
  /** v2 tax snapshot (optional so legacy fixtures keep compiling). */
  taxRateBp?: number;
  taxUsdCents?: number;
  taxPaymentMinor?: number;
  /** Net line USD total excluding tax (legacy backfill = netLineTotalUsdCents). */
  netExTaxUsdCents?: number | null;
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
  /** v2 customer / cashier / note snapshot (optional on legacy rows). */
  customerId?: number | null;
  customerName?: string | null;
  note?: string | null;
  taxUsdCents?: number;
  taxPaymentMinor?: number;
  taxInclusive?: boolean;
  pointsEarned?: number;
  pointsRedeemed?: number;
  pointsPaidUsdCents?: number;
  /** Computed refund state on reads (`status` stays the DB value). */
  refundState?: SaleState;
  cashier?: string | null;
  /** Effective payments; legacy rows synthesize a single payment from legacy columns. */
  payments?: SalePaymentDto[];
  /** Contra offsets applied from this sale against unpaid supplier purchase invoices. */
  supplierOffsets?: SaleSupplierOffsetDto[];
}

/** One contra-offset allocation deducting a sale amount from an unpaid purchase invoice. */
export interface SaleSupplierOffsetDto {
  supplierPaymentId: number;
  supplierId: number;
  supplierName: string;
  purchaseId: number;
  invoiceRef: string | null;
  amountUsdCents: number;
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
  /** v2 optional per-line tax amounts (undefined on legacy receipts). */
  taxUsdCents?: number;
  taxPaymentMinor?: number;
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
  /** v2 optional snapshot additions (undefined on legacy receipts). */
  taxUsdCents?: number;
  taxPaymentMinor?: number;
  taxInclusive?: boolean;
  customerName?: string | null;
  note?: string | null;
  pointsEarned?: number;
  pointsRedeemed?: number;
  payments?: ReceiptPaymentDto[];
  taxNumber?: string | null;
  receiptFooter?: string | null;
  cashier?: string | null;
  /** Effective refund method on refund receipts (absent on sale receipts). */
  refundMethod?: RefundMethod;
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
  /** v2 additive KPI fields (optional on legacy responses). */
  outOfStockCount?: number;
  activeProducts?: number;
  /** `Σ on_hand × sale_price_usd_cents`, USD cents (v2). */
  retailStockValueUsdCents?: number;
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
  /** v2 optional snapshot additions (absent on legacy snapshots). */
  refundMethod?: RefundMethod;
  taxUsdCents?: number;
  taxPaymentMinor?: number;
  taxInclusive?: boolean;
  customerName?: string | null;
  note?: string | null;
  pointsEarned?: number;
  pointsRedeemed?: number;
  payments?: ReceiptPaymentDto[];
  taxNumber?: string | null;
  receiptFooter?: string | null;
  cashier?: string | null;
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
  /** v2 per-line tax refund amounts (optional on legacy rows). */
  taxUsdCents?: number;
  taxPaymentMinor?: number;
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
  /** v2 additions; legacy rows report effective refundMethod = paymentMethod and zeros. */
  refundMethod?: RefundMethod;
  reasonText?: string | null;
  taxUsdCents?: number;
  taxPaymentMinor?: number;
  pointsReversed?: number;
  creditUsdCents?: number;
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

/* ------------------------------------------------------------------ */
/* Barhomnz 2.0 additive DTOs                                          */
/* ------------------------------------------------------------------ */

/** One tender line of a v2 sale (split payments, credit and points). */
export interface SalePaymentDto {
  id: number;
  saleId: number;
  method: SalePaymentMethod;
  /** Applied share in the payment currency. */
  amountMinor: number;
  tenderedMinor: number | null;
  changeMinor: number | null;
  /** Applied value in USD cents. */
  usdCents: number;
  points: number;
  reference: string | null;
  shamcashReceiptNo: string | null;
}

/** Payment row embedded in receipt snapshots (subset of SalePaymentDto). */
export interface ReceiptPaymentDto {
  method: SalePaymentMethod;
  amountMinor: number;
  tenderedMinor?: number | null;
  changeMinor?: number | null;
  usdCents?: number;
  points?: number;
  reference?: string | null;
  shamcashReceiptNo?: string | null;
}

/** A customer with loyalty and store-credit balances. */
export interface CustomerDto {
  id: number;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
  loyaltyPoints: number;
  creditBalanceUsdCents: number;
  totalSpentUsdCents: number;
  visits: number;
  createdAt: string;
  updatedAt: string;
  /** v4.1 ledger-derived balance fields (additive, optional on legacy mocks). */
  ledgerBalanceUsdCents?: number;
  hasLedgerActivity?: boolean;
  /** v5.0 credit terms & limit (additive). */
  creditLimitUsdCents?: number | null;
  paymentTermDays?: number;
  /** Optional explicit link to a supplier record. */
  linkedSupplierId?: number | null;
  /** Effective matched supplier (explicit link or exact normalized name match). */
  matchedSupplierId?: number | null;
  matchedSupplierName?: string | null;
  /** Sum of unpaid purchase balances owed to the matched supplier (USD cents). */
  supplierUnpaidUsdCents?: number;
}

/** One debt-collection payment against a customer's credit balance. */
export interface DebtPaymentDto {
  id: number;
  customerId: number;
  amountUsdCents: number;
  method: DebtPaymentMethod;
  note: string | null;
  actor: string | null;
  clientRequestId: string | null;
  createdAt: string;
}

/** A parked POS cart (`GET /api/held-carts`). */
export interface HeldCartDto {
  id: number;
  label: string;
  customerId: number | null;
  customerName: string | null;
  payload: string;
  totalMinor: number;
  currency: CurrencyCode;
  itemCount: number;
  createdAt: string;
}

/**
 * Product DTO additions (v2). The legacy shape lives in `src/lib/api.ts`
 * (`ProductSummary`) and `server/api/products.ts`; new columns are optional
 * here so older fixtures keep compiling.
 */
export interface ProductDto {
  id: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  categoryId: number | null;
  costUsdCents: number;
  onHand: number;
  binLabel: string | null;
  reorderPoint: number;
  unit: ProductUnit;
  baseUnit: BaseUnit;
  unitFactors: Partial<Record<SecondaryUnit, number>>;
  weightGrams: number | null;
  active: boolean;
  salePriceUsdCents?: number;
  barcode?: string | null;
  description?: string | null;
  taxRateBp?: number | null;
  isFavorite?: boolean;
  lowStockThreshold?: number | null;
  categoryNameEn?: string | null;
  categoryNameAr?: string | null;
  categoryColor?: string | null;
  categoryIcon?: string | null;
}

/** Category DTO additions (v2). */
export interface CategoryDto {
  id: number;
  nameEn: string | null;
  nameAr: string | null;
  active: boolean;
  color?: string;
  icon?: string;
  sortOrder?: number;
}

/** Supplier DTO additions (v2). */
export interface SupplierDto {
  id: number;
  name: string;
  phone: string | null;
  notes: string | null;
  active: boolean;
  email?: string | null;
  address?: string | null;
  /** v5.0 payment term in days (additive). */
  paymentTermDays?: number;
}

/** Purchase-order lifecycle. */
export type PurchaseOrderStatus = 'ordered' | 'partial' | 'received' | 'cancelled';

/** A purchase order header (`GET /api/purchase-orders`). */
export interface PurchaseOrderDto {
  id: number;
  poNo: string;
  supplierId: number;
  supplierName: string | null;
  status: PurchaseOrderStatus;
  expectedAt: string | null;
  notes: string | null;
  subtotalUsdCents: number;
  totalUsdCents: number;
  itemCount: number;
  createdAt: string;
  receivedAt: string | null;
}

/** One purchase-order line. */
export interface PurchaseOrderItemDto {
  id: number;
  purchaseOrderId: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  unit: ProductUnit;
  unitFactor: number;
  qty: number;
  qtyReceived: number;
  unitCostUsdCents: number;
  totalUsdCents: number;
}

/** Purchase-order detail with received purchase invoices. */
export interface PurchaseOrderDetailDto {
  purchaseOrder: PurchaseOrderDto;
  items: PurchaseOrderItemDto[];
  purchases: Array<{
    id: number;
    invoiceRef: string | null;
    totalCostUsdCents: number;
    receivedAt: string;
  }>;
}

/** Aggregated stats for a report period (all USD cents except counts). */
export interface PeriodStatsDto {
  revenue: number;
  grossSales: number;
  refunds: number;
  orders: number;
  avgOrder: number;
  profit: number;
  cogs: number;
  tax: number;
  expenses: number;
  discounts: number;
  itemsSold: number;
  marginBp: number;
  subtotal: number;
}

/** One calendar-day point of the sales series. */
export interface DayPointDto {
  date: string;
  revenue: number;
  profit: number;
  orders: number;
}

/** Top-selling product row. */
export interface TopProductDto {
  productId: number | null;
  nameEn: string | null;
  nameAr: string | null;
  sku: string;
  qty: number;
  revenue: number;
}

/** Category revenue slice of the report overview. */
export interface CategorySliceDto {
  categoryId: number | null;
  nameEn: string;
  nameAr: string;
  color: string;
  revenue: number;
  share: number;
}

/** Payment-method breakdown slice. */
export interface PaymentSliceDto {
  method: string;
  amount: number;
  count: number;
}

/** One local-hour bucket of the report overview. */
export interface HourPointDto {
  hour: number;
  orders: number;
  revenue: number;
}

/** `GET /api/reports/overview` response. */
export interface ReportOverviewDto {
  rangeDays: number;
  from: string;
  to: string;
  summary: PeriodStatsDto;
  salesSeries: DayPointDto[];
  topProducts: TopProductDto[];
  categoryBreakdown: CategorySliceDto[];
  paymentBreakdown: PaymentSliceDto[];
  hourly: HourPointDto[];
  expenses: ExpenseDto[];
}

/** `GET /api/reports/dashboard` response. */
export interface DashboardDto {
  today: PeriodStatsDto;
  month: PeriodStatsDto;
  salesSeries: DayPointDto[];
  lowStock: ProductDto[];
  topProducts: TopProductDto[];
  recentSales: SaleDto[];
  paymentBreakdown: PaymentSliceDto[];
  inventoryCostValueUsdCents: number;
  inventoryRetailValueUsdCents: number;
  totalProducts: number;
  totalCustomers: number;
  lowStockCount: number;
  outOfStockCount: number;
}

/** Stock-movement kinds exposed by `GET /api/inventory/movements`. */
export type StockMovementKind =
  | 'sale'
  | 'return'
  | 'purchase'
  | 'adjustment'
  | 'damage'
  | 'opening'
  | 'other';

/** One stock movement row with running before/after quantities. */
export interface StockMovementDto {
  id: number;
  productId: number;
  productNameEn: string | null;
  productNameAr: string | null;
  sku: string;
  categoryColor: string | null;
  categoryIcon: string | null;
  kind: StockMovementKind;
  rawType: string;
  qtyChange: number;
  qtyBefore: number;
  qtyAfter: number;
  unitCostUsdCents: number;
  referenceType: string | null;
  referenceId: number | null;
  note: string | null;
  reason: string | null;
  actor: string | null;
  createdAt: string;
}

/** `GET /api/system/db-info` response. */
export interface DbInfoDto {
  path: string;
  sizeBytes: number;
  productCount: number;
  salesCount: number;
  customerCount: number;
}

/** Expected drawer buckets for one currency. */
export interface ShiftExpectedBucketDto {
  cash: number;
  shamcash: number;
}

/** Expected drawer buckets per currency (live for open shifts, stored for closed). */
export interface ShiftLiveExpected {
  USD: ShiftExpectedBucketDto;
  TL: ShiftExpectedBucketDto;
  SYP: ShiftExpectedBucketDto;
}

/** One shift-history summary row (`GET /api/shifts/history`). */
export interface ShiftSummaryDto {
  shift: ShiftDto;
  salesCount: number;
  salesTotalUsdCents: number;
  refundsCount: number;
  refundsTotalUsdCents: number;
  expensesTotalUsdCents: number;
  expectedByCurrency: ShiftLiveExpected;
  countedByCurrency?: ShiftLiveExpected;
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

/**
 * Sale/refund -> receipt DTO mapping (Task 12/14 UI wiring).
 *
 * The history panel reprints receipts from the immutable sale snapshot the
 * API returns (`SaleDto`), not from current catalog state, so a reprint
 * matches the original even after later edits. `SaleDto` has no receipt
 * field of its own (`shared/types.ts`), but older/newer backends may attach
 * a frozen receipt object at runtime (`receipt`, `receiptSnapshot`,
 * `snapshot`, `receipt_snapshot`); when one is present it wins verbatim and
 * only missing fields fall back to the typed DTO.
 *
 * Line allocation: `SaleLineDto.netLineTotalMinor` already holds the line's
 * allocated share of the ticket total in payment minor units (largest
 * remainder, sums exactly to `totalDueMinor`), so it is used as
 * `ReceiptItemDto.lineTotalMinor` directly. If a line arrives without it,
 * the payment total is allocated proportionally from the USD gross line
 * totals by largest remainder — the same rule the server used — and a
 * partially-populated DTO keeps each explicit value.
 *
 * Totals are passed through untouched (payment minor + currency); this
 * module does display mapping only, never money math beyond that fallback
 * allocation.
 */
import { allocateByLargestRemainder } from '../../shared/money';
import type {
  CurrencyCode,
  PaymentMethod,
  ProductUnit,
  ReceiptDto,
  ReceiptItemDto,
  SaleDto,
  SaleLineDto,
} from '../../shared/types';
import type {
  RefundDto,
  RefundDtoV2,
  RefundMethod,
  SalePaymentMethod,
} from './api';

/** One payment row as rendered on a v2 receipt. */
export interface ReceiptPaymentDto {
  method: SalePaymentMethod;
  amountMinor: number
  points?: number
  tenderedMinor?: number | null
  changeMinor?: number | null
  reference?: string | null
  shamcashReceiptNo?: string | null
}

/** Receipt item with optional v2 pricing detail (only present on v2 sales). */
export interface ReceiptItemDtoV2 extends ReceiptItemDto {
  unitPriceMinor?: number
  discountMinor?: number
  taxRateBp?: number
  taxPaymentMinor?: number
  taxUsdCents?: number
}

/** Receipt DTO with the optional v2 fields (additive over `ReceiptDto`). */
export interface ReceiptDtoV2 extends ReceiptDto {
  items: ReceiptItemDtoV2[]
  customerName?: string | null
  cashier?: string | null
  note?: string | null
  taxUsdCents?: number
  taxPaymentMinor?: number
  taxInclusive?: boolean
  payments?: ReceiptPaymentDto[]
  pointsEarned?: number
  pointsRedeemed?: number
  pointsPaidUsdCents?: number
  taxNumber?: string | null
  receiptFooter?: string | null
  refundMethod?: RefundMethod
  discountUsdCents?: number
}

const DEFAULT_SHOP_NAME_EN = 'Barhomnz';
const DEFAULT_SHOP_NAME_AR = 'برهومنز';
const PENDING_RECEIPT_PREFIX = '__BH_PENDING_RECEIPT_NO__';

/** Flat shop header overrides accepted by {@link refundToReceiptDto}. */
export interface ReceiptShopInfo {
  nameEn?: string | null;
  nameAr?: string | null;
  phone?: string | null;
  address?: string | null;
}

interface ResolvedShop {
  nameEn: string;
  nameAr: string;
  phone: string | null;
  address: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function currencyOf(value: unknown, fallback: CurrencyCode): CurrencyCode {
  return value === 'USD' || value === 'TL' || value === 'SYP' ? value : fallback;
}

function methodOf(value: unknown, fallback: PaymentMethod): PaymentMethod {
  return value === 'cash' || value === 'shamcash' ? value : fallback;
}

function productUnitOf(value: unknown): ProductUnit | null {
  return value === 'piece' ||
    value === 'dozen' ||
    value === 'set' ||
    value === 'pack' ||
    value === 'kg' ||
    value === 'carton'
    ? value
    : null;
}

/** Shop header from the sale DTO's flat fields and optional runtime snapshot. */
function shopFromSale(sale: SaleDto): ResolvedShop {
  const raw = sale as unknown as Record<string, unknown>;
  const shop = asRecord(raw['shop']);
  const nameEn =
    text(raw['shopNameEn']) ??
    text(shop?.['shop_name_en']) ??
    text(shop?.['nameEn']) ??
    DEFAULT_SHOP_NAME_EN;
  const nameAr =
    text(raw['shopNameAr']) ??
    text(shop?.['shop_name_ar']) ??
    text(shop?.['nameAr']) ??
    DEFAULT_SHOP_NAME_AR;
  const phone =
    text(raw['shopPhone']) ?? text(shop?.['shop_phone']) ?? text(shop?.['phone']);
  const address =
    text(shop?.['shop_address_en']) ??
    text(shop?.['shop_address_ar']) ??
    text(shop?.['addressEn']) ??
    text(shop?.['addressAr']) ??
    text(shop?.['address']) ??
    text(raw['shopAddress']);
  return { nameEn, nameAr, phone, address };
}

/**
 * Payment-minor line totals. Explicit `netLineTotalMinor` values are
 * authoritative; missing ones are allocated proportionally from the gross
 * USD line totals (largest remainder) so the parts still sum to the ticket
 * total.
 */
function lineTotalsFor(lines: SaleLineDto[], totalDueMinor: number): number[] {
  if (lines.length === 0) return [];
  const explicit = lines.map((line) => nullableNumber(line.netLineTotalMinor));
  if (explicit.every((value): value is number => value !== null)) {
    return explicit;
  }
  const gross = lines.map((line) =>
    Math.max(0, Math.trunc(numberOr(line.grossLineTotalUsdCents, 0))),
  );
  const weights = gross.some((value) => value > 0) ? gross : lines.map(() => 1);
  const fallbackTotal =
    Number.isSafeInteger(totalDueMinor) && totalDueMinor > 0 ? totalDueMinor : 0;
  let allocated: number[];
  try {
    allocated = allocateByLargestRemainder(weights, fallbackTotal);
  } catch {
    allocated = lines.map(() => 0);
  }
  return lines.map((_, index) => explicit[index] ?? allocated[index] ?? 0);
}

function receiptItemsFromLines(
  lines: SaleLineDto[],
  totalDueMinor: number,
): ReceiptItemDtoV2[] {
  const totals = lineTotalsFor(lines, totalDueMinor);
  return lines.map((line, index) => {
    const rawLine = line as unknown as Record<string, unknown>;
    const item: ReceiptItemDtoV2 = {
      nameEn: text(line.nameEn),
      nameAr: text(line.nameAr),
      sku: text(line.sku) ?? '',
      qty: Math.trunc(numberOr(line.qty, 0)),
      unit: productUnitOf(line.unit),
      lineTotalMinor: totals[index] ?? 0,
    };
    // Legacy lines keep the exact original item shape so old tests/prints
    // stay identical; v2 detail is only attached when the line carries it.
    const discountMinor = nullableNumber(line.allocatedDiscountPaymentMinor);
    const taxRateBp = nullableNumber(rawLine['taxRateBp']);
    const taxPaymentMinor = nullableNumber(rawLine['taxPaymentMinor']);
    const unitPriceMinor = nullableNumber(line.unitPriceMinor);
    const hasTax = (taxRateBp ?? 0) > 0 || (taxPaymentMinor ?? 0) > 0;
    const hasDiscount = (discountMinor ?? 0) > 0;
    if (hasTax || hasDiscount) {
      if (unitPriceMinor !== null) item.unitPriceMinor = unitPriceMinor;
      if (hasDiscount) item.discountMinor = discountMinor ?? 0;
      if ((taxRateBp ?? 0) > 0) item.taxRateBp = taxRateBp ?? 0;
      if ((taxPaymentMinor ?? 0) > 0) item.taxPaymentMinor = taxPaymentMinor ?? 0;
      if (rawLine['taxUsdCents'] !== undefined) {
        const taxUsd = nullableNumber(rawLine['taxUsdCents']);
        if (taxUsd !== null) item.taxUsdCents = taxUsd;
      }
    }
    return item;
  });
}

function paymentMethodKindOf(value: unknown): SalePaymentMethod {
  return value === 'shamcash' ||
    value === 'card' ||
    value === 'wallet' ||
    value === 'credit' ||
    value === 'points' ||
    value === 'cash'
    ? value
    : 'cash';
}

/** Explicit v2 payment rows (legacy synthesized row has id 0 / no array). */
function explicitPaymentsOf(raw: Record<string, unknown>): ReceiptPaymentDto[] | null {
  if (!Array.isArray(raw['payments'])) return null;
  const rows = raw['payments']
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
  if (rows.length === 0) return null;
  const isLegacySynth =
    rows.length === 1 &&
    numberOr(rows[0]['id'], 0) === 0 &&
    (rows[0]['method'] === 'cash' || rows[0]['method'] === 'shamcash' || rows[0]['method'] === undefined);
  if (isLegacySynth) return null;
  return rows.map((row) => {
    const method = paymentMethodKindOf(row['method']);
    const payment: ReceiptPaymentDto = {
      method,
      amountMinor: Math.trunc(numberOr(row['amountMinor'], 0)),
    };
    const points = nullableNumber(row['points']);
    if (points !== null && points > 0) payment.points = Math.trunc(points);
    if (hasOwn(row, 'tenderedMinor')) payment.tenderedMinor = nullableNumber(row['tenderedMinor']);
    if (hasOwn(row, 'changeMinor')) payment.changeMinor = nullableNumber(row['changeMinor']);
    const reference = text(row['reference']);
    if (reference !== null) payment.reference = reference;
    const receiptNo = text(row['shamcashReceiptNo']);
    if (receiptNo !== null) payment.shamcashReceiptNo = receiptNo;
    return payment;
  });
}

/** Map the typed `SaleDto` alone (no runtime receipt snapshot). */
function buildReceiptFromSale(sale: SaleDto): ReceiptDtoV2 {
  const currency = currencyOf(sale.paymentCurrency, 'USD');
  const paymentMethod = methodOf(sale.paymentMethod, 'cash');
  const lines = Array.isArray(sale.lines) ? sale.lines : [];
  const totalDueMinor = Math.trunc(numberOr(sale.totalDueMinor, 0));
  const discountPaymentMinor = Math.trunc(numberOr(sale.discountPaymentMinor, 0));
  const shop = shopFromSale(sale);
  const raw = sale as unknown as Record<string, unknown>;
  const businessTime = text(raw['businessTime']);
  const timeZone = text(raw['timeZone']);
  const payments = explicitPaymentsOf(raw);
  const cashPayments = payments?.filter((p) => p.method === 'cash') ?? [];
  const tenderedFromPayments =
    payments !== null && cashPayments.length > 0
      ? cashPayments.reduce((sum, p) => sum + (p.tenderedMinor ?? p.amountMinor), 0)
      : null;
  const changeFromPayments =
    payments !== null && cashPayments.length > 0
      ? cashPayments.reduce((sum, p) => sum + (p.changeMinor ?? 0), 0)
      : null;
  const firstShamcashReceipt =
    payments?.find((p) => p.method === 'shamcash' && p.shamcashReceiptNo)?.shamcashReceiptNo ?? null;
  const base: ReceiptDtoV2 = {
    shopNameEn: shop.nameEn,
    shopNameAr: shop.nameAr,
    shopPhone: shop.phone,
    shopAddress: shop.address,
    receiptNo: text(sale.receiptNo) ?? '',
    businessDate: text(sale.businessDate) ?? '',
    createdAt: text(sale.createdAt) ?? '',
    // Store-local wall clock frozen in the snapshot (review M4); absent on
    // older responses, in which case renderers fall back to `createdAt`.
    ...(businessTime !== null ? { businessTime } : {}),
    ...(timeZone !== null ? { timeZone } : {}),
    currency,
    paymentMethod,
    items: receiptItemsFromLines(lines, totalDueMinor),
    subtotalUsdCents: Math.trunc(numberOr(sale.subtotalUsdCents, 0)),
    convertedSubtotalMinor: Math.trunc(
      numberOr(sale.convertedSubtotalMinor, totalDueMinor + discountPaymentMinor),
    ),
    discountPaymentMinor,
    totalDueMinor,
    rateUnitsPerUsd: text(sale.rateUnitsPerUsd),
    tenderedMinor:
      tenderedFromPayments ?? nullableNumber(sale.tenderedMinor),
    changeMinor: changeFromPayments ?? nullableNumber(sale.changeMinor),
    shamcashReceiptNo:
      paymentMethod === 'shamcash' || firstShamcashReceipt !== null
        ? (firstShamcashReceipt ?? text(sale.shamcashReceiptNo))
        : null,
    customerName: text(raw['customerName']),
    cashier: text(raw['cashier']),
    note: text(raw['note']),
    taxUsdCents: Math.trunc(numberOr(raw['taxUsdCents'], 0)),
    taxPaymentMinor: Math.trunc(numberOr(raw['taxPaymentMinor'], 0)),
    taxInclusive: raw['taxInclusive'] === true,
    pointsEarned: Math.trunc(numberOr(raw['pointsEarned'], 0)),
    pointsRedeemed: Math.trunc(numberOr(raw['pointsRedeemed'], 0)),
    pointsPaidUsdCents: Math.trunc(numberOr(raw['pointsPaidUsdCents'], 0)),
    taxNumber:
      text(raw['taxNumber']) ??
      text(asRecord(raw['shop'])?.['tax_number']) ??
      text(asRecord(raw['shop'])?.['taxNumber']),
    receiptFooter: text(raw['receiptFooter']),
    discountUsdCents: Math.trunc(numberOr(sale.discountUsdCents, 0)),
  };
  if (payments !== null) base.payments = payments;
  return base;
}

/** A frozen receipt object attached to the DTO at runtime, if any. */
function receiptSnapshotOf(sale: SaleDto): Record<string, unknown> | null {
  const raw = sale as unknown as Record<string, unknown>;
  for (const key of ['receipt', 'receiptSnapshot', 'receipt_snapshot', 'snapshot']) {
    const candidate = asRecord(raw[key]);
    if (candidate !== null && Array.isArray(candidate['items'])) {
      return candidate;
    }
  }
  return null;
}

function snapshotItems(value: unknown): ReceiptItemDtoV2[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((item) => {
    const row = asRecord(item) ?? {};
    const unit = productUnitOf(row['unit']);
    const out: ReceiptItemDtoV2 = {
      nameEn: text(row['nameEn']),
      nameAr: text(row['nameAr']),
      sku: text(row['sku']) ?? '',
      qty: Math.trunc(numberOr(row['qty'], 0)),
      ...(unit !== null ? { unit } : {}),
      lineTotalMinor: Math.trunc(numberOr(row['lineTotalMinor'], 0)),
    };
    const unitPriceMinor = nullableNumber(row['unitPriceMinor']);
    if (unitPriceMinor !== null && (row['discountMinor'] !== undefined || row['taxRateBp'] !== undefined || row['taxPaymentMinor'] !== undefined)) {
      out.unitPriceMinor = Math.trunc(unitPriceMinor);
    }
    const discountMinor = nullableNumber(row['discountMinor']);
    if (discountMinor !== null && discountMinor > 0) out.discountMinor = Math.trunc(discountMinor);
    const taxRateBp = nullableNumber(row['taxRateBp']);
    if (taxRateBp !== null && taxRateBp > 0) out.taxRateBp = Math.trunc(taxRateBp);
    const taxPaymentMinor = nullableNumber(row['taxPaymentMinor']);
    if (taxPaymentMinor !== null && taxPaymentMinor > 0) out.taxPaymentMinor = Math.trunc(taxPaymentMinor);
    const taxUsdCents = nullableNumber(row['taxUsdCents']);
    if (taxUsdCents !== null && taxUsdCents > 0) out.taxUsdCents = Math.trunc(taxUsdCents);
    return out;
  });
}

function paymentsFromSnapshot(
  snapshot: Record<string, unknown>,
): ReceiptPaymentDto[] | null {
  if (!Array.isArray(snapshot['payments'])) return null;
  const rows = (snapshot['payments'] as unknown[])
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
  if (rows.length === 0) return null;
  return rows.map((row) => {
    const method = paymentMethodKindOf(row['method']);
    const payment: ReceiptPaymentDto = {
      method,
      amountMinor: Math.trunc(numberOr(row['amountMinor'], 0)),
    };
    const points = nullableNumber(row['points']);
    if (points !== null && points > 0) payment.points = Math.trunc(points);
    if (hasOwn(row, 'tenderedMinor')) payment.tenderedMinor = nullableNumber(row['tenderedMinor']);
    if (hasOwn(row, 'changeMinor')) payment.changeMinor = nullableNumber(row['changeMinor']);
    const reference = text(row['reference']);
    if (reference !== null) payment.reference = reference;
    const receiptNo = text(row['shamcashReceiptNo']);
    if (receiptNo !== null) payment.shamcashReceiptNo = receiptNo;
    return payment;
  });
}

/**
 * Overlay a runtime receipt snapshot over the mapped DTO. Snapshot values
 * win; only absent/invalid fields fall back to the typed mapping. A pending
 * receipt-number marker (`__BH_PENDING_RECEIPT_NO__`) is never shown.
 */
function overlaySnapshot(
  base: ReceiptDtoV2,
  snapshot: Record<string, unknown>,
): ReceiptDtoV2 {
  const shop = asRecord(snapshot['shop']);
  const snapshotReceiptNo = text(snapshot['receiptNo']);
  const items = snapshotItems(snapshot['items']);
  const snapshotPayments = paymentsFromSnapshot(snapshot);
  const baseExtras = base as unknown as Record<string, unknown>;
  return {
    shopNameEn:
      text(snapshot['shopNameEn']) ??
      text(shop?.['shop_name_en']) ??
      text(shop?.['nameEn']) ??
      base.shopNameEn,
    shopNameAr:
      text(snapshot['shopNameAr']) ??
      text(shop?.['shop_name_ar']) ??
      text(shop?.['nameAr']) ??
      base.shopNameAr,
    shopPhone:
      text(snapshot['shopPhone']) ??
      text(shop?.['shop_phone']) ??
      text(shop?.['phone']) ??
      base.shopPhone,
    shopAddress:
      text(snapshot['shopAddress']) ??
      text(shop?.['shop_address_en']) ??
      text(shop?.['shop_address_ar']) ??
      text(shop?.['addressEn']) ??
      text(shop?.['addressAr']) ??
      text(shop?.['address']) ??
      base.shopAddress,
    receiptNo:
      snapshotReceiptNo !== null &&
      !snapshotReceiptNo.startsWith(PENDING_RECEIPT_PREFIX)
        ? snapshotReceiptNo
        : base.receiptNo,
    businessDate: text(snapshot['businessDate']) ?? base.businessDate,
    createdAt: text(snapshot['createdAt']) ?? base.createdAt,
    businessTime: text(snapshot['businessTime']) ?? base.businessTime,
    timeZone: text(snapshot['timeZone']) ?? base.timeZone,
    currency: currencyOf(snapshot['currency'], base.currency),
    paymentMethod: methodOf(snapshot['paymentMethod'], base.paymentMethod),
    items: items ?? base.items,
    subtotalUsdCents: nullableNumber(snapshot['subtotalUsdCents']) ?? base.subtotalUsdCents,
    convertedSubtotalMinor:
      nullableNumber(snapshot['convertedSubtotalMinor']) ?? base.convertedSubtotalMinor,
    discountPaymentMinor:
      nullableNumber(snapshot['discountPaymentMinor']) ?? base.discountPaymentMinor,
    totalDueMinor: nullableNumber(snapshot['totalDueMinor']) ?? base.totalDueMinor,
    rateUnitsPerUsd: hasOwn(snapshot, 'rateUnitsPerUsd')
      ? text(snapshot['rateUnitsPerUsd'])
      : base.rateUnitsPerUsd,
    tenderedMinor: hasOwn(snapshot, 'tenderedMinor')
      ? nullableNumber(snapshot['tenderedMinor'])
      : base.tenderedMinor,
    changeMinor: hasOwn(snapshot, 'changeMinor')
      ? nullableNumber(snapshot['changeMinor'])
      : base.changeMinor,
    shamcashReceiptNo: hasOwn(snapshot, 'shamcashReceiptNo')
      ? text(snapshot['shamcashReceiptNo'])
      : base.shamcashReceiptNo,
    // v2 additions: snapshot wins when the key exists, else base mapping.
    customerName: hasOwn(snapshot, 'customerName')
      ? text(snapshot['customerName'])
      : base.customerName,
    cashier: hasOwn(snapshot, 'cashier') ? text(snapshot['cashier']) : base.cashier,
    note: hasOwn(snapshot, 'note') ? text(snapshot['note']) : base.note,
    taxUsdCents: hasOwn(snapshot, 'taxUsdCents')
      ? Math.trunc(numberOr(snapshot['taxUsdCents'], 0))
      : base.taxUsdCents,
    taxPaymentMinor: hasOwn(snapshot, 'taxPaymentMinor')
      ? Math.trunc(numberOr(snapshot['taxPaymentMinor'], 0))
      : base.taxPaymentMinor,
    taxInclusive: hasOwn(snapshot, 'taxInclusive')
      ? snapshot['taxInclusive'] === true
      : base.taxInclusive,
    payments: snapshotPayments ?? base.payments,
    pointsEarned: hasOwn(snapshot, 'pointsEarned')
      ? Math.trunc(numberOr(snapshot['pointsEarned'], 0))
      : base.pointsEarned,
    pointsRedeemed: hasOwn(snapshot, 'pointsRedeemed')
      ? Math.trunc(numberOr(snapshot['pointsRedeemed'], 0))
      : base.pointsRedeemed,
    pointsPaidUsdCents: hasOwn(snapshot, 'pointsPaidUsdCents')
      ? Math.trunc(numberOr(snapshot['pointsPaidUsdCents'], 0))
      : ((baseExtras['pointsPaidUsdCents'] as number | undefined) ?? 0),
    taxNumber: hasOwn(snapshot, 'taxNumber') ? text(snapshot['taxNumber']) : base.taxNumber,
    receiptFooter: hasOwn(snapshot, 'receiptFooter')
      ? text(snapshot['receiptFooter'])
      : base.receiptFooter,
    discountUsdCents: hasOwn(snapshot, 'discountUsdCents')
      ? Math.trunc(numberOr(snapshot['discountUsdCents'], 0))
      : base.discountUsdCents,
  };
}

/** Map one completed sale to the receipt DTO the renderers consume. */
export function saleToReceiptDto(sale: SaleDto): ReceiptDtoV2 {
  const base = buildReceiptFromSale(sale);
  const snapshot = receiptSnapshotOf(sale);
  return snapshot !== null ? overlaySnapshot(base, snapshot) : base;
}

const HH_MM = /^\d{2}:\d{2}$/;

/**
 * Store-local `HH:MM` for a sale row (review M4).
 *
 * Prefers the `businessTime` frozen in the receipt snapshot at sale time
 * (the wall clock the cashier saw), falls back to a runtime `businessTime`
 * on the sale DTO, then to the UTC `createdAt` time slice. Returns null
 * when none is parseable so the caller can skip the separator.
 */
export function formatSaleTime(sale: SaleDto): string | null {
  const snapshot = receiptSnapshotOf(sale);
  const snapshotTime = snapshot !== null ? text(snapshot['businessTime']) : null;
  if (snapshotTime !== null && HH_MM.test(snapshotTime)) return snapshotTime;
  const raw = sale as unknown as Record<string, unknown>;
  const businessTime = text(raw['businessTime']);
  if (businessTime !== null && HH_MM.test(businessTime)) return businessTime;
  const createdAt = text(sale.createdAt);
  if (createdAt !== null && HH_MM.test(createdAt.slice(11, 16))) {
    return createdAt.slice(11, 16);
  }
  return null;
}

function withShopOverride(dto: ReceiptDto, shop: ReceiptShopInfo): ReceiptDto {
  return {
    ...dto,
    shopNameEn: text(shop.nameEn) ?? dto.shopNameEn,
    shopNameAr: text(shop.nameAr) ?? dto.shopNameAr,
    shopPhone: text(shop.phone) ?? dto.shopPhone,
    shopAddress: text(shop.address) ?? dto.shopAddress,
  };
}

/**
 * Map a refund + its original sale to the refund receipt DTO. Item lines and
 * the subtotal/discount blocks come from the original sale (a refund is a
 * full reversal); the refund's own date/receipt/total win when present.
 * `isRefund` is set for renderers, and callers also pass
 * `{ kind: 'refund', originalReceiptNo: sale.receiptNo }` at print time.
 */
export function refundToReceiptDto(
  refund: RefundDto,
  sale: SaleDto,
  shop?: ReceiptShopInfo,
): ReceiptDtoV2 {
  const snapshot = asRecord(refund.receiptSnapshot);
  const enriched =
    snapshot !== null
      ? overlaySnapshot(saleToReceiptDto(sale), snapshot)
      : saleToReceiptDto(sale);
  const base = shop ? withShopOverride(enriched, shop) : enriched;
  const refundExtras = refund as unknown as RefundDtoV2;
  const effectiveMethod = refundExtras.refundMethod ?? refund.paymentMethod;
  const totalDueMinor = nullableNumber(refund.totalDueMinor) ?? base.totalDueMinor;
  const refundPayment: ReceiptPaymentDto = {
    method: effectiveMethod,
    amountMinor: totalDueMinor,
  };
  const hasRefundTax =
    (refundExtras.taxPaymentMinor ?? 0) > 0 || (refundExtras.taxUsdCents ?? 0) > 0;
  const wasExplicitRefundMethod =
    effectiveMethod !== 'cash' && effectiveMethod !== 'shamcash';
  return {
    ...base,
    receiptNo: refund.receiptSnapshot?.receiptNo ?? base.receiptNo,
    businessDate: text(refund.businessDate) ?? base.businessDate,
    createdAt: text(refund.createdAt) ?? base.createdAt,
    currency: currencyOf(refund.paymentCurrency, base.currency),
    paymentMethod: methodOf(refund.paymentMethod, base.paymentMethod),
    totalDueMinor,
    tenderedMinor: null,
    changeMinor: null,
    isRefund: true,
    refundMethod: effectiveMethod,
    ...(wasExplicitRefundMethod ? { payments: [refundPayment] } : {}),
    ...(hasRefundTax
      ? {
          taxPaymentMinor: Math.trunc(refundExtras.taxPaymentMinor ?? 0),
          taxUsdCents: Math.trunc(refundExtras.taxUsdCents ?? 0),
        }
      : {}),
    customerName:
      text((refund as unknown as Record<string, unknown>)['customerName']) ??
      base.customerName,
    cashier:
      text(refundExtras.actor) ?? base.cashier,
    ...(refundExtras.reasonText !== null && refundExtras.reasonText !== undefined
      ? { note: refundExtras.reasonText }
      : refund.note !== null
        ? { note: refund.note }
        : {}),
  };
}

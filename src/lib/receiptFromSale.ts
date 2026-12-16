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
import type { RefundDto } from './api';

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
): ReceiptItemDto[] {
  const totals = lineTotalsFor(lines, totalDueMinor);
  return lines.map((line, index) => ({
    nameEn: text(line.nameEn),
    nameAr: text(line.nameAr),
    sku: text(line.sku) ?? '',
    qty: Math.trunc(numberOr(line.qty, 0)),
    unit: productUnitOf(line.unit),
    lineTotalMinor: totals[index] ?? 0,
  }));
}

/** Map the typed `SaleDto` alone (no runtime receipt snapshot). */
function buildReceiptFromSale(sale: SaleDto): ReceiptDto {
  const currency = currencyOf(sale.paymentCurrency, 'USD');
  const paymentMethod = methodOf(sale.paymentMethod, 'cash');
  const lines = Array.isArray(sale.lines) ? sale.lines : [];
  const totalDueMinor = Math.trunc(numberOr(sale.totalDueMinor, 0));
  const discountPaymentMinor = Math.trunc(numberOr(sale.discountPaymentMinor, 0));
  const shop = shopFromSale(sale);
  const raw = sale as unknown as Record<string, unknown>;
  const businessTime = text(raw['businessTime']);
  const timeZone = text(raw['timeZone']);
  return {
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
    tenderedMinor: nullableNumber(sale.tenderedMinor),
    changeMinor: nullableNumber(sale.changeMinor),
    shamcashReceiptNo:
      paymentMethod === 'shamcash' ? text(sale.shamcashReceiptNo) : null,
  };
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

function snapshotItems(value: unknown): ReceiptItemDto[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((item) => {
    const row = asRecord(item) ?? {};
    const unit = productUnitOf(row['unit']);
    return {
      nameEn: text(row['nameEn']),
      nameAr: text(row['nameAr']),
      sku: text(row['sku']) ?? '',
      qty: Math.trunc(numberOr(row['qty'], 0)),
      ...(unit !== null ? { unit } : {}),
      lineTotalMinor: Math.trunc(numberOr(row['lineTotalMinor'], 0)),
    };
  });
}

/**
 * Overlay a runtime receipt snapshot over the mapped DTO. Snapshot values
 * win; only absent/invalid fields fall back to the typed mapping. A pending
 * receipt-number marker (`__BH_PENDING_RECEIPT_NO__`) is never shown.
 */
function overlaySnapshot(
  base: ReceiptDto,
  snapshot: Record<string, unknown>,
): ReceiptDto {
  const shop = asRecord(snapshot['shop']);
  const snapshotReceiptNo = text(snapshot['receiptNo']);
  const items = snapshotItems(snapshot['items']);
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
  };
}

/** Map one completed sale to the receipt DTO the renderers consume. */
export function saleToReceiptDto(sale: SaleDto): ReceiptDto {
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
): ReceiptDto {
  const snapshot = asRecord(refund.receiptSnapshot);
  const enriched =
    snapshot !== null
      ? overlaySnapshot(saleToReceiptDto(sale), snapshot)
      : saleToReceiptDto(sale);
  const base = shop ? withShopOverride(enriched, shop) : enriched;
  return {
    ...base,
    receiptNo: refund.receiptSnapshot?.receiptNo ?? base.receiptNo,
    businessDate: text(refund.businessDate) ?? base.businessDate,
    createdAt: text(refund.createdAt) ?? base.createdAt,
    currency: currencyOf(refund.paymentCurrency, base.currency),
    paymentMethod: methodOf(refund.paymentMethod, base.paymentMethod),
    totalDueMinor: nullableNumber(refund.totalDueMinor) ?? base.totalDueMinor,
    tenderedMinor: null,
    changeMinor: null,
    isRefund: true,
  };
}

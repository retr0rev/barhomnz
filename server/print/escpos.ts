/**
 * ESC/POS receipt builders (v3, Feature 1) — pure Buffer producers.
 *
 * Everything here is side-effect free: callers hand in plain sale/shop/
 * report data and get back the exact bytes to write to the printer.
 * Text is laid out as plain lines (with the configured column width),
 * then encoded at the very end:
 *
 * - `cp1256` (default): `ESC t <codepage>` (default 22) followed by
 *   Windows-1256 bytes (iconv-lite). Arabic text is shaped with
 *   `arabic-reshaper` + `bidi-js` for visual ordering, then normalized
 *   back from presentation forms (`NFKC`) because cp1256 has no glyphs
 *   for U+FE70..U+FEFC — this keeps the shaped visual order while every
 *   letter remains encodable.
 * - `utf8`: no `ESC t`, just UTF-8 bytes of the shaped (presentation
 *   form) visual-order text, for printers with UTF-8 support.
 *
 * Common control sequences: init `ESC @`, alignment `ESC a n` (0 left,
 * 1 center, 2 right), bold `ESC E n`, cut `GS V 66 00`
 * (`1D 56 66 00`) and the drawer kick `ESC p 0 25 250`
 * (`1B 70 00 19 FA`).
 */
import iconv from 'iconv-lite';
// @ts-expect-error arabic-reshaper ships no type declarations
import arabicReshaperModule from 'arabic-reshaper';
import bidiFactory, { type Bidi } from 'bidi-js';
import type { CurrencyCode } from '../../shared/types';

export type PrinterEncoding = 'cp1256' | 'utf8';

export interface EscPosOptions {
  /** Text encoding; defaults to `cp1256`. */
  encoding?: PrinterEncoding;
  /** Code page number emitted via `ESC t` for cp1256; defaults to 22. */
  codepage?: number;
  /** Line width in columns; defaults to 42 (clamped 32..64). */
  cols?: number;
  /** Append the cash-drawer kick before the cut. */
  openDrawer?: boolean;
  /** Emit a QR hint line on receipts. */
  showQr?: boolean;
}

export interface EscPosShop {
  nameAr?: string | null;
  nameEn?: string | null;
  tagline?: string | null;
  address?: string | null;
  phone?: string | null;
  taxNumber?: string | null;
  footer?: string | null;
}

export interface ReceiptSaleItem {
  nameAr?: string | null;
  nameEn?: string | null;
  sku?: string | null;
  qty: number;
  unit?: string | null;
  unitPriceMinor?: number | null;
  lineTotalMinor: number;
  promoDiscountMinor?: number | null;
  promoNote?: string | null;
}

export interface ReceiptSalePayment {
  method: string;
  currency?: string | null;
  amountMinor: number;
  tenderedMinor?: number | null;
  changeMinor?: number | null;
  /** Invoice-currency share for cross-currency payment rows. */
  appliedInvoiceMinor?: number | null;
  shamcashReceiptNo?: string | null;
  reference?: string | null;
}

export interface ReceiptSaleData {
  receiptNo: string;
  businessDate?: string | null;
  businessTime?: string | null;
  createdAt?: string | null;
  currency: CurrencyCode | string;
  status?: string | null;
  exchangeRate?: string | number | null;
  /** Subtotal in the sale currency (minor units). */
  convertedSubtotalMinor?: number | null;
  subtotalUsdCents?: number | null;
  discountPaymentMinor?: number | null;
  discountUsdCents?: number | null;
  promoDiscountPaymentMinor?: number | null;
  promoDiscountUsdCents?: number | null;
  promoNote?: string | null;
  taxPaymentMinor?: number | null;
  taxUsdCents?: number | null;
  taxInclusive?: boolean | null;
  totalDueMinor: number;
  netUsdCents?: number | null;
  /** Explicit USD equivalent (cents); falls back to `netUsdCents`. */
  usdEquivalentMinor?: number | null;
  tenderedMinor?: number | null;
  changeMinor?: number | null;
  shamcashReceiptNo?: string | null;
  seller?: string | null;
  cashier?: string | null;
  note?: string | null;
  items: readonly ReceiptSaleItem[];
  payments?: readonly ReceiptSalePayment[];
  footer?: string | null;
  taxNumber?: string | null;
}

export interface EscPosCurrencyAmounts {
  USD?: number;
  TL?: number;
  SYP?: number;
}

export interface EscPosBucket {
  cash: number;
  shamcash: number;
}

export interface EscPosBuckets {
  USD?: EscPosBucket;
  TL?: EscPosBucket;
  SYP?: EscPosBucket;
}

export interface EscPosShiftReport {
  kind: 'x' | 'z';
  shift?: {
    id: number;
    businessDate?: string | null;
    status?: string | null;
    openedAt?: string | null;
    closedAt?: string | null;
    openedBy?: string | null;
    closedBy?: string | null;
    notes?: string | null;
  };
  generatedAt?: string | null;
  totals?: {
    salesCount?: number;
    grossSalesUsdCents?: number;
    discountsUsdCents?: number;
    refundsUsdCents?: number;
    expensesUsdCents?: number;
    netSalesUsdCents?: number;
    promoDiscountsUsdCents?: number;
  };
  paymentTotals?: ReadonlyArray<{
    method: string;
    currency: string;
    amountMinor: number;
    count: number;
  }>;
  cashMovements?: {
    payIn?: EscPosCurrencyAmounts;
    payOut?: EscPosCurrencyAmounts;
    drop?: EscPosCurrencyAmounts;
    noSaleCount?: number;
  };
  opening?: EscPosCurrencyAmounts;
  expected?: EscPosBuckets;
  counted?: EscPosBuckets | null;
  variance?: EscPosBuckets | null;
  notes?: string | null;
  /** Human-readable Arabic report text (printed as a trailing block). */
  text?: string | null;
}

interface ResolvedOptions {
  encoding: PrinterEncoding;
  codepage: number;
  cols: number;
  openDrawer: boolean;
  showQr: boolean;
}

const CURRENCY_ORDER: readonly CurrencyCode[] = ['USD', 'TL', 'SYP'];

const METHOD_LABELS: Record<string, string> = {
  cash: 'نقدي',
  shamcash: 'شام كاش',
  card: 'بطاقة',
  wallet: 'محفظة',
  credit: 'رصيد',
  points: 'نقاط',
};

/** Drawer kick pulse: `ESC p 0 25 250`. */
export function drawerKickBytes(): Buffer {
  return Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);
}

/** Initialize + select code page for cp1256 (callers may inspect bytes). */
export function initBytes(options: EscPosOptions = {}): Buffer {
  const resolved = resolveOptions(options);
  if (resolved.encoding === 'cp1256') {
    return Buffer.from([0x1b, 0x40, 0x1b, 0x74, resolved.codepage]);
  }
  return Buffer.from([0x1b, 0x40]);
}

/** Paper cut `GS V 66 00`. */
export function cutBytes(): Buffer {
  return Buffer.from([0x1d, 0x56, 0x66, 0x00]);
}

function resolveOptions(options?: EscPosOptions): ResolvedOptions {
  const encoding: PrinterEncoding = options?.encoding === 'utf8' ? 'utf8' : 'cp1256';
  const rawCodepage = options?.codepage;
  const codepage =
    typeof rawCodepage === 'number' && Number.isInteger(rawCodepage) && rawCodepage >= 0 && rawCodepage <= 255
      ? rawCodepage
      : 22;
  const rawCols = options?.cols;
  const cols =
    typeof rawCols === 'number' && Number.isInteger(rawCols)
      ? Math.min(64, Math.max(32, rawCols))
      : 42;
  return {
    encoding,
    codepage,
    cols,
    openDrawer: options?.openDrawer === true,
    showQr: options?.showQr === true,
  };
}

/* ----------------------------- Arabic shaping ---------------------------- */

interface ArabicReshaperModule {
  convertArabic(text: string): string;
}

const reshaper: ArabicReshaperModule = ((arabicReshaperModule as unknown as {
  default?: ArabicReshaperModule;
}).default ?? (arabicReshaperModule as unknown as ArabicReshaperModule));

let bidi: Bidi | null = null;

const RTL_CHAR_PATTERN = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RTL_HINT_PATTERN = /[\u0590-\u08FF\uFB50-\uFEFF]/;
const NEUTRAL_PATTERN = /[\s:.\-()[\]/\\]/;

function isRtlChar(ch: string): boolean {
  return RTL_CHAR_PATTERN.test(ch);
}

function isNeutralChar(ch: string): boolean {
  return NEUTRAL_PATTERN.test(ch);
}

/**
 * Shape Arabic text for a left-to-right ESC/POS printer.
 *
 * `arabic-reshaper` converts Arabic letters to contextual presentation
 * forms; only contiguous RTL phrases are then visually reordered with
 * `bidi-js` (isolated RTL runs), so ASCII values, dates and amounts that
 * share a receipt line with an Arabic label stay in logical order.
 */
export function shapeArabic(text: string): string {
  if (!text) return text;
  let reshaped: string;
  try {
    reshaped = reshaper.convertArabic(text);
  } catch {
    return text;
  }
  if (!RTL_HINT_PATTERN.test(reshaped)) return reshaped;
  try {
    bidi ??= bidiFactory();
    const chars = Array.from(reshaped);
    const out: string[] = [];
    let index = 0;
    while (index < chars.length) {
      if (!isRtlChar(chars[index])) {
        out.push(chars[index]);
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < chars.length) {
        if (isRtlChar(chars[end])) {
          end += 1;
          continue;
        }
        if (isNeutralChar(chars[end])) {
          let lookahead = end;
          while (lookahead < chars.length && isNeutralChar(chars[lookahead])) lookahead += 1;
          if (lookahead < chars.length && isRtlChar(chars[lookahead])) {
            end = lookahead;
            continue;
          }
        }
        break;
      }
      // Fold a trailing colon into the phrase so it lands on the left in
      // visual order (e.g. "المبيعات:").
      if (end < chars.length && chars[end] === ':') end += 1;
      const run = chars.slice(index, end).join('');
      const levels = bidi.getEmbeddingLevels(run, 'rtl');
      out.push(bidi.getReorderedString(run, levels));
      index = end;
    }
    return out.join('');
  } catch {
    return reshaped;
  }
}

/** Encode one string of text for the configured printer encoding. */
export function encodeEscPosText(text: string, options?: EscPosOptions): Buffer {
  const { encoding } = resolveOptions(options);
  if (encoding === 'utf8') {
    return Buffer.from(shapeArabic(text), 'utf8');
  }
  // cp1256 has no presentation-form glyphs: NFKC maps them back to the
  // base Arabic letters while keeping the visual order produced above.
  const shaped = shapeArabic(text).normalize('NFKC');
  return iconv.encode(shaped, 'cp1256');
}

/* ------------------------------- Formatting ------------------------------ */

function groupThousands(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Format minor units with a currency symbol (`SYP` has 0 decimals). */
export function formatEscPosAmount(minor: number, currency: string): string {
  const value = Number.isFinite(minor) ? Math.trunc(minor) : 0;
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (currency === 'SYP') {
    return `${sign}SYP ${groupThousands(String(abs))}`;
  }
  const intPart = String(Math.floor(abs / 100));
  const frac = String(abs % 100).padStart(2, '0');
  const body = `${groupThousands(intPart)}.${frac}`;
  // ASCII-safe currency labels: cp1256 has no glyph for the lira sign.
  if (currency === 'USD') return `${sign}$${body}`;
  if (currency === 'TL') return `${sign}TL ${body}`;
  return `${sign}${body} ${currency}`;
}

function textValue(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function wrapLine(text: string, cols: number): string[] {
  const out: string[] = [];
  for (const paragraph of String(text ?? '').split(/\r?\n/)) {
    if (paragraph.length <= cols) {
      out.push(paragraph);
      continue;
    }
    let remaining = paragraph;
    while (remaining.length > cols) {
      let cut = remaining.lastIndexOf(' ', cols);
      if (cut < Math.floor(cols / 2)) cut = cols;
      out.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    out.push(remaining);
  }
  return out.length > 0 ? out : [''];
}

function centered(text: string, cols: number): string {
  const length = text.length;
  if (length >= cols) return text;
  const pad = Math.floor((cols - length) / 2);
  return `${' '.repeat(Math.max(0, pad))}${text}`;
}

function leftRight(left: string, right: string, cols: number): string {
  const r = String(right);
  const maxLeft = Math.max(0, cols - r.length - 1);
  const l = left.length > maxLeft ? left.slice(0, maxLeft) : left;
  const gap = Math.max(1, cols - l.length - r.length);
  return `${l}${' '.repeat(gap)}${r}`;
}

/* ------------------------------ Byte builder ----------------------------- */

class EscPosBuilder {
  private readonly chunks: Buffer[] = [];

  constructor(private readonly options: ResolvedOptions) {}

  private get cols(): number {
    return this.options.cols;
  }

  raw(...bytes: number[]): this {
    this.chunks.push(Buffer.from(bytes));
    return this;
  }

  init(): this {
    if (this.options.encoding === 'cp1256') {
      this.raw(0x1b, 0x40, 0x1b, 0x74, this.options.codepage);
    } else {
      this.raw(0x1b, 0x40);
    }
    return this;
  }

  align(alignment: 0 | 1 | 2): this {
    this.raw(0x1b, 0x61, alignment);
    return this;
  }

  bold(on: boolean): this {
    this.raw(0x1b, 0x45, on ? 1 : 0);
    return this;
  }

  /** Emit one already-composed line with explicit alignment + bold. */
  line(text: string, align: 0 | 1 | 2 = 0, bold = false): this {
    this.align(align);
    this.bold(bold);
    this.chunks.push(encodeEscPosText(text, this.options));
    this.raw(0x0a);
    return this;
  }

  /** Wrap + emit plain text at the given alignment. */
  text(text: string, align: 0 | 1 | 2 = 0, bold = false): this {
    for (const line of wrapLine(text, this.cols)) {
      this.line(line, align, bold);
    }
    return this;
  }

  centered(text: string, bold = false): this {
    if (!text) return this;
    return this.text(centered(text, this.cols), 1, bold);
  }

  pair(left: string, right: string, bold = false): this {
    return this.line(leftRight(left, right, this.cols), 0, bold);
  }

  separator(char = '-'): this {
    return this.line(char.repeat(this.cols), 0, false);
  }

  header(shop: EscPosShop | null | undefined): this {
    const s = shop ?? {};
    const nameAr = textValue(s.nameAr);
    const nameEn = textValue(s.nameEn);
    if (nameAr) this.centered(nameAr, true);
    if (nameEn && nameEn !== nameAr) this.centered(nameEn, true);
    const tagline = textValue(s.tagline);
    if (tagline) this.centered(tagline);
    const address = textValue(s.address);
    if (address) this.centered(address);
    const phone = textValue(s.phone);
    if (phone) this.centered(`هاتف: ${phone}`);
    const taxNumber = textValue(s.taxNumber);
    if (taxNumber) this.centered(`الرقم الضريبي: ${taxNumber}`);
    return this;
  }

  finish(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

function appendFinish(builder: EscPosBuilder, options: ResolvedOptions): Buffer {
  if (options.openDrawer) {
    builder.raw(
      ...Array.from(drawerKickBytes()),
    );
  }
  builder.raw(0x1d, 0x56, 0x66, 0x00);
  return builder.finish();
}

/* ------------------------------- Builders -------------------------------- */

/** Build the ESC/POS bytes for one customer receipt. */
export function buildReceiptEscPos(
  saleData: ReceiptSaleData,
  shop?: EscPosShop | null,
  opts?: EscPosOptions,
): Buffer {
  const options = resolveOptions(opts);
  const b = new EscPosBuilder(options);
  b.init();
  b.header(shop);

  b.separator('-');
  b.pair('رقم الفاتورة', String(saleData.receiptNo ?? ''));
  const dateText = [textValue(saleData.businessDate), textValue(saleData.businessTime)]
    .filter(Boolean)
    .join(' ');
  if (dateText) b.pair('التاريخ', dateText);
  else if (saleData.createdAt) b.pair('التاريخ', String(saleData.createdAt));
  const seller = textValue(saleData.seller) || textValue(saleData.cashier);
  if (seller) b.pair('البائع', seller);
  if (saleData.status === 'refunded') {
    b.centered('فاتورة مرتجعة', false);
  }
  b.separator('-');

  const currency = String(saleData.currency ?? 'USD');
  for (const item of saleData.items ?? []) {
    const name = textValue(item.nameAr) || textValue(item.nameEn) || textValue(item.sku) || '-';
    b.text(name, 0, false);
    const qty = Number.isFinite(item.qty) ? item.qty : 0;
    const unit = textValue(item.unit);
    const unitPrice =
      item.unitPriceMinor ?? (qty > 0 ? Math.floor(item.lineTotalMinor / qty) : item.lineTotalMinor);
    const qtyLabel = unit ? `${qty} ${unit}` : `${qty}`;
    b.pair(`  ${qtyLabel} × ${formatEscPosAmount(unitPrice, currency)}`, formatEscPosAmount(item.lineTotalMinor, currency));
    const promo = item.promoDiscountMinor ?? 0;
    if (promo > 0) {
      b.pair('  خصم عرض', `-${formatEscPosAmount(promo, currency)}`);
      const promoNote = textValue(item.promoNote);
      if (promoNote) b.text(`  ${promoNote}`, 0, false);
    }
  }
  b.separator('-');

  const subtotal =
    saleData.convertedSubtotalMinor ??
    saleData.subtotalUsdCents ??
    saleData.totalDueMinor + (saleData.discountPaymentMinor ?? 0);
  b.pair('المجموع الفرعي', formatEscPosAmount(subtotal, currency));
  const discount = saleData.discountPaymentMinor ?? 0;
  if (discount > 0) {
    b.pair('الخصم', `-${formatEscPosAmount(discount, currency)}`);
  }
  const promoDiscount = saleData.promoDiscountPaymentMinor ?? 0;
  if (promoDiscount > 0) {
    b.pair('  عروض ترويجية', `-${formatEscPosAmount(promoDiscount, currency)}`);
    const promoNote = textValue(saleData.promoNote);
    if (promoNote) b.text(`  ${promoNote}`, 0, false);
  }
  const tax = saleData.taxPaymentMinor ?? 0;
  if (tax > 0) {
    b.pair(saleData.taxInclusive ? 'الضريبة (شاملة)' : 'الضريبة', formatEscPosAmount(tax, currency));
  }
  b.pair('الإجمالي', formatEscPosAmount(saleData.totalDueMinor ?? 0, currency), true);

  if (currency !== 'USD') {
    const usd = saleData.usdEquivalentMinor ?? saleData.netUsdCents;
    if (typeof usd === 'number') {
      b.pair('ما يعادل بالدولار', formatEscPosAmount(usd, 'USD'));
    }
  }
  if (currency !== 'USD' && saleData.exchangeRate !== null && saleData.exchangeRate !== undefined && String(saleData.exchangeRate).trim() !== '') {
    b.pair('سعر الصرف', `1 USD = ${String(saleData.exchangeRate)} ${currency}`);
  }

  const payments = saleData.payments ?? [];
  if (payments.length > 0) {
    b.separator('-');
    b.line('المدفوعات:', 0, true);
    for (const payment of payments) {
      const method = METHOD_LABELS[payment.method] ?? payment.method;
      const rowCurrency = textValue(payment.currency) || currency;
      b.pair(`${method} (${rowCurrency})`, formatEscPosAmount(payment.amountMinor, rowCurrency));
      if (
        rowCurrency !== currency &&
        typeof payment.appliedInvoiceMinor === 'number' &&
        payment.appliedInvoiceMinor !== payment.amountMinor
      ) {
        b.pair('  يعادل بالفاتورة', formatEscPosAmount(payment.appliedInvoiceMinor, currency));
      }
      if (typeof payment.changeMinor === 'number' && payment.changeMinor > 0) {
        b.pair('  الباقي', formatEscPosAmount(payment.changeMinor, rowCurrency));
      }
      const receiptNo = textValue(payment.shamcashReceiptNo);
      if (receiptNo) b.text(`  رقم شام كاش: ${receiptNo}`, 0, false);
      const reference = textValue(payment.reference);
      if (reference) b.text(`  مرجع: ${reference}`, 0, false);
    }
  } else if (typeof saleData.tenderedMinor === 'number') {
    b.separator('-');
    b.pair('المدفوع', formatEscPosAmount(saleData.tenderedMinor, currency));
    if (typeof saleData.changeMinor === 'number') {
      b.pair('الباقي', formatEscPosAmount(saleData.changeMinor, currency));
    }
  }

  const note = textValue(saleData.note);
  if (note) {
    b.separator('-');
    b.line('ملاحظات:', 0, true);
    b.text(note, 0, false);
  }

  if (options.showQr) {
    const payload = [
      'BH',
      String(saleData.receiptNo ?? ''),
      textValue(saleData.businessDate),
      currency,
      String(saleData.totalDueMinor ?? 0),
      textValue(shop?.nameEn) || textValue(shop?.nameAr),
    ].join('|');
    b.separator('-');
    b.centered('رمز QR للفاتورة', false);
    b.text(`QR: ${payload}`, 1, false);
  }

  const footer = textValue(saleData.footer) || textValue(shop?.footer);
  if (footer) {
    b.separator('-');
    b.text(footer, 1, false);
  } else {
    b.separator('-');
    b.centered('شكراً لزيارتكم', false);
  }

  return appendFinish(b, options);
}

/** Build the ESC/POS bytes for an X or Z shift report. */
export function buildShiftReportEscPos(
  report: EscPosShiftReport,
  shop?: EscPosShop | null,
  opts?: EscPosOptions,
): Buffer {
  const options = resolveOptions(opts);
  const b = new EscPosBuilder(options);
  b.init();
  b.header(shop);

  b.separator('=');
  const title = report.kind === 'z' ? 'تقرير إغلاق الصندوق (Z)' : 'تقرير وردية (X)';
  b.centered(title, true);
  const shift = report.shift;
  if (shift) {
    b.pair('رقم الوردية', String(shift.id));
    if (shift.businessDate) b.pair('تاريخ العمل', String(shift.businessDate));
    if (shift.status) {
      b.pair('الحالة', shift.status === 'open' ? 'مفتوحة' : 'مغلقة');
    }
    if (shift.openedAt) {
      b.pair('فُتحت', `${shift.openedAt}${shift.openedBy ? ` — ${shift.openedBy}` : ''}`);
    }
    if (shift.closedAt || shift.closedBy) {
      b.pair('أُغلقت', `${shift.closedAt ?? '—'}${shift.closedBy ? ` — ${shift.closedBy}` : ''}`);
    }
  }
  if (report.generatedAt) b.pair('تاريخ الإصدار', String(report.generatedAt));
  b.separator('-');

  const totals = report.totals ?? {};
  b.line('المبيعات:', 0, true);
  b.pair('عدد الفواتير', String(totals.salesCount ?? 0));
  b.pair('إجمالي المبيعات', formatEscPosAmount(totals.grossSalesUsdCents ?? 0, 'USD'));
  b.pair('الخصومات', formatEscPosAmount(totals.discountsUsdCents ?? 0, 'USD'));
  if ((totals.promoDiscountsUsdCents ?? 0) > 0) {
    b.pair('خصومات العروض', formatEscPosAmount(totals.promoDiscountsUsdCents ?? 0, 'USD'));
  }
  b.pair('المرتجعات', formatEscPosAmount(totals.refundsUsdCents ?? 0, 'USD'));
  b.pair('المصروفات', formatEscPosAmount(totals.expensesUsdCents ?? 0, 'USD'));
  b.pair('صافي المبيعات', formatEscPosAmount(totals.netSalesUsdCents ?? 0, 'USD'), true);

  b.separator('-');
  b.line('المدفوعات:', 0, true);
  if ((report.paymentTotals ?? []).length === 0) {
    b.text('لا توجد مدفوعات', 0, false);
  } else {
    for (const payment of report.paymentTotals ?? []) {
      const label = METHOD_LABELS[payment.method] ?? payment.method;
      b.pair(
        `${label} ${payment.currency} (${payment.count})`,
        formatEscPosAmount(payment.amountMinor, payment.currency),
      );
    }
  }

  b.separator('-');
  b.line('حركة النقد:', 0, true);
  const movements = report.cashMovements ?? {};
  for (const currency of CURRENCY_ORDER) {
    b.pair(
      `إيداع ${currency}`,
      formatEscPosAmount(movements.payIn?.[currency] ?? 0, currency),
    );
    b.pair(
      `سحب ${currency}`,
      formatEscPosAmount(movements.payOut?.[currency] ?? 0, currency),
    );
    b.pair(
      `توريد للخزنة ${currency}`,
      formatEscPosAmount(movements.drop?.[currency] ?? 0, currency),
    );
  }
  b.pair('فتح الدرج بدون بيع', String(movements.noSaleCount ?? 0));

  b.separator('-');
  b.line('الرصيد الافتتاحي:', 0, true);
  for (const currency of CURRENCY_ORDER) {
    b.pair(currency, formatEscPosAmount(report.opening?.[currency] ?? 0, currency));
  }

  b.separator('-');
  b.line('المتوقع:', 0, true);
  for (const currency of CURRENCY_ORDER) {
    const bucket = report.expected?.[currency] ?? { cash: 0, shamcash: 0 };
    b.pair(
      `${currency} نقدي`,
      formatEscPosAmount(bucket.cash, currency),
    );
    b.pair(
      `${currency} شام كاش`,
      formatEscPosAmount(bucket.shamcash, currency),
    );
  }

  if (report.counted) {
    b.separator('-');
    b.line('المعدود:', 0, true);
    for (const currency of CURRENCY_ORDER) {
      const bucket = report.counted[currency] ?? { cash: 0, shamcash: 0 };
      b.pair(`${currency} نقدي`, formatEscPosAmount(bucket.cash, currency));
      b.pair(`${currency} شام كاش`, formatEscPosAmount(bucket.shamcash, currency));
    }
  }
  if (report.variance) {
    b.separator('-');
    b.line('الفرق:', 0, true);
    for (const currency of CURRENCY_ORDER) {
      const bucket = report.variance[currency] ?? { cash: 0, shamcash: 0 };
      b.pair(`${currency} نقدي`, formatEscPosAmount(bucket.cash, currency));
      b.pair(`${currency} شام كاش`, formatEscPosAmount(bucket.shamcash, currency));
    }
  }

  const notes = textValue(report.notes) || textValue(shift?.notes);
  if (notes) {
    b.separator('-');
    b.line('ملاحظات:', 0, true);
    b.text(notes, 0, false);
  }

  const reportText = typeof report.text === 'string' ? report.text.trim() : '';
  if (reportText) {
    b.separator('=');
    b.text(reportText, 0, false);
  }

  return appendFinish(b, options);
}

/** Build the ESC/POS bytes for a short test receipt. */
export function buildTestReceiptEscPos(
  shop?: EscPosShop | null,
  opts?: EscPosOptions,
): Buffer {
  const options = resolveOptions(opts);
  const b = new EscPosBuilder(options);
  b.init();
  b.header(shop);
  b.separator('-');
  b.centered('إيصال تجريبي', true);
  b.centered('Test Receipt', false);
  b.separator('-');
  b.centered('الطابعة تعمل بشكل صحيح', false);
  b.centered('Printer is working', false);
  b.separator('-');
  const now = new Date();
  const date = now.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
  b.pair('التاريخ', date);
  b.pair('العرض', `${options.cols} cols`);
  b.pair('الترميز', options.encoding);
  const footer = textValue(shop?.footer);
  if (footer) {
    b.separator('-');
    b.text(footer, 1, false);
  }
  return appendFinish(b, options);
}

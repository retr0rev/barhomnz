/**
 * Thermal 80mm receipt HTML + print (Task 13, spec §8.6).
 *
 * `receiptHtml` renders a complete standalone HTML document from the
 * immutable `ReceiptDto` snapshot, so a reprint renders identically after
 * later catalog edits. It deliberately imports no i18n catalog: a printed
 * receipt is a physical artifact for the customer, so labels and the
 * thank-you footer are bilingual static text (callers may override the
 * footer via `opts.footerText`).
 *
 * Shop-header fields are read from the frozen `ReceiptDto.shop` snapshot
 * (snake_case `ShopSnapshot` keys — the shape the sales/refunds API freezes
 * at transaction time; review M5). Flat `shopNameEn` / `shopNameAr` /
 * `shopPhone` / `shopAddress` fields remain as a fallback for older DTOs,
 * and the module finally falls back to the settings defaults (`Barhomnz` /
 * `برهومنز`).
 *
 * Refund variant: pass `kind: 'refund'` (opts win over `dto.isRefund`).
 * Task 14 wiring: build the refund `ReceiptDto` from the original sale
 * snapshot, set `isRefund: true` and/or pass `kind: 'refund'`, and pass
 * `originalReceiptNo` when the original receipt number is known. The
 * `ReceiptDto` type currently has no original-receipt-number field, so
 * the header renders the REFUND/استرداد banner without a reference line
 * unless one is supplied via opts (or a defensive runtime field).
 */
import type { CurrencyCode, ReceiptDto } from '../../shared/types';
import { formatMoneyMinor } from './format';

/** Sale vs refund rendering variant for one receipt. */
export type ReceiptKind = 'sale' | 'refund';

export interface ReceiptHtmlOptions {
  /** UI language for `<html lang/dir>` and number grouping. Default 'en'. */
  lang?: 'en' | 'ar';
  /**
   * Refund variant selector. When provided it wins over `dto.isRefund`;
   * when omitted the DTO flag decides. For Task 14 (refund receipts).
   */
  kind?: ReceiptKind;
  /** Full footer override; takes precedence over the bilingual default. */
  footerText?: string;
  /**
   * When false, render a single-language footer picked by `lang`.
   * Default true (bilingual static footer — receipts are physical).
   */
  showBothLangs?: boolean;
  /** Original sale receipt number, shown on the refund variant when known. */
  originalReceiptNo?: string;
}

/** Alias for call sites that read better with "print" wording. */
export type ReceiptPrintOptions = ReceiptHtmlOptions;

const DEFAULT_SHOP_NAME_EN = 'Barhomnz';
const DEFAULT_SHOP_NAME_AR = 'برهومنز';
const DEFAULT_FOOTER = 'شكراً لزيارتكم · Thank you';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

interface ResolvedShop {
  nameAr: string;
  nameEn: string;
  phone: string | null;
  addresses: string[];
}

function resolveShop(dto: ReceiptDto): ResolvedShop {
  const raw = dto as unknown as Record<string, unknown>;
  // `dto.shop` is the typed, snake_case snapshot frozen at sale time.
  const shop = dto.shop;
  const nameAr = nonEmpty(shop?.shop_name_ar) ?? nonEmpty(raw['shopNameAr']) ?? DEFAULT_SHOP_NAME_AR;
  const nameEn = nonEmpty(shop?.shop_name_en) ?? nonEmpty(raw['shopNameEn']) ?? DEFAULT_SHOP_NAME_EN;
  const phone = nonEmpty(shop?.shop_phone) ?? nonEmpty(raw['shopPhone']);
  const addressCandidates: unknown[] = [
    shop?.shop_address_ar,
    shop?.shop_address_en,
    raw['shopAddressAr'],
    raw['shopAddressEn'],
    raw['shopAddress'],
  ];
  const addresses: string[] = [];
  for (const candidate of addressCandidates) {
    const text = nonEmpty(candidate);
    if (text !== null && !addresses.includes(text)) {
      addresses.push(text);
    }
  }
  return { nameAr, nameEn, phone, addresses };
}

interface ResolvedMetaDate {
  /** Combined `date time` line (store-local time when frozen, review M4). */
  text: string | null;
  /** Store timezone shown small beside the timestamp, when the DTO has one. */
  timeZone: string | null;
}

function resolveMetaDate(dto: ReceiptDto): ResolvedMetaDate {
  const raw = dto as unknown as Record<string, unknown>;
  const businessDate = nonEmpty(raw['businessDate']) ?? nonEmpty(raw['date']);
  const createdAt = nonEmpty(raw['createdAt']);
  // Store-local wall clock frozen at sale time wins over the UTC createdAt
  // slice; older snapshots have no `businessTime` and keep the old fallback.
  const businessTime = nonEmpty(raw['businessTime']);
  const timePart =
    businessTime !== null && /^\d{2}:\d{2}$/.test(businessTime)
      ? businessTime
      : createdAt !== null && /^\d{2}:\d{2}$/.test(createdAt.slice(11, 16))
        ? createdAt.slice(11, 16)
        : null;
  const datePart =
    businessDate ??
    (createdAt !== null && /^\d{4}-\d{2}-\d{2}$/.test(createdAt.slice(0, 10))
      ? createdAt.slice(0, 10)
      : null);
  const parts = [datePart, timePart].filter((part): part is string => part !== null);
  const timeZone = timePart !== null ? nonEmpty(raw['timeZone']) : null;
  return {
    text: parts.length > 0 ? parts.join(' ') : null,
    timeZone,
  };
}

/** Render the complete standalone 80mm thermal receipt document. */
export function receiptHtml(dto: ReceiptDto, opts: ReceiptHtmlOptions = {}): string {
  const lang = opts.lang === 'ar' ? 'ar' : 'en';
  const dir = lang === 'ar' ? 'rtl' : 'ltr';
  const raw = dto as unknown as Record<string, unknown>;
  const shop = resolveShop(dto);
  const isRefund =
    opts.kind !== undefined
      ? opts.kind === 'refund'
      : raw['isRefund'] === true || raw['kind'] === 'refund';
  const currency: CurrencyCode =
    raw['currency'] === 'TL' || raw['currency'] === 'SYP' || raw['currency'] === 'USD'
      ? (raw['currency'] as CurrencyCode)
      : 'USD';
  const items = Array.isArray(dto.items) ? dto.items : [];
  const discountMinor = finiteNumber(raw['discountPaymentMinor']) ?? 0;
  const convertedSubtotalMinor =
    finiteNumber(raw['convertedSubtotalMinor']) ??
    items.reduce((sum, item) => sum + (finiteNumber(item.lineTotalMinor) ?? 0), 0) +
      discountMinor;
  const totalDueMinor =
    finiteNumber(raw['totalDueMinor']) ?? convertedSubtotalMinor - discountMinor;
  const rateUnitsPerUsd = nonEmpty(raw['rateUnitsPerUsd']);
  const originalReceiptNo =
    nonEmpty(opts.originalReceiptNo) ??
    nonEmpty(raw['originalReceiptNo']) ??
    nonEmpty(raw['refundForReceiptNo']);
  const footerText = nonEmpty(opts.footerText) ??
    (opts.showBothLangs === false
      ? lang === 'ar'
        ? 'شكراً لزيارتكم'
        : 'Thank you'
      : DEFAULT_FOOTER);
  const receiptNo = nonEmpty(raw['receiptNo']) ?? '';
  const metaDate = resolveMetaDate(dto);
  const itemBlocks = items.map((item) => {
    const nameAr = nonEmpty(item.nameAr);
    const nameEn = nonEmpty(item.nameEn);
    const sku = typeof item.sku === 'string' ? item.sku : '';
    const primary = nameAr ?? nameEn ?? sku;
    const secondary =
      nameAr !== null && nameEn !== null && nameAr !== nameEn ? nameEn : null;
    const lines: string[] = [
      `<div class="item-primary" dir="auto">${escapeHtml(primary)}</div>`,
    ];
    if (secondary !== null) {
      lines.push(`<div class="item-secondary" dir="auto">${escapeHtml(secondary)}</div>`);
    }
    lines.push(
      `<div class="item-row"><span class="sku-qty">${escapeHtml(sku)} × ${escapeHtml(String(item.qty))}</span>` +
        `<span class="amount">${escapeHtml(formatMoneyMinor(item.lineTotalMinor ?? 0, currency, lang))}</span></div>`,
    );
    return `<div class="item">${lines.join('\n')}</div>`;
  });

  const totalBlocks: string[] = [
    `<div class="row"><span class="label">Subtotal · المجموع الفرعي</span>` +
      `<span class="value">${escapeHtml(formatMoneyMinor(convertedSubtotalMinor, currency, lang))}</span></div>`,
  ];
  if (discountMinor > 0) {
    totalBlocks.push(
      `<div class="row"><span class="label">Discount · خصم</span>` +
        `<span class="value">−${escapeHtml(formatMoneyMinor(discountMinor, currency, lang))}</span></div>`,
    );
  }
  totalBlocks.push(
    `<div class="row total"><span class="label">TOTAL DUE · المبلغ المستحق</span>` +
      `<span class="value">${escapeHtml(formatMoneyMinor(totalDueMinor, currency, lang))}</span></div>`,
  );
  if (currency !== 'USD' && rateUnitsPerUsd !== null) {
    totalBlocks.push(
      `<div class="row"><span class="label">Rate · سعر الصرف</span>` +
        `<span class="value">USD 1 = ${escapeHtml(rateUnitsPerUsd)} ${escapeHtml(currency)}</span></div>`,
    );
  }
  if (currency !== 'USD') {
    const subtotalUsdCents = finiteNumber(raw['subtotalUsdCents']);
    if (subtotalUsdCents !== null) {
      totalBlocks.push(
        `<div class="row"><span class="label">Subtotal (USD) · المجموع بالدولار</span>` +
          `<span class="value">${escapeHtml(formatMoneyMinor(subtotalUsdCents, 'USD', lang))}</span></div>`,
      );
    }
  }

  const paymentBlocks: string[] = [];
  if (dto.paymentMethod === 'shamcash') {
    paymentBlocks.push(`<div class="payment-method">ShamCash · شام كاش</div>`);
    const shamcashNo = nonEmpty(raw['shamcashReceiptNo']);
    if (shamcashNo !== null) {
      paymentBlocks.push(
        `<div class="row"><span class="label">ShamCash receipt no. · رقم إيصال شام كاش</span>` +
          `<span class="value">${escapeHtml(shamcashNo)}</span></div>`,
      );
    }
  } else {
    paymentBlocks.push(`<div class="payment-method">Cash · نقداً</div>`);
    const tenderedMinor = finiteNumber(raw['tenderedMinor']);
    if (tenderedMinor !== null) {
      paymentBlocks.push(
        `<div class="row"><span class="label">Tendered · المدفوع</span>` +
          `<span class="value">${escapeHtml(formatMoneyMinor(tenderedMinor, currency, lang))}</span></div>`,
      );
    }
    const changeMinor = finiteNumber(raw['changeMinor']);
    if (changeMinor !== null) {
      paymentBlocks.push(
        `<div class="row"><span class="label">Change · الباقي</span>` +
          `<span class="value">${escapeHtml(formatMoneyMinor(changeMinor, currency, lang))}</span></div>`,
      );
    }
  }

  const headerBlocks: string[] = [
    `<div class="shop-name-ar" dir="auto">${escapeHtml(shop.nameAr)}</div>`,
    `<div class="shop-name-en" dir="auto">${escapeHtml(shop.nameEn)}</div>`,
  ];
  if (shop.phone !== null) {
    headerBlocks.push(
      `<div class="shop-contact" dir="ltr">${escapeHtml(shop.phone)}</div>`,
    );
  }
  for (const address of shop.addresses) {
    headerBlocks.push(
      `<div class="shop-contact" dir="auto">${escapeHtml(address)}</div>`,
    );
  }

  const refundBlock = isRefund
    ? `<div class="banner">REFUND · استرداد${
        originalReceiptNo !== null
          ? `<div>Original receipt · الإيصال الأصلي: ${escapeHtml(originalReceiptNo)}</div>`
          : ''
      }</div>`
    : '';

  const metaBlocks: string[] = [
    `<div>Receipt · إيصال: ${escapeHtml(receiptNo)}</div>`,
  ];
  if (metaDate.text !== null) {
    metaBlocks.push(
      `<div dir="ltr">${escapeHtml(metaDate.text)}${
        metaDate.timeZone !== null
          ? ` <span class="tz">(${escapeHtml(metaDate.timeZone)})</span>`
          : ''
      }</div>`,
    );
  }

  return [
    '<!DOCTYPE html>',
    `<html lang="${lang}" dir="${dir}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<title>Receipt ${escapeHtml(receiptNo)}</title>`,
    '<style>',
    '@page { size: 80mm auto; margin: 0 }',
    '* { box-sizing: border-box; }',
    'html, body { margin: 0; padding: 0; }',
    "body { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'Noto Sans Arabic', sans-serif; font-size: 12px; line-height: 1.4; color: #000; background: #fff; }",
    '.receipt { width: 80mm; margin: 0 auto; padding: 3mm 4mm 6mm; }',
    '.shop-name-ar { font-size: 20px; font-weight: 700; line-height: 1.25; text-align: center; overflow-wrap: anywhere; }',
    '.shop-name-en { font-size: 13px; font-weight: 700; text-align: center; overflow-wrap: anywhere; }',
    '.shop-contact { font-size: 11px; text-align: center; overflow-wrap: anywhere; }',
    '.banner { font-size: 14px; font-weight: 700; border: 1px solid #000; padding: 2mm; margin: 3mm 0; text-align: center; overflow-wrap: anywhere; }',
    '.meta { font-size: 11px; text-align: center; margin: 2mm 0; overflow-wrap: anywhere; }',
    '.meta .tz { font-size: 10px; color: #444; }',
    'hr.sep { border: none; border-top: 1px dashed #000; margin: 3mm 0; }',
    '.item { margin: 0 0 2.5mm; }',
    '.item-primary { font-weight: 700; overflow-wrap: anywhere; word-break: break-word; }',
    '.item-secondary { font-size: 10px; color: #333; overflow-wrap: anywhere; }',
    '.item-row, .row { display: flex; justify-content: space-between; gap: 3mm; font-variant-numeric: tabular-nums; }',
    '.sku-qty { overflow-wrap: anywhere; }',
    '.amount, .value { white-space: nowrap; text-align: right; font-variant-numeric: tabular-nums; }',
    '.rows { margin: 2mm 0; }',
    '.row.total { font-size: 16px; font-weight: 700; border-top: 1px solid #000; border-bottom: 1px solid #000; padding: 1.5mm 0; margin: 2mm 0; }',
    '.payment { margin: 2mm 0; overflow-wrap: anywhere; }',
    '.payment-method { font-weight: 700; text-align: center; }',
    '.footer { text-align: center; font-size: 11px; margin-top: 4mm; overflow-wrap: anywhere; }',
    '@media print { body { width: 80mm; } .receipt { margin: 0; } }',
    '</style>',
    '</head>',
    '<body>',
    '<div class="receipt">',
    '<header>',
    ...headerBlocks,
    '</header>',
    refundBlock,
    '<hr class="sep">',
    `<div class="meta">${metaBlocks.join('\n')}</div>`,
    '<hr class="sep">',
    ...itemBlocks,
    '<hr class="sep">',
    `<div class="rows">${totalBlocks.join('\n')}</div>`,
    '<hr class="sep">',
    `<div class="payment">${paymentBlocks.join('\n')}</div>`,
    '<hr class="sep">',
    `<div class="footer" dir="auto">${escapeHtml(footerText)}</div>`,
    '</div>',
    '</body>',
    '</html>',
  ].join('\n');
}

/**
 * Print the receipt.
 *
 * The previous implementation printed a hidden `srcdoc` iframe. That
 * fails in the Tauri/WebView2 shell in two ways: a `visibility: hidden`
 * iframe prints an empty page, and the engine ended up printing the main
 * app window instead of the receipt.
 *
 * This version prints a dedicated in-document container instead, which is
 * deterministic in both a browser and WebView2:
 *
 *  1. parse the receipt HTML into its own `<style>` text and body markup,
 *  2. append that markup under `#bh-print-root`,
 *  3. add print CSS that hides every other body child,
 *  4. `window.print()`, then remove everything on `afterprint`.
 *
 * The receipt stylesheet's own `@page { size: 80mm auto }` is kept, so an
 * 80mm thermal roll prints correctly; a normal A4 printer still works.
 */
export function printReceipt(dto: ReceiptDto, opts: ReceiptHtmlOptions = {}): void {
  if (typeof document === 'undefined' || !document.body) {
    return;
  }

  const html = receiptHtml(dto, opts);
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const receiptCss = Array.from(parsed.querySelectorAll('style'))
    .map((node) => node.textContent ?? '')
    .join('\n');
  const receiptMarkup = parsed.body.innerHTML;

  const root = document.createElement('div');
  root.id = 'bh-print-root';
  root.innerHTML = receiptMarkup;

  const style = document.createElement('style');
  style.id = 'bh-print-style';
  style.textContent = [
    // Page size lives at the top level: @page is not allowed inside @media.
    '@page { size: 80mm auto; margin: 0 }',
    '@media screen { #bh-print-root { display: none !important } }',
    '@media print {',
    '  body > *:not(#bh-print-root) { display: none !important }',
    '  html, body { margin: 0 !important; padding: 0 !important; background: #fff !important }',
    receiptCss
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
    '}',
  ].join('\n');

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    window.removeEventListener('afterprint', cleanup);
    root.remove();
    style.remove();
  };

  document.body.appendChild(style);
  document.body.appendChild(root);

  window.addEventListener('afterprint', cleanup);
  // Fallback for engines that never fire afterprint.
  setTimeout(cleanup, 60_000);

  // One frame + a short delay so the receipt is laid out before printing;
  // printing before layout is what produced blank pages before.
  requestAnimationFrame(() => {
    setTimeout(() => {
      try {
        window.print();
      } catch {
        cleanup();
      }
    }, 60);
  });
}

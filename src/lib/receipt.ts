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

const UNIT_LABELS: Record<'en' | 'ar', Record<string, string>> = {
  en: { piece: 'pc', dozen: 'dozen', set: 'set', pack: 'pack', kg: 'kg', carton: 'carton' },
  ar: { piece: 'قطعة', dozen: 'دستة', set: 'طقم', pack: 'سيريه', kg: 'كيلوغرام', carton: 'كرت' },
};

function unitLabel(unit: string | null | undefined, lang: 'en' | 'ar'): string | null {
  if (!unit) return null;
  return UNIT_LABELS[lang][unit] ?? null;
}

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
  const isoDate =
    businessDate ??
    (createdAt !== null && /^\d{4}-\d{2}-\d{2}$/.test(createdAt.slice(0, 10))
      ? createdAt.slice(0, 10)
      : null);
  const datePart = formatDisplayDate(isoDate);
  const parts = [datePart, timePart].filter((part): part is string => part !== null);
  const timeZone = timePart !== null ? nonEmpty(raw['timeZone']) : null;
  return {
    text: parts.length > 0 ? parts.join(' ') : null,
    timeZone,
  };
}

/**
 * `2026-12-13` → `13/12/2026`. Day-first reads naturally on a Syrian
 * receipt in both languages, and keeps the whole line Latin/LTR so bidi
 * cannot reorder the date around the time.
 */
function formatDisplayDate(isoDate: string | null): string | null {
  if (isoDate === null) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : isoDate;
}

/** Render the complete standalone 80mm thermal receipt document. */
export function receiptHtml(dto: ReceiptDto, opts: ReceiptHtmlOptions = {}): string {
  const lang = opts.lang === 'en' ? 'en' : 'ar';
  const dir = lang === 'ar' ? 'rtl' : 'ltr';
  /*
   * One language per report/paper line. Bilingual labels inside a single
   * RTL run get reordered by bidi ("Subtotal المجموع"), which reads as
   * neither language — so the receipt picks its labels by language and
   * keeps only the shop name and the thank-you bilingual.
   */
  const L =
    lang === 'ar'
      ? {
          items: 'الأصناف',
          subtotal: 'المجموع الفرعي',
          discount: 'الخصم',
          total: 'الإجمالي المستحق',
          rate: 'سعر الصرف',
          usdSubtotal: 'المجموع الفرعي بالدولار',
          cash: 'نقداً',
          shamcash: 'شام كاش',
          shamNo: 'رقم إيصال شام كاش',
          tendered: 'المبلغ المدفوع',
          change: 'الباقي',
          receipt: 'إيصال رقم',
          refund: 'استرداد',
          original: 'الإيصال الأصلي',
          tagline: 'نقطة البيع والمخزون',
          tax: 'الضريبة',
          customer: 'العميل',
          cashier: 'البائع',
          taxNumber: 'الرقم الضريبي',
          note: 'ملاحظة',
          pointsEarned: 'نقاط مكتسبة',
          pointsRedeemed: 'نقاط مستخدمة',
          pointsUnit: 'نقطة',
          itemDiscount: 'خصم',
          itemTax: 'ضريبة',
          card: 'بطاقة',
          wallet: 'محفظة',
          credit: 'آجل',
          points: 'نقاط',
        }
      : {
          items: 'ITEMS',
          subtotal: 'Subtotal',
          discount: 'Discount',
          total: 'TOTAL DUE',
          rate: 'Rate',
          usdSubtotal: 'Subtotal (USD)',
          cash: 'Cash',
          shamcash: 'ShamCash',
          shamNo: 'ShamCash receipt no.',
          tendered: 'Tendered',
          change: 'Change',
          receipt: 'Receipt',
          refund: 'REFUND',
          original: 'Original receipt',
          tagline: 'POS & Inventory',
          tax: 'Tax',
          customer: 'Customer',
          cashier: 'Cashier',
          taxNumber: 'Tax no.',
          note: 'Note',
          pointsEarned: 'Points earned',
          pointsRedeemed: 'Points redeemed',
          pointsUnit: 'pts',
          itemDiscount: 'discount',
          itemTax: 'tax',
          card: 'Card',
          wallet: 'Wallet',
          credit: 'Credit',
          points: 'Points',
        };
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
  const footerOverride = nonEmpty(opts.footerText) ?? nonEmpty(raw['receiptFooter']);
  const footerHtml =
    footerOverride !== null
      ? `<div class="footer">${escapeHtml(footerOverride)}</div>`
      : opts.showBothLangs === false
        ? `<div class="footer">${lang === 'ar' ? 'شكراً لزيارتكم' : 'Thank you'}</div>`
        : `<div class="footer"><div class="footer-ar">شكراً لزيارتكم</div><div class="footer-en">Thank you</div></div>`;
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
    const unitName = unitLabel(item.unit, lang);
    const quantityText = `${sku} × ${item.qty}${unitName !== null ? ` ${unitName}` : ''}`;
    lines.push(
      `<div class="item-row"><span class="sku-qty" dir="auto">${escapeHtml(quantityText)}</span>` +
        `<span class="amount" dir="ltr">${escapeHtml(formatMoneyMinor(item.lineTotalMinor ?? 0, currency, lang))}</span></div>`,
    );
    // v2 per-line detail (only when present on the item).
    const rawItem = item as unknown as Record<string, unknown>;
    const detailParts: string[] = [];
    const itemUnitPrice = finiteNumber(rawItem['unitPriceMinor']);
    if (itemUnitPrice !== null && (finiteNumber(rawItem['discountMinor']) ?? 0) > 0) {
      detailParts.push(`@ ${formatMoneyMinor(itemUnitPrice, currency, lang)}`);
    }
    const itemDiscount = finiteNumber(rawItem['discountMinor']);
    if (itemDiscount !== null && itemDiscount > 0) {
      detailParts.push(`${L.itemDiscount} ${formatMoneyMinor(-itemDiscount, currency, lang)}`);
    }
    const itemTax = finiteNumber(rawItem['taxPaymentMinor']);
    if (itemTax !== null && itemTax > 0) {
      detailParts.push(`${L.itemTax} ${formatMoneyMinor(itemTax, currency, lang)}`);
    }
    if (detailParts.length > 0) {
      lines.push(
        `<div class="item-secondary" dir="ltr">${escapeHtml(detailParts.join(' · '))}</div>`,
      );
    }
    return `<div class="item">${lines.join('\n')}</div>`;
  });

  const taxPaymentMinor = finiteNumber(raw['taxPaymentMinor']) ?? 0;
  const totalBlocks: string[] = [
    `<div class="row"><span class="label">${L.subtotal}</span>` +
      `<span class="value" dir="ltr">${escapeHtml(formatMoneyMinor(convertedSubtotalMinor, currency, lang))}</span></div>`,
  ];
  if (discountMinor > 0) {
    totalBlocks.push(
      `<div class="row"><span class="label">${L.discount}</span>` +
        `<span class="value" dir="ltr">${escapeHtml(
          formatMoneyMinor(-discountMinor, currency, lang),
        )}</span></div>`,
    );
  }
  if (taxPaymentMinor > 0) {
    totalBlocks.push(
      `<div class="row"><span class="label">${L.tax}</span>` +
        `<span class="value" dir="ltr">${escapeHtml(formatMoneyMinor(taxPaymentMinor, currency, lang))}</span></div>`,
    );
  }
  totalBlocks.push(
    `<div class="row total"><span class="label">${L.total}</span>` +
      `<span class="value" dir="ltr">${escapeHtml(formatMoneyMinor(totalDueMinor, currency, lang))}</span></div>`,
  );
  if (currency !== 'USD' && rateUnitsPerUsd !== null) {
    totalBlocks.push(
      `<div class="row"><span class="label">${L.rate}</span>` +
        `<span class="value" dir="ltr">1 USD = ${escapeHtml(rateUnitsPerUsd)} ${escapeHtml(currency)}</span></div>`,
    );
  }
  if (currency !== 'USD') {
    const subtotalUsdCents = finiteNumber(raw['subtotalUsdCents']);
    if (subtotalUsdCents !== null) {
      totalBlocks.push(
        `<div class="row"><span class="label">${L.usdSubtotal}</span>` +
          `<span class="value" dir="ltr">${escapeHtml(formatMoneyMinor(subtotalUsdCents, 'USD', lang))}</span></div>`,
      );
    }
  }

  const paymentLabel = (method: string): string => {
    switch (method) {
      case 'shamcash':
        return L.shamcash;
      case 'card':
        return L.card;
      case 'wallet':
        return L.wallet;
      case 'credit':
        return L.credit;
      case 'points':
        return L.points;
      default:
        return L.cash;
    }
  };
  const paymentBlocks: string[] = [];
  const paymentRows = Array.isArray(raw['payments'])
    ? (raw['payments'] as unknown[])
        .map((entry) => (entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>) : null))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
    : [];
  const changeMinor = finiteNumber(raw['changeMinor']);
  if (paymentRows.length > 0) {
    for (const payment of paymentRows) {
      const method = typeof payment['method'] === 'string' ? payment['method'] : 'cash';
      if (method === 'points') {
        const points = finiteNumber(payment['points']) ?? 0;
        paymentBlocks.push(
          `<div class="row"><span class="label">${L.points} (${points} ${L.pointsUnit})</span>` +
            `<span class="value" dir="ltr">${escapeHtml(formatMoneyMinor(finiteNumber(payment['amountMinor']) ?? 0, currency, lang))}</span></div>`,
        );
      } else {
        paymentBlocks.push(
          `<div class="row"><span class="label">${paymentLabel(method)}</span>` +
            `<span class="value" dir="ltr">${escapeHtml(formatMoneyMinor(finiteNumber(payment['amountMinor']) ?? 0, currency, lang))}</span></div>`,
        );
      }
      const shamNo = nonEmpty(payment['shamcashReceiptNo']);
      if (method === 'shamcash' && shamNo !== null) {
        paymentBlocks.push(
          `<div class="row"><span class="label">${L.shamNo}</span>` +
            `<span class="value" dir="ltr">${escapeHtml(shamNo)}</span></div>`,
        );
      }
    }
    if (changeMinor !== null && changeMinor > 0) {
      paymentBlocks.push(
        `<div class="row"><span class="label">${L.change}</span>` +
          `<span class="value" dir="ltr">${escapeHtml(formatMoneyMinor(changeMinor, currency, lang))}</span></div>`,
      );
    }
  } else if (dto.paymentMethod === 'shamcash') {
    paymentBlocks.push(`<div class="payment-method">${L.shamcash}</div>`);
    const shamcashNo = nonEmpty(raw['shamcashReceiptNo']);
    if (shamcashNo !== null) {
      paymentBlocks.push(
        `<div class="row"><span class="label">${L.shamNo}</span>` +
          `<span class="value" dir="ltr">${escapeHtml(shamcashNo)}</span></div>`,
      );
    }
  } else {
    paymentBlocks.push(`<div class="payment-method">${L.cash}</div>`);
    const tenderedMinor = finiteNumber(raw['tenderedMinor']);
    if (tenderedMinor !== null) {
      paymentBlocks.push(
        `<div class="row"><span class="label">${L.tendered}</span>` +
          `<span class="value" dir="ltr">${escapeHtml(formatMoneyMinor(tenderedMinor, currency, lang))}</span></div>`,
      );
    }
    if (changeMinor !== null) {
      paymentBlocks.push(
        `<div class="row"><span class="label">${L.change}</span>` +
          `<span class="value" dir="ltr">${escapeHtml(formatMoneyMinor(changeMinor, currency, lang))}</span></div>`,
      );
    }
  }

  // v2 loyalty / note rows (only rendered when present).
  const pointsEarned = finiteNumber(raw['pointsEarned']) ?? 0;
  const pointsRedeemed = finiteNumber(raw['pointsRedeemed']) ?? 0;
  if (pointsEarned > 0) {
    paymentBlocks.push(
      `<div class="row"><span class="label">${L.pointsEarned}</span>` +
        `<span class="value" dir="ltr">+${pointsEarned}</span></div>`,
    );
  }
  if (pointsRedeemed > 0) {
    paymentBlocks.push(
      `<div class="row"><span class="label">${L.pointsRedeemed}</span>` +
        `<span class="value" dir="ltr">${pointsRedeemed}</span></div>`,
    );
  }
  const noteText = nonEmpty(raw['note']);
  const noteBlock =
    noteText !== null
      ? `<div class="meta" dir="auto">${L.note}: ${escapeHtml(noteText)}</div>`
      : '';

  const headerBlocks: string[] = [
    `<div class="shop-name-ar" dir="auto">${escapeHtml(shop.nameAr)}</div>`,
    `<div class="shop-name-en" dir="auto">${escapeHtml(shop.nameEn)}</div>`,
    `<div class="shop-tagline" dir="auto">${escapeHtml(L.tagline)}</div>`,
  ];
  if (shop.phone !== null) {
    headerBlocks.push(
      `<div class="shop-contact" dir="ltr">${escapeHtml(shop.phone)}</div>`,
    );
  }
  const taxNumber = nonEmpty(raw['taxNumber']);
  if (taxNumber !== null) {
    headerBlocks.push(
      `<div class="shop-contact" dir="auto">${L.taxNumber}: <bdi dir="ltr">${escapeHtml(taxNumber)}</bdi></div>`,
    );
  }
  for (const address of shop.addresses) {
    headerBlocks.push(
      `<div class="shop-contact" dir="auto">${escapeHtml(address)}</div>`,
    );
  }

  const refundBlock = isRefund
    ? `<div class="banner">${L.refund}${
        originalReceiptNo !== null
          ? `<div class="banner-sub" dir="auto">${L.original}: <bdi dir="ltr">${escapeHtml(originalReceiptNo)}</bdi></div>`
          : ''
      }</div>`
    : '';

  const metaBlocks: string[] = [
    `<div>${L.receipt}: <bdi dir="ltr">${escapeHtml(receiptNo)}</bdi></div>`,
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
  const cashierName = nonEmpty(raw['cashier']);
  if (cashierName !== null) {
    metaBlocks.push(
      `<div dir="auto">${L.cashier}: ${escapeHtml(cashierName)}</div>`,
    );
  }
  const customerName = nonEmpty(raw['customerName']);
  if (customerName !== null) {
    metaBlocks.push(
      `<div dir="auto">${L.customer}: ${escapeHtml(customerName)}</div>`,
    );
  }

  return [
    '<!DOCTYPE html>',
    `<html lang="${lang}" dir="${dir}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<title>Receipt ${escapeHtml(receiptNo)}</title>`,
    '<style>',
    '@font-face { font-family: "Noto Sans Arabic"; src: url("/fonts/NotoSansArabic-Regular.ttf") format("truetype"); font-weight: 100 900; font-display: swap; }',
    '@page { size: 80mm auto; margin: 0 }',
    '* { box-sizing: border-box; }',
    'html, body { margin: 0; padding: 0; }',
    `body { font-family: ${lang === 'ar' ? "'Noto Sans Arabic', " : ''}ui-monospace, SFMono-Regular, Menlo, Consolas, 'Noto Sans Arabic', sans-serif; font-size: 12px; line-height: 1.45; color: #000; background: #fff; }`,
    '.receipt { width: 80mm; margin: 0 auto; padding: 3mm 4mm 6mm; }',
    '.shop-name-ar { font-size: 20px; font-weight: 700; line-height: 1.25; text-align: center; overflow-wrap: anywhere; }',
    '.shop-name-en { font-size: 13px; font-weight: 700; text-align: center; overflow-wrap: anywhere; }',
    '.shop-tagline { font-size: 11px; text-align: center; color: #333; overflow-wrap: anywhere; }',
    '.shop-contact { font-size: 11px; text-align: center; overflow-wrap: anywhere; }',
    '.banner { font-size: 14px; font-weight: 700; border: 1px solid #000; padding: 2mm; margin: 3mm 0; text-align: center; overflow-wrap: anywhere; }',
    '.banner-sub { font-size: 10px; font-weight: 400; margin-top: 1mm; }',
    '.items-head { font-size: 11px; font-weight: 700; border-bottom: 1px solid #000; padding-bottom: 1mm; margin-bottom: 2mm; }',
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
    '.footer-ar { font-weight: 700; }',
    '.footer-en { font-size: 9px; color: #333; }',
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
    `<div class="items-head">${L.items}</div>`,
    ...itemBlocks,
    '<hr class="sep">',
    `<div class="rows">${totalBlocks.join('\n')}</div>`,
    '<hr class="sep">',
    `<div class="payment">${paymentBlocks.join('\n')}</div>`,
    ...(noteBlock !== '' ? ['<hr class="sep">', noteBlock] : []),
    '<hr class="sep">',
    `<div class="footer-wrap">${footerHtml}</div>`,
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

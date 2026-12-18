/**
 * Receipt PDF generation (Task 4 proof-of-concept, spec §8.6; the full
 * Task 13 layout builds on this module).
 *
 * jsPDF draws glyphs strictly left-to-right in the order given and does
 * no Arabic shaping, so every Arabic string goes through the standard
 * logical -> visual pipeline before it is drawn:
 *   1. `arabic-reshaper` converts Arabic letters to presentation forms
 *      (initial/medial/final/isolated) so adjacent letters connect.
 *   2. `bidi-js` applies the Unicode Bidirectional Algorithm, reordering
 *      the (now shaped) string into visual order, so the LTR drawing
 *      jsPDF performs reads correctly right-to-left.
 * Pure-Latin runs (SKUs, Latin digits, currency codes) skip shaping and
 * are drawn in Helvetica; mixed strings are shaped as a whole and drawn
 * in the embedded Arabic font, which also carries basic Latin glyphs.
 *
 * Font: Noto Sans Arabic (OFL) served from `public/fonts/` and embedded
 * via jsPDF's VFS. The committed file is Google's variable font (its
 * default instance is Regular weight); Task 13 may instantiate/subset a
 * static Regular TTF to trim the payload — shaping was verified visually
 * against this file (Review Focus #5).
 */
import { MINOR_DIGITS, type CurrencyCode, type ReceiptDto } from '../../shared/types';
import type { Bidi } from 'bidi-js';

const FONT_FILE = 'NotoSansArabic-Regular.ttf';
const FONT_FAMILY = 'NotoSansArabic';
/** Font file/family exported for the report PDF renderer (same VFS font). */
export const ARABIC_FONT_FILE = FONT_FILE;
export const ARABIC_FONT_FAMILY = FONT_FAMILY;
const ARABIC_PATTERN = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const PAGE_WIDTH_MM = 80;
const PAGE_HEIGHT_MM = 220;
const MARGIN_MM = 6;
const MAX_TEXT_WIDTH_MM = PAGE_WIDTH_MM - MARGIN_MM * 2;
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

/** Additive options for `generateReceiptPdf` (signature stays compatible). */
export interface GenerateReceiptPdfOptions {
  /**
   * Refund variant selector. When provided it wins over `dto.isRefund`;
   * when omitted the DTO flag decides. For Task 14 (refund receipts).
   */
  kind?: 'sale' | 'refund';
  /** Footer language when `showBothLangs` is false. Default 'en'. */
  lang?: 'en' | 'ar';
  /** Full footer override; takes precedence over the bilingual default. */
  footerText?: string;
  /** When false, render a single-language footer picked by `lang`. */
  showBothLangs?: boolean;
  /** Original sale receipt number, shown on the refund variant when known. */
  originalReceiptNo?: string;
}

/** Alias kept for call-site readability. */
export type ReceiptPdfOptions = GenerateReceiptPdfOptions;

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function finiteNumberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

interface PdfPaymentRow {
  method: string
  amountMinor: number
  points: number
  shamcashReceiptNo: string | null
}

/**
 * Resolve shop-header fields from the typed, snake_case `ReceiptDto.shop`
 * snapshot frozen at sale time (review M5), falling back to the flat
 * `ReceiptDto` fields for older DTOs, then to the settings defaults.
 */
function resolveShopForPdf(dto: ReceiptDto): {
  nameAr: string;
  nameEn: string;
  phone: string | null;
  addresses: string[];
} {
  const raw = dto as unknown as Record<string, unknown>;
  const shop = dto.shop;
  const addresses: string[] = [];
  for (const candidate of [
    shop?.shop_address_ar,
    shop?.shop_address_en,
    raw['shopAddressAr'],
    raw['shopAddressEn'],
    raw['shopAddress'],
  ]) {
    const text = nonEmptyString(candidate);
    if (text !== null && !addresses.includes(text)) {
      addresses.push(text);
    }
  }
  return {
    nameAr:
      nonEmptyString(shop?.shop_name_ar) ??
      nonEmptyString(raw['shopNameAr']) ??
      DEFAULT_SHOP_NAME_AR,
    nameEn:
      nonEmptyString(shop?.shop_name_en) ??
      nonEmptyString(raw['shopNameEn']) ??
      DEFAULT_SHOP_NAME_EN,
    phone: nonEmptyString(shop?.shop_phone) ?? nonEmptyString(raw['shopPhone']),
    addresses,
  };
}

export function hasArabic(text: string): boolean {
  return ARABIC_PATTERN.test(text);
}

/** Minimal shape of the `arabic-reshaper` module (it ships no types). */
interface ArabicReshaperModule {
  convertArabic(text: string): string;
}

export interface ArabicShaper {
  /** Logical-order text -> visual-order, presentation-form text. */
  shape(text: string): string;
}

let shaperPromise: Promise<ArabicShaper> | null = null;

/** Lazily load the shaping libraries; cached after the first receipt. */
export function loadShaper(): Promise<ArabicShaper> {
  shaperPromise ??= (async () => {
    // @ts-expect-error arabic-reshaper ships no type declarations
    const reshaperImport = await import('arabic-reshaper');
    const bidiImport = await import('bidi-js');
    const reshaper = ((reshaperImport as { default?: ArabicReshaperModule }).default ??
      reshaperImport) as ArabicReshaperModule;
    const bidi = (bidiImport as { default: () => Bidi }).default();
    return {
      shape(text: string): string {
        const reshaped = reshaper.convertArabic(text);
        const levels = bidi.getEmbeddingLevels(reshaped);
        return bidi.getReorderedString(reshaped, levels);
      },
    };
  })();
  return shaperPromise;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

let fontBase64Promise: Promise<string> | null = null;

/**
 * Load the Arabic font as base64 for jsPDF's VFS. In the browser the
 * font is fetched from `public/fonts/` (copied to `dist/fonts/` by the
 * Vite build). Under Vitest/jsdom there is no server to fetch from, so
 * fall back to reading the committed file from disk — the dynamic
 * `node:` imports are marked `@vite-ignore` so the browser bundle never
 * tries to resolve them, and they are only reached if the fetch failed.
 *
 * Exported for the report PDF renderer (`reportPdf.ts`), which embeds the
 * same Noto Sans Arabic font.
 */
export function loadFontBase64(): Promise<string> {
  fontBase64Promise ??= (async () => {    try {
      // Root-served SPA: public/ assets live at /fonts/... (no BASE_URL
      // subpath deployment in this app).
      const response = await fetch(`/fonts/${FONT_FILE}`);
      if (response.ok) {
        return bytesToBase64(new Uint8Array(await response.arrayBuffer()));
      }
    } catch {
      // Not served (tests, SSR) — fall through to the disk fallback.
    }
    try {
      const fsSpecifier = 'node:fs/promises';
      const pathSpecifier = 'node:path';
      const fs = (await import(/* @vite-ignore */ fsSpecifier)) as unknown as {
        readFile: (path: string) => Promise<Uint8Array>;
      };
      const path = (await import(/* @vite-ignore */ pathSpecifier)) as unknown as {
        join: (...parts: string[]) => string;
      };
      const processLike = (globalThis as { process?: { cwd?: () => string } }).process;
      const cwd = typeof processLike?.cwd === 'function' ? processLike.cwd() : '';
      const candidates = [
        path.join(cwd, 'public', 'fonts', FONT_FILE),
        path.join(cwd, 'dist', 'fonts', FONT_FILE),
      ];
      for (const candidate of candidates) {
        try {
          const bytes = await fs.readFile(candidate);
          return bytesToBase64(bytes);
        } catch {
          // Try the next candidate.
        }
      }
    } catch {
      // No filesystem access (browser) — the error below explains it.
    }
    throw new Error(
      `Could not load ${FONT_FILE}; serve it from public/fonts/ so the PDF font can be embedded.`,
    );
  })();
  return fontBase64Promise;
}

function groupThousands(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Format an integer minor-unit amount with thousands grouping and the
 * currency's minor digits (TL/USD: 2, SYP: 0). Pure integer-string
 * work — display only, never used for money math.
 */
export function formatMinorAmount(minor: number, currency: CurrencyCode): string {
  const digits = MINOR_DIGITS[currency];
  const sign = minor < 0 ? '-' : '';
  const absolute = Math.abs(minor).toString();
  if (digits === 0) {
    return `${sign}${groupThousands(absolute)}`;
  }
  const padded = absolute.padStart(digits + 1, '0');
  return `${sign}${groupThousands(padded.slice(0, -digits))}.${padded.slice(-digits)}`;
}

type TextAlign = 'left' | 'center' | 'right';

interface DrawOptions {
  size?: number;
  align?: TextAlign;
  bold?: boolean;
  /** Extra vertical advance after the line, in mm (default: size-derived). */
  gapAfter?: number;
  /** Text already went through the shaping pipeline (wrapped lines). */
  preShaped?: boolean;
}

/**
 * Generate the receipt PDF for one sale snapshot. jsPDF (and the shaping
 * libraries) are lazy-imported so the POS bundle stays lean until a
 * receipt is actually requested. `opts` is additive: the original
 * one-argument call keeps working unchanged.
 */
export async function generateReceiptPdf(
  dto: ReceiptDto,
  opts: GenerateReceiptPdfOptions = {},
): Promise<Blob> {
  const [{ jsPDF }, shaper, fontBase64] = await Promise.all([
    import('jspdf'),
    loadShaper(),
    loadFontBase64(),
  ]);

  const doc = new jsPDF({
    unit: 'mm',
    format: [PAGE_WIDTH_MM, PAGE_HEIGHT_MM],
    orientation: 'portrait',
  });
  doc.addFileToVFS(FONT_FILE, fontBase64);
  doc.addFont(FONT_FILE, FONT_FAMILY, 'normal');
  doc.setProperties({ title: `Receipt ${dto.receiptNo}` });

  let y = MARGIN_MM + 4;
  const lang: 'en' | 'ar' = opts.lang === 'en' ? 'en' : 'ar';
  /*
   * Printed labels follow the UI language. Mixing "المجموع  Subtotal" in a
   * single RTL run lets bidi put the Latin word first, which reads as
   * neither language; the shop name and the thank-you stay bilingual.
   */
  const L =
    lang === 'ar'
      ? {
          receipt: 'إيصال رقم',
          refund: 'استرداد',
          original: 'الإيصال الأصلي',
          items: 'الأصناف',
          subtotal: 'المجموع الفرعي',
          discount: 'الخصم',
          tax: 'الضريبة',
          usdSubtotal: 'المجموع الفرعي بالدولار',
          rate: 'سعر الصرف',
          total: 'الإجمالي',
          cash: 'نقداً',
          shamcash: 'شام كاش',
          card: 'بطاقة',
          wallet: 'محفظة',
          credit: 'آجل',
          points: 'نقاط',
          shamNo: 'رقم إيصال شام كاش',
          tendered: 'المبلغ المدفوع',
          change: 'الباقي',
          cashier: 'الكاشير',
          customer: 'العميل',
          note: 'ملاحظة',
          taxNumber: 'الرقم الضريبي',
          pointsEarned: 'نقاط مكتسبة',
          pointsRedeemed: 'نقاط مستخدمة',
          pointsUnit: 'نقطة',
        }
      : {
          receipt: 'Receipt',
          refund: 'REFUND',
          original: 'Original receipt',
          items: 'ITEMS',
          subtotal: 'Subtotal',
          discount: 'Discount',
          tax: 'Tax',
          usdSubtotal: 'Subtotal (USD)',
          rate: 'Rate',
          total: 'TOTAL',
          cash: 'CASH',
          shamcash: 'ShamCash',
          card: 'Card',
          wallet: 'Wallet',
          credit: 'Credit',
          points: 'Points',
          shamNo: 'ShamCash receipt no.',
          tendered: 'Tendered',
          change: 'Change',
          cashier: 'Cashier',
          customer: 'Customer',
          note: 'Note',
          taxNumber: 'Tax no.',
          pointsEarned: 'Points earned',
          pointsRedeemed: 'Points redeemed',
          pointsUnit: 'pts',
        };
  const xFor = (align: TextAlign): number =>
    align === 'left' ? MARGIN_MM : align === 'right' ? PAGE_WIDTH_MM - MARGIN_MM : PAGE_WIDTH_MM / 2;

  const ensureSpace = (neededMm: number): void => {
    if (y + neededMm > PAGE_HEIGHT_MM - MARGIN_MM) {
      doc.addPage([PAGE_WIDTH_MM, PAGE_HEIGHT_MM]);
      y = MARGIN_MM + 4;
    }
  };

  const applyFont = (rawText: string, size: number, bold: boolean): boolean => {
    const arabic = hasArabic(rawText);
    doc.setFont(arabic ? FONT_FAMILY : 'helvetica', arabic ? 'normal' : bold ? 'bold' : 'normal');
    doc.setFontSize(size);
    return arabic;
  };

  const setFontFor = (
    rawText: string,
    size: number,
    bold: boolean,
    preShaped = false,
  ): string => {
    const arabic = applyFont(rawText, size, bold);
    return arabic && !preShaped ? shaper.shape(rawText) : rawText;
  };

  /**
   * Hard-break a single unbroken token that exceeds the printable width
   * (a long SKU/name with no spaces). Widths are measured in the font
   * `applyFont` just set.
   */
  const hardBreakToken = (token: string): string[] => {
    if (token.length === 0 || doc.getTextWidth(token) <= MAX_TEXT_WIDTH_MM) {
      return [token];
    }
    const chunks: string[] = [];
    let current = '';
    for (const char of Array.from(token)) {
      const candidate = current + char;
      if (current.length > 0 && doc.getTextWidth(candidate) > MAX_TEXT_WIDTH_MM) {
        chunks.push(current);
        current = char;
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) {
      chunks.push(current);
    }
    return chunks.length > 0 ? chunks : [token];
  };

  /**
   * Wrap LOGICAL text to the printable width.
   *
   * Wrapping happens BEFORE shaping on purpose: a visual (already reordered)
   * string split at spaces puts the tail of the sentence on the first painted
   * line, so multi-line Arabic reads upside down. Each finished line is
   * shaped and reordered independently by `drawLine`.
   */
  const wrapText = (rawText: string, size: number, bold = false): string[] => {
    applyFont(rawText, size, bold);
    const words = rawText.split(/\s+/).filter((word) => word.length > 0);
    if (words.length === 0) {
      return [rawText];
    }

    const lines: string[] = [];
    let current = '';
    for (const word of words) {
      const candidate = current.length === 0 ? word : `${current} ${word}`;
      if (doc.getTextWidth(candidate) <= MAX_TEXT_WIDTH_MM) {
        current = candidate;
        continue;
      }
      if (current.length > 0) {
        lines.push(current);
      }
      const chunks = hardBreakToken(word);
      for (let index = 0; index < chunks.length - 1; index += 1) {
        lines.push(chunks[index] ?? '');
      }
      current = chunks[chunks.length - 1] ?? '';
    }
    if (current.length > 0) {
      lines.push(current);
    }
    return lines.length > 0 ? lines : [rawText];
  };

  const drawLine = (rawText: string, options: DrawOptions = {}): void => {
    const { size = 11, align = 'center', bold = false } = options;
    const preShaped = options.preShaped ?? false;
    const lines = preShaped ? [rawText] : wrapText(rawText, size, bold);
    for (let index = 0; index < lines.length; index += 1) {
      ensureSpace(size * 0.6 + 2);
      const line = lines[index] ?? '';
      // Shape (and bidi-reorder) the finished line, then tell jsPDF the
      // string is already visual — its own RTL pass would reverse it back.
      const visual = setFontFor(line, size, bold, preShaped);
      doc.text(visual, xFor(align), y, { align, isInputVisual: true, isOutputVisual: true });
      const isLast = index === lines.length - 1;
      y += size * 0.5 + (isLast ? (options.gapAfter ?? 2) : 1);
    }
  };

  const raw = dto as unknown as Record<string, unknown>;
  const isRefund =
    opts.kind !== undefined
      ? opts.kind === 'refund'
      : dto.isRefund === true || raw['kind'] === 'refund';
  const originalReceiptNo =
    nonEmptyString(opts.originalReceiptNo) ??
    nonEmptyString(raw['originalReceiptNo']) ??
    nonEmptyString(raw['refundForReceiptNo']);
  const shop = resolveShopForPdf(dto);

  /**
   * Keep totals + payment + footer together: if the whole closing block
   * does not fit in the remaining page space, start it on a fresh page
   * so the footer is never orphaned alone at the top of page 2 while
   * the totals sit at the bottom of page 1. (The 220mm page + per-line
   * guard from Task 4 stays as-is; this only adds the block estimate.)
   */
  const ensureTotalsBlockFits = (): void => {
    let lines = 2; // Subtotal + Total
    if (dto.discountPaymentMinor > 0) {
      lines += 1;
    }
    if ((finiteNumberOr(raw['taxPaymentMinor'], 0)) > 0) {
      lines += 1;
    }
    if (dto.currency !== 'USD' && dto.rateUnitsPerUsd !== null) {
      lines += 1; // rate line
    }
    if (dto.currency !== 'USD') {
      lines += 1; // USD subtotal echo
    }
    lines += 1; // payment method header
    if (dto.paymentMethod === 'shamcash') {
      if (dto.shamcashReceiptNo) {
        lines += 1;
      }
    } else {
      if (dto.tenderedMinor !== null) {
        lines += 1;
      }
      if (dto.changeMinor !== null) {
        lines += 1;
      }
    }
    lines += nonEmptyString(opts.footerText) !== null ? 1 : opts.showBothLangs === false ? 1 : 2;
    const neededMm = lines * 7.5 + 14; // 3 dividers at ~4.5mm each
    if (y + neededMm <= PAGE_HEIGHT_MM - MARGIN_MM) {
      return;
    }
    if (y <= MARGIN_MM + 4 + 1) {
      return; // Already at a page top; a fresh page cannot help.
    }
    doc.addPage([PAGE_WIDTH_MM, PAGE_HEIGHT_MM]);
    y = MARGIN_MM + 4;
  };

  /* ------------------------------------------------------------------ */
  /* Colour theme                                                        */
  /* ------------------------------------------------------------------ */
  type Rgb = [number, number, number];
  // Barhomnz 2.0 palette: indigo brand + amber accent (DESIGN.md).
  const C: Record<string, Rgb> = {
    navy: [79, 70, 229],
    navySoft: [49, 46, 129],
    gold: [245, 158, 11],
    ink: [15, 23, 42],
    slate: [71, 85, 105],
    muted: [100, 116, 139],
    line: [226, 232, 240],
    tint: [248, 250, 252],
    tintNavy: [238, 242, 255],
    white: [255, 255, 255],
    band1: [224, 231, 255],
  };

  /** Run `draw` with a text colour, then restore ink. */
  const withColor = (color: Rgb, draw: () => void): void => {
    doc.setTextColor(color[0], color[1], color[2]);
    draw();
    doc.setTextColor(C.ink![0], C.ink![1], C.ink![2]);
  };

  /** Centre a shaped string on the coloured header band. */
  const drawOnBand = (
    text: string,
    size: number,
    atY: number,
    color: Rgb,
    bold = false,
  ): void => {
    if (text.trim().length === 0) return;
    const shaped = setFontFor(text, size, bold);
    doc.setTextColor(color[0], color[1], color[2]);
    doc.text(shaped, PAGE_WIDTH_MM / 2, atY, { align: 'center', isInputVisual: true, isOutputVisual: true });
    doc.setTextColor(C.ink![0], C.ink![1], C.ink![2]);
  };

  /**
   * Shrink a font size until the shaped string fits `maxWidth`.
   * Shaping sets the font, so width is measured on what is actually drawn.
   */
  const fitSize = (
    rawText: string,
    maxWidth: number,
    size: number,
    bold: boolean,
    floor = 5.8,
  ): number => {
    let current = size;
    for (;;) {
      const visual = setFontFor(rawText, current, bold);
      if (doc.getTextWidth(visual) <= maxWidth || current <= floor) {
        return current;
      }
      current = Math.round((current - 0.3) * 10) / 10;
    }
  };

  /** Small pill used for the payment method. Always fitted inside its box. */
  const drawPill = (
    text: string,
    top: number,
    height: number,
    fill: Rgb,
    textColor: Rgb,
    size: number,
    bold = true,
  ): void => {
    doc.setFillColor(fill[0], fill[1], fill[2]);
    doc.roundedRect(MARGIN_MM, top, MAX_TEXT_WIDTH_MM, height, height / 2, height / 2, 'F');
    const inner = MAX_TEXT_WIDTH_MM - 8;
    const fitted = fitSize(text, inner, size, bold);
    const shaped = setFontFor(text, fitted, bold);
    doc.setTextColor(textColor[0], textColor[1], textColor[2]);
    doc.text(shaped, PAGE_WIDTH_MM / 2, top + height / 2 + fitted * 0.115, {
      align: 'center',
      isInputVisual: true,
      isOutputVisual: true,
    });
    doc.setTextColor(C.ink![0], C.ink![1], C.ink![2]);
  };

  /**
   * Receipt-number block: the Arabic label sits above the number so the
   * number never has to compete for room with words. Returns the height
   * used, so the caller can advance `y` without guessing.
   */
  const drawReceiptPill = (label: string, value: string, top: number): number => {
    const height = 13;
    const inner = MAX_TEXT_WIDTH_MM - 10;
    doc.setFillColor(C.tintNavy![0], C.tintNavy![1], C.tintNavy![2]);
    doc.roundedRect(MARGIN_MM, top, MAX_TEXT_WIDTH_MM, height, 2.4, 2.4, 'F');

    const labelFit = fitSize(label, inner, 7.2, true);
    const labelVisual = setFontFor(label, labelFit, true);
    doc.setTextColor(C.muted![0], C.muted![1], C.muted![2]);
    doc.text(labelVisual, PAGE_WIDTH_MM / 2, top + 5, {
      align: 'center',
      isInputVisual: true,
      isOutputVisual: true,
    });

    const valueFit = fitSize(value, inner, 10.5, true);
    const valueVisual = setFontFor(value, valueFit, true);
    doc.setTextColor(C.navy![0], C.navy![1], C.navy![2]);
    doc.text(valueVisual, PAGE_WIDTH_MM / 2, top + 10.6, {
      align: 'center',
      isInputVisual: true,
      isOutputVisual: true,
    });

    doc.setTextColor(C.ink![0], C.ink![1], C.ink![2]);
    return height;
  };

  /** Label / amount pair at an explicit baseline, mirrored in Arabic. */
  const drawRowAt = (
    label: string,
    value: string,
    atY: number,
    labelColor: Rgb,
    valueColor: Rgb,
    size = 8.4,
    bold = false,
  ): void => {
    const labelX = lang === 'ar' ? PAGE_WIDTH_MM - MARGIN_MM - 3.5 : MARGIN_MM + 3.5;
    const valueX = lang === 'ar' ? MARGIN_MM + 3.5 : PAGE_WIDTH_MM - MARGIN_MM - 3.5;
    const labelAlign: TextAlign = lang === 'ar' ? 'right' : 'left';
    const valueAlign: TextAlign = lang === 'ar' ? 'left' : 'right';
    const labelShaped = setFontFor(label, size, bold);
    doc.setTextColor(labelColor[0], labelColor[1], labelColor[2]);
    doc.text(labelShaped, labelX, atY, {
      align: labelAlign,
      isInputVisual: true,
      isOutputVisual: true,
    });
    const valueShaped = setFontFor(value, size, true);
    doc.setTextColor(valueColor[0], valueColor[1], valueColor[2]);
    doc.text(valueShaped, valueX, atY, {
      align: valueAlign,
      isInputVisual: true,
      isOutputVisual: true,
    });
    doc.setTextColor(C.ink![0], C.ink![1], C.ink![2]);
  };

  /* ------------------------------------------------------------------ */
  /* Header band                                                         */
  /* ------------------------------------------------------------------ */
  // Header: one deep navy block with a single gold hairline. No bands or
  // stripes — it should read as a printed receipt, not decorated.
  doc.setFillColor(C.navy![0], C.navy![1], C.navy![2]);
  doc.rect(0, 0, PAGE_WIDTH_MM, 28, 'F');
  doc.setFillColor(C.gold![0], C.gold![1], C.gold![2]);
  doc.rect(0, 28, PAGE_WIDTH_MM, 0.8, 'F');

  drawOnBand(shop.nameAr, 13.5, 10.6, C.white!, true);
  drawOnBand(shop.nameEn, 8, 15.6, C.band1!, true);
  if (shop.phone) {
    drawOnBand(shop.phone, 7, 19.8, C.band1!);
  }
  for (let index = 0; index < shop.addresses.length; index += 1) {
    drawOnBand(shop.addresses[index] ?? '', 6.5, 23.2 + index * 3, C.band1!);
  }

  y = 34.5;
  doc.setTextColor(C.ink![0], C.ink![1], C.ink![2]);

  /* ------------------------------------------------------------------ */
  /* Receipt number + meta                                               */
  /* ------------------------------------------------------------------ */
  y += drawReceiptPill(L.receipt, dto.receiptNo, y) + 2.6;

  const createdAtText = typeof dto.createdAt === 'string' ? dto.createdAt : '';
  // Store-local wall clock frozen at sale time (review M4) wins over the
  // UTC `createdAt` slice; older snapshots keep the old fallback.
  const frozenTime = nonEmptyString(dto.businessTime);
  const timePart =
    frozenTime !== null && /^\d{2}:\d{2}$/.test(frozenTime)
      ? frozenTime
      : /^\d{2}:\d{2}$/.test(createdAtText.slice(11, 16))
        ? createdAtText.slice(11, 16)
        : '';
  const businessDateText = typeof dto.businessDate === 'string' ? dto.businessDate : '';
  // `2026-12-13` → `13/12/2026`: day-first, and one LTR run so bidi cannot
  // reorder the date around the time.
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(businessDateText);
  const displayDate = dateMatch
    ? `${dateMatch[3]}/${dateMatch[2]}/${dateMatch[1]}`
    : businessDateText;
  const metaDateText = timePart
    ? `${displayDate}  ${timePart}`.trim()
    : displayDate;
  if (metaDateText.length > 0) {
    withColor(C.muted!, () => {
      drawLine(metaDateText, { size: 7.4, align: 'center', gapAfter: 0.5 });
    });
  }
  if (timePart && dto.timeZone) {
    withColor(C.muted!, () => {
      drawLine(`(${dto.timeZone})`, { size: 6.5, align: 'center', gapAfter: 2 });
    });
  }
  const taxNumberPdf = nonEmptyString(raw['taxNumber']);
  if (taxNumberPdf !== null) {
    withColor(C.muted!, () => {
      drawLine(`${L.taxNumber}: ${taxNumberPdf}`, { size: 6.8, align: 'center', gapAfter: 0.5 });
    });
  }
  const cashierPdf = nonEmptyString(raw['cashier']);
  if (cashierPdf !== null) {
    withColor(C.slate!, () => {
      drawLine(`${L.cashier}: ${cashierPdf}`, { size: 7.4, align: 'center', gapAfter: 0.5 });
    });
  }
  const customerPdf = nonEmptyString(raw['customerName']);
  if (customerPdf !== null) {
    withColor(C.slate!, () => {
      drawLine(`${L.customer}: ${customerPdf}`, { size: 7.4, align: 'center', gapAfter: 0.5 });
    });
  }

  if (isRefund) {
    y += 1;
    drawPill(L.refund, y, 8, C.tint!, C.gold!, 10);
    y += 11;
    if (originalReceiptNo !== null) {
      withColor(C.gold!, () => {
        drawLine(`${L.original}: ${originalReceiptNo}`, { size: 8.5, gapAfter: 2 });
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Items header                                                        */
  /* ------------------------------------------------------------------ */
  y += 1;
  const itemsHeader = setFontFor(L.items, 8, true);
  withColor(C.navy!, () => {
    doc.text(
      itemsHeader,
      lang === 'ar' ? PAGE_WIDTH_MM - MARGIN_MM - 4.6 : MARGIN_MM + 4.6,
      y + 3.6,
      { align: lang === 'ar' ? 'right' : 'left', isInputVisual: true, isOutputVisual: true },
    );
  });
  y += 8;

  /* ------------------------------------------------------------------ */
  /* Items: zebra rows with a coloured accent bar                        */
  /* ------------------------------------------------------------------ */
  let itemIndex = 0;
  for (const item of dto.items) {
    const primaryName = item.nameAr ?? item.nameEn ?? item.sku;
    const primaryAlign: TextAlign = hasArabic(primaryName) ? 'right' : 'left';

    // Measure first so the tinted row can be drawn behind the text.
    const nameLines = wrapText(primaryName, 9.4);
    const showEnglish =
      Boolean(item.nameAr) && Boolean(item.nameEn) && item.nameEn !== item.nameAr;
    const englishLines = showEnglish ? wrapText(item.nameEn ?? '', 7.4) : [];

    const nameLineHeight = 3.9;
    const rowHeight =
      3.4 + nameLines.length * nameLineHeight + englishLines.length * 3.1 + 4.4;

    ensureSpace(rowHeight + 2);
    const rowTop = y - 3.1;

    const isEven = itemIndex % 2 === 0;
    doc.setFillColor(
      isEven ? C.tintNavy![0] : 255,
      isEven ? C.tintNavy![1] : 255,
      isEven ? C.tintNavy![2] : 255,
    );
    doc.roundedRect(MARGIN_MM, rowTop, MAX_TEXT_WIDTH_MM, rowHeight, 1.8, 1.8, 'F');

    for (const nameLine of nameLines) {
      drawLine(nameLine, {
        size: 9.4,
        align: primaryAlign,
        bold: true,
        gapAfter: 1,
      });
    }
    if (englishLines.length > 0) {
      withColor(C.muted!, () => {
        for (const nameLine of englishLines) {
          drawLine(nameLine, { size: 7.4, align: 'left', gapAfter: 1 });
        }
      });
    }

    const unitName = unitLabel(item.unit, lang);
    const skuText = setFontFor(
      `${item.sku} ×${item.qty}${unitName !== null ? ` ${unitName}` : ''}`,
      7.2,
      false,
    );
    const amountText = setFontFor(
      `${formatMinorAmount(item.lineTotalMinor, dto.currency)} ${dto.currency}`,
      8.8,
      true,
    );
    doc.setTextColor(C.muted![0], C.muted![1], C.muted![2]);
    doc.text(skuText, MARGIN_MM + 4.4, y, { align: 'left', isInputVisual: true, isOutputVisual: true });
    doc.setTextColor(C.navy![0], C.navy![1], C.navy![2]);
    doc.text(amountText, PAGE_WIDTH_MM - MARGIN_MM - 3.2, y, {
      align: 'right',
      isInputVisual: true,
      isOutputVisual: true,
    });
    doc.setTextColor(C.ink![0], C.ink![1], C.ink![2]);

    y += 4.6;
    itemIndex += 1;
  }

  /* ------------------------------------------------------------------ */
  /* Totals card                                                         */
  /* ------------------------------------------------------------------ */
  ensureTotalsBlockFits();
  y += 2;

  const summaryRows: Array<[string, string]> = [
    [L.subtotal, `${formatMinorAmount(dto.convertedSubtotalMinor, dto.currency)} ${dto.currency}`],
  ];
  if (dto.discountPaymentMinor > 0) {
    summaryRows.push([
      L.discount,
      `-${formatMinorAmount(dto.discountPaymentMinor, dto.currency)} ${dto.currency}`,
    ]);
  }
  const taxPaymentMinorPdf = finiteNumberOr(raw['taxPaymentMinor'], 0);
  if (taxPaymentMinorPdf > 0) {
    summaryRows.push([
      L.tax,
      `${formatMinorAmount(taxPaymentMinorPdf, dto.currency)} ${dto.currency}`,
    ]);
  }
  if (dto.currency !== 'USD') {
    summaryRows.push([
      L.usdSubtotal,
      `${formatMinorAmount(dto.subtotalUsdCents, 'USD')} USD`,
    ]);
  }
  if (dto.currency !== 'USD' && dto.rateUnitsPerUsd !== null) {
    summaryRows.push([L.rate, `1 USD = ${dto.rateUnitsPerUsd} ${dto.currency}`]);
  }

  const cardHeight = 6 + summaryRows.length * 4.9 + 13.5;
  ensureSpace(cardHeight + 4);
  doc.setFillColor(C.tintNavy![0], C.tintNavy![1], C.tintNavy![2]);
  doc.roundedRect(MARGIN_MM, y, MAX_TEXT_WIDTH_MM, cardHeight, 2.5, 2.5, 'F');
  doc.setFillColor(C.navySoft![0], C.navySoft![1], C.navySoft![2]);
  doc.rect(MARGIN_MM, y, MAX_TEXT_WIDTH_MM, 1.6, 'F');

  let rowY = y + 6.8;
  for (const [label, value] of summaryRows) {
    drawRowAt(label, value, rowY, C.muted!, C.ink!, 7.5);
    rowY += 4.9;
  }

  // The headline: one solid navy bar, gold hairline at its left edge.
  const barTop = rowY - 2.5;
  doc.setFillColor(C.navy![0], C.navy![1], C.navy![2]);
  doc.roundedRect(MARGIN_MM + 1.5, barTop, MAX_TEXT_WIDTH_MM - 3, 10.5, 2, 2, 'F');

  const totalLabel = setFontFor(L.total, 7.8, true);
  doc.setTextColor(C.white![0], C.white![1], C.white![2]);
  doc.text(
    totalLabel,
    lang === 'ar' ? PAGE_WIDTH_MM - MARGIN_MM - 3.5 : MARGIN_MM + 3.5,
    barTop + 6.6,
    {
      align: lang === 'ar' ? 'right' : 'left',
      isInputVisual: true,
      isOutputVisual: true,
    },
  );
  const totalValue = setFontFor(
    `${formatMinorAmount(dto.totalDueMinor, dto.currency)} ${dto.currency}`,
    10.6,
    true,
  );
  doc.text(
    totalValue,
    lang === 'ar' ? MARGIN_MM + 3.2 : PAGE_WIDTH_MM - MARGIN_MM - 3.2,
    barTop + 7,
    {
      align: lang === 'ar' ? 'left' : 'right',
      isInputVisual: true,
      isOutputVisual: true,
    },
  );
  doc.setTextColor(C.ink![0], C.ink![1], C.ink![2]);

  y += cardHeight + 2.6;

  /* ------------------------------------------------------------------ */
  /* Payment                                                             */
  /* ------------------------------------------------------------------ */
  const paymentRows: PdfPaymentRow[] = Array.isArray(raw['payments'])
    ? (raw['payments'] as unknown[])
        .map((entry) =>
          entry !== null && typeof entry === 'object'
            ? (entry as Record<string, unknown>)
            : null,
        )
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .map((entry) => ({
          method: typeof entry['method'] === 'string' ? entry['method'] : 'cash',
          amountMinor: finiteNumberOr(entry['amountMinor'], 0),
          points: finiteNumberOr(entry['points'], 0),
          shamcashReceiptNo: nonEmptyString(entry['shamcashReceiptNo']),
        }))
    : [];
  const paymentLabelPdf = (method: string): string => {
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
  if (paymentRows.length > 0) {
    for (const payment of paymentRows) {
      ensureSpace(9);
      const label =
        payment.method === 'points'
          ? `${L.points} (${payment.points} ${L.pointsUnit})`
          : paymentLabelPdf(payment.method);
      drawRowAt(
        label,
        `${formatMinorAmount(payment.amountMinor, dto.currency)} ${dto.currency}`,
        y,
        C.slate!,
        C.ink!,
        7.8,
        true,
      );
      y += 4.9;
      if (payment.method === 'shamcash' && payment.shamcashReceiptNo !== null) {
        withColor(C.muted!, () => {
          drawLine(`${L.shamNo}: ${payment.shamcashReceiptNo}`, { size: 7, gapAfter: 1.5 });
        });
      }
    }
    if (dto.changeMinor !== null && dto.changeMinor > 0) {
      drawRowAt(
        L.change,
        `${formatMinorAmount(dto.changeMinor, dto.currency)} ${dto.currency}`,
        y,
        C.slate!,
        C.slate!,
        8.4,
        true,
      );
      y += 4.9;
    }
  } else if (dto.paymentMethod === 'shamcash') {
    drawPill(L.shamcash, y, 7.2, C.navySoft!, C.white!, 8.4);
    y += 9.4;
    if (dto.shamcashReceiptNo) {
      withColor(C.navySoft!, () => {
        drawLine(`${L.shamNo}: ${dto.shamcashReceiptNo}`, { size: 7.4, gapAfter: 2 });
      });
    }
  } else {
    drawPill(L.cash, y, 7.2, C.slate!, C.white!, 8.4);
    y += 9.4;
    if (dto.tenderedMinor !== null) {
      drawRowAt(
        L.tendered,
        `${formatMinorAmount(dto.tenderedMinor, dto.currency)} ${dto.currency}`,
        y,
        C.muted!,
        C.ink!,
        7.5,
      );
      y += 4.9;
    }
    if (dto.changeMinor !== null) {
      drawRowAt(
        L.change,
        `${formatMinorAmount(dto.changeMinor, dto.currency)} ${dto.currency}`,
        y,
        C.slate!,
        C.slate!,
        8.4,
        true,
      );
      y += 4.9;
    }
  }

  // v2 loyalty / note rows (only when present).
  const pointsEarnedPdf = finiteNumberOr(raw['pointsEarned'], 0);
  const pointsRedeemedPdf = finiteNumberOr(raw['pointsRedeemed'], 0);
  if (pointsEarnedPdf > 0) {
    y += 1;
    withColor(C.navy!, () => {
      drawLine(`${L.pointsEarned}: +${pointsEarnedPdf}`, { size: 7.4, gapAfter: 0.5 });
    });
  }
  if (pointsRedeemedPdf > 0) {
    withColor(C.slate!, () => {
      drawLine(`${L.pointsRedeemed}: ${pointsRedeemedPdf}`, { size: 7.4, gapAfter: 0.5 });
    });
  }
  const notePdf = nonEmptyString(raw['note']);
  if (notePdf !== null) {
    withColor(C.slate!, () => {
      drawLine(`${L.note}: ${notePdf}`, { size: 7.2, gapAfter: 1 });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Footer                                                              */
  /* ------------------------------------------------------------------ */
  y += 3;
  ensureSpace(20);
  // Footer banner: text baselines start INSIDE the banner, not on its top
  // edge (which put the Arabic thank-you above the coloured area).
  doc.setFillColor(C.tint![0], C.tint![1], C.tint![2]);
  doc.roundedRect(MARGIN_MM, y, MAX_TEXT_WIDTH_MM, 13.5, 2.2, 2.2, 'F');
  y += 5.6;

  const footerText =
    nonEmptyString(opts.footerText) ?? nonEmptyString(raw['receiptFooter']);
  if (footerText !== null) {
    withColor(C.ink!, () => {
      drawLine(footerText, { size: 8.8, gapAfter: 1 });
    });
  } else if (opts.showBothLangs === false) {
    withColor(C.ink!, () => {
      drawLine(lang === 'ar' ? 'شكراً لزيارتكم' : 'Thank you!', { size: 9, bold: true, gapAfter: 1 });
    });
  } else {
    withColor(C.ink!, () => {
      drawLine('شكراً لزيارتكم', { size: 9, bold: true, gapAfter: 1 });
      drawLine('Thank you!', { size: 7.4, gapAfter: 1 });
    });
  }

  return new Blob([doc.output('arraybuffer')], { type: 'application/pdf' });
}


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
const ARABIC_PATTERN = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const PAGE_WIDTH_MM = 80;
const PAGE_HEIGHT_MM = 220;
const MARGIN_MM = 6;

function hasArabic(text: string): boolean {
  return ARABIC_PATTERN.test(text);
}

/** Minimal shape of the `arabic-reshaper` module (it ships no types). */
interface ArabicReshaperModule {
  convertArabic(text: string): string;
}

interface ArabicShaper {
  /** Logical-order text -> visual-order, presentation-form text. */
  shape(text: string): string;
}

let shaperPromise: Promise<ArabicShaper> | null = null;

/** Lazily load the shaping libraries; cached after the first receipt. */
function loadShaper(): Promise<ArabicShaper> {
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
 */
function loadFontBase64(): Promise<string> {
  fontBase64Promise ??= (async () => {
    try {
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
      const cwd = typeof process !== 'undefined' ? process.cwd() : '';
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
 * receipt is actually requested.
 */
export async function generateReceiptPdf(dto: ReceiptDto): Promise<Blob> {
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
  const xFor = (align: TextAlign): number =>
    align === 'left' ? MARGIN_MM : align === 'right' ? PAGE_WIDTH_MM - MARGIN_MM : PAGE_WIDTH_MM / 2;

  const ensureSpace = (neededMm: number): void => {
    if (y + neededMm > PAGE_HEIGHT_MM - MARGIN_MM) {
      doc.addPage([PAGE_WIDTH_MM, PAGE_HEIGHT_MM]);
      y = MARGIN_MM + 4;
    }
  };

  const setFontFor = (
    rawText: string,
    size: number,
    bold: boolean,
    preShaped = false,
  ): string => {
    const arabic = hasArabic(rawText);
    doc.setFont(arabic ? FONT_FAMILY : 'helvetica', arabic ? 'normal' : bold ? 'bold' : 'normal');
    doc.setFontSize(size);
    return arabic && !preShaped ? shaper.shape(rawText) : rawText;
  };

  const drawLine = (rawText: string, options: DrawOptions = {}): void => {
    const { size = 11, align = 'center', bold = false } = options;
    ensureSpace(size * 0.6 + 2);
    const text = setFontFor(rawText, size, bold, options.preShaped ?? false);
    doc.text(text, xFor(align), y, { align });
    y += size * 0.5 + (options.gapAfter ?? 2);
  };

  const drawDivider = (): void => {
    ensureSpace(6);
    doc.setDrawColor(160, 160, 160);
    doc.setLineWidth(0.2);
    doc.line(MARGIN_MM, y, PAGE_WIDTH_MM - MARGIN_MM, y);
    y += 4.5;
  };

  /** Label on the left, amount on the right (both Latin runs). */
  const drawAmountRow = (label: string, value: string, bold = false, size = 11): void => {
    ensureSpace(size * 0.6 + 2);
    doc.setFont('helvetica', bold ? 'bold' : 'normal');
    doc.setFontSize(size);
    doc.text(label, MARGIN_MM, y, { align: 'left' });
    doc.text(value, PAGE_WIDTH_MM - MARGIN_MM, y, { align: 'right' });
    y += size * 0.5 + 2;
  };

  const wrapText = (rawText: string, size: number): string[] => {
    const text = setFontFor(rawText, size, false);
    const lines = doc.splitTextToSize(text, PAGE_WIDTH_MM - MARGIN_MM * 2) as string[];
    return lines.length > 0 ? lines : [text];
  };

  // Header: shop identity (Arabic name shaped, English name beneath).
  drawLine(dto.shopNameAr, { size: 18, bold: true, gapAfter: 3 });
  drawLine(dto.shopNameEn, { size: 10, bold: true, gapAfter: 3 });
  if (dto.shopPhone) {
    drawLine(dto.shopPhone, { size: 9 });
  }
  if (dto.shopAddress) {
    drawLine(dto.shopAddress, { size: 9, gapAfter: 3 });
  }

  if (dto.isRefund) {
    drawLine('مرتجع — REFUND', { size: 13, bold: true, gapAfter: 3 });
  }

  drawDivider();
  drawLine(`Receipt ${dto.receiptNo}`, { size: 10 });
  const timePart = dto.createdAt.slice(11, 16);
  drawLine(timePart ? `${dto.businessDate}  ${timePart}` : dto.businessDate, { size: 9, gapAfter: 3 });
  drawDivider();

  // Items: primary name (Arabic when present), English name second, then
  // SKU/qty on the left and the net line total on the right.
  for (const item of dto.items) {
    const primaryName = item.nameAr ?? item.nameEn ?? item.sku;
    const primaryAlign: TextAlign = hasArabic(primaryName) ? 'right' : 'left';
    for (const nameLine of wrapText(primaryName, 11)) {
      drawLine(nameLine, { size: 11, align: primaryAlign, gapAfter: 1, preShaped: true });
    }
    if (item.nameAr && item.nameEn && item.nameEn !== item.nameAr) {
      doc.setTextColor(100, 100, 100);
      drawLine(item.nameEn, { size: 9, align: 'left', gapAfter: 1 });
      doc.setTextColor(0, 0, 0);
    }
    drawAmountRow(
      `${item.sku} x${item.qty}`,
      `${formatMinorAmount(item.lineTotalMinor, dto.currency)} ${dto.currency}`,
      false,
      10,
    );
    y += 1;
  }

  drawDivider();

  // Totals: converted subtotal, ticket discount, amount due, rate/USD echo.
  drawAmountRow('Subtotal', `${formatMinorAmount(dto.convertedSubtotalMinor, dto.currency)} ${dto.currency}`);
  if (dto.discountPaymentMinor > 0) {
    drawAmountRow(
      'Discount',
      `-${formatMinorAmount(dto.discountPaymentMinor, dto.currency)} ${dto.currency}`,
    );
  }
  drawAmountRow('Total', `${formatMinorAmount(dto.totalDueMinor, dto.currency)} ${dto.currency}`, true, 13);
  if (dto.rateUnitsPerUsd !== null) {
    drawLine(`USD 1 = ${dto.rateUnitsPerUsd} ${dto.currency}`, { size: 9 });
  }
  drawAmountRow('Subtotal (USD)', `${formatMinorAmount(dto.subtotalUsdCents, 'USD')} USD`, false, 9);

  drawDivider();

  // Payment block.
  if (dto.paymentMethod === 'shamcash') {
    drawLine('شام كاش ShamCash', { size: 11, bold: true });
    if (dto.shamcashReceiptNo) {
      drawLine(`رقم إيصال شام كاش: ${dto.shamcashReceiptNo}`, { size: 11 });
    }
  } else {
    drawLine('Cash — نقداً', { size: 11, bold: true });
    if (dto.tenderedMinor !== null) {
      drawAmountRow('Tendered', `${formatMinorAmount(dto.tenderedMinor, dto.currency)} ${dto.currency}`, false, 10);
    }
    if (dto.changeMinor !== null) {
      drawAmountRow('Change', `${formatMinorAmount(dto.changeMinor, dto.currency)} ${dto.currency}`, false, 10);
    }
  }

  drawDivider();
  drawLine('شكراً لزيارتكم', { size: 11 });
  drawLine('Thank you!', { size: 10 });

  return new Blob([doc.output('arraybuffer')], { type: 'application/pdf' });
}


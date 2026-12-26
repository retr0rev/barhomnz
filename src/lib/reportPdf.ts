/**
 * Report summary PDFs (review I7, spec §8.5 C15).
 *
 * Daily-sales and profit reports get a printable/downloadable PDF summary;
 * detail rows stay CSV-first. This module is deliberately string-agnostic:
 * every label, heading and note is passed in by the caller (the Reports
 * page supplies `t.reports` strings), so no i18n catalog leaks into a lib.
 * Money is rendered from integer minor units with the shared integer-string
 * formatter — never float math.
 *
 * Arabic text goes through the same pipeline as receipt PDFs: jsPDF draws
 * glyphs left-to-right and does no shaping, so strings run through
 * `arabic-reshaper` (presentation forms) then `bidi-js` (Unicode BiDi
 * visual reordering). The shaping/font helpers are exported by `pdf.ts`
 * and reused here so there is exactly one font-loading implementation
 * (Noto Sans Arabic from `public/fonts/`, VFS-embedded).
 *
 * jsPDF is lazy-imported so the Reports screen stays lean until a PDF is
 * requested.
 */
import type { CurrencyCode } from '../../shared/types';
import type { DailyReport, ProfitReport } from './api';
import {
  ARABIC_FONT_FILE,
  ARABIC_FONT_FAMILY,
  formatMinorAmount,
  hasArabic,
  loadFontBase64,
  loadShaper,
} from './pdf';

const PAGE_WIDTH_MM = 210;
const PAGE_HEIGHT_MM = 297;
const MARGIN_MM = 14;
const CONTENT_WIDTH_MM = PAGE_WIDTH_MM - MARGIN_MM * 2;
/** The by-day profit table is capped; the rest stays in the CSV export. */
export const PROFIT_DAY_ROW_LIMIT = 31;

type TextAlign = 'left' | 'right' | 'center';

/** One rendered table; `header` may be empty for a plain two-column list. */
export interface PdfTable {
  heading?: string;
  header: readonly string[];
  rows: ReadonlyArray<ReadonlyArray<string>>;
  /** Per-column alignment; defaults to left for column 0, right elsewhere. */
  align?: ReadonlyArray<TextAlign>;
}

/** Everything {@link generateReportPdf} needs — all strings are caller-supplied. */
export interface ReportPdfOptions {
  /** Localized report title (e.g. `t.reports.tabDaily`). */
  title: string;
  /** Localized subtitle (date or range line). */
  subtitle?: string;
  /** Header line; defaults to the bilingual shop name. */
  shopLine?: string;
  /** Bold headline metrics rendered as label/value rows. */
  headline?: ReadonlyArray<{ label: string; value: string }>;
  /** Right-to-left layout: columns run right-to-left, labels lead on the right. */
  rtl?: boolean;
  /** Tables in render order. */
  tables?: ReadonlyArray<PdfTable>;
  /** Trailing note (e.g. "+8 more days — see the CSV export"). */
  note?: string;
}

/** Caller-supplied daily-report labels (the lib adds no strings of its own). */
export interface DailyPdfLabels {
  title: string;
  dateLabel: string;
  totalsHeading: string;
  receiptsLabel: string;
  grossLabel: string;
  refundsLabel: string;
  netLabel: string;
  bucketsHeading: string;
  /** `[method, currency, gross, refunds, net, netUsd, count]`. */
  bucketHeader: readonly string[];
  methodCash: string;
  methodShamcash: string;
}

/** Caller-supplied profit-report labels. */
export interface ProfitPdfLabels {
  title: string;
  rangeLabel: string;
  netRevenueLabel: string;
  costLabel: string;
  expensesLabel: string;
  profitLabel: string;
  marginLabel: string;
  byDayHeading: string;
  /** `[day, netRevenue, cost, expenses, profit]`. */
  byDayHeader: readonly string[];
}

export interface ReportPdfLayoutOptions {
  shopLine?: string;
  note?: string;
  /** Right-to-left layout (Arabic UI). */
  rtl?: boolean;
}

const DEFAULT_SHOP_LINE = 'Barhomnz · برهومنز';

function money(minor: number, currency: CurrencyCode): string {
  return `${formatMinorAmount(minor, currency)} ${currency}`;
}

/** `2026-12-13` → `13/12/2026`, for the subtitle line. */
function displayDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : iso;
}

/**
 * Render a caller-described report as an A4 PDF. All text is passed in;
 * Arabic runs are shaped/reordered, Latin runs use Helvetica.
 */
export async function generateReportPdf(options: ReportPdfOptions): Promise<Blob> {
  const [{ jsPDF }, shaper, fontBase64] = await Promise.all([
    import('jspdf'),
    loadShaper(),
    loadFontBase64(),
  ]);

  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  doc.addFileToVFS(ARABIC_FONT_FILE, fontBase64);
  doc.addFont(ARABIC_FONT_FILE, ARABIC_FONT_FAMILY, 'normal');
  doc.setProperties({ title: options.title });

  const rtl = options.rtl === true;

  const xFor = (align: TextAlign): number =>
    align === 'left'
      ? MARGIN_MM
      : align === 'right'
        ? PAGE_WIDTH_MM - MARGIN_MM
        : PAGE_WIDTH_MM / 2;

  let y = MARGIN_MM;

  const ensureSpace = (neededMm: number): void => {
    if (y + neededMm > PAGE_HEIGHT_MM - MARGIN_MM) {
      doc.addPage('a4', 'portrait');
      y = MARGIN_MM;
    }
  };

  /**
   * Select the font for a run WITHOUT shaping. Split/shaped strings are
   * already in visual order; re-shaping them reverses Arabic again, which
   * is what used to scramble every heading in this PDF.
   */
  const applyFont = (rawText: string, size: number, bold: boolean): void => {
    const arabic = hasArabic(rawText);
    doc.setFont(
      arabic ? ARABIC_FONT_FAMILY : 'helvetica',
      arabic ? 'normal' : bold ? 'bold' : 'normal',
    );
    doc.setFontSize(size);
  };

  /** Set the font for `rawText` and return its shape-ready visual string. */
  const prepare = (rawText: string, size: number, bold: boolean): string => {
    applyFont(rawText, size, bold);
    return hasArabic(rawText) ? shaper.shape(rawText) : rawText;
  };

  /**
   * Wrap an ALREADY-SHAPED string by measured width.
   *
   * `doc.splitTextToSize` runs jsPDF's own bidi engine, which reverses a
   * visual-order Arabic run a second time — that is what mirrored the
   * report title and table headers. Measuring with `getTextWidth` keeps the
   * string exactly as the shaper produced it.
   */
  const splitShaped = (text: string, maxWidth: number, rtl = false): string[] => {
    const lines: string[] = [];
    let current = '';
    for (const word of text.split(' ')) {
      const candidate = current.length > 0 ? `${current} ${word}` : word;
      if (doc.getTextWidth(candidate) <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current.length > 0) {
        lines.push(current);
        current = '';
      }
      if (doc.getTextWidth(word) <= maxWidth) {
        current = word;
        continue;
      }
      // A single token wider than the column: break it by character.
      let chunk = '';
      for (const char of Array.from(word)) {
        if (doc.getTextWidth(chunk + char) <= maxWidth) {
          chunk += char;
        } else {
          if (chunk.length > 0) lines.push(chunk);
          chunk = char;
        }
      }
      current = chunk;
    }
    if (current.length > 0) lines.push(current);
    const result = lines.length > 0 ? lines : [''];
    // A shaped RTL run reads right-to-left, so its first logical line is the
    // last one produced by splitting in visual order. Flip so the opening
    // words sit on the top line.
    return rtl ? result.reverse() : result;
  };

  interface ParagraphOptions {
    size?: number;
    bold?: boolean;
    align?: TextAlign;
    gapAfter?: number;
    color?: readonly [number, number, number];
  }

  const drawParagraph = (
    rawText: string,
    {
      size = 11,
      bold = false,
      align = rtl ? 'right' : 'left',
      gapAfter = 2,
      color = [13, 27, 42],
    }: ParagraphOptions = {},
  ): void => {
    const text = prepare(rawText, size, bold);
    doc.setTextColor(color[0], color[1], color[2]);
    const lines = splitShaped(text, CONTENT_WIDTH_MM, hasArabic(rawText)).filter(
      (line) => line.length > 0,
    );
    const lineHeight = size * 0.42;
    for (const line of lines.length > 0 ? lines : [text]) {
      ensureSpace(lineHeight + 1.5);
      // Already shaped: only re-select the font, never reshape.
      applyFont(rawText, size, bold);
      doc.text(line, xFor(align), y, {
        align,
        isInputVisual: true,
        isOutputVisual: true,
      });
      y += lineHeight;
    }
    y += gapAfter;
    doc.setTextColor(13, 27, 42);
  };

  const drawDivider = (): void => {
    ensureSpace(5);
    // Barhomnz Tide royal-blue hairline.
    doc.setDrawColor(31, 91, 216);
    doc.setLineWidth(0.25);
    doc.line(MARGIN_MM, y, PAGE_WIDTH_MM - MARGIN_MM, y);
    y += 4;
  };

  const columnAlign = (table: PdfTable, index: number): TextAlign => {
    const explicit = table.align?.[index];
    if (explicit) return explicit;
    return rtl ? 'right' : index === 0 ? 'left' : 'right';
  };

  /** Logical column index → physical slot (Arabic tables run right-to-left). */
  const physical = (logicalIndex: number, columns: number): number =>
    rtl ? columns - 1 - logicalIndex : logicalIndex;

  /** Draw one table, repeating its header after a page break. */
  const drawTable = (table: PdfTable, size: number): void => {
    const columns = Math.max(table.header.length, ...table.rows.map((row) => row.length), 1);
    const colWidth = CONTENT_WIDTH_MM / columns;
    const lineHeight = size * 0.42;
    const cellPadding = 1.2;

    if (table.heading) {
      drawParagraph(table.heading, { size: size + 1, bold: true, gapAfter: 2 });
    }

    const drawHeader = (): void => {
      if (table.header.length === 0) return;
      const cells = table.header.map((cell) => {
        const text = prepare(cell, size, true);
        const lines = splitShaped(text, colWidth - 3, hasArabic(cell)).filter(
          (line) => line.length > 0,
        );
        return lines.length > 0 ? lines : [text];
      });
      const headerLines = Math.max(1, ...cells.map((lines) => lines.length));
      const headerHeight = headerLines * lineHeight + cellPadding * 2;
      ensureSpace(headerHeight);
      // Barhomnz brand-soft header tint with deep-navy labels.
      doc.setFillColor(238, 243, 249);
      doc.rect(MARGIN_MM, y - 0.4, CONTENT_WIDTH_MM, headerHeight, 'F');
      doc.setTextColor(13, 27, 42);
      cells.forEach((lines, index) => {
        const align = columnAlign(table, index);
        const cell = table.header[index] ?? '';
        applyFont(cell, size, true);
        const slot = MARGIN_MM + physical(index, columns) * colWidth;
        const x = align === 'left' ? slot + 1.5 : slot + colWidth - 1.5;
        lines.forEach((line, lineIndex) => {
          doc.text(line, x, y + lineIndex * lineHeight + lineHeight - 0.3, {
            align,
            isInputVisual: true,
            isOutputVisual: true,
          });
        });
      });
      doc.setTextColor(13, 27, 42);
      y += headerHeight;
    };

    drawHeader();

    for (const row of table.rows) {
      // Measure: wrap every cell to its column width, row height = max lines.
      const prepared = Array.from({ length: columns }, (_, index) => {
        const cell = row[index] ?? '';
        const text = prepare(cell, size, false);
        return splitShaped(text, colWidth - 3, hasArabic(cell)).filter(
          (line) => line.length > 0,
        );
      });
      const maxLines = Math.max(1, ...prepared.map((cell) => cell.length));
      const rowHeight = maxLines * lineHeight + cellPadding;
      if (y + rowHeight > PAGE_HEIGHT_MM - MARGIN_MM) {
        doc.addPage('a4', 'portrait');
        y = MARGIN_MM;
        drawHeader();
      }
      const rowTop = y;
      doc.setTextColor(13, 27, 42);
      prepared.forEach((cell, index) => {
        const align = columnAlign(table, index);
        const slot = MARGIN_MM + physical(index, columns) * colWidth;
        const left = align === 'left' ? slot + 1.5 : slot + colWidth - 1.5;
        const raw = row[index] ?? '';
        cell.forEach((line, lineIndex) => {
          applyFont(raw, size, false);
          doc.text(line, left, rowTop + lineIndex * lineHeight + lineHeight - 0.3, {
            align,
            isInputVisual: true,
            isOutputVisual: true,
          });
        });
      });
      y = rowTop + rowHeight;
      doc.setDrawColor(214, 226, 238);
      doc.setLineWidth(0.1);
      doc.line(MARGIN_MM, y, PAGE_WIDTH_MM - MARGIN_MM, y);
    }
    y += 4;
  };

  // Header block: deep-navy title with the Barhomnz steel accent bar.
  doc.setFillColor(83, 118, 146);
  doc.rect(PAGE_WIDTH_MM / 2 - 12, MARGIN_MM - 5, 24, 1.2, 'F');
  y = MARGIN_MM + 2;
  drawParagraph(options.title, {
    size: 17,
    bold: true,
    align: 'center',
    gapAfter: 2,
    color: [13, 27, 42],
  });
  drawParagraph(options.shopLine ?? (rtl ? 'برهومنز · Barhomnz' : DEFAULT_SHOP_LINE), {
    size: 10,
    align: 'center',
    gapAfter: options.subtitle ? 1 : 3,
    color: [81, 105, 123],
  });
  if (options.subtitle) {
    drawParagraph(options.subtitle, { size: 10, align: 'center', gapAfter: 3 });
  }
  drawDivider();

  for (const metric of options.headline ?? []) {
    const lineSize = 11;
    ensureSpace(lineSize * 0.5 + 2);
    const shapedLabel = prepare(metric.label, lineSize, false);
    doc.text(shapedLabel, rtl ? PAGE_WIDTH_MM - MARGIN_MM : MARGIN_MM, y, {
      align: rtl ? 'right' : 'left',
      isInputVisual: true,
      isOutputVisual: true,
    });
    const shapedValue = prepare(metric.value, lineSize, true);
    doc.text(shapedValue, rtl ? MARGIN_MM : PAGE_WIDTH_MM - MARGIN_MM, y, {
      align: rtl ? 'left' : 'right',
      isInputVisual: true,
      isOutputVisual: true,
    });
    y += lineSize * 0.5 + 2;
  }
  if ((options.headline ?? []).length > 0) drawDivider();

  for (const table of options.tables ?? []) {
    drawTable(table, 9.5);
  }

  if (options.note) {
    drawParagraph(options.note, { size: 9, gapAfter: 0, color: [81, 105, 123] });
  }

  return new Blob([doc.output('arraybuffer')], { type: 'application/pdf' });
}

/** Daily-sales summary PDF (totals in USD + the method × currency buckets). */
export async function generateDailyPdf(
  report: DailyReport,
  date: string,
  labels: DailyPdfLabels,
  options: ReportPdfLayoutOptions = {},
): Promise<Blob> {
  const totals = report.totalsUsd;
  const headline = [
    { label: labels.receiptsLabel, value: String(report.receiptCount) },
    { label: labels.grossLabel, value: money(totals.grossUsdCents, 'USD') },
    { label: labels.refundsLabel, value: money(totals.refundsUsdCents, 'USD') },
    { label: labels.netLabel, value: money(totals.netUsdCents, 'USD') },
  ];

  const buckets: PdfTable = {
    heading: labels.bucketsHeading,
    header: labels.bucketHeader,
    rows: report.buckets.map((bucket) => [
      bucket.paymentMethod === 'cash' ? labels.methodCash : labels.methodShamcash,
      bucket.paymentCurrency,
      money(bucket.grossDueMinor, bucket.paymentCurrency),
      money(bucket.refundsDueMinor, bucket.paymentCurrency),
      money(bucket.netDueMinor, bucket.paymentCurrency),
      money(bucket.netUsdCents, 'USD'),
      String(bucket.count),
    ]),
  };

  return generateReportPdf({
    title: labels.title,
    subtitle: `${labels.dateLabel}: ${displayDate(date)}`,
    shopLine: options.shopLine,
    headline,
    rtl: options.rtl,
    tables: [buckets],
    note: options.note,
  });
}

/**
 * Profit summary PDF: headline margins + up to {@link PROFIT_DAY_ROW_LIMIT}
 * by-day rows. The caller computes `options.note` (e.g. "+8 more days")
 * because only it knows the localized wording.
 */
export async function generateProfitPdf(
  report: ProfitReport,
  labels: ProfitPdfLabels,
  options: ReportPdfLayoutOptions = {},
): Promise<Blob> {
  const headline = [
    { label: labels.netRevenueLabel, value: money(report.netRevenueUsdCents, 'USD') },
    { label: labels.costLabel, value: money(report.costUsdCents, 'USD') },
    { label: labels.expensesLabel, value: money(report.expensesUsdCents, 'USD') },
    { label: labels.profitLabel, value: money(report.profitUsdCents, 'USD') },
    { label: labels.marginLabel, value: `${(report.marginBps / 100).toFixed(2)}%` },
  ];

  const byDay: PdfTable = {
    heading: labels.byDayHeading,
    header: labels.byDayHeader,
    rows: report.byDay.slice(0, PROFIT_DAY_ROW_LIMIT).map((day) => [
      day.date,
      money(day.netRevenueUsdCents, 'USD'),
      money(day.costUsdCents, 'USD'),
      money(day.expensesUsdCents, 'USD'),
      money(day.profitUsdCents, 'USD'),
    ]),
  };

  return generateReportPdf({
    title: labels.title,
    subtitle: `${labels.rangeLabel}: ${displayDate(report.from)} – ${displayDate(report.to)}`,
    shopLine: options.shopLine,
    headline,
    rtl: options.rtl,
    tables: [byDay],
    note: options.note,
  });
}

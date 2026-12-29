/**
 * Report & tabular export PDFs (A4 portrait / auto-landscape).
 *
 * Daily-sales, profit summaries, and full-data / single-table exports all
 * share this pipeline. Arabic text runs through `arabic-reshaper` + `bidi-js`
 * with embedded Noto Sans Arabic from `public/fonts/`. Wrapping happens on
 * logical-order text BEFORE shaping each line so mixed Arabic/English runs
 * never invert or scramble across line breaks.
 *
 * Wide tables (7+ columns) automatically switch to A4 landscape and compute
 * proportional column widths from actual measured header/cell widths so values
 * like receipt numbers, dates, and names stay clean and scannable.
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

/** The by-day profit table is capped; the rest stays in the CSV export. */
export const PROFIT_DAY_ROW_LIMIT = 31;

type TextAlign = 'left' | 'right' | 'center';
type Rgb = readonly [number, number, number];

/** One rendered table; `header` may be empty for a plain two-column list. */
export interface PdfTable {
  heading?: string;
  header: readonly string[];
  rows: ReadonlyArray<ReadonlyArray<string>>;
  /** Optional total row count shown next to the section heading. */
  totalRowCount?: number;
  /** Per-column alignment; defaults to right in RTL, left/right in LTR. */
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
  /** Bold headline metrics rendered as label/value cards. */
  headline?: ReadonlyArray<{ label: string; value: string }>;
  /** Right-to-left layout: columns run right-to-left, labels lead on the right. */
  rtl?: boolean;
  /** Explicit page orientation; defaults to landscape when any table has 7+ columns. */
  orientation?: 'portrait' | 'landscape';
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

const PALETTE: Record<string, Rgb> = {
  navy: [28, 56, 94],
  accent: [31, 91, 216],
  ink: [15, 29, 46],
  slate: [71, 93, 114],
  muted: [108, 126, 145],
  zebra: [245, 248, 252],
  kpiBg: [246, 249, 253],
  border: [212, 223, 236],
  borderStrong: [190, 206, 224],
  white: [255, 255, 255],
};

function money(minor: number, currency: CurrencyCode): string {
  return `${formatMinorAmount(minor, currency)} ${currency}`;
}

/** `2026-12-13` → `13/12/2026`, for the subtitle line. */
function displayDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : iso;
}

function todayStamp(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Render a caller-described report as an A4 PDF (portrait or auto-landscape).
 * Arabic runs are shaped/reordered after logical wrapping; Latin runs use Helvetica.
 */
export async function generateReportPdf(options: ReportPdfOptions): Promise<Blob> {
  const [{ jsPDF }, shaper, fontBase64] = await Promise.all([
    import('jspdf'),
    loadShaper(),
    loadFontBase64(),
  ]);

  const tables = options.tables ?? [];
  const maxCols = tables.reduce(
    (best, table) =>
      Math.max(best, table.header.length, ...table.rows.map((row) => row.length)),
    0,
  );
  const orientation: 'portrait' | 'landscape' =
    options.orientation ?? (maxCols >= 7 ? 'landscape' : 'portrait');

  const pageWidth = orientation === 'landscape' ? 297 : 210;
  const pageHeight = orientation === 'landscape' ? 210 : 297;
  const marginX = orientation === 'landscape' ? 12 : 14;
  const marginTop = 13;
  const footerReserve = 14;
  const contentWidth = pageWidth - marginX * 2;
  const bottomLimit = pageHeight - footerReserve;

  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation });
  doc.addFileToVFS(ARABIC_FONT_FILE, fontBase64);
  doc.addFont(ARABIC_FONT_FILE, ARABIC_FONT_FAMILY, 'normal');
  doc.setProperties({ title: options.title });

  const rtl = options.rtl === true;
  const shopLine = options.shopLine ?? (rtl ? 'برهومنز · Barhomnz' : DEFAULT_SHOP_LINE);

  const xFor = (align: TextAlign): number =>
    align === 'left'
      ? marginX
      : align === 'right'
        ? pageWidth - marginX
        : pageWidth / 2;

  let y = marginTop;

  const startNewPage = (): void => {
    doc.addPage('a4', orientation);
    // Subtle top hairline on continuation pages
    doc.setFillColor(PALETTE.navy[0], PALETTE.navy[1], PALETTE.navy[2]);
    doc.rect(0, 0, pageWidth, 1.4, 'F');
    y = marginTop;
  };

  const ensureSpace = (neededMm: number): boolean => {
    if (y + neededMm > bottomLimit) {
      startNewPage();
      return true;
    }
    return false;
  };

  const applyFont = (rawText: string, size: number, bold: boolean): boolean => {
    const arabic = hasArabic(rawText);
    doc.setFont(
      arabic ? ARABIC_FONT_FAMILY : 'helvetica',
      arabic ? 'normal' : bold ? 'bold' : 'normal',
    );
    doc.setFontSize(size);
    return arabic;
  };

  const shapeForDraw = (rawText: string, size: number, bold: boolean): string => {
    const arabic = applyFont(rawText, size, bold);
    return arabic ? shaper.shape(rawText) : rawText;
  };

  const measureText = (rawText: string, size: number, bold: boolean): number => {
    if (!rawText) return 0;
    const visual = shapeForDraw(rawText, size, bold);
    return doc.getTextWidth(visual);
  };

  /**
   * Wrap LOGICAL text to `maxWidth`, then shape each finished line independently.
   * Wrapping before shaping prevents reversed multi-line Arabic or scrambled mixed text.
   */
  const wrapAndShape = (
    rawText: string,
    maxWidth: number,
    size: number,
    bold: boolean,
  ): string[] => {
    const clean = rawText.replace(/\r?\n/g, ' ').trim();
    if (!clean) return [''];
    const safeWidth = Math.max(maxWidth, 6);

    // Fast path: fits on one line.
    if (measureText(clean, size, bold) <= safeWidth) {
      return [shapeForDraw(clean, size, bold)];
    }

    const words = clean.split(/\s+/);
    const logicalLines: string[] = [];
    let current = '';

    const pushHardBroken = (token: string): void => {
      let chunk = '';
      for (const ch of Array.from(token)) {
        const candidate = chunk + ch;
        if (chunk.length > 0 && measureText(candidate, size, bold) > safeWidth) {
          logicalLines.push(chunk);
          chunk = ch;
        } else {
          chunk = candidate;
        }
      }
      current = chunk;
    };

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (measureText(candidate, size, bold) <= safeWidth) {
        current = candidate;
        continue;
      }
      if (current) {
        logicalLines.push(current);
        current = '';
      }
      if (measureText(word, size, bold) <= safeWidth) {
        current = word;
      } else {
        pushHardBroken(word);
      }
    }
    if (current) logicalLines.push(current);

    return (logicalLines.length > 0 ? logicalLines : ['']).map((line) =>
      shapeForDraw(line, size, bold),
    );
  };

  const drawTextLine = (
    visualLine: string,
    rawSample: string,
    x: number,
    baselineY: number,
    size: number,
    bold: boolean,
    align: TextAlign,
    color: Rgb,
  ): void => {
    applyFont(rawSample, size, bold);
    doc.setTextColor(color[0], color[1], color[2]);
    doc.text(visualLine, x, baselineY, {
      align,
      isInputVisual: true,
      isOutputVisual: true,
    });
  };

  interface ParagraphOptions {
    size?: number;
    bold?: boolean;
    align?: TextAlign;
    gapAfter?: number;
    color?: Rgb;
  }

  const drawParagraph = (
    rawText: string,
    {
      size = 10.5,
      bold = false,
      align = rtl ? 'right' : 'left',
      gapAfter = 2,
      color = PALETTE.ink,
    }: ParagraphOptions = {},
  ): void => {
    const lines = wrapAndShape(rawText, contentWidth, size, bold);
    const lineHeight = size * 0.44;
    for (const line of lines) {
      ensureSpace(lineHeight + 1.5);
      drawTextLine(line, rawText, xFor(align), y, size, bold, align, color);
      y += lineHeight;
    }
    y += gapAfter;
    doc.setTextColor(PALETTE.ink[0], PALETTE.ink[1], PALETTE.ink[2]);
  };

  const drawDivider = (gapAfter = 4): void => {
    ensureSpace(gapAfter + 2);
    doc.setDrawColor(PALETTE.border[0], PALETTE.border[1], PALETTE.border[2]);
    doc.setLineWidth(0.25);
    doc.line(marginX, y, pageWidth - marginX, y);
    y += gapAfter;
  };

  /**
   * Compute content-aware proportional column widths so narrow columns
   * (counts, flags, currency codes) stay compact while identifiers, dates,
   * and names get generous horizontal space.
   */
  const computeColumnWidths = (
    table: PdfTable,
    columns: number,
    bodySize: number,
    headerSize: number,
    cellPadX: number,
  ): number[] => {
    const sampleRows = table.rows.slice(0, 80);
    const padTotal = cellPadX * 2 + 1.8;
    const minColWidth = Math.min(14, contentWidth / columns);
    const maxCap = Math.min(54, contentWidth * 0.34);

    const desired = Array.from({ length: columns }, (_, colIdx) => {
      const headerText = table.header[colIdx] ?? '';
      const headerWidth = measureText(headerText, headerSize, true) + padTotal;

      const valueWidths: number[] = [];
      for (const row of sampleRows) {
        const cell = (row[colIdx] ?? '').trim();
        if (cell) {
          valueWidths.push(measureText(cell, bodySize, false) + padTotal);
        }
      }
      valueWidths.sort((a, b) => a - b);
      // Use the 92nd percentile width so one unusually long note doesn't crush other columns.
      const p92 =
        valueWidths.length > 0
          ? valueWidths[Math.min(valueWidths.length - 1, Math.floor(valueWidths.length * 0.92))]!
          : 0;
      const rawIdeal = Math.max(headerWidth, p92, minColWidth);
      return Math.min(maxCap, rawIdeal);
    });

    const totalDesired = desired.reduce((sum, w) => sum + w, 0);
    if (totalDesired <= 0) {
      return Array.from({ length: columns }, () => contentWidth / columns);
    }

    // Scale to fit `contentWidth` exactly while keeping every column >= minColWidth.
    let widths = desired.map((w) => (w / totalDesired) * contentWidth);
    const floor = Math.min(11.5, (contentWidth / columns) * 0.72);
    let deficit = 0;
    let flexibleSum = 0;
    widths = widths.map((w) => {
      if (w < floor) {
        deficit += floor - w;
        return floor;
      }
      flexibleSum += w - floor;
      return w;
    });
    if (deficit > 0 && flexibleSum > 0) {
      widths = widths.map((w) =>
        w > floor ? w - deficit * ((w - floor) / flexibleSum) : w,
      );
    }
    return widths;
  };

  /** Compute physical left X coordinate for each logical column index. */
  const columnPositions = (widths: number[]): number[] => {
    const positions = new Array<number>(widths.length);
    if (rtl) {
      let cursor = pageWidth - marginX;
      for (let i = 0; i < widths.length; i += 1) {
        cursor -= widths[i]!;
        positions[i] = cursor;
      }
    } else {
      let cursor = marginX;
      for (let i = 0; i < widths.length; i += 1) {
        positions[i] = cursor;
        cursor += widths[i]!;
      }
    }
    return positions;
  };

  const columnAlign = (table: PdfTable, index: number): TextAlign => {
    const explicit = table.align?.[index];
    if (explicit) return explicit;
    return rtl ? 'right' : index === 0 ? 'left' : 'right';
  };

  const drawSectionHeading = (heading: string, count?: number): void => {
    const titleText =
      typeof count === 'number' ? `${heading} (${count})` : heading;
    const size = 11.5;
    const barHeight = 5.2;

    doc.setFillColor(PALETTE.accent[0], PALETTE.accent[1], PALETTE.accent[2]);
    const barX = rtl ? pageWidth - marginX - 1.3 : marginX;
    doc.rect(barX, y - 3.6, 1.3, barHeight, 'F');

    const visual = shapeForDraw(titleText, size, true);
    const textX = rtl ? pageWidth - marginX - 3.5 : marginX + 3.5;
    drawTextLine(visual, titleText, textX, y, size, true, rtl ? 'right' : 'left', PALETTE.navy);
    y += 4.2;
  };

  /** Draw one table with proportional widths, navy header, zebra stripes, and header repeat. */
  const drawTable = (table: PdfTable): void => {
    const columns = Math.max(table.header.length, ...table.rows.map((row) => row.length), 1);
    const bodySize =
      columns <= 6 ? 9.2 : columns <= 9 ? 8.4 : columns <= 12 ? 7.8 : 7.2;
    const headerSize = Math.max(7.2, bodySize - 0.2);
    const lineHeight = bodySize * 0.44;
    const headerLineHeight = headerSize * 0.44;
    const cellPadX = columns <= 8 ? 2.0 : 1.5;
    const cellPadY = 1.9;

    const widths = computeColumnWidths(table, columns, bodySize, headerSize, cellPadX);
    const positions = columnPositions(widths);

    // Prepare header lines once so we know exact height for orphan prevention & page repeats.
    const preparedHeader = table.header.map((cell, colIdx) =>
      wrapAndShape(cell, (widths[colIdx] ?? 14) - cellPadX * 2, headerSize, true),
    );
    const headerLines = Math.max(1, ...preparedHeader.map((lines) => lines.length));
    const headerHeight =
      table.header.length > 0 ? headerLines * headerLineHeight + cellPadY * 2 + 0.6 : 0;

    // Prevent orphaned section heading + header at the bottom of a page.
    const minBlockHeight = (table.heading ? 9 : 0) + headerHeight + (lineHeight + cellPadY * 2);
    if (y + minBlockHeight > bottomLimit) {
      startNewPage();
    }

    if (table.heading) {
      drawSectionHeading(table.heading, table.totalRowCount ?? table.rows.length);
    }

    const drawHeader = (): void => {
      if (table.header.length === 0) return;
      ensureSpace(headerHeight + 4);
      const topY = y;
      doc.setFillColor(PALETTE.navy[0], PALETTE.navy[1], PALETTE.navy[2]);
      doc.rect(marginX, topY, contentWidth, headerHeight, 'F');

      preparedHeader.forEach((lines, colIdx) => {
        const align = columnAlign(table, colIdx);
        const raw = table.header[colIdx] ?? '';
        const colLeft = positions[colIdx]!;
        const colW = widths[colIdx]!;
        const textX =
          align === 'left'
            ? colLeft + cellPadX
            : align === 'center'
              ? colLeft + colW / 2
              : colLeft + colW - cellPadX;
        const blockH = lines.length * headerLineHeight;
        const startY = topY + (headerHeight - blockH) / 2 + headerLineHeight * 0.78;
        lines.forEach((line, lineIdx) => {
          drawTextLine(
            line,
            raw,
            textX,
            startY + lineIdx * headerLineHeight,
            headerSize,
            true,
            align,
            PALETTE.white,
          );
        });
      });

      y = topY + headerHeight;
    };

    drawHeader();

    if (table.rows.length === 0) {
      const emptyLabel = rtl ? 'لا توجد بيانات' : 'No records';
      const emptyHeight = lineHeight + cellPadY * 2 + 1;
      ensureSpace(emptyHeight);
      doc.setFillColor(PALETTE.zebra[0], PALETTE.zebra[1], PALETTE.zebra[2]);
      doc.rect(marginX, y, contentWidth, emptyHeight, 'F');
      doc.setDrawColor(PALETTE.border[0], PALETTE.border[1], PALETTE.border[2]);
      doc.setLineWidth(0.18);
      doc.rect(marginX, y, contentWidth, emptyHeight, 'S');
      const visual = shapeForDraw(emptyLabel, bodySize, false);
      drawTextLine(
        visual,
        emptyLabel,
        pageWidth / 2,
        y + emptyHeight / 2 + bodySize * 0.12,
        bodySize,
        false,
        'center',
        PALETTE.muted,
      );
      y += emptyHeight + 5;
      return;
    }

    let rowIndex = 0;
    for (const row of table.rows) {
      const preparedCells = Array.from({ length: columns }, (_, colIdx) => {
        const raw = row[colIdx] ?? '';
        return wrapAndShape(raw, (widths[colIdx] ?? 14) - cellPadX * 2, bodySize, false);
      });
      const maxLines = Math.max(1, ...preparedCells.map((lines) => lines.length));
      const rowHeight = maxLines * lineHeight + cellPadY * 2;

      if (y + rowHeight > bottomLimit) {
        startNewPage();
        drawHeader();
      }

      const rowTop = y;
      if (rowIndex % 2 === 1) {
        doc.setFillColor(PALETTE.zebra[0], PALETTE.zebra[1], PALETTE.zebra[2]);
        doc.rect(marginX, rowTop, contentWidth, rowHeight, 'F');
      }

      preparedCells.forEach((lines, colIdx) => {
        const raw = row[colIdx] ?? '';
        if (!raw.trim()) return;
        const align = columnAlign(table, colIdx);
        const colLeft = positions[colIdx]!;
        const colW = widths[colIdx]!;
        const textX =
          align === 'left'
            ? colLeft + cellPadX
            : align === 'center'
              ? colLeft + colW / 2
              : colLeft + colW - cellPadX;
        const startY = rowTop + cellPadY + lineHeight * 0.78;
        lines.forEach((line, lineIdx) => {
          drawTextLine(
            line,
            raw,
            textX,
            startY + lineIdx * lineHeight,
            bodySize,
            false,
            align,
            PALETTE.ink,
          );
        });
      });

      y = rowTop + rowHeight;
      doc.setDrawColor(PALETTE.border[0], PALETTE.border[1], PALETTE.border[2]);
      doc.setLineWidth(0.14);
      doc.line(marginX, y, pageWidth - marginX, y);
      rowIndex += 1;
    }

    // Subtle bottom frame accent
    doc.setDrawColor(PALETTE.borderStrong[0], PALETTE.borderStrong[1], PALETTE.borderStrong[2]);
    doc.setLineWidth(0.28);
    doc.line(marginX, y, pageWidth - marginX, y);
    y += 6;
  };

  /* ------------------------------------------------------------------ */
  /* Document header                                                     */
  /* ------------------------------------------------------------------ */
  doc.setFillColor(PALETTE.navy[0], PALETTE.navy[1], PALETTE.navy[2]);
  doc.rect(0, 0, pageWidth, 2.8, 'F');

  y = marginTop + 2;
  drawParagraph(options.title, {
    size: 16.5,
    bold: true,
    align: 'center',
    gapAfter: 1.5,
    color: PALETTE.navy,
  });
  drawParagraph(shopLine, {
    size: 9.5,
    align: 'center',
    gapAfter: options.subtitle ? 1 : 2.5,
    color: PALETTE.slate,
  });
  if (options.subtitle) {
    drawParagraph(options.subtitle, {
      size: 9.5,
      align: 'center',
      gapAfter: 2.5,
      color: PALETTE.muted,
    });
  }
  drawDivider(5);

  /* ------------------------------------------------------------------ */
  /* Headline metrics (summary reports)                                  */
  /* ------------------------------------------------------------------ */
  const headline = options.headline ?? [];
  if (headline.length > 0) {
    const rowH = 6.8;
    const boxH = headline.length * rowH + 4;
    ensureSpace(boxH + 4);
    doc.setFillColor(PALETTE.kpiBg[0], PALETTE.kpiBg[1], PALETTE.kpiBg[2]);
    doc.setDrawColor(PALETTE.border[0], PALETTE.border[1], PALETTE.border[2]);
    doc.setLineWidth(0.22);
    doc.roundedRect(marginX, y, contentWidth, boxH, 2, 2, 'FD');

    let rowY = y + 5.6;
    for (let i = 0; i < headline.length; i += 1) {
      const metric = headline[i]!;
      const labelVisual = shapeForDraw(metric.label, 10, false);
      drawTextLine(
        labelVisual,
        metric.label,
        rtl ? pageWidth - marginX - 4 : marginX + 4,
        rowY,
        10,
        false,
        rtl ? 'right' : 'left',
        PALETTE.slate,
      );
      const valueVisual = shapeForDraw(metric.value, 10.5, true);
      drawTextLine(
        valueVisual,
        metric.value,
        rtl ? marginX + 4 : pageWidth - marginX - 4,
        rowY,
        10.5,
        true,
        rtl ? 'left' : 'right',
        PALETTE.ink,
      );
      if (i < headline.length - 1) {
        doc.setDrawColor(PALETTE.border[0], PALETTE.border[1], PALETTE.border[2]);
        doc.setLineWidth(0.12);
        doc.line(marginX + 3, rowY + 2.2, pageWidth - marginX - 3, rowY + 2.2);
      }
      rowY += rowH;
    }
    y += boxH + 5;
  }

  /* ------------------------------------------------------------------ */
  /* Tables                                                              */
  /* ------------------------------------------------------------------ */
  for (const table of tables) {
    drawTable(table);
  }

  if (options.note) {
    drawParagraph(options.note, { size: 8.8, gapAfter: 0, color: PALETTE.muted });
  }

  /* ------------------------------------------------------------------ */
  /* Page footers (page X of Y + shop stamp)                             */
  /* ------------------------------------------------------------------ */
  const totalPages = doc.getNumberOfPages();
  const stamp = todayStamp();
  const footerMeta = `${shopLine} · ${stamp}`;
  for (let page = 1; page <= totalPages; page += 1) {
    doc.setPage(page);
    const footerLineY = pageHeight - 9.5;
    doc.setDrawColor(PALETTE.border[0], PALETTE.border[1], PALETTE.border[2]);
    doc.setLineWidth(0.18);
    doc.line(marginX, footerLineY, pageWidth - marginX, footerLineY);

    const pageLabel = rtl
      ? `صفحة ${page} من ${totalPages}`
      : `Page ${page} of ${totalPages}`;
    const pageVisual = shapeForDraw(pageLabel, 8, false);
    drawTextLine(
      pageVisual,
      pageLabel,
      rtl ? marginX : pageWidth - marginX,
      pageHeight - 5.5,
      8,
      false,
      rtl ? 'left' : 'right',
      PALETTE.muted,
    );

    const metaVisual = shapeForDraw(footerMeta, 8, false);
    drawTextLine(
      metaVisual,
      footerMeta,
      rtl ? pageWidth - marginX : marginX,
      pageHeight - 5.5,
      8,
      false,
      rtl ? 'right' : 'left',
      PALETTE.muted,
    );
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

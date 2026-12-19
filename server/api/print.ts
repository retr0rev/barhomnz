/**
 * Print API (v3, Feature 1): direct ESC/POS receipts, test prints, drawer
 * kicks and X/Z shift reports.
 *
 * Handlers (all any-authenticated per the permission matrix; the routing
 * layer maps `/api/print/*` here):
 *
 * - `onRequestTest` (`POST /api/print/test`) → prints a test receipt;
 *   `422 PRINTER_NOT_CONFIGURED` when printing is disabled or the
 *   configured transport is missing its host/name; `{ ok: true }`.
 * - `onRequestReceipt` (`POST /api/print/receipt {saleId, openDrawer?}`)
 *   → loads sale + items + payments + shop settings directly from the
 *   DB and prints `print_copies` copies; optional drawer kick on the
 *   final copy; `404 SALE_NOT_FOUND`; `{ ok: true }`.
 * - `onRequestOpenDrawer` (`POST /api/print/open-drawer`) → sends only
 *   the drawer kick bytes to the configured receipt printer.
 * - `onRequestShiftReport` (`POST /api/print/shift-report {shiftId,
 *   kind:'x'|'z'}`) → builds the report via `buildShiftReport` in
 *   `shifts.ts` and prints it; `404 SHIFT_NOT_FOUND` / `409
 *   SHIFT_NOT_CLOSED` propagate.
 * - `onRequestPrinters` (`GET /api/print/printers`) → `{ printers }`.
 *
 * Transport failures return `502 PRINTER_ERROR` with the underlying
 * message under `error.details.message`.
 */
import { z } from 'zod';
import type { CurrencyCode } from '../../shared/types';
import { parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessTimeInTz, storeTimezone } from './_lib/shiftMath';
import {
  buildReceiptEscPos,
  buildShiftReportEscPos,
  buildTestReceiptEscPos,
  drawerKickBytes,
  type EscPosOptions,
  type EscPosShop,
  type ReceiptSaleData,
  type ReceiptSaleItem,
  type ReceiptSalePayment,
} from '../print/escpos';
import { listWindowsPrinters, sendPrinterBytes } from '../print/transport';
import { buildShiftReport, ShiftReportError } from './shifts';

export interface PrintEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface PrintContext {
  request: Request;
  env: PrintEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

interface PrinterConfig {
  connection: 'network' | 'usb';
  host: string;
  port: number;
  name: string;
  encoding: 'cp1256' | 'utf8';
  codepage: number;
  cols: number;
  copies: number;
  showQr: boolean;
}

type PrinterConfigResult =
  | { ok: true; config: PrinterConfig }
  | { ok: false; reason: string; details: Record<string, unknown> };

interface SaleRow {
  id: number;
  receipt_no: string;
  shift_id: number;
  business_date: string;
  status: string;
  subtotal_usd_cents: number;
  discount_usd_cents: number;
  net_usd_cents: number;
  payment_method: string;
  payment_currency: CurrencyCode;
  rate_id: number | null;
  rate_units_per_usd: string | null;
  converted_subtotal_minor: number;
  discount_payment_minor: number;
  total_due_minor: number;
  tendered_minor: number | null;
  change_minor: number | null;
  shamcash_receipt_no: string | null;
  receipt_snapshot: string;
  actor: string | null;
  created_at: string;
  note: string | null;
  tax_usd_cents: number;
  tax_payment_minor: number;
  tax_inclusive: number;
  promo_discount_usd_cents: number;
  promo_discount_payment_minor: number;
}

interface SaleItemRow {
  id: number;
  sale_id: number;
  product_id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  unit: string;
  qty: number;
  base_qty: number;
  unit_price_usd_cents: number;
  unit_price_minor: number | null;
  line_total_minor: number | null;
  net_line_total_minor: number | null;
  tax_usd_cents: number;
  tax_payment_minor: number;
  promo_discount_payment_minor: number;
  promo_discount_usd_cents: number;
}

interface SalePaymentRow {
  id: number;
  sale_id: number;
  method: string;
  amount_payment_minor: number;
  tendered_payment_minor: number | null;
  change_payment_minor: number | null;
  usd_cents: number;
  points: number;
  reference: string | null;
  shamcash_receipt_no: string | null;
  currency: string | null;
  rate_id: number | null;
  rate_units_per_usd: string | null;
  applied_invoice_minor: number | null;
  tendered_invoice_minor: number | null;
  change_invoice_minor: number | null;
}

interface ReceiptSnapshotInfo {
  cashier?: unknown;
  businessTime?: unknown;
  appliedPromotions?: unknown;
  note?: unknown;
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseSettingInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = (raw ?? '').trim();
  if (!/^-?\d+$/.test(text)) return fallback;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) return fallback;
  return value;
}

async function readSettingsMap(db: DatabaseHandle): Promise<Record<string, string>> {
  const { results } = await db
    .prepare('SELECT key, value FROM settings ORDER BY key')
    .bind()
    .all<{ key: string; value: string }>();
  const map: Record<string, string> = {};
  for (const row of results) map[row.key] = row.value ?? '';
  return map;
}

function resolvePrinterConfig(settings: Record<string, string>): PrinterConfigResult {
  if (settings.printer_enabled !== '1') {
    return {
      ok: false,
      reason: 'Printer is not enabled in settings',
      details: { printerEnabled: false },
    };
  }
  const connection: 'network' | 'usb' = settings.printer_connection === 'usb' ? 'usb' : 'network';
  const host = (settings.printer_host ?? '').trim();
  const name = (settings.printer_name ?? '').trim();
  if (connection === 'network' && host.length === 0) {
    return {
      ok: false,
      reason: 'Printer host is not configured',
      details: { connection, field: 'printer_host' },
    };
  }
  if (connection === 'usb' && name.length === 0) {
    return {
      ok: false,
      reason: 'Printer name is not configured',
      details: { connection, field: 'printer_name' },
    };
  }
  return {
    ok: true,
    config: {
      connection,
      host,
      port: parseSettingInt(settings.printer_port, 9100, 1, 65535),
      name,
      encoding: settings.printer_encoding === 'utf8' ? 'utf8' : 'cp1256',
      codepage: parseSettingInt(settings.printer_codepage, 22, 0, 255),
      cols: parseSettingInt(settings.printer_cols, 42, 32, 64),
      copies: parseSettingInt(settings.print_copies, 1, 1, 5),
      showQr: settings.receipt_show_qr !== '0',
    },
  };
}

function buildShop(settings: Record<string, string>): EscPosShop {
  const nameEn = normalizeText(settings.shop_name_en) ?? 'Barhomnz';
  const nameAr = normalizeText(settings.shop_name_ar) ?? 'برهومنز';
  const addressAr = normalizeText(settings.shop_address_ar);
  const addressEn = normalizeText(settings.shop_address_en);
  const addressLegacy = normalizeText(settings.shop_address);
  return {
    nameAr,
    nameEn,
    tagline: normalizeText(settings.shop_tagline),
    address: addressAr ?? addressEn ?? addressLegacy,
    phone: normalizeText(settings.shop_phone),
    taxNumber: normalizeText(settings.tax_number),
    footer: normalizeText(settings.receipt_footer),
  };
}

function escposOptions(
  config: PrinterConfig,
  overrides?: Partial<EscPosOptions>,
): EscPosOptions {
  return {
    encoding: config.encoding,
    codepage: config.codepage,
    cols: config.cols,
    showQr: false,
    openDrawer: false,
    ...overrides,
  };
}

function printerTransportSettings(config: PrinterConfig) {
  return {
    connection: config.connection,
    host: config.host,
    port: config.port,
    name: config.name,
  };
}

async function deliver(config: PrinterConfig, buffers: readonly Buffer[]): Promise<Response | null> {
  const transportSettings = printerTransportSettings(config);
  try {
    for (const bytes of buffers) {
      if (bytes.length === 0) continue;
      await sendPrinterBytes(bytes, transportSettings);
    }
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail('PRINTER_ERROR', 502, 'Failed to print', { message });
  }
}

function parseSnapshot(raw: string): ReceiptSnapshotInfo | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    return parsed as ReceiptSnapshotInfo;
  } catch {
    return null;
  }
}

function snapshotPromoNote(snapshot: ReceiptSnapshotInfo | null): string | null {
  if (!snapshot || !Array.isArray(snapshot.appliedPromotions)) return null;
  const names: string[] = [];
  for (const entry of snapshot.appliedPromotions) {
    if (typeof entry === 'object' && entry !== null) {
      const name = normalizeText((entry as { name?: unknown }).name);
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names.length > 0 ? names.join('، ') : null;
}

const positiveIntSchema = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const printReceiptBody = z.object({
  saleId: positiveIntSchema,
  openDrawer: z.boolean().optional(),
});

const printShiftReportBody = z.object({
  shiftId: positiveIntSchema,
  kind: z.enum(['x', 'z']),
});

async function loadSaleReceiptData(
  db: DatabaseHandle,
  sale: SaleRow,
  settings: Record<string, string>,
): Promise<ReceiptSaleData> {
  const [itemResult, paymentResult, timeZone] = await Promise.all([
    db
      .prepare(
        `SELECT id, sale_id, product_id, sku, name_en, name_ar, unit, qty, base_qty,
                unit_price_usd_cents, unit_price_minor, line_total_minor,
                net_line_total_minor, tax_usd_cents, tax_payment_minor,
                promo_discount_payment_minor, promo_discount_usd_cents
           FROM sale_items
          WHERE sale_id = ?
          ORDER BY id ASC`,
      )
      .bind(sale.id)
      .all<SaleItemRow>(),
    db
      .prepare(
        `SELECT id, sale_id, method, amount_payment_minor, tendered_payment_minor,
                change_payment_minor, usd_cents, points, reference,
                shamcash_receipt_no, currency, rate_id, rate_units_per_usd,
                applied_invoice_minor, tendered_invoice_minor, change_invoice_minor
           FROM sale_payments
          WHERE sale_id = ?
          ORDER BY id ASC`,
      )
      .bind(sale.id)
      .all<SalePaymentRow>(),
    storeTimezone(db),
  ]);

  const snapshot = parseSnapshot(sale.receipt_snapshot);
  let businessTime = normalizeText(snapshot?.businessTime);
  if (!businessTime) {
    try {
      businessTime = businessTimeInTz(new Date(sale.created_at), timeZone);
    } catch {
      businessTime = null;
    }
  }

  const items: ReceiptSaleItem[] = itemResult.results.map((row) => {
    const qty = row.qty;
    const lineTotalMinor =
      row.line_total_minor ?? row.net_line_total_minor ?? 0;
    const unitPriceMinor =
      row.unit_price_minor ??
      (qty > 0 ? Math.floor(lineTotalMinor / qty) : lineTotalMinor);
    return {
      nameAr: row.name_ar,
      nameEn: row.name_en,
      sku: row.sku,
      qty,
      unit: row.unit,
      unitPriceMinor,
      lineTotalMinor,
      promoDiscountMinor: row.promo_discount_payment_minor ?? 0,
    };
  });

  let payments: ReceiptSalePayment[];
  if (paymentResult.results.length > 0) {
    payments = paymentResult.results.map((row) => ({
      method: row.method,
      currency: row.currency ?? sale.payment_currency,
      amountMinor: row.amount_payment_minor,
      tenderedMinor: row.tendered_payment_minor,
      changeMinor: row.change_payment_minor,
      appliedInvoiceMinor: row.applied_invoice_minor ?? row.amount_payment_minor,
      shamcashReceiptNo: row.shamcash_receipt_no,
      reference: row.reference,
    }));
  } else {
    payments = [
      {
        method: sale.payment_method,
        currency: sale.payment_currency,
        amountMinor: sale.total_due_minor,
        tenderedMinor: sale.tendered_minor,
        changeMinor: sale.change_minor,
        appliedInvoiceMinor: sale.total_due_minor,
        shamcashReceiptNo: sale.shamcash_receipt_no,
        reference: null,
      },
    ];
  }

  const cashier =
    normalizeText(snapshot?.cashier) ??
    normalizeText(sale.actor) ??
    normalizeText(settings.cashier_name);
  const note = normalizeText(sale.note) ?? normalizeText(snapshot?.note);

  return {
    receiptNo: sale.receipt_no,
    businessDate: sale.business_date,
    businessTime,
    createdAt: sale.created_at,
    currency: sale.payment_currency,
    status: sale.status,
    exchangeRate: sale.rate_units_per_usd,
    convertedSubtotalMinor: sale.converted_subtotal_minor,
    subtotalUsdCents: sale.subtotal_usd_cents,
    discountPaymentMinor: sale.discount_payment_minor,
    discountUsdCents: sale.discount_usd_cents,
    promoDiscountPaymentMinor: sale.promo_discount_payment_minor ?? 0,
    promoDiscountUsdCents: sale.promo_discount_usd_cents ?? 0,
    promoNote: snapshotPromoNote(snapshot),
    taxPaymentMinor: sale.tax_payment_minor ?? 0,
    taxUsdCents: sale.tax_usd_cents ?? 0,
    taxInclusive: sale.tax_inclusive === 1,
    totalDueMinor: sale.total_due_minor,
    netUsdCents: sale.net_usd_cents,
    usdEquivalentMinor: sale.net_usd_cents,
    tenderedMinor: sale.tendered_minor,
    changeMinor: sale.change_minor,
    shamcashReceiptNo: sale.shamcash_receipt_no,
    seller: cashier,
    cashier,
    note,
    items,
    payments,
    footer: normalizeText(settings.receipt_footer),
    taxNumber: normalizeText(settings.tax_number),
  };
}

/** `POST /api/print/test` — print a short test receipt. */
export async function onRequestTest(context: PrintContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const settings = await readSettingsMap(db);
  const resolved = resolvePrinterConfig(settings);
  if (!resolved.ok) {
    return fail('PRINTER_NOT_CONFIGURED', 422, resolved.reason, resolved.details);
  }
  const shop = buildShop(settings);
  const bytes = buildTestReceiptEscPos(shop, escposOptions(resolved.config));
  const errorResponse = await deliver(resolved.config, [bytes]);
  if (errorResponse) return errorResponse;
  return json({ ok: true });
}

/** `POST /api/print/receipt {saleId, openDrawer?}` — print a sale receipt. */
export async function onRequestReceipt(context: PrintContext): Promise<Response> {
  const parsed = await parseBody(printReceiptBody, context.request);
  if (!parsed.ok) return parsed.response;
  const db = dbFromEnv(context.env);
  const saleId = parsed.data.saleId;

  const sale = await db
    .prepare(
      `SELECT id, receipt_no, shift_id, business_date, status,
              subtotal_usd_cents, discount_usd_cents, net_usd_cents,
              payment_method, payment_currency, rate_id, rate_units_per_usd,
              converted_subtotal_minor, discount_payment_minor, total_due_minor,
              tendered_minor, change_minor, shamcash_receipt_no, receipt_snapshot,
              actor, created_at, note, tax_usd_cents, tax_payment_minor,
              tax_inclusive, promo_discount_usd_cents, promo_discount_payment_minor
         FROM sales WHERE id = ?`,
    )
    .bind(saleId)
    .first<SaleRow>();
  if (!sale) {
    return fail('SALE_NOT_FOUND', 404, 'Sale not found', { saleId });
  }

  const settings = await readSettingsMap(db);
  const resolved = resolvePrinterConfig(settings);
  if (!resolved.ok) {
    return fail('PRINTER_NOT_CONFIGURED', 422, resolved.reason, resolved.details);
  }
  const config = resolved.config;
  const shop = buildShop(settings);
  const saleData = await loadSaleReceiptData(db, sale, settings);
  const openDrawer = parsed.data.openDrawer === true;

  const buffers: Buffer[] = [];
  for (let index = 0; index < config.copies; index += 1) {
    buffers.push(
      buildReceiptEscPos(
        saleData,
        shop,
        escposOptions(config, {
          showQr: config.showQr,
          openDrawer: openDrawer && index === config.copies - 1,
        }),
      ),
    );
  }

  const errorResponse = await deliver(config, buffers);
  if (errorResponse) return errorResponse;
  return json({ ok: true });
}

/** `POST /api/print/open-drawer` — send the drawer kick bytes. */
export async function onRequestOpenDrawer(context: PrintContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const settings = await readSettingsMap(db);
  const resolved = resolvePrinterConfig(settings);
  if (!resolved.ok) {
    return fail('PRINTER_NOT_CONFIGURED', 422, resolved.reason, resolved.details);
  }
  const errorResponse = await deliver(resolved.config, [drawerKickBytes()]);
  if (errorResponse) return errorResponse;
  return json({ ok: true });
}

/** `POST /api/print/shift-report {shiftId, kind:'x'|'z'}` — print X/Z report. */
export async function onRequestShiftReport(context: PrintContext): Promise<Response> {
  const parsed = await parseBody(printShiftReportBody, context.request);
  if (!parsed.ok) return parsed.response;
  const db = dbFromEnv(context.env);

  let report;
  try {
    report = await buildShiftReport(db, parsed.data.shiftId, parsed.data.kind);
  } catch (error) {
    if (error instanceof ShiftReportError) {
      return fail(error.code, error.status, error.message, error.details);
    }
    throw error;
  }

  const settings = await readSettingsMap(db);
  const resolved = resolvePrinterConfig(settings);
  if (!resolved.ok) {
    return fail('PRINTER_NOT_CONFIGURED', 422, resolved.reason, resolved.details);
  }
  const shop = buildShop(settings);
  const bytes = buildShiftReportEscPos(report, shop, escposOptions(resolved.config));
  const errorResponse = await deliver(resolved.config, [bytes]);
  if (errorResponse) return errorResponse;
  return json({ ok: true });
}

/** `GET /api/print/printers` — installed Windows printer names. */
export async function onRequestPrinters(_context: PrintContext): Promise<Response> {
  try {
    const printers = await listWindowsPrinters();
    return json({ printers });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail('PRINTER_ERROR', 502, 'Failed to list printers', { message });
  }
}

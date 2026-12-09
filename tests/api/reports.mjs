/**
 * Task 15 backend integration test — reports + CSV export.
 *
 * Plain Node fetch script against a local `wrangler pages dev` server:
 *
 *   npm run build
 *   npm run db:migrate:local
 *   npx wrangler pages dev dist --port 8793
 *   node tests/api/reports.mjs
 *
 * BASE override: TEST_BASE_URL (default http://127.0.0.1:8793).
 *
 * RE-RUNNABLE: every fixture carries a random suffix; day/profit/top-seller
 * assertions are DELTAS against reports read immediately before the
 * fixtures, because other agents share the local D1. The script closes any
 * stale shift, opens its own (USD float 100000), and closes it at the end
 * (best effort in `finally`) so no open shift is left behind.
 *
 * Fixture math (documented here because the assertions encode it):
 * - product: price 2000c, cost 500c, onHand 50, bin R9.
 * - cash USD sale, 2 units → due 4000c, subtotal 4000c, net 4000c,
 *   line cost 2×500 = 1000c, profit 3000c.
 * - ShamCash TL sale, 1 unit, discount 1000 TL minor, rate 38.50 →
 *   converted 77000, due 76000, canonical USD net 1974, USD discount 26,
 *   line cost 500c, profit 1474c.
 * - purchase 5 × unitCost 400 → total 2000c, product cost becomes 400.
 * - refund of the cash sale (API if Task 14 is up, else a direct SQL
 *   fixture — both restock +2 and reverse the line on the refund date)
 *   → onHand ends at 50 − 3 + 5 + 2 = 54.
 * - low-stock product: onHand 1, reorderPoint 5.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:8793';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SUFFIX = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`.toLowerCase();
const ZERO_COUNTS = { USD: 0, TL: 0, SYP: 0 };
const TL_RATE = '38.50';
const USD_FLOAT = 100000;

let checks = 0;
let failures = 0;
let today = null;
let shiftId = null;

function check(condition, message) {
  checks += 1;
  if (condition) {
    console.log(`ok ${checks} - ${message}`);
  } else {
    failures += 1;
    console.error(`FAIL ${checks} - ${message}`);
  }
}

function eq(actual, expected, message) {
  check(
    actual === expected,
    `${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
  );
}

async function req(method, path, body) {
  // `Connection: close` + retry mirrors tests/api/sales.mjs: the wrangler CLI
  // calls between requests let keep-alive sockets idle and the dev server
  // reaps them. GETs are idempotent; fixture POSTs carry clientRequestIds.
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: {
          connection: 'close',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      return { status: res.status, body: data, text, headers: res.headers };
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  throw lastError;
}

/** Query/mutate the local D1 through the wrangler CLI (test-harness only). */
function d1Exec(sql, attempts = 3) {
  const wranglerBin = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const out = execFileSync(
        process.execPath,
        [wranglerBin, 'd1', 'execute', 'barhomnz', '--local', '--json', '--command', sql],
        { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const start = out.indexOf('[');
      const end = out.lastIndexOf(']');
      const parsed = JSON.parse(out.slice(start, end + 1));
      return parsed[0]?.results ?? [];
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

function sql(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

function roundHalfUp(numerator, denominator) {
  return Math.floor((2 * numerator + denominator) / (2 * denominator));
}

function errorCode(res) {
  return res.body?.error?.code ?? null;
}

async function closeStaleShift() {
  const current = await req('GET', '/api/shifts/current');
  eq(current.status, 200, 'GET /api/shifts/current → 200');
  if (current.body?.open) {
    const closed = await req('POST', `/api/shifts/${current.body.open.id}/close`, {
      countedCash: ZERO_COUNTS,
      countedShamCash: ZERO_COUNTS,
      notes: 'closed by tests/api/reports.mjs pre-run cleanup',
    });
    eq(closed.status, 200, 'stale open shift closed for a clean slate');
  } else {
    check(true, 'no stale open shift to close');
  }
}

/** Close any shift still open (end-state hygiene, best effort). */
async function ensureNoOpenShift() {
  try {
    const current = await req('GET', '/api/shifts/current');
    if (current.body?.open) {
      await req('POST', `/api/shifts/${current.body.open.id}/close`, {
        countedCash: ZERO_COUNTS,
        countedShamCash: ZERO_COUNTS,
        notes: 'closed by tests/api/reports.mjs end cleanup',
      });
    }
  } catch (err) {
    console.error(`warning: end-of-run shift cleanup failed: ${err.message}`);
  }
}

/* -------------------------- SQL sale fallback ------------------------ */

/**
 * Insert a sale fixture directly when `POST /api/sales` is not available
 * (defensive path only; documented in the report). Mirrors the server's
 * snapshot columns and CHECKs for a single-line USD/TL sale.
 */
function insertSaleSql({
  key,
  product,
  qty,
  method,
  currency,
  discountPaymentMinor = 0,
  rateId = null,
}) {
  const subtotal = product.priceUsdCents * qty;
  const scaledUnits = currency === 'USD' ? 100 : 3850; // TL_RATE 38.50 as 3850/100
  const converted = currency === 'USD' ? subtotal : roundHalfUp(subtotal * scaledUnits, 100);
  const due = converted - discountPaymentMinor;
  const netUsd = currency === 'USD' ? due : roundHalfUp(due * 100, scaledUnits);
  const discountUsd = subtotal - netUsd;
  const lineCost = product.costUsdCents * qty;
  const profit = netUsd - lineCost;
  const rateUnits = currency === 'USD' ? null : TL_RATE;
  const snapshot = JSON.stringify({
    fixture: true,
    receiptNo: `BH-TEST-${key}`,
    businessDate: today,
    currency,
    paymentMethod: method,
  });

  d1Exec(
    `INSERT INTO sales
       (receipt_no, shift_id, business_date, status, subtotal_usd_cents,
        discount_usd_cents, net_usd_cents, payment_method, payment_currency,
        rate_id, rate_units_per_usd, converted_subtotal_minor,
        discount_payment_minor, discount_currency, total_due_minor,
        tendered_minor, change_minor, shamcash_receipt_no, duplicate_acknowledged,
        receipt_snapshot, client_request_id, actor)
     VALUES (${sql(`BH-TEST-${key}`)}, ${shiftId}, ${sql(today)}, 'completed',
             ${subtotal}, ${discountUsd}, ${netUsd}, ${sql(method)}, ${sql(currency)},
             ${rateId === null ? 'NULL' : rateId}, ${rateUnits === null ? 'NULL' : sql(rateUnits)},
             ${converted}, ${discountPaymentMinor}, ${sql(currency)}, ${due},
             ${method === 'cash' ? due : 'NULL'}, ${method === 'cash' ? 0 : 'NULL'},
             ${method === 'shamcash' ? sql(`SC-TEST-${key}`) : 'NULL'}, 0,
             ${sql(snapshot)}, ${sql(`sql-sale-${key}`)}, 'owner@local')`,
  );
  const rows = d1Exec(
    `SELECT id FROM sales WHERE client_request_id = ${sql(`sql-sale-${key}`)}`,
  );
  const saleId = rows[0].id;

  d1Exec(
    `INSERT INTO sale_items
       (sale_id, product_id, sku, name_en, name_ar, qty, unit_price_usd_cents,
        unit_cost_usd_cents, gross_line_total_usd_cents,
        allocated_discount_usd_cents, net_line_total_usd_cents, profit_usd_cents)
     VALUES (${saleId}, ${product.id}, ${sql(product.sku)}, ${sql(product.nameEn)},
             ${sql(product.nameAr)}, ${qty}, ${product.priceUsdCents},
             ${product.costUsdCents}, ${subtotal}, ${discountUsd}, ${netUsd}, ${profit})`,
  );
  d1Exec(`UPDATE products SET on_hand = on_hand - ${qty} WHERE id = ${product.id}`);
  d1Exec(
    `INSERT INTO inventory_movements
       (product_id, qty_delta, type, reference_type, reference_id, actor)
     VALUES (${product.id}, -${qty}, 'sale', 'sale', ${saleId}, 'owner@local')`,
  );

  return { id: saleId };
}

/* ---------------------------- report helpers ------------------------- */

function bucketOf(report, method, currency) {
  const bucket = (report?.buckets ?? []).find(
    (candidate) =>
      candidate.paymentMethod === method && candidate.paymentCurrency === currency,
  );
  return (
    bucket ?? {
      grossDueMinor: 0,
      discountPaymentMinor: 0,
      refundsDueMinor: 0,
      netDueMinor: 0,
      grossUsdCents: 0,
      discountUsdCents: 0,
      refundsUsdCents: 0,
      netUsdCents: 0,
      count: 0,
    }
  );
}

function dayOf(profit, date) {
  return (
    (profit?.byDay ?? []).find((day) => day.date === date) ?? {
      netRevenueUsdCents: 0,
      costUsdCents: 0,
      profitUsdCents: 0,
    }
  );
}

function sellerOf(list, sku) {
  return (
    (list ?? []).find((row) => row.sku === sku) ?? {
      qtySold: 0,
      netUsdCents: 0,
      profitUsdCents: 0,
    }
  );
}

async function main() {
  console.log(`Barhomnz Task 15 reports API tests against ${BASE}`);

  // ---- Clean slate: own shift + today's TL rate ------------------------
  await closeStaleShift();

  const rates = await req('GET', '/api/rates');
  eq(rates.status, 200, 'GET /api/rates → 200');
  today = rates.body?.date;
  check(
    typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today),
    `business date resolved (${today})`,
  );

  const ratePost = await req('POST', '/api/rates', {
    currency: 'TL',
    effectiveDate: today,
    unitsPerUsd: TL_RATE,
  });
  eq(ratePost.status, 201, 'POST /api/rates (TL 38.50) → 201');

  const opened = await req('POST', '/api/shifts/open', {
    floats: { USD: USD_FLOAT, TL: 0, SYP: 0 },
  });
  eq(opened.status, 201, 'POST /api/shifts/open → 201');
  shiftId = opened.body?.id;
  check(Number.isInteger(shiftId), `shift opened (id ${shiftId})`);

  // ---- Baseline reports (deltas survive a polluted shared DB) ----------
  const dailyBefore = await req('GET', '/api/reports/daily');
  eq(dailyBefore.status, 200, 'GET /api/reports/daily (baseline) → 200');
  eq(dailyBefore.body?.date, today, 'daily defaults to today in the store tz');

  const profitBefore = await req('GET', '/api/reports/profit', undefined);
  eq(profitBefore.status, 200, 'GET /api/reports/profit (baseline) → 200');

  const topBefore = await req('GET', '/api/reports/top-sellers?limit=100');
  eq(topBefore.status, 200, 'GET /api/reports/top-sellers (baseline) → 200');

  // ---- Fixtures: product, low-stock product ---------------------------
  const sku = `RPT-${SUFFIX}`.toUpperCase();
  const lowSku = `LOW-${SUFFIX}`.toUpperCase();

  const productRes = await req('POST', '/api/products', {
    sku,
    nameEn: 'Report Fixture',
    nameAr: 'منتج تقرير',
    costUsdCents: 500,
    priceUsdCents: 2000,
    onHand: 50,
    binLabel: 'R9',
    reorderPoint: 0,
    unit: 'piece',
  });
  eq(productRes.status, 201, `POST /api/products (${sku}) → 201`);
  const product = {
    id: productRes.body?.id,
    sku,
    nameEn: 'Report Fixture',
    nameAr: 'منتج تقرير',
    priceUsdCents: 2000,
    costUsdCents: 500,
  };

  const lowRes = await req('POST', '/api/products', {
    sku: lowSku,
    nameEn: 'Low Fixture',
    nameAr: 'منتج منخفض',
    costUsdCents: 100,
    priceUsdCents: 1000,
    onHand: 1,
    reorderPoint: 5,
    unit: 'piece',
  });
  eq(lowRes.status, 201, `POST /api/products (${lowSku}) → 201`);

  // ---- Sale 1: cash USD, 2 units --------------------------------------
  const cashKey = `rpt-cash-${SUFFIX}`;
  const cashBody = {
    clientRequestId: cashKey,
    lines: [{ productId: product.id, qty: 2 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 4000,
  };
  let cashSale = await req('POST', '/api/sales', cashBody);
  let salePath = 'api';
  if (cashSale.status === 404 || cashSale.status === 405) {
    salePath = 'sql';
    cashSale = { status: 201, body: insertSaleSql({
      key: cashKey,
      product,
      qty: 2,
      method: 'cash',
      currency: 'USD',
    }) };
  }
  eq(cashSale.status, 201, `POST /api/sales cash USD (${salePath}) → 201`);
  if (salePath === 'api') {
    eq(cashSale.body?.subtotalUsdCents, 4000, 'cash sale subtotal = 4000c');
    eq(cashSale.body?.netUsdCents, 4000, 'cash sale net = 4000c');
    eq(cashSale.body?.totalDueMinor, 4000, 'cash sale due = 4000c');
  }

  // ---- Sale 2: ShamCash TL, 1 unit, 1000 TL-minor discount -------------
  const tlKey = `rpt-tl-${SUFFIX}`;
  const tlBody = {
    clientRequestId: tlKey,
    lines: [{ productId: product.id, qty: 1 }],
    paymentMethod: 'shamcash',
    paymentCurrency: 'TL',
    discountPaymentMinor: 1000,
    shamcashReceiptNo: `SC-${SUFFIX}`,
  };
  let tlSale = await req('POST', '/api/sales', tlBody);
  if (tlSale.status === 404 || tlSale.status === 405) {
    salePath = 'sql';
    tlSale = { status: 201, body: insertSaleSql({
      key: tlKey,
      product,
      qty: 1,
      method: 'shamcash',
      currency: 'TL',
      discountPaymentMinor: 1000,
      rateId: ratePost.body?.id ?? null,
    }) };
  }
  eq(tlSale.status, 201, `POST /api/sales ShamCash TL (${salePath}) → 201`);

  const tlConverted = 77000;
  const tlDue = 76000;
  const tlNetUsd = 1974;
  const tlDiscountUsd = 26;
  if (salePath === 'api') {
    eq(tlSale.body?.convertedSubtotalMinor, tlConverted, 'TL converted subtotal = 77000 minor');
    eq(tlSale.body?.totalDueMinor, tlDue, 'TL due = 76000 minor (discount 1000)');
    eq(tlSale.body?.netUsdCents, tlNetUsd, 'TL canonical USD net = 1974c');
    eq(tlSale.body?.discountUsdCents, tlDiscountUsd, 'TL canonical USD discount = 26c');
  }

  // ---- Purchase: supplier + 5 units @ 400c (cost snapshot becomes 400) --
  const supplierRes = await req('POST', '/api/suppliers', {
    name: `RPT Supplier ${SUFFIX}`,
  });
  eq(supplierRes.status, 201, 'POST /api/suppliers → 201');
  const supplierName = `RPT Supplier ${SUFFIX}`;

  const purchaseKey = `rpt-purchase-${SUFFIX}`;
  const purchaseRes = await req('POST', '/api/purchases', {
    clientRequestId: purchaseKey,
    supplierId: supplierRes.body?.id,
    invoiceRef: `INV-${SUFFIX}`,
    lines: [{ productId: product.id, qty: 5, unitCostUsdCents: 400 }],
  });
  eq(purchaseRes.status, 201, 'POST /api/purchases → 201');
  const purchaseId = purchaseRes.body?.id;

  // ---- Refund of the cash sale (API when Task 14 is up, else SQL) ------
  const refundKey = `rpt-refund-${SUFFIX}`;
  let refundPath = 'api';
  let refundStatus = await req('POST', `/api/sales/${cashSale.body.id}/refunds`, {
    clientRequestId: refundKey,
  });
  if (refundStatus.status === 404 || refundStatus.status === 405) {
    refundPath = 'sql';
    const saleId = cashSale.body.id;
    d1Exec(
      `INSERT INTO refunds
         (sale_id, shift_id, subtotal_usd_cents, discount_usd_cents, net_usd_cents,
          payment_method, payment_currency, rate_id, rate_units_per_usd,
          converted_subtotal_minor, discount_payment_minor, total_due_minor,
          receipt_snapshot, client_request_id, actor)
       VALUES (${saleId}, ${shiftId}, 4000, 0, 4000, 'cash', 'USD', NULL, NULL,
               4000, 0, 4000, ${sql(JSON.stringify({ fixture: true, businessDate: today }))}, ${sql(refundKey)}, 'owner@local')`,
    );
    d1Exec(`UPDATE sales SET status = 'refunded' WHERE id = ${saleId}`);
    d1Exec(`UPDATE products SET on_hand = on_hand + 2 WHERE id = ${product.id}`);
    d1Exec(
      `INSERT INTO inventory_movements
         (product_id, qty_delta, type, reference_type, reference_id, actor)
       VALUES (${product.id}, 2, 'refund', 'sale', ${saleId}, 'owner@local')`,
    );
  } else {
    eq(refundStatus.status, 201, 'POST /api/sales/:id/refunds → 201');
  }
  check(true, `refund fixture path: ${refundPath}`);

  // ---- Daily: delta per bucket ---------------------------------------
  const dailyAfter = await req('GET', '/api/reports/daily');
  eq(dailyAfter.status, 200, 'GET /api/reports/daily (after fixtures) → 200');

  const cashBeforeB = bucketOf(dailyBefore.body, 'cash', 'USD');
  const cashAfterB = bucketOf(dailyAfter.body, 'cash', 'USD');
  eq(cashAfterB.grossDueMinor - cashBeforeB.grossDueMinor, 4000, 'daily cash/USD gross delta = 4000');
  eq(
    cashAfterB.refundsDueMinor - cashBeforeB.refundsDueMinor,
    4000,
    'daily cash/USD refunds delta = 4000 (refund date)',
  );
  eq(cashAfterB.netDueMinor - cashBeforeB.netDueMinor, 0, 'daily cash/USD net delta = 0');
  eq(cashAfterB.grossUsdCents - cashBeforeB.grossUsdCents, 4000, 'daily cash/USD USD gross delta = 4000');
  eq(cashAfterB.refundsUsdCents - cashBeforeB.refundsUsdCents, 4000, 'daily cash/USD USD refunds delta = 4000');
  eq(cashAfterB.count - cashBeforeB.count, 1, 'daily cash/USD receipt count delta = 1');

  const tlBeforeB = bucketOf(dailyBefore.body, 'shamcash', 'TL');
  const tlAfterB = bucketOf(dailyAfter.body, 'shamcash', 'TL');
  eq(tlAfterB.grossDueMinor - tlBeforeB.grossDueMinor, tlDue, 'daily ShamCash/TL gross delta = 76000');
  eq(
    tlAfterB.discountPaymentMinor - tlBeforeB.discountPaymentMinor,
    1000,
    'daily ShamCash/TL discount delta = 1000 minor',
  );
  eq(tlAfterB.refundsDueMinor - tlBeforeB.refundsDueMinor, 0, 'daily ShamCash/TL refunds delta = 0');
  eq(tlAfterB.netDueMinor - tlBeforeB.netDueMinor, tlDue, 'daily ShamCash/TL net delta = 76000');
  eq(tlAfterB.grossUsdCents - tlBeforeB.grossUsdCents, tlNetUsd, 'daily ShamCash/TL USD gross delta = 1974');
  eq(
    tlAfterB.discountUsdCents - tlBeforeB.discountUsdCents,
    tlDiscountUsd,
    'daily ShamCash/TL USD discount delta = 26',
  );
  eq(tlAfterB.netUsdCents - tlBeforeB.netUsdCents, tlNetUsd, 'daily ShamCash/TL USD net delta = 1974');
  eq(tlAfterB.count - tlBeforeB.count, 1, 'daily ShamCash/TL receipt count delta = 1');

  eq(
    dailyAfter.body.totalsUsd.grossUsdCents - dailyBefore.body.totalsUsd.grossUsdCents,
    4000 + tlNetUsd,
    'daily totals USD gross delta = 5974',
  );
  eq(
    dailyAfter.body.totalsUsd.refundsUsdCents - dailyBefore.body.totalsUsd.refundsUsdCents,
    4000,
    'daily totals USD refunds delta = 4000',
  );
  eq(
    dailyAfter.body.totalsUsd.netUsdCents - dailyBefore.body.totalsUsd.netUsdCents,
    tlNetUsd,
    'daily totals USD net delta = 1974',
  );
  eq(
    dailyAfter.body.receiptCount - dailyBefore.body.receiptCount,
    2,
    'daily receipt count delta = 2',
  );

  // ---- Refund bucket is timezone-stable (M3) ---------------------------
  // The refund's business date is frozen in its receipt snapshot, so
  // flipping settings.timezone must not move the fixture refund to a
  // different daily bucket. The explicit ?date= pins the bucket being
  // compared (the default date would itself move with the timezone).
  const dailyTzBefore = await req('GET', `/api/reports/daily?date=${today}`);
  eq(dailyTzBefore.status, 200, 'GET /api/reports/daily?date=today (pre-tz-flip) → 200');
  const tzBeforeB = bucketOf(dailyTzBefore.body, 'cash', 'USD');
  try {
    const tzPut = await req('PUT', '/api/settings', { values: { timezone: 'UTC' } });
    eq(tzPut.status, 200, 'PUT /api/settings timezone=UTC → 200');
    const dailyTzAfter = await req('GET', `/api/reports/daily?date=${today}`);
    eq(dailyTzAfter.status, 200, 'GET /api/reports/daily?date=today (UTC tz) → 200');
    eq(dailyTzAfter.body?.date, today, 'daily date unchanged after timezone flip');
    const tzAfterB = bucketOf(dailyTzAfter.body, 'cash', 'USD');
    eq(
      tzAfterB.refundsDueMinor,
      tzBeforeB.refundsDueMinor,
      'cash/USD refundsDueMinor unchanged after timezone flip (frozen snapshot date)',
    );
    eq(
      tzAfterB.refundsUsdCents,
      tzBeforeB.refundsUsdCents,
      'cash/USD refundsUsdCents unchanged after timezone flip',
    );
    eq(
      tzAfterB.netDueMinor,
      tzBeforeB.netDueMinor,
      'cash/USD netDueMinor unchanged after timezone flip',
    );
  } finally {
    const tzRestore = await req('PUT', '/api/settings', {
      values: { timezone: 'Asia/Damascus' },
    });
    eq(tzRestore.status, 200, 'PUT /api/settings timezone restored to Asia/Damascus → 200');
  }

  // ---- Profit ---------------------------------------------------------
  const profitAfter = await req('GET', '/api/reports/profit', undefined);
  eq(profitAfter.status, 200, 'GET /api/reports/profit (after) → 200');
  eq(
    profitAfter.body.netRevenueUsdCents - profitBefore.body.netRevenueUsdCents,
    1974,
    'profit net revenue delta = 1974 (sales − refund reversal)',
  );
  eq(
    profitAfter.body.costUsdCents - profitBefore.body.costUsdCents,
    500,
    'profit cost delta = 500 (1000 + 500 − 1000)',
  );
  eq(
    profitAfter.body.profitUsdCents - profitBefore.body.profitUsdCents,
    1474,
    'profit delta = 1474',
  );
  eq(
    profitAfter.body.marginBps,
    profitAfter.body.netRevenueUsdCents === 0
      ? 0
      : Math.trunc(
          (profitAfter.body.profitUsdCents * 10000) / profitAfter.body.netRevenueUsdCents,
        ),
    'marginBps is integer profit*10000/netRevenue',
  );

  const dayBefore = dayOf(profitBefore.body, today);
  const dayAfter = dayOf(profitAfter.body, today);
  eq(
    dayAfter.netRevenueUsdCents - dayBefore.netRevenueUsdCents,
    1974,
    'profit byDay[today] net revenue delta = 1974',
  );
  eq(
    dayAfter.costUsdCents - dayBefore.costUsdCents,
    500,
    'profit byDay[today] cost delta = 500',
  );
  eq(
    dayAfter.profitUsdCents - dayBefore.profitUsdCents,
    1474,
    'profit byDay[today] profit delta = 1474',
  );

  // ---- Top sellers ----------------------------------------------------
  const topAfter = await req('GET', '/api/reports/top-sellers?limit=100');
  eq(topAfter.status, 200, 'GET /api/reports/top-sellers (after) → 200');
  const sellerBefore = sellerOf(topBefore.body, sku);
  const sellerAfter = sellerOf(topAfter.body, sku);
  eq(sellerAfter.qtySold - sellerBefore.qtySold, 1, 'top seller qtySold delta = 1 (2 + 1 − 2)');
  eq(
    sellerAfter.netUsdCents - sellerBefore.netUsdCents,
    1974,
    'top seller net USD delta = 1974 (4000 + 1974 − 4000)',
  );
  eq(
    sellerAfter.profitUsdCents - sellerBefore.profitUsdCents,
    1474,
    'top seller profit delta = 1474',
  );
  check(
    Array.isArray(topAfter.body) &&
      topAfter.body.every(
        (row, index) =>
          index === 0 ||
          topAfter.body[index - 1].qtySold > row.qtySold ||
          (topAfter.body[index - 1].qtySold === row.qtySold &&
            topAfter.body[index - 1].profitUsdCents >= row.profitUsdCents),
      ),
    'top-sellers ordered by qty desc, then profit desc',
  );
  const limited = await req('GET', '/api/reports/top-sellers?limit=1');
  eq(limited.status, 200, 'GET /api/reports/top-sellers?limit=1 → 200');
  eq(limited.body.length <= 1, true, 'limit clamps the result length');

  // ---- Stock + low stock ---------------------------------------------
  const stock = await req('GET', '/api/reports/stock');
  eq(stock.status, 200, 'GET /api/reports/stock → 200');
  const stockRow = (stock.body ?? []).find((row) => row.sku === sku);
  check(stockRow !== undefined, `stock report contains ${sku}`);
  if (stockRow) {
    eq(stockRow.productId, product.id, 'stock row productId');
    eq(stockRow.onHand, 54, 'stock row onHand = 50 − 3 + 5 + 2 = 54');
    eq(stockRow.costUsdCents, 400, 'stock row cost = latest purchase cost 400');
    eq(stockRow.priceUsdCents, 2000, 'stock row price = 2000');
    eq(stockRow.stockValueUsdCents, 54 * 400, 'stock row value = onHand × cost = 21600');
    eq(stockRow.status, 'in', 'stock row status = in (54 > reorder 0)');
    eq(stockRow.binLabel, 'R9', 'stock row bin label');
    eq(stockRow.unit, 'piece', 'stock row unit');
    eq(stockRow.categoryId, null, 'stock row categoryId null');
    eq(stockRow.nameEn, 'Report Fixture', 'stock row nameEn');
    eq(stockRow.nameAr, 'منتج تقرير', 'stock row nameAr');
    check(!('reorderPoint' in stockRow), 'stock rows do not carry reorderPoint');
  }

  const lowStock = await req('GET', '/api/reports/low-stock');
  eq(lowStock.status, 200, 'GET /api/reports/low-stock → 200');
  check(
    (lowStock.body ?? []).every((row) => row.status === 'low' || row.status === 'out'),
    'low-stock only lists low/out products (C14)',
  );
  const lowRow = (lowStock.body ?? []).find((row) => row.sku === lowSku);
  check(lowRow !== undefined, `low-stock report contains ${lowSku}`);
  if (lowRow) {
    eq(lowRow.status, 'low', 'low product status = low (0 < 1 ≤ 5)');
    eq(lowRow.onHand, 1, 'low product onHand = 1');
    eq(lowRow.reorderPoint, 5, 'low product reorderPoint = 5');
    eq(lowRow.stockValueUsdCents, 100, 'low product stock value = 1 × 100');
  }
  const lowStatuses = (lowStock.body ?? []).map((row) => row.status);
  const firstLow = lowStatuses.indexOf('low');
  check(
    firstLow === -1 || lowStatuses.slice(firstLow).every((status) => status === 'low'),
    'low-stock orders out-of-stock rows before low rows',
  );
  const lowOnHand = (lowStock.body ?? [])
    .filter((row) => row.status === 'low')
    .map((row) => row.onHand);
  check(
    lowOnHand.every((onHand, index) => index === 0 || lowOnHand[index - 1] <= onHand),
    'low-stock orders low rows by onHand ascending',
  );

  // ---- Purchases ------------------------------------------------------
  const purchases = await req(
    'GET',
    `/api/reports/purchases?from=${today}&to=${today}`,
  );
  eq(purchases.status, 200, 'GET /api/reports/purchases → 200');
  const purchaseRow = (purchases.body ?? []).find((row) => row.id === purchaseId);
  check(purchaseRow !== undefined, `purchase report contains purchase ${purchaseId}`);
  if (purchaseRow) {
    eq(purchaseRow.supplierName, supplierName, 'purchase report supplier name');
    eq(purchaseRow.invoiceRef, `INV-${SUFFIX}`, 'purchase report invoice ref');
    eq(purchaseRow.totalCostUsdCents, 2000, 'purchase report total cost = 2000');
    eq(purchaseRow.lineCount, 1, 'purchase report line count = 1');
    eq(purchaseRow.totalQty, 5, 'purchase report total qty = 5');
    check(
      typeof purchaseRow.receivedAt === 'string' && purchaseRow.receivedAt.length > 0,
      'purchase report carries receivedAt',
    );
  }
  check(
    Array.isArray(purchases.body) &&
      purchases.body.every(
        (row, index) =>
          index === 0 ||
          purchases.body[index - 1].receivedAt >= row.receivedAt,
      ),
    'purchase report newest first',
  );

  // ---- Reconciliation (live expected buckets, then close) ------------
  // A parallel suite may already have closed our shift (every suite closes
  // any open shift to get a clean slate). If so, wait for that suite to
  // settle and open a fresh shift with its own cash + ShamCash TL sale, so
  // the reconciliation case still exercises the live expected buckets.
  let reconShiftId = shiftId;
  const readOpenShift = async () =>
    (await req('GET', '/api/shifts/current')).body?.open ?? null;
  let openShift = await readOpenShift();
  if (openShift && openShift.id !== shiftId) {
    for (let attempt = 0; attempt < 40 && openShift; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      openShift = await readOpenShift();
    }
  }

  if (!openShift || openShift.id !== shiftId) {
    openShift = await readOpenShift();
    if (!openShift) {
      const reopened = await req('POST', '/api/shifts/open', {
        floats: { USD: USD_FLOAT, TL: 0, SYP: 0 },
      });
      eq(reopened.status, 201, 'POST /api/shifts/open (reconciliation shift) → 201');
      openShift = reopened.body;

      const reconCash = await req('POST', '/api/sales', {
        clientRequestId: `rpt-recon-cash-${SUFFIX}`,
        lines: [{ productId: product.id, qty: 1 }],
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        tenderedMinor: 2000,
      });
      eq(reconCash.status, 201, 'reconciliation cash sale → 201');

      const reconTl = await req('POST', '/api/sales', {
        clientRequestId: `rpt-recon-tl-${SUFFIX}`,
        lines: [{ productId: product.id, qty: 1 }],
        paymentMethod: 'shamcash',
        paymentCurrency: 'TL',
        discountPaymentMinor: 1000,
        shamcashReceiptNo: `SC2-${SUFFIX}`,
      });
      eq(reconTl.status, 201, 'reconciliation ShamCash TL sale → 201');
    }
    reconShiftId = openShift.id;
  }
  check(
    Number.isInteger(reconShiftId),
    `reconciliation shift resolved (${reconShiftId === shiftId ? 'fixture shift' : `fresh shift ${reconShiftId}`})`,
  );

  const shiftSales = await req('GET', `/api/sales?shiftId=${reconShiftId}`);
  eq(shiftSales.status, 200, 'GET /api/sales?shiftId → 200');
  const cashUsdDue = (shiftSales.body ?? [])
    .filter((sale) => sale.paymentMethod === 'cash' && sale.paymentCurrency === 'USD')
    .reduce((sum, sale) => sum + sale.totalDueMinor, 0);
  const shamTlDue = (shiftSales.body ?? [])
    .filter((sale) => sale.paymentMethod === 'shamcash' && sale.paymentCurrency === 'TL')
    .reduce((sum, sale) => sum + sale.totalDueMinor, 0);

  const refundTotals = d1Exec(
    `SELECT payment_method, payment_currency, COALESCE(SUM(total_due_minor), 0) AS total
       FROM refunds WHERE shift_id = ${Number(reconShiftId)}
      GROUP BY payment_method, payment_currency`,
  );
  const refundDue = (method, currency) =>
    Number(
      refundTotals.find(
        (row) => row.payment_method === method && row.payment_currency === currency,
      )?.total ?? 0,
    );
  const cashRefunds = refundDue('cash', 'USD');
  const shamTlRefunds = refundDue('shamcash', 'TL');

  const reconOpen = await req(
    'GET',
    `/api/reports/reconciliation?shiftId=${reconShiftId}`,
  );
  eq(reconOpen.status, 200, 'GET /api/reports/reconciliation (open shift) → 200');
  eq(reconOpen.body?.status, 'open', 'open reconciliation reports status=open');
  eq(reconOpen.body?.shiftId, reconShiftId, 'open reconciliation echoes shiftId');
  eq(reconOpen.body?.closedAt, null, 'open reconciliation closedAt null');
  const openUsd = (reconOpen.body?.currencyTotals ?? []).find((t) => t.currency === 'USD');
  const openTl = (reconOpen.body?.currencyTotals ?? []).find((t) => t.currency === 'TL');
  eq(openUsd?.openingFloatMinor, USD_FLOAT, 'reconciliation opening float USD echoed');
  eq(openUsd?.countedCashMinor, null, 'open reconciliation counted cash null');

  const expectedUsd = USD_FLOAT + cashUsdDue - cashRefunds;
  const expectedShamTl = shamTlDue - shamTlRefunds;
  eq(
    openUsd?.expectedCashMinor,
    expectedUsd,
    'open expected cash USD = float + cash dues − cash refunds',
  );
  eq(
    openTl?.expectedShamCashMinor,
    expectedShamTl,
    'open expected ShamCash TL = ShamCash dues − ShamCash refunds',
  );
  if (reconShiftId === shiftId) {
    eq(cashUsdDue, 4000, 'fixture shift cash USD dues = 4000');
    eq(cashRefunds, 4000, 'fixture shift cash USD refunds = 4000');
    eq(expectedUsd, USD_FLOAT, 'fixture shift expected cash USD = opening float');
    eq(shamTlDue, tlDue, 'fixture shift ShamCash TL dues = 76000');
  }

  const closed = await req('POST', `/api/shifts/${reconShiftId}/close`, {
    countedCash: { USD: expectedUsd, TL: 0, SYP: 0 },
    countedShamCash: { USD: 0, TL: expectedShamTl, SYP: 0 },
    notes: 'closed by tests/api/reports.mjs',
  });
  eq(closed.status, 200, 'POST /api/shifts/:id/close → 200');

  // ---- Reconciliation after close -------------------------------------
  const recon = await req('GET', `/api/reports/reconciliation?shiftId=${reconShiftId}`);
  eq(recon.status, 200, 'GET /api/reports/reconciliation (closed shift) → 200');
  eq(recon.body?.status, 'closed', 'reconciliation status=closed');
  eq(recon.body?.businessDate, today, 'reconciliation businessDate = today');
  eq(Array.isArray(recon.body?.currencyTotals), true, 'reconciliation has currencyTotals[]');
  eq(recon.body?.currencyTotals?.length, 3, 'reconciliation has three currency buckets');
  const closedUsd = (recon.body?.currencyTotals ?? []).find((t) => t.currency === 'USD');
  const closedTl = (recon.body?.currencyTotals ?? []).find((t) => t.currency === 'TL');
  eq(closedUsd?.expectedCashMinor, expectedUsd, 'closed expected cash USD = live computed value');
  eq(closedUsd?.countedCashMinor, expectedUsd, 'closed counted cash USD echoed');
  eq(closedUsd?.varianceCashMinor, 0, 'closed cash USD variance = 0');
  eq(closedTl?.expectedShamCashMinor, expectedShamTl, 'closed expected ShamCash TL = live computed value');
  eq(closedTl?.countedShamCashMinor, expectedShamTl, 'closed counted ShamCash TL echoed');
  eq(closedTl?.varianceShamCashMinor, 0, 'closed ShamCash TL variance = 0');
  check(
    typeof recon.body?.openedAt === 'string' && typeof recon.body?.closedAt === 'string',
    'reconciliation carries openedAt/closedAt',
  );

  const reconDefault = await req('GET', '/api/reports/reconciliation');
  eq(reconDefault.status, 200, 'GET /api/reports/reconciliation (default) → 200');
  eq(reconDefault.body?.status, 'closed', 'default reconciliation picks a closed shift');

  // ---- CSV exports ----------------------------------------------------
  const stockCsv = await req('GET', '/api/reports/export.csv?type=stock');
  eq(stockCsv.status, 200, 'GET export.csv?type=stock → 200');
  eq(
    stockCsv.headers.get('content-type')?.startsWith('text/csv'),
    true,
    'stock CSV content-type is text/csv',
  );
  eq(
    stockCsv.headers.get('content-disposition')?.includes('barhomnz-stock-'),
    true,
    'stock CSV attachment filename',
  );
  check(stockCsv.text.includes(sku), 'stock CSV contains the fixture SKU');
  check(
    stockCsv.text.includes('stockValueUsdCents'),
    'stock CSV header includes stockValueUsdCents',
  );
  check(stockCsv.text.includes('\r\n'), 'CSV uses CRLF line endings');

  const dailyCsv = await req('GET', `/api/reports/export.csv?type=daily&date=${today}`);
  eq(dailyCsv.status, 200, 'GET export.csv?type=daily → 200');
  check(
    dailyCsv.headers.get('content-disposition')?.includes(`barhomnz-daily-${today}.csv`) ??
      false,
    'daily CSV filename carries the report date',
  );
  check(dailyCsv.text.includes('grossDueMinor'), 'daily CSV header includes grossDueMinor');
  check(dailyCsv.text.includes(today), 'daily CSV rows carry the date');

  const reconCsv = await req(
    'GET',
    `/api/reports/export.csv?type=reconciliation&shiftId=${reconShiftId}`,
  );
  eq(reconCsv.status, 200, 'GET export.csv?type=reconciliation → 200');
  check(
    reconCsv.headers
      .get('content-disposition')
      ?.includes(`barhomnz-reconciliation-shift-${reconShiftId}.csv`) ?? false,
    'reconciliation CSV filename carries the shift id',
  );
  check(
    reconCsv.text.includes('openingFloatMinor'),
    'reconciliation CSV header includes openingFloatMinor',
  );

  const profitCsv = await req(
    'GET',
    `/api/reports/export.csv?type=profit&from=${today}&to=${today}`,
  );
  eq(profitCsv.status, 200, 'GET export.csv?type=profit → 200');
  check(profitCsv.text.includes('netRevenueUsdCents'), 'profit CSV header');

  const topCsv = await req(
    'GET',
    `/api/reports/export.csv?type=top-sellers&from=${today}&to=${today}&limit=100`,
  );
  eq(topCsv.status, 200, 'GET export.csv?type=top-sellers → 200');
  check(topCsv.text.includes(sku), 'top-sellers CSV contains the fixture SKU');

  const purchasesCsv = await req(
    'GET',
    `/api/reports/export.csv?type=purchases&from=${today}&to=${today}`,
  );
  eq(purchasesCsv.status, 200, 'GET export.csv?type=purchases → 200');
  check(purchasesCsv.text.includes(`INV-${SUFFIX}`), 'purchases CSV contains the fixture invoice');

  const lowCsv = await req('GET', '/api/reports/export.csv?type=low-stock');
  eq(lowCsv.status, 200, 'GET export.csv?type=low-stock → 200');
  check(lowCsv.text.includes('reorderPoint'), 'low-stock CSV header includes reorderPoint');
  check(lowCsv.text.includes(lowSku), 'low-stock CSV contains the low fixture SKU');

  const badCsv = await req('GET', '/api/reports/export.csv?type=bogus');
  eq(badCsv.status, 400, 'unknown export type → 400');
  eq(errorCode(badCsv), 'VALIDATION_ERROR', 'unknown export type error code');

  const badDate = await req('GET', '/api/reports/daily?date=2026-13-40');
  eq(badDate.status, 400, 'malformed daily date → 400');
  const badRange = await req(
    'GET',
    `/api/reports/profit?from=${today}&to=2000-01-01`,
  );
  eq(badRange.status, 400, 'from > to → 400');

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    failures += 1;
    console.error(`FATAL: ${err.stack ?? err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await ensureNoOpenShift();
  });

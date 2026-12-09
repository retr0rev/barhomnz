/**
 * Task 17 — integrated E2E critical flow (fresh local D1 rehearsal).
 *
 * Sequential Node-fetch script against a local `wrangler pages dev`
 * server already serving a FRESH database (see docs/runbook-local.md,
 * "Fresh local DB reset"):
 *
 *   npx wrangler pages dev dist --port 8797
 *   $env:TEST_BASE_URL='http://127.0.0.1:8797'; node tests/e2e/critical-flow.mjs
 *
 * BASE override: TEST_BASE_URL (default http://127.0.0.1:8797).
 *
 * NOT re-runnable against a used database: SKUs, clientRequestIds and
 * the ShamCash receipt number are fixed fixtures and the flow asserts
 * absolute stock/KPI/report values. Reset `.wrangler/state`, re-run
 * `npm run db:migrate:local`, rebuild/restart the dev server, then run
 * this script from scratch.
 *
 * Flow (Task 17): rates → category → supplier → products (opening
 * stock) → purchase → adjustment → shift open → cash-USD sale →
 * ShamCash-TL sale (+ duplicate warning + idempotent acknowledged
 * retry) → cash-SYP sale → cash refund (+ double-refund rejection) →
 * daily/profit reports → shift close + reconciliation → inventory KPIs.
 *
 * Money vectors (TL rate 38.50, SYP rate 14500):
 * - Sale 2 (1 × P2 @ 6000c): converted 231000 TL minor, discount 19250,
 *   due 211750, canonical net $55.00 (5500c).
 * - Sale 3 (1 × P1 @ 1500c): converted 217500 SYP, discount 7250,
 *   due 210250, canonical net $14.50 (1450c).
 * - Daily net USD = 3000 (sale 1) − 3000 (refund) + 5500 + 1450 = 6950.
 * - Profit: net 6950, cost 4000 (sale 2) + 1000 (sale 3) = 5000,
 *   profit 1950.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:8797';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

let checks = 0;
let failures = 0;
let stepFailuresAtStart = 0;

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

function beginStep(n, title) {
  stepFailuresAtStart = failures;
  console.log(`\n--- Step ${n}: ${title} ---`);
}

function endStep(n) {
  if (failures === stepFailuresAtStart) {
    console.log(`Step ${n} PASS`);
  } else {
    console.error(`Step ${n} FAIL (${failures - stepFailuresAtStart} failing check(s))`);
  }
}

async function req(method, path, body) {
  // `Connection: close` + one network-level retry mirrors
  // tests/api/sales.mjs: wrangler CLI calls between requests leave
  // keep-alive sockets idle long enough for the dev server to reap
  // them. Sale/purchase/refund POSTs are idempotent by
  // clientRequestId, so a network retry cannot double-post.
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
        data = text;
      }
      return { status: res.status, body: data };
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  throw lastError;
}

/** Query the local D1 through the wrangler CLI (pattern from catalog.mjs). */
function d1Query(sql, attempts = 3) {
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

function errorCode(res) {
  return res.body?.error?.code ?? null;
}

/**
 * Current stock of one SKU via GET /api/products?q=<sku> (there is no
 * GET /api/products/:id route — products/[id].ts only forwards PATCH;
 * the list endpoint is the read path). Fails the check and throws if
 * the product is missing, since every later assertion depends on it.
 */
async function stockOfSku(sku) {
  const res = await req('GET', `/api/products?q=${encodeURIComponent(sku)}`);
  eq(res.status, 200, `GET /api/products?q=${sku} → 200`);
  const row = (res.body ?? []).find((product) => product.sku === sku);
  check(row !== undefined, `product ${sku} present in GET list`);
  if (!row) throw new Error(`product ${sku} missing from GET /api/products`);
  return row;
}

async function main() {
  console.log(`Barhomnz Task 17 E2E critical flow against ${BASE}`);
  console.log('Assumes a FRESH local D1 (see docs/runbook-local.md).');

  // ---- Step 1: fresh slate ----------------------------------------------
  beginStep(1, 'fresh slate: no open shift, resolve today');
  const currentRes = await req('GET', '/api/shifts/current');
  eq(currentRes.status, 200, 'GET /api/shifts/current → 200');
  eq(currentRes.body?.open, null, 'open shift is null on a fresh DB');

  const ratesRes = await req('GET', '/api/rates');
  eq(ratesRes.status, 200, 'GET /api/rates → 200');
  const today = ratesRes.body?.date;
  check(
    typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today),
    `business date resolved (${today})`,
  );
  if (!today) throw new Error('no business date in GET /api/rates response');
  endStep(1);

  // ---- Step 2: today's rates ---------------------------------------------
  beginStep(2, "post today's TL 38.50 and SYP 14500 rates");
  const tlRate = await req('POST', '/api/rates', {
    currency: 'TL',
    effectiveDate: today,
    unitsPerUsd: '38.50',
  });
  eq(tlRate.status, 201, 'POST /api/rates TL 38.50 → 201');
  eq(tlRate.body?.currency, 'TL', 'TL rate currency echoes');
  eq(tlRate.body?.effectiveDate, today, 'TL rate effective today');
  eq(tlRate.body?.unitsPerUsd, '38.50', 'TL rate unitsPerUsd echoes');

  const sypRate = await req('POST', '/api/rates', {
    currency: 'SYP',
    effectiveDate: today,
    unitsPerUsd: '14500',
  });
  eq(sypRate.status, 201, 'POST /api/rates SYP 14500 → 201');
  eq(sypRate.body?.currency, 'SYP', 'SYP rate currency echoes');
  eq(sypRate.body?.effectiveDate, today, 'SYP rate effective today');
  eq(sypRate.body?.unitsPerUsd, '14500', 'SYP rate unitsPerUsd echoes');
  endStep(2);

  // ---- Step 3: category ----------------------------------------------------
  beginStep(3, 'create category Kitchenware / أدوات مطبخ');
  const categoryRes = await req('POST', '/api/categories', {
    nameEn: 'Kitchenware',
    nameAr: 'أدوات مطبخ',
  });
  eq(categoryRes.status, 201, 'POST /api/categories → 201');
  const categoryId = categoryRes.body?.id;
  check(Number.isSafeInteger(categoryId) && categoryId > 0, `category id ${categoryId}`);
  eq(categoryRes.body?.nameEn, 'Kitchenware', 'category nameEn echoes');
  eq(categoryRes.body?.nameAr, 'أدوات مطبخ', 'category nameAr echoes');
  eq(categoryRes.body?.active, true, 'category is active');
  if (!categoryId) throw new Error('category creation failed; cannot continue');
  endStep(3);

  // ---- Step 4: supplier ------------------------------------------------------
  beginStep(4, 'create supplier');
  const supplierRes = await req('POST', '/api/suppliers', {
    name: 'E2E Supplier',
    phone: '+963 900 000 000',
  });
  eq(supplierRes.status, 201, 'POST /api/suppliers → 201');
  const supplierId = supplierRes.body?.id;
  check(Number.isSafeInteger(supplierId) && supplierId > 0, `supplier id ${supplierId}`);
  eq(supplierRes.body?.name, 'E2E Supplier', 'supplier name echoes');
  if (!supplierId) throw new Error('supplier creation failed; cannot continue');
  endStep(4);

  // ---- Step 5: product P1 with opening stock ---------------------------------
  beginStep(5, 'create product P1 (opening stock 20) + opening movement');
  const p1Res = await req('POST', '/api/products', {
    sku: 'E2E-P1',
    nameEn: 'E2E Kettle',
    nameAr: 'غلاية',
    categoryId,
    costUsdCents: 1000,
    priceUsdCents: 1500,
    onHand: 20,
    binLabel: 'A1',
    reorderPoint: 5,
    unit: 'piece',
  });
  eq(p1Res.status, 201, 'POST /api/products P1 → 201');
  const p1Id = p1Res.body?.id;
  check(Number.isSafeInteger(p1Id) && p1Id > 0, `P1 id ${p1Id}`);
  eq(p1Res.body?.sku, 'E2E-P1', 'P1 sku echoes');
  eq(p1Res.body?.onHand, 20, 'P1 onHand = 20 (opening stock)');
  eq(p1Res.body?.costUsdCents, 1000, 'P1 cost = 1000c');
  eq(p1Res.body?.priceUsdCents, 1500, 'P1 price = 1500c');
  eq(p1Res.body?.categoryId, categoryId, 'P1 categoryId echoes');
  eq(p1Res.body?.binLabel, 'A1', 'P1 bin label echoes');
  if (!p1Id) throw new Error('P1 creation failed; cannot continue');

  const p1Movements = d1Query(
    `SELECT qty_delta, type, reason, note FROM inventory_movements
      WHERE product_id = ${Number(p1Id)} ORDER BY id ASC`,
  );
  eq(p1Movements.length, 1, 'P1 has exactly one opening-stock movement');
  eq(p1Movements[0]?.qty_delta, 20, 'opening movement qty_delta = 20');
  eq(p1Movements[0]?.type, 'adjustment', 'opening movement type = adjustment');
  eq(p1Movements[0]?.reason, 'count_correction', 'opening movement reason = count_correction');
  eq(p1Movements[0]?.note, 'opening stock', 'opening movement note = "opening stock"');
  endStep(5);

  // ---- Step 6: product P2 (zero opening) --------------------------------------
  beginStep(6, 'create product P2 (onHand 0)');
  const p2Res = await req('POST', '/api/products', {
    sku: 'E2E-P2',
    nameEn: 'E2E Cookware Set',
    nameAr: 'طقم أواني طبخ',
    categoryId,
    costUsdCents: 4000,
    priceUsdCents: 6000,
    onHand: 0,
    binLabel: 'B2',
    reorderPoint: 2,
    unit: 'piece',
  });
  eq(p2Res.status, 201, 'POST /api/products P2 → 201');
  const p2Id = p2Res.body?.id;
  check(Number.isSafeInteger(p2Id) && p2Id > 0, `P2 id ${p2Id}`);
  eq(p2Res.body?.sku, 'E2E-P2', 'P2 sku echoes');
  eq(p2Res.body?.onHand, 0, 'P2 onHand = 0');
  eq(p2Res.body?.costUsdCents, 4000, 'P2 cost = 4000c');
  eq(p2Res.body?.priceUsdCents, 6000, 'P2 price = 6000c');
  eq(p2Res.body?.binLabel, 'B2', 'P2 bin label echoes');
  if (!p2Id) throw new Error('P2 creation failed; cannot continue');
  endStep(6);

  // ---- Step 7: purchase into P2 -------------------------------------------------
  beginStep(7, 'purchase 10 × P2 @ 4000c');
  const purchaseRes = await req('POST', '/api/purchases', {
    clientRequestId: 'e2e-purchase-001',
    supplierId,
    invoiceRef: 'E2E-INV-001',
    lines: [{ productId: p2Id, qty: 10, unitCostUsdCents: 4000 }],
  });
  eq(purchaseRes.status, 201, 'POST /api/purchases → 201');
  eq(purchaseRes.body?.supplierId, supplierId, 'purchase supplierId echoes');
  eq(purchaseRes.body?.totalCostUsdCents, 40000, 'purchase total = 10 × 4000 = 40000c');
  eq(purchaseRes.body?.lines?.[0]?.qty, 10, 'purchase line qty = 10');
  eq(purchaseRes.body?.lines?.[0]?.unitCostUsdCents, 4000, 'purchase line cost = 4000c');

  const p2AfterPurchase = await stockOfSku('E2E-P2');
  eq(p2AfterPurchase.onHand, 10, 'P2 onHand = 10 after purchase');
  eq(p2AfterPurchase.costUsdCents, 4000, 'P2 cost = 4000c after purchase');
  endStep(7);

  // ---- Step 8: damage adjustment --------------------------------------------------
  beginStep(8, 'adjust P2 −1 (damage)');
  const adjustRes = await req('POST', `/api/products/${p2Id}/adjust`, {
    clientRequestId: `e2e-adjust-${Date.now()}`,
    delta: -1,
    reason: 'damage',
  });
  eq(adjustRes.status, 200, 'POST /api/products/:id/adjust → 200');
  eq(adjustRes.body?.onHand, 9, 'P2 onHand = 9 after −1 damage adjustment');
  eq(adjustRes.body?.id, p2Id, 'adjust returns the updated product');
  endStep(8);

  // ---- Step 9: open shift -----------------------------------------------------------
  beginStep(9, 'open shift with floats USD 10000 / TL 0 / SYP 0');
  const floats = { USD: 10000, TL: 0, SYP: 0 };
  const shiftRes = await req('POST', '/api/shifts/open', { floats });
  eq(shiftRes.status, 201, 'POST /api/shifts/open → 201');
  const shiftId = shiftRes.body?.id;
  check(Number.isSafeInteger(shiftId) && shiftId > 0, `shift id ${shiftId}`);
  eq(shiftRes.body?.status, 'open', 'shift status = open');
  const openTotals = Object.fromEntries(
    (shiftRes.body?.currencyTotals ?? []).map((total) => [total.currency, total]),
  );
  eq(openTotals.USD?.openingFloatMinor, 10000, 'USD float = 10000');
  eq(openTotals.TL?.openingFloatMinor, 0, 'TL float = 0');
  eq(openTotals.SYP?.openingFloatMinor, 0, 'SYP float = 0');
  if (!shiftId) throw new Error('shift open failed; cannot continue');
  endStep(9);

  // ---- Step 10: Sale 1 — cash USD ------------------------------------------------------
  beginStep(10, 'Sale 1: cash USD, 2 × P1, tendered 5000');
  const sale1Body = {
    clientRequestId: 'e2e-sale1-cash-usd',
    lines: [{ productId: p1Id, qty: 2 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 5000,
  };
  const sale1Res = await req('POST', '/api/sales', sale1Body);
  eq(sale1Res.status, 201, 'POST /api/sales (sale 1) → 201');
  const sale1 = sale1Res.body;
  check(Number.isSafeInteger(sale1?.id) && sale1.id > 0, `sale 1 id ${sale1?.id}`);
  check(
    typeof sale1?.receiptNo === 'string' && /^BH-/.test(sale1.receiptNo),
    `sale 1 receiptNo matches BH-* (got ${sale1?.receiptNo})`,
  );
  eq(sale1?.shiftId, shiftId, 'sale 1 booked to the open shift');
  eq(sale1?.subtotalUsdCents, 3000, 'sale 1 subtotal = 2 × 1500 = 3000c');
  eq(sale1?.convertedSubtotalMinor, 3000, 'sale 1 converted (USD identity) = 3000');
  eq(sale1?.totalDueMinor, 3000, 'sale 1 due = 3000');
  eq(sale1?.tenderedMinor, 5000, 'sale 1 tendered = 5000');
  eq(sale1?.changeMinor, 2000, 'sale 1 change = 5000 − 3000 = 2000');

  const p1AfterSale1 = await stockOfSku('E2E-P1');
  eq(p1AfterSale1.onHand, 18, 'P1 onHand = 18 after sale 1 (20 − 2)');
  endStep(10);

  // ---- Step 11: Sale 2 — ShamCash TL + duplicate handling --------------------------------
  beginStep(11, 'Sale 2: ShamCash TL, 1 × P2, discount 19250, receipt E2E-001');
  const sale2Body = {
    clientRequestId: 'e2e-sale2-sham-tl',
    lines: [{ productId: p2Id, qty: 1 }],
    discountPaymentMinor: 19250,
    paymentMethod: 'shamcash',
    paymentCurrency: 'TL',
    shamcashReceiptNo: 'E2E-001',
  };
  const sale2Res = await req('POST', '/api/sales', sale2Body);
  eq(sale2Res.status, 201, 'POST /api/sales (sale 2, ShamCash TL) → 201');
  const sale2 = sale2Res.body;
  check(Number.isSafeInteger(sale2?.id) && sale2.id > 0, `sale 2 id ${sale2?.id}`);
  eq(sale2?.convertedSubtotalMinor, 231000, 'sale 2 converted = 231000 TL minor');
  eq(sale2?.discountPaymentMinor, 19250, 'sale 2 discount = 19250');
  eq(sale2?.totalDueMinor, 211750, 'sale 2 due = 231000 − 19250 = 211750');
  eq(sale2?.netUsdCents, 5500, 'sale 2 canonical net USD = 5500c');
  eq(sale2?.shamcashReceiptNo, 'E2E-001', 'sale 2 ShamCash receipt stored');

  const p2AfterSale2 = await stockOfSku('E2E-P2');
  eq(p2AfterSale2.onHand, 8, 'P2 onHand = 8 after sale 2 (9 − 1)');

  // Duplicate receipt number under a NEW idempotency key → 409 warning,
  // no writes (spec C7): the retry must explicitly acknowledge.
  const dupBody = { ...sale2Body, clientRequestId: 'e2e-sale2-dup' };
  const dupRes = await req('POST', '/api/sales', dupBody);
  eq(dupRes.status, 409, 'duplicate ShamCash receipt (new key) → 409');
  eq(errorCode(dupRes), 'DUPLICATE_SHAMCASH', 'error code DUPLICATE_SHAMCASH');
  eq(
    dupRes.body?.error?.details?.earlier?.saleId,
    sale2?.id,
    'DUPLICATE_SHAMCASH details.earlier.saleId is sale 2',
  );
  const p2AfterDup = await stockOfSku('E2E-P2');
  eq(p2AfterDup.onHand, 8, 'duplicate warning deducted no stock (P2 still 8)');

  // Acknowledged retry reusing the FIRST request's clientRequestId:
  // the server checks idempotency before the duplicate rule (sales.ts
  // steps 1 then 8), so this replays the original sale with 200 —
  // stock must still have moved exactly once (P2 9 → 8 overall).
  const retryBody = { ...sale2Body, acknowledgeDuplicateShamcash: true };
  const retryRes = await req('POST', '/api/sales', retryBody);
  eq(retryRes.status, 200, 'acknowledged retry with first clientRequestId → 200 (replay)');
  eq(retryRes.body?.id, sale2?.id, 'retry returns the original sale 2 id');
  eq(retryRes.body?.receiptNo, sale2?.receiptNo, 'retry returns the original receipt');
  const p2AfterRetry = await stockOfSku('E2E-P2');
  eq(p2AfterRetry.onHand, 8, 'stock deducted exactly once by sale 2 (P2 still 8)');
  endStep(11);

  // ---- Step 12: Sale 3 — cash SYP ------------------------------------------------------------
  beginStep(12, 'Sale 3: cash SYP, 1 × P1, discount 7250, tendered exact');
  const sale3Body = {
    clientRequestId: 'e2e-sale3-cash-syp',
    lines: [{ productId: p1Id, qty: 1 }],
    discountPaymentMinor: 7250,
    paymentMethod: 'cash',
    paymentCurrency: 'SYP',
    tenderedMinor: 210250,
  };
  const sale3Res = await req('POST', '/api/sales', sale3Body);
  eq(sale3Res.status, 201, 'POST /api/sales (sale 3, cash SYP) → 201');
  const sale3 = sale3Res.body;
  check(Number.isSafeInteger(sale3?.id) && sale3.id > 0, `sale 3 id ${sale3?.id}`);
  eq(sale3?.convertedSubtotalMinor, 217500, 'sale 3 converted = 1500c × 14500 / 100 = 217500');
  eq(sale3?.discountPaymentMinor, 7250, 'sale 3 discount = 7250');
  eq(sale3?.totalDueMinor, 210250, 'sale 3 due = 217500 − 7250 = 210250');
  eq(sale3?.netUsdCents, 1450, 'sale 3 canonical net USD = 1450c');
  eq(sale3?.tenderedMinor, 210250, 'sale 3 tendered exact = 210250');
  eq(sale3?.changeMinor, 0, 'sale 3 change = 0 (exact tender)');
  const p1AfterSale3 = await stockOfSku('E2E-P1');
  eq(p1AfterSale3.onHand, 17, 'P1 onHand = 17 after sale 3 (18 − 1)');
  endStep(12);

  // ---- Step 13: refund Sale 1 ---------------------------------------------------------------------
  beginStep(13, 'refund Sale 1 (cash) + double-refund rejection');
  const refundRes = await req('POST', `/api/sales/${sale1.id}/refunds`, {
    clientRequestId: 'e2e-refund-sale1',
  });
  eq(refundRes.status, 201, 'POST /api/sales/:id/refunds (sale 1, cash) → 201');
  const refund = refundRes.body;
  check(Number.isSafeInteger(refund?.id) && refund.id > 0, `refund id ${refund?.id}`);
  eq(refund?.saleId, sale1.id, 'refund.saleId = sale 1');
  eq(refund?.shiftId, shiftId, 'refund booked to the current open shift');
  eq(refund?.paymentMethod, 'cash', 'refund keeps the original cash method');
  eq(refund?.paymentCurrency, 'USD', 'refund keeps the original USD currency');
  eq(refund?.totalDueMinor, 3000, 'refund total due mirrors sale 1 (3000)');
  eq(refund?.netUsdCents, 3000, 'refund net USD mirrors sale 1 (3000c)');

  const p1AfterRefund = await stockOfSku('E2E-P1');
  eq(p1AfterRefund.onHand, 19, 'P1 onHand = 19 after refund (20 − 2 − 1 + 2)');

  const refundMovements = d1Query(
    `SELECT qty_delta, type, reference_type, reference_id, product_id
       FROM inventory_movements
      WHERE reference_type = 'refund' AND reference_id = ${Number(refund.id)}`,
  );
  eq(refundMovements.length, 1, 'one refund movement row for the refund');
  eq(refundMovements[0]?.type, 'refund', "movement type = 'refund'");
  eq(refundMovements[0]?.qty_delta, 2, 'refund movement qty_delta = +2');
  eq(refundMovements[0]?.product_id, p1Id, 'refund movement references P1');

  const secondRefundRes = await req('POST', `/api/sales/${sale1.id}/refunds`, {
    clientRequestId: 'e2e-refund-sale1-second',
  });
  eq(secondRefundRes.status, 409, 'second refund of sale 1 (new key) → 409');
  eq(errorCode(secondRefundRes), 'ALREADY_REFUNDED', 'error code ALREADY_REFUNDED');
  const p1AfterSecondRefund = await stockOfSku('E2E-P1');
  eq(p1AfterSecondRefund.onHand, 19, 'rejected second refund left P1 at 19');
  endStep(13);

  // ---- Step 14: reports -------------------------------------------------------------------------------
  beginStep(14, 'daily + profit reports for today');
  const dailyRes = await req('GET', `/api/reports/daily?date=${today}`);
  eq(dailyRes.status, 200, 'GET /api/reports/daily?date=today → 200');
  eq(dailyRes.body?.date, today, 'daily report date echoes today');
  eq(dailyRes.body?.totalsUsd?.netUsdCents, 6950, 'daily totalsUsd.netUsdCents = 6950');
  eq(dailyRes.body?.totalsUsd?.grossUsdCents, 9950, 'daily totalsUsd.grossUsdCents = 9950');
  eq(dailyRes.body?.totalsUsd?.refundsUsdCents, 3000, 'daily totalsUsd.refundsUsdCents = 3000');
  eq(dailyRes.body?.receiptCount, 3, 'daily receiptCount = 3');

  const buckets = dailyRes.body?.buckets ?? [];
  const bucketOf = (method, currency) =>
    buckets.find((b) => b.paymentMethod === method && b.paymentCurrency === currency);
  const shamTl = bucketOf('shamcash', 'TL');
  check(shamTl !== undefined, 'daily buckets contain shamcash/TL');
  eq(shamTl?.grossDueMinor, 211750, 'shamcash/TL grossDueMinor = 211750');
  eq(shamTl?.netDueMinor, 211750, 'shamcash/TL netDueMinor = 211750');
  eq(shamTl?.netUsdCents, 5500, 'shamcash/TL netUsdCents = 5500');
  eq(shamTl?.count, 1, 'shamcash/TL count = 1');
  const cashUsd = bucketOf('cash', 'USD');
  eq(cashUsd?.grossDueMinor, 3000, 'cash/USD grossDueMinor = 3000');
  eq(cashUsd?.refundsDueMinor, 3000, 'cash/USD refundsDueMinor = 3000');
  eq(cashUsd?.netDueMinor, 0, 'cash/USD netDueMinor = 0 (sale 1 net-zero with refund)');
  eq(cashUsd?.netUsdCents, 0, 'cash/USD netUsdCents = 0');
  const cashSyp = bucketOf('cash', 'SYP');
  eq(cashSyp?.netDueMinor, 210250, 'cash/SYP netDueMinor = 210250');
  eq(cashSyp?.netUsdCents, 1450, 'cash/SYP netUsdCents = 1450');

  const profitRes = await req('GET', `/api/reports/profit?from=${today}&to=${today}`);
  eq(profitRes.status, 200, 'GET /api/reports/profit?from=to=today → 200');
  eq(profitRes.body?.netRevenueUsdCents, 6950, 'profit netRevenueUsdCents = 6950');
  eq(profitRes.body?.costUsdCents, 5000, 'profit costUsdCents = 5000 (4000 sale 2 + 1000 sale 3)');
  eq(profitRes.body?.profitUsdCents, 1950, 'profit profitUsdCents = 1950');
  eq(
    profitRes.body?.profitUsdCents,
    (profitRes.body?.netRevenueUsdCents ?? 0) - (profitRes.body?.costUsdCents ?? 0),
    'profit consistency: profit = netRevenue − cost',
  );
  // Backend (reports.ts fetchProfit) computes marginBps with integer
  // truncation: Math.trunc(profit * 10000 / netRevenue). Assert that
  // exact value — 2805 for 1950/6950.
  const expectedMarginBps = Math.trunc((1950 * 10000) / 6950);
  eq(profitRes.body?.marginBps, expectedMarginBps, `profit marginBps = trunc(1950×10000/6950) = ${expectedMarginBps}`);
  endStep(14);

  // ---- Step 15: close shift + reconciliation --------------------------------------------------------------
  beginStep(15, 'close shift with computed counts + reconciliation report');
  // §8.2 computed in-script from the captured DTOs (never hard-coded
  // counts): expectedCash = float + cash dues − cash refunds;
  // expectedShamCash = ShamCash dues − ShamCash refunds, per currency.
  const sales = [sale1, sale2, sale3];
  const refundsList = [refund];
  const expectedCash = { USD: floats.USD, TL: floats.TL, SYP: floats.SYP };
  const expectedShamCash = { USD: 0, TL: 0, SYP: 0 };
  for (const sale of sales) {
    if (sale.paymentMethod === 'cash') expectedCash[sale.paymentCurrency] += sale.totalDueMinor;
    else expectedShamCash[sale.paymentCurrency] += sale.totalDueMinor;
  }
  for (const r of refundsList) {
    if (r.paymentMethod === 'cash') expectedCash[r.paymentCurrency] -= r.totalDueMinor;
    else expectedShamCash[r.paymentCurrency] -= r.totalDueMinor;
  }
  eq(expectedCash.USD, 10000, 'computed expected cash USD = 10000 + 3000 − 3000 = 10000');
  eq(expectedCash.TL, 0, 'computed expected cash TL = 0');
  eq(expectedCash.SYP, 210250, 'computed expected cash SYP = 0 + 210250 = 210250');
  eq(expectedShamCash.USD, 0, 'computed expected ShamCash USD = 0');
  eq(expectedShamCash.TL, 211750, 'computed expected ShamCash TL = 211750');
  eq(expectedShamCash.SYP, 0, 'computed expected ShamCash SYP = 0');

  const countedCash = { ...expectedCash };
  const countedShamCash = { ...expectedShamCash };
  const closeRes = await req('POST', `/api/shifts/${shiftId}/close`, {
    countedCash,
    countedShamCash,
    notes: 'closed by tests/e2e/critical-flow.mjs',
  });
  eq(closeRes.status, 200, 'POST /api/shifts/:id/close → 200');
  eq(closeRes.body?.status, 'closed', 'close response status = closed');
  const closeTotals = Object.fromEntries(
    (closeRes.body?.currencyTotals ?? []).map((total) => [total.currency, total]),
  );
  for (const currency of ['USD', 'TL', 'SYP']) {
    eq(closeTotals[currency]?.expectedCashMinor, expectedCash[currency], `close ${currency} expectedCashMinor`);
    eq(closeTotals[currency]?.countedCashMinor, countedCash[currency], `close ${currency} countedCashMinor`);
    eq(closeTotals[currency]?.varianceCashMinor, 0, `close ${currency} varianceCashMinor = 0`);
    eq(closeTotals[currency]?.expectedShamCashMinor, expectedShamCash[currency], `close ${currency} expectedShamCashMinor`);
    eq(closeTotals[currency]?.countedShamCashMinor, countedShamCash[currency], `close ${currency} countedShamCashMinor`);
    eq(closeTotals[currency]?.varianceShamCashMinor, 0, `close ${currency} varianceShamCashMinor = 0`);
    eq(closeTotals[currency]?.openingFloatMinor, floats[currency], `close ${currency} openingFloatMinor`);
  }

  const reconRes = await req('GET', `/api/reports/reconciliation?shiftId=${shiftId}`);
  eq(reconRes.status, 200, 'GET /api/reports/reconciliation?shiftId → 200');
  eq(reconRes.body?.shiftId, shiftId, 'reconciliation shiftId echoes');
  eq(reconRes.body?.status, 'closed', 'reconciliation status = closed');
  const reconTotals = Object.fromEntries(
    (reconRes.body?.currencyTotals ?? []).map((total) => [total.currency, total]),
  );
  for (const currency of ['USD', 'TL', 'SYP']) {
    eq(reconTotals[currency]?.expectedCashMinor, closeTotals[currency]?.expectedCashMinor, `reconciliation ${currency} expectedCashMinor matches close`);
    eq(reconTotals[currency]?.countedCashMinor, closeTotals[currency]?.countedCashMinor, `reconciliation ${currency} countedCashMinor matches close`);
    eq(reconTotals[currency]?.varianceCashMinor, closeTotals[currency]?.varianceCashMinor, `reconciliation ${currency} varianceCashMinor matches close`);
    eq(reconTotals[currency]?.expectedShamCashMinor, closeTotals[currency]?.expectedShamCashMinor, `reconciliation ${currency} expectedShamCashMinor matches close`);
    eq(reconTotals[currency]?.countedShamCashMinor, closeTotals[currency]?.countedShamCashMinor, `reconciliation ${currency} countedShamCashMinor matches close`);
    eq(reconTotals[currency]?.varianceShamCashMinor, closeTotals[currency]?.varianceShamCashMinor, `reconciliation ${currency} varianceShamCashMinor matches close`);
    eq(reconTotals[currency]?.openingFloatMinor, closeTotals[currency]?.openingFloatMinor, `reconciliation ${currency} openingFloatMinor matches close`);
  }
  endStep(15);

  // ---- Step 16: inventory KPIs --------------------------------------------------------------------------------
  beginStep(16, 'inventory KPIs');
  const kpisRes = await req('GET', '/api/inventory/kpis');
  eq(kpisRes.status, 200, 'GET /api/inventory/kpis → 200');
  eq(kpisRes.body?.totalSkus, 2, 'KPIs totalSkus = 2');
  eq(kpisRes.body?.totalUnits, 27, 'KPIs totalUnits = 19 (P1) + 8 (P2) = 27');
  eq(kpisRes.body?.stockValueUsdCents, 51000, 'KPIs stockValueUsdCents = 19×1000 + 8×4000 = 51000');
  eq(kpisRes.body?.binsInUse, 2, 'KPIs binsInUse = 2 (A1, B2)');
  eq(kpisRes.body?.lowStockCount, 0, 'KPIs lowStockCount = 0 (both above reorder points)');
  endStep(16);

  console.log(`\n${checks - failures}/${checks} checks passed.`);
  if (failures > 0) {
    console.error(`critical-flow.mjs: ${failures} FAILURE(S)`);
    process.exit(1);
  }
  console.log('critical-flow.mjs: ALL GREEN');
}

main().catch((err) => {
  console.error('critical-flow.mjs crashed:', err);
  console.error(`\n${checks - failures}/${checks} checks passed before crash.`);
  process.exit(1);
});

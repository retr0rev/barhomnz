/**
 * Task 14 refunds API integration test (full-sale reversal, spec §8.4/§11).
 *
 * Plain Node fetch script against a local `wrangler pages dev` server:
 *
 *   npm run build
 *   npm run db:migrate:local
 *   npx wrangler pages dev dist --port 8792
 *   TEST_BASE_URL=http://127.0.0.1:8792 node tests/api/refunds.mjs
 *
 * BASE override: TEST_BASE_URL (default http://127.0.0.1:8792 — not the
 * ports other parallel agents use).
 *
 * RE-RUNNABLE + baseline-relative: SKUs, ShamCash receipt numbers and
 * clientRequestIds carry a random suffix; stock assertions are deltas
 * from a fresh read. Setup closes any stale open shift, posts today's
 * TL/SYP rate revisions (append-only) and opens its own shift with zero
 * floats so the reconciliation assertions are exact.
 *
 * Sale fixture: the script first tries `POST /api/sales` (Task 11). If
 * that route is unavailable in the running build (404/405 or a bare SPA
 * fallback body), it inserts the sale + sale_items (plus the same stock
 * deduction and `type='sale'` movement a real sale writes) with all
 * SQLite CHECKs satisfied through `wrangler d1 execute --local`
 * (recording which path ran). Both paths produce cash-USD, cash-TL and
 * ShamCash-TL fixtures.
 *
 * Cases:
 * 1. cash USD refund → 201; receipt snapshot carries the original
 *    receipt no.; stock restocked +2; `type='refund'` movements (+qty);
 *    sale status `refunded`; replay 200 same id (stock once); a second
 *    refund with a different key → 409 ALREADY_REFUNDED.
 * 2. refund with no open shift → 422 NO_OPEN_SHIFT; then a sale rung up
 *    in shift 1 is refunded in shift 2 and leaves shift 2's bucket in
 *    the original currency/amount/rate.
 * 3. ShamCash sale refund without confirmation → 422; with
 *    `shamcashSentConfirmed` + `externalRef` → 201.
 * 4. closing shift 2 shows expectedCash = −original refund amount in the
 *    original currency (and ShamCash buckets net to zero).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:8792';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SUFFIX = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`.toLowerCase();
const ZERO_COUNTS = { USD: 0, TL: 0, SYP: 0 };

let checks = 0;
let failures = 0;
let today = null;
let fixturePath = null;
let saleSeq = 0;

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
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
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

function sqlStr(value) {
  return String(value).replace(/'/g, "''");
}

function errorCode(res) {
  return res.body?.error?.code ?? null;
}

async function stockOf(productId) {
  const rows = d1Exec(`SELECT on_hand FROM products WHERE id = ${Number(productId)}`);
  if (rows.length !== 1) throw new Error(`product ${productId} missing from D1`);
  return rows[0].on_hand;
}

function refundCountForSale(saleId) {
  const rows = d1Exec(`SELECT COUNT(*) AS c FROM refunds WHERE sale_id = ${Number(saleId)}`);
  return rows[0]?.c ?? -1;
}

function saleStatus(saleId) {
  const rows = d1Exec(`SELECT status FROM sales WHERE id = ${Number(saleId)}`);
  return rows[0]?.status ?? null;
}

function totalsByCurrency(shift) {
  const totals = shift?.currencyTotals;
  check(Array.isArray(totals) && totals.length === 3, 'shift DTO has USD/TL/SYP buckets');
  return Object.fromEntries((totals ?? []).map((total) => [total.currency, total]));
}

/** Half-up USD cents → payment minor units (mirrors shared/money.ts). */
function convertUsdToMinor(usdCents, unitsPerUsd, currency) {
  const digits = currency === 'SYP' ? 0 : 2;
  const dot = unitsPerUsd.indexOf('.');
  const intPart = dot === -1 ? unitsPerUsd : unitsPerUsd.slice(0, dot);
  const fracPart = dot === -1 ? '' : unitsPerUsd.slice(dot + 1);
  const numeratorBase = BigInt(intPart + fracPart);
  let numerator = BigInt(usdCents) * numeratorBase;
  let denominator = 10n ** BigInt(fracPart.length);
  const exponent = digits - 2;
  if (exponent >= 0) numerator *= 10n ** BigInt(exponent);
  else denominator *= 10n ** BigInt(-exponent);
  const rounded = (numerator * 2n + denominator) / (2n * denominator);
  return Number(rounded);
}

/**
 * Expected drawer/ShamCash buckets for a shift, recomputed from D1 (the
 * same §8.2 inputs `computeShiftTotals` uses). Used to capture a baseline
 * so assertions stay relative while other agents share the local DB and
 * the single open shift.
 */
function expectedBucketsFromD1(shiftId) {
  const buckets = {
    USD: { cash: 0, sham: 0 },
    TL: { cash: 0, sham: 0 },
    SYP: { cash: 0, sham: 0 },
  };
  const floats = d1Exec(
    `SELECT currency, opening_float_minor FROM shift_currency_totals WHERE shift_id = ${Number(shiftId)}`,
  );
  for (const row of floats) {
    if (buckets[row.currency]) buckets[row.currency].cash = row.opening_float_minor;
  }
  const apply = (rows, sign) => {
    for (const row of rows) {
      const key = row.payment_method === 'cash' ? 'cash' : 'sham';
      buckets[row.payment_currency][key] += sign * row.total_due_minor;
    }
  };
  apply(
    d1Exec(
      `SELECT payment_method, payment_currency, total_due_minor FROM sales WHERE shift_id = ${Number(shiftId)}`,
    ),
    1,
  );
  apply(
    d1Exec(
      `SELECT payment_method, payment_currency, total_due_minor FROM refunds WHERE shift_id = ${Number(shiftId)}`,
    ),
    -1,
  );
  return buckets;
}

async function closeStaleShift() {
  const current = await req('GET', '/api/shifts/current');
  eq(current.status, 200, 'GET /api/shifts/current → 200');
  if (current.body?.open) {
    const closed = await req('POST', `/api/shifts/${current.body.open.id}/close`, {
      countedCash: ZERO_COUNTS,
      countedShamCash: ZERO_COUNTS,
      notes: 'closed by tests/api/refunds.mjs pre-run cleanup',
    });
    eq(closed.status, 200, 'stale open shift closed for a clean slate');
  } else {
    check(true, 'no stale open shift to close');
  }
}

async function ensureRates() {
  const todayRes = await req('GET', '/api/rates');
  eq(todayRes.status, 200, 'GET /api/rates → 200');
  const date = todayRes.body?.date;
  check(
    typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date),
    `business date resolved (${date})`,
  );

  const tl = await req('POST', '/api/rates', {
    currency: 'TL',
    effectiveDate: date,
    unitsPerUsd: '38.50',
  });
  eq(tl.status, 201, "POST today's TL rate 38.50 → 201");
  const syp = await req('POST', '/api/rates', {
    currency: 'SYP',
    effectiveDate: date,
    unitsPerUsd: '14500',
  });
  eq(syp.status, 201, "POST today's SYP rate 14500 → 201");
  return date;
}

async function openShift(floats = ZERO_COUNTS) {
  const opened = await req('POST', '/api/shifts/open', { floats });
  eq(opened.status, 201, 'POST /api/shifts/open → 201');
  check(
    Number.isSafeInteger(opened.body?.id) && opened.body.id > 0,
    `shift opened (id ${opened.body?.id})`,
  );
  return opened.body;
}

async function createProduct(label) {
  const sku = `T14-${label}-${SUFFIX}`;
  const res = await req('POST', '/api/products', {
    sku,
    nameEn: `Refund fixture ${label} ${SUFFIX}`,
    nameAr: `أداة استرجاع ${label}`,
    costUsdCents: 400,
    priceUsdCents: 1000,
    onHand: 10,
  });
  eq(res.status, 201, `POST /api/products (${label}) → 201`);
  check(Number.isSafeInteger(res.body?.id), `product ${label} has an integer id`);
  return res.body;
}

/**
 * SQL fallback fixture: insert a sale + one sale_item satisfying every
 * CHECK, then mirror the sale's stock decrement and `sale` movement.
 */
function createSaleViaSql(opts) {
  const {
    productId,
    sku,
    nameEn,
    qty,
    paymentMethod,
    paymentCurrency,
    shamcashReceiptNo,
    shiftId,
    clientRequestId,
  } = opts;
  const priceUsdCents = 1000;
  const costUsdCents = 400;
  const subtotal = qty * priceUsdCents;
  const receiptNo = `T14-SQL-${SUFFIX}-${saleSeq}`;

  let rateId = null;
  let rateUnits = null;
  let converted = subtotal;
  if (paymentCurrency !== 'USD') {
    const rows = d1Exec(
      `SELECT id, units_per_usd FROM exchange_rates
        WHERE currency = '${paymentCurrency}' AND effective_date <= '${today}'
        ORDER BY effective_date DESC, created_at DESC, id DESC LIMIT 1`,
    );
    if (rows.length === 0) {
      throw new Error(`SQL fallback needs a ${paymentCurrency} rate effective ${today}`);
    }
    rateId = Number(rows[0].id);
    rateUnits = String(rows[0].units_per_usd);
    converted = convertUsdToMinor(subtotal, rateUnits, paymentCurrency);
  }

  const tendered = paymentMethod === 'cash' ? converted : null;
  const change = paymentMethod === 'cash' ? 0 : null;
  const shamcashNo =
    paymentMethod === 'shamcash' ? `'${sqlStr(shamcashReceiptNo)}'` : 'NULL';

  const snapshot = JSON.stringify({
    kind: 'sale',
    receiptNo,
    currency: paymentCurrency,
    paymentMethod,
    items: [{ nameEn, nameAr: null, sku, qty, lineTotalMinor: converted }],
    subtotalUsdCents: subtotal,
    convertedSubtotalMinor: converted,
    discountPaymentMinor: 0,
    totalDueMinor: converted,
  });

  d1Exec(
    `INSERT INTO sales
       (receipt_no, shift_id, business_date, status,
        subtotal_usd_cents, discount_usd_cents, net_usd_cents,
        payment_method, payment_currency, rate_id, rate_units_per_usd,
        converted_subtotal_minor, discount_payment_minor, discount_currency,
        total_due_minor, tendered_minor, change_minor, shamcash_receipt_no,
        duplicate_acknowledged, receipt_snapshot, client_request_id, actor)
     VALUES
       ('${receiptNo}', ${Number(shiftId)}, '${today}', 'completed',
        ${subtotal}, 0, ${subtotal},
        '${paymentMethod}', '${paymentCurrency}',
        ${rateId === null ? 'NULL' : rateId},
        ${rateUnits === null ? 'NULL' : `'${rateUnits}'`},
        ${converted}, 0, '${paymentCurrency}',
        ${converted}, ${tendered === null ? 'NULL' : tendered},
        ${change === null ? 'NULL' : change}, ${shamcashNo},
        0, '${sqlStr(snapshot)}', '${sqlStr(clientRequestId)}', 'test-fixture')`,
  );
  d1Exec(
    `INSERT INTO sale_items
       (sale_id, product_id, sku, name_en, name_ar, qty,
        unit_price_usd_cents, unit_cost_usd_cents, gross_line_total_usd_cents,
        allocated_discount_usd_cents, net_line_total_usd_cents, profit_usd_cents)
     VALUES
       ((SELECT id FROM sales WHERE client_request_id = '${sqlStr(clientRequestId)}'),
        ${Number(productId)}, '${sqlStr(sku)}', '${sqlStr(nameEn)}', NULL, ${qty},
        ${priceUsdCents}, ${costUsdCents}, ${subtotal},
        0, ${subtotal}, ${subtotal - qty * costUsdCents})`,
  );

  // A real sale also deducts the cached stock and appends its movement
  // (sales route behaviour); mirror both so refund restock deltas line up.
  d1Exec(
    `UPDATE products
        SET on_hand = on_hand - ${qty},
            updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      WHERE id = ${Number(productId)} AND on_hand >= ${qty}`,
  );
  d1Exec(
    `INSERT INTO inventory_movements
       (product_id, qty_delta, type, reference_type, reference_id, actor)
     VALUES (${Number(productId)}, ${-qty}, 'sale', 'sale',
             (SELECT id FROM sales WHERE client_request_id = '${sqlStr(clientRequestId)}'),
             'test-fixture')`,
  );

  const rows = d1Exec(
    `SELECT id, receipt_no, shift_id, business_date, payment_method,
            payment_currency, rate_id, rate_units_per_usd,
            converted_subtotal_minor, discount_payment_minor, total_due_minor,
            shamcash_receipt_no
       FROM sales WHERE client_request_id = '${sqlStr(clientRequestId)}'`,
  );
  if (rows.length !== 1) throw new Error('SQL sale fixture insert failed');
  const row = rows[0];
  return {
    id: row.id,
    receiptNo: row.receipt_no,
    shiftId: row.shift_id,
    businessDate: row.business_date,
    paymentMethod: row.payment_method,
    paymentCurrency: row.payment_currency,
    rateId: row.rate_id,
    rateUnitsPerUsd: row.rate_units_per_usd,
    subtotalUsdCents: subtotal,
    discountUsdCents: 0,
    netUsdCents: subtotal,
    convertedSubtotalMinor: row.converted_subtotal_minor,
    discountPaymentMinor: row.discount_payment_minor,
    totalDueMinor: row.total_due_minor,
    shamcashReceiptNo: row.shamcash_receipt_no,
  };
}

/** Sale fixture via the API when present, SQL fallback otherwise. */
async function createSaleFixture(opts) {
  saleSeq += 1;
  const clientRequestId = `t14-${SUFFIX}-sale-${saleSeq}`;
  const body = {
    clientRequestId,
    lines: [{ productId: opts.productId, qty: opts.qty }],
    paymentMethod: opts.paymentMethod,
    paymentCurrency: opts.paymentCurrency,
  };
  if (opts.paymentMethod === 'shamcash') {
    body.shamcashReceiptNo = opts.shamcashReceiptNo;
  }

  const res = await req('POST', '/api/sales', body);
  const unavailable =
    res.status === 404 ||
    res.status === 405 ||
    res.body === null ||
    typeof res.body !== 'object';

  if (!unavailable) {
    if (res.status !== 201) {
      throw new Error(
        `sale fixture failed: ${res.status} ${JSON.stringify(res.body)}`,
      );
    }
    if (fixturePath === null) fixturePath = 'API POST /api/sales';
    return res.body;
  }

  if (fixturePath === null) fixturePath = 'SQL fallback (wrangler d1 execute)';
  return createSaleViaSql({ ...opts, clientRequestId });
}

async function closeCurrentShiftQuietly() {
  try {
    const current = await req('GET', '/api/shifts/current');
    if (current.body?.open) {
      await req('POST', `/api/shifts/${current.body.open.id}/close`, {
        countedCash: ZERO_COUNTS,
        countedShamCash: ZERO_COUNTS,
        notes: 'closed by tests/api/refunds.mjs cleanup',
      });
    }
  } catch {
    // best effort only
  }
}

async function main() {
  console.log(`Barhomnz Task 14 refunds API tests against ${BASE}`);

  // ---- Clean slate: rates + own shift -----------------------------------
  await closeStaleShift();
  today = await ensureRates();
  const shift1 = await openShift();
  // Baseline buckets: assertions below are relative so sales posted by
  // other agents into the shared local D1 before this point cannot fail them.
  const shift1Before = expectedBucketsFromD1(shift1.id);

  // ---- Fixtures ----------------------------------------------------------
  const productA = await createProduct('A');
  eq(productA.onHand, 10, 'product A starts with on_hand 10');

  const saleA = await createSaleFixture({
    productId: productA.id,
    sku: productA.sku,
    nameEn: productA.nameEn,
    qty: 2,
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    shiftId: shift1.id,
  });
  eq(saleA.totalDueMinor, 2000, 'sale A total due = 2000 (2 × 1000c)');
  eq(await stockOf(productA.id), 8, 'sale A decremented stock to 8');

  // ---- 1. Cash USD refund ------------------------------------------------
  console.log('1. cash USD refund');
  const cashRefundKey = `t14-${SUFFIX}-refund-cash`;
  const cashRefund = await req('POST', `/api/sales/${saleA.id}/refunds`, {
    clientRequestId: cashRefundKey,
  });
  eq(cashRefund.status, 201, 'POST /api/sales/:id/refunds (cash USD) → 201');
  const refundA = cashRefund.body;
  if (!Number.isSafeInteger(refundA?.id)) {
    throw new Error(`cash refund fixture failed: ${JSON.stringify(cashRefund.body)}`);
  }
  check(Number.isSafeInteger(refundA?.id) && refundA.id > 0, 'refund A has a positive id');
  eq(refundA?.saleId, saleA.id, 'refund.saleId = original sale');
  eq(refundA?.shiftId, shift1.id, 'refund.shiftId = currently open shift 1');
  check(
    /^\d{4}-\d{2}-\d{2}$/.test(refundA?.businessDate ?? ''),
    `refund businessDate is YYYY-MM-DD (${refundA?.businessDate})`,
  );
  eq(refundA?.paymentMethod, 'cash', 'refund paymentMethod cash');
  eq(refundA?.paymentCurrency, 'USD', 'refund paymentCurrency USD');
  eq(refundA?.subtotalUsdCents, 2000, 'refund subtotal mirrors the sale');
  eq(refundA?.discountUsdCents, 0, 'refund discount USD mirrors the sale');
  eq(refundA?.netUsdCents, 2000, 'refund net USD mirrors the sale');
  eq(refundA?.convertedSubtotalMinor, 2000, 'refund converted subtotal mirrors the sale');
  eq(refundA?.discountPaymentMinor, 0, 'refund discount minor mirrors the sale');
  eq(refundA?.totalDueMinor, 2000, 'refund total due mirrors the sale');
  eq(refundA?.rateId, null, 'USD refund rateId null');
  eq(refundA?.rateUnitsPerUsd, null, 'USD refund rate snapshot null');
  eq(refundA?.externalRef, null, 'no external ref supplied → null');
  eq(refundA?.shamcashSentConfirmed, false, 'cash refund is not ShamCash-confirmed');
  eq(refundA?.clientRequestId, cashRefundKey, 'refund echoes clientRequestId');
  check(
    typeof refundA?.createdAt === 'string' && refundA.createdAt.endsWith('Z'),
    'refund createdAt is UTC ISO',
  );

  const snapshotA = refundA?.receiptSnapshot;
  eq(snapshotA?.kind, 'refund', "snapshot kind = 'refund'");
  eq(snapshotA?.isRefund, true, 'snapshot isRefund = true');
  eq(snapshotA?.originalReceiptNo, saleA.receiptNo, 'snapshot contains the originalReceiptNo');
  eq(snapshotA?.items?.length, 1, 'snapshot has one item');
  eq(snapshotA?.items?.[0]?.qty, 2, 'snapshot item qty = 2');
  eq(snapshotA?.items?.[0]?.lineTotalMinor, 2000, 'snapshot item lineTotalMinor = 2000');
  check(
    typeof snapshotA?.shop === 'object' && snapshotA.shop !== null,
    'snapshot has a shop object (settings header)',
  );
  eq(snapshotA?.totalDueMinor, 2000, 'snapshot totalDueMinor mirrors the sale');
  eq(snapshotA?.shamcashReceiptNo, null, 'cash refund snapshot has no ShamCash no.');

  eq(await stockOf(productA.id), 10, 'refund restocked +2 back to 10');
  eq(saleStatus(saleA.id), 'refunded', 'D1 sale status is refunded');

  const movements = d1Exec(
    `SELECT qty_delta, type, reference_type, reference_id, product_id
       FROM inventory_movements
      WHERE reference_type = 'refund' AND reference_id = ${Number(refundA.id)}`,
  );
  eq(movements.length, 1, 'one refund movement row');
  eq(movements[0]?.type, 'refund', "movement type = 'refund'");
  eq(movements[0]?.qty_delta, 2, 'movement qty_delta = +2');
  eq(movements[0]?.reference_type, 'refund', "movement reference_type = 'refund'");
  eq(movements[0]?.product_id, productA.id, 'movement references the product');

  const replay = await req('POST', `/api/sales/${saleA.id}/refunds`, {
    clientRequestId: cashRefundKey,
  });
  eq(replay.status, 200, 'replayed refund clientRequestId → 200');
  eq(replay.body?.id, refundA.id, 'replay returns the original refund id');
  eq(await stockOf(productA.id), 10, 'replay did not restock again');
  eq(refundCountForSale(saleA.id), 1, 'replay left exactly one refund row');

  const secondRefund = await req('POST', `/api/sales/${saleA.id}/refunds`, {
    clientRequestId: `t14-${SUFFIX}-refund-cash-2`,
  });
  eq(secondRefund.status, 409, 'second refund for the same sale → 409');
  eq(errorCode(secondRefund), 'ALREADY_REFUNDED', 'error code ALREADY_REFUNDED');
  eq(
    secondRefund.body?.error?.details?.refundId,
    refundA.id,
    'details.refundId is the existing refund',
  );
  eq(await stockOf(productA.id), 10, 'rejected second refund left stock unchanged');
  eq(refundCountForSale(saleA.id), 1, 'rejected second refund created no row');

  // ---- 2. Open shift required; refunds count in the CURRENT shift --------
  console.log('2. refunds require an open shift and count in the current shift');
  const saleC = await createSaleFixture({
    productId: productA.id,
    sku: productA.sku,
    nameEn: productA.nameEn,
    qty: 1,
    paymentMethod: 'cash',
    paymentCurrency: 'TL',
    shiftId: shift1.id,
  });
  eq(saleC.paymentCurrency, 'TL', 'sale C is a TL cash sale');
  check(
    Number.isSafeInteger(saleC.totalDueMinor) && saleC.totalDueMinor > 0,
    `sale C total due is positive (${saleC.totalDueMinor})`,
  );
  eq(await stockOf(productA.id), 9, 'sale C decremented stock to 9');

  const closed1 = await req('POST', `/api/shifts/${shift1.id}/close`, {
    countedCash: ZERO_COUNTS,
    countedShamCash: ZERO_COUNTS,
    notes: 'closed by tests/api/refunds.mjs (shift 1)',
  });
  eq(closed1.status, 200, 'close shift 1 → 200');
  const totals1 = totalsByCurrency(closed1.body);
  eq(
    totals1.USD.expectedCashMinor,
    shift1Before.USD.cash,
    'shift 1 USD bucket nets sale A − refund A (unchanged from baseline)',
  );
  eq(
    totals1.TL.expectedCashMinor,
    shift1Before.TL.cash + saleC.totalDueMinor,
    'shift 1 TL bucket adds the unrefunded TL sale',
  );

  const noShift = await req('POST', `/api/sales/${saleC.id}/refunds`, {
    clientRequestId: `t14-${SUFFIX}-refund-noshift`,
  });
  eq(noShift.status, 422, 'refund with no open shift → 422');
  eq(errorCode(noShift), 'NO_OPEN_SHIFT', 'error code NO_OPEN_SHIFT');
  eq(await stockOf(productA.id), 9, 'no-open-shift rejection left stock unchanged');
  eq(refundCountForSale(saleC.id), 0, 'no-open-shift rejection created no refund row');

  const shift2 = await openShift();
  const shift2Before = expectedBucketsFromD1(shift2.id);

  // ---- 2b. Idempotency keys are scoped to their sale (review M7) ----------
  console.log('2b. refund idempotency key reuse on another sale → 409');
  const keyConflict = await req('POST', `/api/sales/${saleC.id}/refunds`, {
    clientRequestId: cashRefundKey,
  });
  eq(keyConflict.status, 409, "sale A's refund key reused on sale C → 409");
  eq(errorCode(keyConflict), 'IDEMPOTENCY_CONFLICT', 'error code IDEMPOTENCY_CONFLICT');
  eq(
    keyConflict.body?.error?.details?.saleId,
    saleA.id,
    'details.saleId is the sale the key was issued for (sale A)',
  );
  eq(await stockOf(productA.id), 9, 'key-conflict attempt left stock unchanged');
  eq(refundCountForSale(saleC.id), 0, 'key-conflict attempt created no refund row for sale C');
  const saleCAfterConflict = await req('GET', `/api/sales/${saleC.id}`);
  eq(saleCAfterConflict.status, 200, 'GET sale C after the key conflict → 200');
  eq(saleCAfterConflict.body?.status, 'completed', 'sale C is still completed (not refunded)');

  const crossShift = await req('POST', `/api/sales/${saleC.id}/refunds`, {
    clientRequestId: `t14-${SUFFIX}-refund-crossshift`,
  });
  eq(crossShift.status, 201, 'refund of a shift-1 sale in shift 2 → 201');
  eq(crossShift.body?.shiftId, shift2.id, 'refund is booked to the CURRENT shift (2)');
  eq(crossShift.body?.saleId, saleC.id, 'cross-shift refund points at the original sale');
  eq(crossShift.body?.paymentCurrency, 'TL', 'cross-shift refund keeps the original currency');
  eq(
    crossShift.body?.totalDueMinor,
    saleC.totalDueMinor,
    'cross-shift refund keeps the original amount',
  );
  eq(
    crossShift.body?.rateUnitsPerUsd,
    saleC.rateUnitsPerUsd,
    'cross-shift refund keeps the original rate snapshot',
  );
  check(Number.isSafeInteger(crossShift.body?.rateId), 'TL refund pins the original rate id');
  eq(await stockOf(productA.id), 10, 'cross-shift refund restocked the unit');

  // ---- 3. ShamCash confirmation ------------------------------------------
  console.log('3. ShamCash refunds need the sent confirmation');
  const productB = await createProduct('B');
  const shamReceipt = `T14-SHAM-${SUFFIX}`;
  const saleD = await createSaleFixture({
    productId: productB.id,
    sku: productB.sku,
    nameEn: productB.nameEn,
    qty: 1,
    paymentMethod: 'shamcash',
    paymentCurrency: 'TL',
    shamcashReceiptNo: shamReceipt,
    shiftId: shift2.id,
  });
  eq(saleD.paymentMethod, 'shamcash', 'sale D is ShamCash');
  eq(saleD.shamcashReceiptNo, shamReceipt, 'sale D kept the ShamCash receipt no.');
  eq(await stockOf(productB.id), 9, 'sale D decremented stock to 9');

  const shamKey = `t14-${SUFFIX}-refund-sham`;
  const unconfirmed = await req('POST', `/api/sales/${saleD.id}/refunds`, {
    clientRequestId: shamKey,
  });
  eq(unconfirmed.status, 422, 'ShamCash refund without confirmation → 422');
  eq(
    errorCode(unconfirmed),
    'SHAMCASH_REFUND_NOT_CONFIRMED',
    'error code SHAMCASH_REFUND_NOT_CONFIRMED',
  );
  eq(await stockOf(productB.id), 9, 'unconfirmed ShamCash refund left stock unchanged');
  eq(refundCountForSale(saleD.id), 0, 'unconfirmed ShamCash refund created no row');

  const externalRef = `  EXT-${SUFFIX}  `;
  const shamRefund = await req('POST', `/api/sales/${saleD.id}/refunds`, {
    clientRequestId: shamKey,
    shamcashSentConfirmed: true,
    externalRef,
  });
  eq(shamRefund.status, 201, 'confirmed ShamCash refund → 201');
  eq(shamRefund.body?.shamcashSentConfirmed, true, 'refund records shamcashSentConfirmed');
  eq(shamRefund.body?.externalRef, `EXT-${SUFFIX}`, 'externalRef stored trimmed');
  eq(shamRefund.body?.paymentMethod, 'shamcash', 'refund keeps the ShamCash method');
  eq(
    shamRefund.body?.totalDueMinor,
    saleD.totalDueMinor,
    'ShamCash refund keeps the original amount',
  );
  eq(
    shamRefund.body?.receiptSnapshot?.shamcashReceiptNo,
    shamReceipt,
    'snapshot carries the ShamCash receipt no.',
  );
  eq(
    shamRefund.body?.receiptSnapshot?.originalReceiptNo,
    saleD.receiptNo,
    'ShamCash snapshot carries the originalReceiptNo',
  );
  eq(await stockOf(productB.id), 10, 'confirmed ShamCash refund restocked the unit');
  eq(saleStatus(saleD.id), 'refunded', 'D1 ShamCash sale status is refunded');

  const shamAgain = await req('POST', `/api/sales/${saleD.id}/refunds`, {
    clientRequestId: `t14-${SUFFIX}-refund-sham-2`,
    shamcashSentConfirmed: true,
  });
  eq(shamAgain.status, 409, 'second ShamCash refund → 409');
  eq(errorCode(shamAgain), 'ALREADY_REFUNDED', 'second ShamCash refund code ALREADY_REFUNDED');

  // ---- 4. Current-shift reconciliation -----------------------------------
  console.log('4. shift 2 expectedCash reflects the refund in the original currency');
  const closed2 = await req('POST', `/api/shifts/${shift2.id}/close`, {
    countedCash: ZERO_COUNTS,
    countedShamCash: ZERO_COUNTS,
    notes: 'closed by tests/api/refunds.mjs (shift 2)',
  });
  eq(closed2.status, 200, 'close shift 2 → 200');
  const totals2 = totalsByCurrency(closed2.body);
  eq(
    totals2.TL.expectedCashMinor,
    shift2Before.TL.cash - saleC.totalDueMinor,
    'shift 2 TL cash expected = baseline − original refund amount',
  );
  eq(
    totals2.TL.varianceCashMinor,
    -(shift2Before.TL.cash - saleC.totalDueMinor),
    'shift 2 TL cash variance = counted 0 − expected',
  );
  eq(
    totals2.TL.expectedShamCashMinor,
    shift2Before.TL.sham,
    'shift 2 TL ShamCash bucket nets sale D − refund D = baseline',
  );

  const currentAtEnd = await req('GET', '/api/shifts/current');
  eq(currentAtEnd.status, 200, 'GET /api/shifts/current at the end → 200');
  eq(currentAtEnd.body?.open, null, 'no shift left open');

  console.log(`\nFixture sale path: ${fixturePath}`);
  console.log(`${checks - failures}/${checks} checks passed.`);
  if (failures > 0) {
    console.error(`refunds.mjs: ${failures} FAILURE(S)`);
    process.exit(1);
  }
  console.log('refunds.mjs: ALL GREEN');
}

main().catch(async (err) => {
  console.error('refunds.mjs crashed:', err);
  await closeCurrentShiftQuietly();
  process.exit(1);
});

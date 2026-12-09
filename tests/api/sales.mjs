/**
 * Task 11 sales API integration test (server-authoritative checkout).
 *
 * Plain Node fetch script against a local `wrangler pages dev` server:
 *
 *   npm run build
 *   npm run db:migrate:local
 *   npx wrangler pages dev dist --port 8791
 *   node tests/api/sales.mjs
 *
 * BASE override: TEST_BASE_URL (default http://127.0.0.1:8791).
 *
 * RE-RUNNABLE: SKUs, ShamCash receipt numbers and clientRequestIds all
 * carry a random suffix; every stock assertion is a DELTA against a
 * baseline read before the case (other agents share the local D1 and
 * the single open shift — the script closes any stale shift first and
 * then opens its own). The missing-rate case removes today's SYP rates
 * (all revisions effective on/before today, so the price lookup finds
 * none) via the wrangler CLI — deleting unreferenced rows and
 * future-dating FK-referenced ones, restored exactly in a `finally` —
 * and re-posts today's rate.
 *
 * Fixture: product price 6000c / cost 1000c / onHand 20; a below-cost
 * product price 500c / cost 1000c / onHand 10. Cases: cash USD with
 * change, insufficient tender, ShamCash TL happy path (discount 19250 →
 * due 211750), ShamCash receipt required, duplicate ShamCash 409 then
 * same-key acknowledged retry 201, idempotent replay 200 (stock once),
 * oversell 422, discount > converted 422, zero-total ShamCash 422 vs
 * zero-total cash 201, unknown product 422, missing SYP rate 422 then
 * restored, stale TL rate (yesterday only) 422 RATE_NOT_SET with
 * staleEffectiveDate then today's rate restored → 201, below-cost 201
 * with BELOW_COST warning, GET by id/list, receipt snapshot integrity,
 * and NO_OPEN_SHIFT after close.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:8791';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SUFFIX = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`.toLowerCase();
const ZERO_COUNTS = { USD: 0, TL: 0, SYP: 0 };

let checks = 0;
let failures = 0;
let today = null;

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
  // `Connection: close` + one network-level retry: the wrangler CLI calls
  // between requests leave keep-alive sockets idle long enough for the
  // dev server to reap them (observed intermittent ECONNRESET). Sales
  // POSTs are idempotent by clientRequestId, so a retry is safe there.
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

/** Execute a SQL file against the local D1 through the wrangler CLI. */
function d1ExecFile(filePath, attempts = 3) {
  const wranglerBin = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      execFileSync(
        process.execPath,
        [wranglerBin, 'd1', 'execute', 'barhomnz', '--local', `--file=${filePath}`],
        { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

function errorCode(res) {
  return res.body?.error?.code ?? null;
}

async function stockOf(productId) {
  const rows = d1Exec(`SELECT on_hand FROM products WHERE id = ${Number(productId)}`);
  if (rows.length !== 1) throw new Error(`product ${productId} missing from D1`);
  return rows[0].on_hand;
}

async function saleRowCount(clientRequestId) {
  const rows = d1Exec(
    `SELECT COUNT(*) AS c FROM sales WHERE client_request_id = '${clientRequestId.replace(/'/g, "''")}'`,
  );
  return rows[0].c;
}

async function closeStaleShift() {
  const current = await req('GET', '/api/shifts/current');
  eq(current.status, 200, 'GET /api/shifts/current → 200');
  if (current.body?.open) {
    const closed = await req('POST', `/api/shifts/${current.body.open.id}/close`, {
      countedCash: ZERO_COUNTS,
      countedShamCash: ZERO_COUNTS,
      notes: 'closed by tests/api/sales.mjs pre-run cleanup',
    });
    eq(closed.status, 200, 'stale open shift closed for a clean slate');
  } else {
    check(true, 'no stale open shift to close');
  }
}

async function main() {
  console.log(`Barhomnz Task 11 sales API tests against ${BASE}`);

  // ---- Clean slate: own shift + today's rates --------------------------
  await closeStaleShift();

  const todayRes = await req('GET', '/api/rates');
  eq(todayRes.status, 200, 'GET /api/rates → 200');
  check(
    typeof todayRes.body?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(todayRes.body.date),
    `business date resolved (${todayRes.body?.date})`,
  );
  today = todayRes.body.date;

  const tlRate = await req('POST', '/api/rates', {
    currency: 'TL',
    effectiveDate: today,
    unitsPerUsd: '38.50',
  });
  eq(tlRate.status, 201, "POST today's TL rate 38.50 → 201");
  const sypRate = await req('POST', '/api/rates', {
    currency: 'SYP',
    effectiveDate: today,
    unitsPerUsd: '14500',
  });
  eq(sypRate.status, 201, "POST today's SYP rate 14500 → 201");

  const opened = await req('POST', '/api/shifts/open', {
    floats: { USD: 1000000, TL: 100000000, SYP: 100000000 },
  });
  eq(opened.status, 201, 'POST /api/shifts/open → 201');
  const shiftId = opened.body?.id;
  check(Number.isSafeInteger(shiftId) && shiftId > 0, `own shift opened (id ${shiftId})`);

  // ---- Fixtures ---------------------------------------------------------
  const sku = `T11-${SUFFIX}`;
  const productRes = await req('POST', '/api/products', {
    sku,
    nameEn: `Sales fixture ${SUFFIX}`,
    nameAr: `أداة مبيعات ${SUFFIX}`,
    costUsdCents: 1000,
    priceUsdCents: 6000,
    onHand: 20,
  });
  eq(productRes.status, 201, 'POST /api/products (main fixture) → 201');
  const productId = productRes.body?.id;
  check(Number.isSafeInteger(productId) && productId > 0, `main product id ${productId}`);

  const lowSku = `T11-LOW-${SUFFIX}`;
  const lowRes = await req('POST', '/api/products', {
    sku: lowSku,
    nameEn: `Below-cost fixture ${SUFFIX}`,
    costUsdCents: 1000,
    priceUsdCents: 500,
    onHand: 10,
  });
  eq(lowRes.status, 201, 'POST /api/products (below-cost fixture) → 201');
  const lowProductId = lowRes.body?.id;

  const baseline = await stockOf(productId);
  eq(baseline, 20, 'main product baseline on_hand = 20');

  const cashKey = `sale-${SUFFIX}-cash`;
  const cashBody = {
    clientRequestId: cashKey,
    lines: [{ productId, qty: 1 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 7000,
  };

  // ---- Cash USD happy path, tendered with change ------------------------
  const cashRes = await req('POST', '/api/sales', cashBody);
  eq(cashRes.status, 201, 'cash USD sale → 201');
  const cashSale = cashRes.body;
  check(Number.isSafeInteger(cashSale?.id) && cashSale.id > 0, 'cash sale has a positive id');
  eq(cashSale?.shiftId, shiftId, 'cash sale booked to our shift');
  eq(cashSale?.businessDate, today, 'cash sale businessDate is today (store tz)');
  eq(cashSale?.status, 'completed', 'cash sale status completed');
  check(
    typeof cashSale?.receiptNo === 'string' &&
      new RegExp(`^BH-${today.replace(/-/g, '')}-\\d+$`).test(cashSale.receiptNo),
    `receipt number is BH-<yyyymmdd>-<id> (got ${cashSale?.receiptNo})`,
  );
  eq(cashSale?.subtotalUsdCents, 6000, 'subtotal = 6000c');
  eq(cashSale?.convertedSubtotalMinor, 6000, 'USD converted = 6000 (identity)');
  eq(cashSale?.discountPaymentMinor, 0, 'no discount');
  eq(cashSale?.discountUsdCents, 0, 'no USD discount');
  eq(cashSale?.totalDueMinor, 6000, 'total due = 6000');
  eq(cashSale?.tenderedMinor, 7000, 'tendered echoes 7000');
  eq(cashSale?.changeMinor, 1000, 'change = 1000');
  eq(cashSale?.rateId, null, 'USD sale rateId null');
  eq(cashSale?.rateUnitsPerUsd, null, 'USD sale rate snapshot null');
  eq(cashSale?.duplicateAcknowledged, false, 'cash sale not duplicate-acknowledged');
  eq(cashSale?.lines?.length, 1, 'cash sale has one line');
  eq(cashSale?.lines?.[0]?.grossLineTotalUsdCents, 6000, 'line gross = 6000c');
  eq(cashSale?.lines?.[0]?.allocatedDiscountUsdCents, 0, 'line USD discount alloc = 0');
  eq(cashSale?.lines?.[0]?.netLineTotalUsdCents, 6000, 'line net = 6000c');
  eq(cashSale?.lines?.[0]?.profitUsdCents, 5000, 'line profit = 5000c');
  eq(cashSale?.lines?.[0]?.allocatedDiscountPaymentMinor, 0, 'line payment discount alloc = 0');
  eq(cashSale?.lines?.[0]?.netLineTotalMinor, 6000, 'line net minor = 6000');
  check(Array.isArray(cashSale?.warnings) && cashSale.warnings.length === 0, 'no warnings on a normal sale');
  eq((await stockOf(productId)) - baseline, -1, 'cash sale decremented stock once');

  // ---- Insufficient tender ----------------------------------------------
  const tenderKey = `sale-${SUFFIX}-tender`;
  const tenderRes = await req('POST', '/api/sales', {
    clientRequestId: tenderKey,
    lines: [{ productId, qty: 1 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 5999,
  });
  eq(tenderRes.status, 422, 'tendered below due → 422');
  eq(errorCode(tenderRes), 'INSUFFICIENT_TENDER', 'error code INSUFFICIENT_TENDER');
  eq(await stockOf(productId), baseline - 1, 'insufficient tender left stock unchanged');
  eq(await saleRowCount(tenderKey), 0, 'insufficient tender created no sale row');

  // ---- ShamCash TL happy path (Task 2 vector end-to-end) ----------------
  const shamReceipt = `SHAM-${SUFFIX}-1`;
  const shamKey = `sale-${SUFFIX}-sham`;
  const shamRes = await req('POST', '/api/sales', {
    clientRequestId: shamKey,
    lines: [{ productId, qty: 1 }],
    discountPaymentMinor: 19250,
    paymentMethod: 'shamcash',
    paymentCurrency: 'TL',
    shamcashReceiptNo: `  ${shamReceipt} `,
  });
  eq(shamRes.status, 201, 'ShamCash TL sale → 201');
  const shamSale = shamRes.body;
  eq(shamSale?.convertedSubtotalMinor, 231000, 'TL converted subtotal = 231000');
  eq(shamSale?.totalDueMinor, 211750, 'TL total due = 211750');
  eq(shamSale?.netUsdCents, 5500, 'TL net USD = 5500c');
  eq(shamSale?.discountUsdCents, 500, 'TL discount USD = 500c');
  eq(shamSale?.tenderedMinor, null, 'ShamCash tendered is null');
  eq(shamSale?.changeMinor, null, 'ShamCash change is null');
  eq(shamSale?.shamcashReceiptNo, shamReceipt, 'ShamCash receipt stored trimmed');
  eq(shamSale?.rateUnitsPerUsd, '38.50', 'TL rate snapshot pinned');
  check(Number.isSafeInteger(shamSale?.rateId) && shamSale.rateId > 0, 'TL rateId pinned');
  eq(shamSale?.duplicateAcknowledged, false, 'first ShamCash use not acknowledged');
  eq(shamSale?.lines?.[0]?.allocatedDiscountPaymentMinor, 19250, 'line payment discount alloc = 19250');
  eq(shamSale?.lines?.[0]?.netLineTotalMinor, 211750, 'line net minor = 211750');
  eq((await stockOf(productId)) - baseline, -2, 'ShamCash sale decremented stock');

  // ---- ShamCash receipt number required ---------------------------------
  const noReceiptKey = `sale-${SUFFIX}-noreceipt`;
  const noReceiptRes = await req('POST', '/api/sales', {
    clientRequestId: noReceiptKey,
    lines: [{ productId, qty: 1 }],
    paymentMethod: 'shamcash',
    paymentCurrency: 'USD',
  });
  eq(noReceiptRes.status, 400, 'ShamCash without receipt # → 400');
  eq(errorCode(noReceiptRes), 'SHAMCASH_NO_REQUIRED', 'error code SHAMCASH_NO_REQUIRED');
  eq((await stockOf(productId)) - baseline, -2, 'missing receipt left stock unchanged');
  eq(await saleRowCount(noReceiptKey), 0, 'missing receipt created no sale row');

  // ---- Duplicate ShamCash: 409 without ack, then acknowledged retry -----
  const dupKey = `sale-${SUFFIX}-dup`;
  const dupBody = {
    clientRequestId: dupKey,
    lines: [{ productId, qty: 1 }],
    paymentMethod: 'shamcash',
    paymentCurrency: 'TL',
    shamcashReceiptNo: shamReceipt,
  };
  const dupRes = await req('POST', '/api/sales', dupBody);
  eq(dupRes.status, 409, 'duplicate ShamCash without ack → 409');
  eq(errorCode(dupRes), 'DUPLICATE_SHAMCASH', 'error code DUPLICATE_SHAMCASH');
  const earlier = dupRes.body?.error?.details?.earlier;
  eq(earlier?.saleId, shamSale?.id, 'details.earlier.saleId is the first sale');
  eq(earlier?.receiptNo, shamSale?.receiptNo, 'details.earlier.receiptNo echoes');
  eq(earlier?.businessDate, shamSale?.businessDate, 'details.earlier.businessDate echoes');
  eq(earlier?.paymentCurrency, 'TL', 'details.earlier.paymentCurrency = TL');
  eq(earlier?.totalDueMinor, 211750, 'details.earlier.totalDueMinor = 211750');
  eq((await stockOf(productId)) - baseline, -2, 'duplicate warning wrote no stock change');
  eq(await saleRowCount(dupKey), 0, 'duplicate warning created no sale row');

  const ackBody = { ...dupBody, acknowledgeDuplicateShamcash: true };
  const ackRes = await req('POST', '/api/sales', ackBody);
  eq(ackRes.status, 201, 'acknowledged duplicate retry (same key) → 201');
  eq(ackRes.body?.totalDueMinor, 231000, 'acknowledged sale due = 231000 (no discount)');
  eq(ackRes.body?.duplicateAcknowledged, true, 'acknowledged sale flags duplicateAcknowledged');
  eq(ackRes.body?.shamcashReceiptNo, shamReceipt, 'acknowledged sale reuses the receipt #');
  eq((await stockOf(productId)) - baseline, -3, 'acknowledged sale decremented stock once');

  // ---- Idempotent replay: same key returns the original, stock once -----
  const replayRes = await req('POST', '/api/sales', ackBody);
  eq(replayRes.status, 200, 'replayed clientRequestId → 200');
  eq(replayRes.body?.id, ackRes.body?.id, 'replay returns the original sale id');
  eq(replayRes.body?.receiptNo, ackRes.body?.receiptNo, 'replay returns the original receipt');
  const cashReplay = await req('POST', '/api/sales', cashBody);
  eq(cashReplay.status, 200, 'replayed cash clientRequestId → 200');
  eq(cashReplay.body?.id, cashSale?.id, 'cash replay returns the original sale');
  eq((await stockOf(productId)) - baseline, -3, 'replays did not double-decrement stock');

  // ---- Oversell ----------------------------------------------------------
  const overKey = `sale-${SUFFIX}-over`;
  const overRes = await req('POST', '/api/sales', {
    clientRequestId: overKey,
    lines: [{ productId, qty: 999 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
  });
  eq(overRes.status, 422, 'qty > on_hand → 422');
  eq(errorCode(overRes), 'INSUFFICIENT_STOCK', 'error code INSUFFICIENT_STOCK');
  eq(overRes.body?.error?.details?.productId, productId, 'details carry the product id');
  eq((await stockOf(productId)) - baseline, -3, 'oversell left stock unchanged');
  eq(await saleRowCount(overKey), 0, 'oversell created no partial sale row');

  // ---- Discount exceeds the converted subtotal --------------------------
  const discKey = `sale-${SUFFIX}-disc`;
  const discRes = await req('POST', '/api/sales', {
    clientRequestId: discKey,
    lines: [{ productId, qty: 1 }],
    discountPaymentMinor: 6001,
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
  });
  eq(discRes.status, 422, 'discount = converted + 1 → 422');
  eq(errorCode(discRes), 'DISCOUNT_EXCEEDS_SUBTOTAL', 'error code DISCOUNT_EXCEEDS_SUBTOTAL');
  eq((await stockOf(productId)) - baseline, -3, 'bad discount left stock unchanged');
  eq(await saleRowCount(discKey), 0, 'bad discount created no sale row');

  // ---- Zero-total: ShamCash rejected, cash allowed ----------------------
  const zeroShamKey = `sale-${SUFFIX}-zerotype`;
  const zeroShamRes = await req('POST', '/api/sales', {
    clientRequestId: zeroShamKey,
    lines: [{ productId, qty: 1 }],
    discountPaymentMinor: 6000,
    paymentMethod: 'shamcash',
    paymentCurrency: 'USD',
    shamcashReceiptNo: `SHAM-${SUFFIX}-zero`,
  });
  eq(zeroShamRes.status, 422, 'zero-total ShamCash → 422');
  eq(errorCode(zeroShamRes), 'ZERO_TOTAL_SHAMCASH', 'error code ZERO_TOTAL_SHAMCASH');
  eq(await saleRowCount(zeroShamKey), 0, 'zero-total ShamCash created no sale row');

  const zeroCashKey = `sale-${SUFFIX}-zerocash`;
  const zeroCashRes = await req('POST', '/api/sales', {
    clientRequestId: zeroCashKey,
    lines: [{ productId, qty: 1 }],
    discountPaymentMinor: 6000,
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
  });
  eq(zeroCashRes.status, 201, 'zero-total cash (zero tender) → 201');
  eq(zeroCashRes.body?.totalDueMinor, 0, 'zero-total cash due = 0');
  eq(zeroCashRes.body?.tenderedMinor, 0, 'zero-total cash tendered defaults to due (0)');
  eq(zeroCashRes.body?.changeMinor, 0, 'zero-total cash change = 0');
  eq(zeroCashRes.body?.netUsdCents, 0, 'zero-total cash net USD = 0');
  eq((await stockOf(productId)) - baseline, -4, 'zero-total cash decremented stock');

  // ---- Unknown product ----------------------------------------------------
  const ghostId = 900000000 + Math.floor(Math.random() * 99999999);
  const ghostKey = `sale-${SUFFIX}-ghost`;
  const ghostRes = await req('POST', '/api/sales', {
    clientRequestId: ghostKey,
    lines: [{ productId: ghostId, qty: 1 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
  });
  eq(ghostRes.status, 422, 'unknown product → 422');
  eq(errorCode(ghostRes), 'PRODUCT_NOT_FOUND', 'error code PRODUCT_NOT_FOUND');
  eq(ghostRes.body?.error?.details?.productId, ghostId, 'details carry the missing product id');
  eq((await stockOf(productId)) - baseline, -4, 'unknown product left stock unchanged');

  // ---- Missing rate: remove today's SYP rates, then restore -------------
  // Deleting a rate row that a posted sale references (rate_id FK) fails,
  // so referenced rows are future-dated instead and restored exactly in
  // the finally block; unreferenced rows are deleted outright.
  const sypKey = `sale-${SUFFIX}-sypmissing`;
  const stockBeforeSyp = await stockOf(productId);
  const sypRateRows = d1Exec(
    `SELECT id, effective_date FROM exchange_rates
      WHERE currency = 'SYP' AND effective_date <= '${today}' ORDER BY id ASC`,
  );
  const movedRates = [];
  for (const rateRow of sypRateRows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rateRow.effective_date)) continue;
    try {
      d1Exec(`DELETE FROM exchange_rates WHERE id = ${Number(rateRow.id)}`, 1);
    } catch {
      d1Exec(
        `UPDATE exchange_rates SET effective_date = '9999-12-31' WHERE id = ${Number(rateRow.id)}`,
        1,
      );
      movedRates.push(rateRow);
    }
  }
  let sypMissingRes;
  try {
    sypMissingRes = await req('POST', '/api/sales', {
      clientRequestId: sypKey,
      lines: [{ productId, qty: 1 }],
      paymentMethod: 'cash',
      paymentCurrency: 'SYP',
    });
  } finally {
    for (const rateRow of movedRates) {
      d1Exec(
        `UPDATE exchange_rates SET effective_date = '${rateRow.effective_date}' WHERE id = ${Number(rateRow.id)}`,
        1,
      );
    }
    const restore = await req('POST', '/api/rates', {
      currency: 'SYP',
      effectiveDate: today,
      unitsPerUsd: '14500',
    });
    eq(restore.status, 201, 'SYP rate restored after the missing-rate case');
  }
  eq(sypMissingRes.status, 422, 'SYP sale with no rate → 422');
  eq(errorCode(sypMissingRes), 'RATE_NOT_SET', 'error code RATE_NOT_SET');
  eq(sypMissingRes.body?.error?.details?.currency, 'SYP', 'RATE_NOT_SET details currency');
  eq(sypMissingRes.body?.error?.details?.businessDate, today, 'RATE_NOT_SET details businessDate');
  eq(
    sypMissingRes.body?.error?.details?.staleEffectiveDate,
    null,
    'RATE_NOT_SET details staleEffectiveDate null when no earlier SYP rate remains',
  );
  eq(await stockOf(productId), stockBeforeSyp, 'missing rate left stock untouched');
  eq(await saleRowCount(sypKey), 0, 'missing rate created no sale row');

  const sypOkKey = `sale-${SUFFIX}-sypok`;
  const sypOkRes = await req('POST', '/api/sales', {
    clientRequestId: sypOkKey,
    lines: [{ productId, qty: 1 }],
    paymentMethod: 'cash',
    paymentCurrency: 'SYP',
  });
  eq(sypOkRes.status, 201, 'SYP sale after rate restore → 201');
  eq(sypOkRes.body?.convertedSubtotalMinor, 870000, 'SYP converted = 870000 (145,000 × 60/10)');
  eq(sypOkRes.body?.totalDueMinor, 870000, 'SYP due = 870000');
  eq(sypOkRes.body?.rateUnitsPerUsd, '14500', 'SYP rate snapshot pinned');
  eq((await stockOf(productId)) - baseline, -5, 'SYP sale decremented stock');

  // ---- Stale rate: yesterday-only TL rate must not be reused (C1) --------
  // Remove today's TL rows (same harness pattern as SYP above: delete
  // unreferenced, future-date FK-referenced, restore exactly in finally),
  // post yesterday's TL rate, and prove a TL sale is rejected with
  // staleEffectiveDate=yesterday instead of silently pricing at the
  // stale rate. Today's rate is then re-posted and the same payload
  // (new idempotency key) succeeds — that sale is the -6th stock delta.
  const [todayYear, todayMonth, todayDay] = today.split('-').map(Number);
  const yesterday = new Date(Date.UTC(todayYear, todayMonth - 1, todayDay - 1))
    .toISOString()
    .slice(0, 10);
  const staleKey = `sale-${SUFFIX}-tlstale`;
  const stockBeforeStale = await stockOf(productId);
  const tlTodayRows = d1Exec(
    `SELECT id, effective_date FROM exchange_rates
      WHERE currency = 'TL' AND effective_date = '${today}' ORDER BY id ASC`,
  );
  const movedTlRates = [];
  for (const rateRow of tlTodayRows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rateRow.effective_date)) continue;
    try {
      d1Exec(`DELETE FROM exchange_rates WHERE id = ${Number(rateRow.id)}`, 1);
    } catch {
      d1Exec(
        `UPDATE exchange_rates SET effective_date = '9999-12-31' WHERE id = ${Number(rateRow.id)}`,
        1,
      );
      movedTlRates.push(rateRow);
    }
  }
  const staleBody = {
    lines: [{ productId, qty: 1 }],
    paymentMethod: 'cash',
    paymentCurrency: 'TL',
  };
  let staleRes;
  try {
    const yesterdayRate = await req('POST', '/api/rates', {
      currency: 'TL',
      effectiveDate: yesterday,
      unitsPerUsd: '38.50',
    });
    eq(yesterdayRate.status, 201, `POST yesterday's TL rate (${yesterday}) → 201`);
    staleRes = await req('POST', '/api/sales', { ...staleBody, clientRequestId: staleKey });
  } finally {
    for (const rateRow of movedTlRates) {
      d1Exec(
        `UPDATE exchange_rates SET effective_date = '${rateRow.effective_date}' WHERE id = ${Number(rateRow.id)}`,
        1,
      );
    }
    const restoreTl = await req('POST', '/api/rates', {
      currency: 'TL',
      effectiveDate: today,
      unitsPerUsd: '38.50',
    });
    eq(restoreTl.status, 201, "today's TL rate restored after the stale-rate case");
  }
  eq(staleRes.status, 422, 'TL sale with only a stale (yesterday) rate → 422');
  eq(errorCode(staleRes), 'RATE_NOT_SET', 'stale-rate error code RATE_NOT_SET');
  eq(staleRes.body?.error?.details?.currency, 'TL', 'stale RATE_NOT_SET details currency');
  eq(staleRes.body?.error?.details?.businessDate, today, 'stale RATE_NOT_SET details businessDate');
  eq(
    staleRes.body?.error?.details?.staleEffectiveDate,
    yesterday,
    'stale RATE_NOT_SET details staleEffectiveDate = yesterday',
  );
  eq(await stockOf(productId), stockBeforeStale, 'stale rate left stock untouched');
  eq(await saleRowCount(staleKey), 0, 'stale rate created no sale row');

  const staleOkKey = `sale-${SUFFIX}-tlstaleok`;
  const staleOkRes = await req('POST', '/api/sales', { ...staleBody, clientRequestId: staleOkKey });
  eq(staleOkRes.status, 201, "same TL payload after today's rate → 201 (new key)");
  eq(staleOkRes.body?.convertedSubtotalMinor, 231000, 'restored TL converted = 231000');
  eq(staleOkRes.body?.totalDueMinor, 231000, 'restored TL due = 231000');
  eq(staleOkRes.body?.rateUnitsPerUsd, '38.50', 'restored TL rate snapshot pinned');
  eq((await stockOf(productId)) - baseline, -6, 'restored-rate TL sale decremented stock');

  // ---- Below-cost sale warns but completes --------------------------------
  const lowBaseline = await stockOf(lowProductId);
  const lowKey = `sale-${SUFFIX}-belowcost`;
  const lowSaleRes = await req('POST', '/api/sales', {
    clientRequestId: lowKey,
    lines: [{ productId: lowProductId, qty: 1 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 500,
  });
  eq(lowSaleRes.status, 201, 'below-cost sale → 201 (warning, never blocks)');
  check(
    Array.isArray(lowSaleRes.body?.warnings) && lowSaleRes.body.warnings.includes('BELOW_COST'),
    `below-cost sale warnings include BELOW_COST (got ${JSON.stringify(lowSaleRes.body?.warnings)})`,
  );
  eq(lowSaleRes.body?.lines?.[0]?.profitUsdCents, -500, 'below-cost line profit = -500c');
  eq((await stockOf(lowProductId)) - lowBaseline, -1, 'below-cost sale decremented stock');
  const lowProfitRows = d1Exec(
    `SELECT profit_usd_cents FROM sale_items WHERE sale_id = ${Number(lowSaleRes.body?.id)}`,
  );
  eq(lowProfitRows[0]?.profit_usd_cents, -500, 'D1 sale_items profit_usd_cents = -500');

  // ---- Receipt snapshot + movement integrity (D1) -------------------------
  const snapRows = d1Exec(
    `SELECT receipt_no, receipt_snapshot FROM sales WHERE id = ${Number(cashSale?.id)}`,
  );
  eq(snapRows[0]?.receipt_no, cashSale?.receiptNo, 'D1 receipt_no matches the DTO');
  let snapshot = null;
  try {
    snapshot = JSON.parse(snapRows[0]?.receipt_snapshot ?? '');
  } catch {
    snapshot = null;
  }
  check(snapshot !== null, 'receipt_snapshot parses as JSON');
  eq(snapshot?.receiptNo, cashSale?.receiptNo, 'snapshot receiptNo is canonical (no pending marker)');
  check(
    typeof snapshot?.shop === 'object' && snapshot.shop !== null,
    'snapshot carries a shop object (frozen settings header)',
  );
  check(
    typeof snapshot?.shop?.shop_name_en === 'string' && snapshot.shop.shop_name_en.length > 0,
    'snapshot shop_name_en is a non-empty string',
  );
  check(
    typeof snapshot?.shop?.shop_name_ar === 'string' && snapshot.shop.shop_name_ar.length > 0,
    'snapshot shop_name_ar is a non-empty string',
  );
  check('shop_phone' in (snapshot?.shop ?? {}), 'snapshot shop has shop_phone');
  check('shop_address_en' in (snapshot?.shop ?? {}), 'snapshot shop has shop_address_en');
  check('shop_address_ar' in (snapshot?.shop ?? {}), 'snapshot shop has shop_address_ar');
  check(
    typeof snapshot?.businessTime === 'string' && /^\d{2}:\d{2}$/.test(snapshot.businessTime),
    `snapshot businessTime is HH:MM local time (got ${snapshot?.businessTime})`,
  );
  check(
    typeof snapshot?.timeZone === 'string' && snapshot.timeZone.length > 0,
    `snapshot timeZone is a non-empty string (got ${snapshot?.timeZone})`,
  );
  eq(
    cashSale?.shop?.shop_name_en,
    snapshot?.shop?.shop_name_en,
    'SaleDto runtime shop mirrors the snapshot shop',
  );
  eq(snapshot?.items?.[0]?.lineTotalMinor, 6000, 'snapshot line total = 6000');
  eq(snapshot?.totalDueMinor, 6000, 'snapshot total due = 6000');
  check(
    typeof snapRows[0]?.receipt_snapshot === 'string' &&
      !snapRows[0].receipt_snapshot.includes('PENDING'),
    'snapshot contains no pending marker',
  );
  const movements = d1Exec(
    `SELECT qty_delta, type, reference_type, reference_id
       FROM inventory_movements
      WHERE reference_type = 'sale' AND reference_id = ${Number(cashSale?.id)}`,
  );
  eq(movements.length, 1, 'one sale movement for the cash sale');
  eq(movements[0]?.qty_delta, -1, 'movement qty_delta = -1');
  eq(movements[0]?.type, 'sale', "movement type = 'sale'");

  // ---- GET endpoints --------------------------------------------------------
  const byId = await req('GET', `/api/sales/${cashSale?.id}`);
  eq(byId.status, 200, 'GET /api/sales/:id → 200');
  eq(byId.body?.id, cashSale?.id, 'GET by id returns the same sale');
  eq(byId.body?.lines?.[0]?.sku, sku, 'GET by id line carries the SKU snapshot');
  eq(byId.body?.lines?.[0]?.netLineTotalMinor, 6000, 'GET by id line net minor = 6000');
  eq(byId.body?.shop?.shop_name_en, snapshot?.shop?.shop_name_en, 'GET by id carries the frozen shop header');

  const missingSale = await req('GET', '/api/sales/999999999');
  eq(missingSale.status, 404, 'GET /api/sales/<missing> → 404');
  eq(errorCode(missingSale), 'SALE_NOT_FOUND', 'error code SALE_NOT_FOUND');

  const list = await req('GET', `/api/sales?from=${today}&to=${today}&shiftId=${shiftId}`);
  eq(list.status, 200, 'GET /api/sales?from&to&shiftId → 200');
  check(Array.isArray(list.body), 'sales list is an array');
  const listedIds = (list.body ?? []).map((row) => row.id);
  check(listedIds.includes(cashSale?.id), 'shift-filtered list includes the cash sale');
  check(listedIds.includes(shamSale?.id), 'shift-filtered list includes the ShamCash sale');
  check(
    listedIds.every((id, index) => index === 0 || listedIds[index - 1] > id),
    'sales list is newest first (ids strictly descending)',
  );

  // ---- Bulk history: >100 sales today (D1 bind-limit chunking, review I5) -
  // SQL fixtures only (CHECK-satisfying template mirroring refunds.mjs):
  // they stock-check nothing and are never stock-adjusted — the point is
  // exercising the chunked GET /api/sales loadItems path.
  const bulkBaseline = await req('GET', `/api/sales?from=${today}&to=${today}`);
  eq(bulkBaseline.status, 200, 'GET /api/sales?from&to (bulk baseline) → 200');
  check(Array.isArray(bulkBaseline.body), 'bulk baseline sales list is an array');
  const baselineSalesCount = bulkBaseline.body?.length ?? 0;

  const bulkSaleLines = [];
  for (let i = 0; i < 101; i += 1) {
    const receiptNo = `BULK-${SUFFIX}-${i}`;
    const key = `bulk-sale-${SUFFIX}-${i}`;
    const snapshot = JSON.stringify({
      receiptNo,
      shopNameEn: 'Barhomnz',
      shopNameAr: 'Bulk',
      items: [{ nameEn: 'Bulk fixture', nameAr: null, sku, qty: 1, lineTotalMinor: 6000 }],
      subtotalUsdCents: 6000,
      convertedSubtotalMinor: 6000,
      discountPaymentMinor: 0,
      totalDueMinor: 6000,
      tenderedMinor: 6000,
      changeMinor: 0,
    }).replace(/'/g, "''");
    bulkSaleLines.push(
      `INSERT INTO sales
         (receipt_no, shift_id, business_date, status,
          subtotal_usd_cents, discount_usd_cents, net_usd_cents,
          payment_method, payment_currency, rate_id, rate_units_per_usd,
          converted_subtotal_minor, discount_payment_minor, discount_currency,
          total_due_minor, tendered_minor, change_minor, shamcash_receipt_no,
          duplicate_acknowledged, receipt_snapshot, client_request_id, actor)
       VALUES
         ('${receiptNo}', ${Number(shiftId)}, '${today}', 'completed',
          6000, 0, 6000,
          'cash', 'USD', NULL, NULL,
          6000, 0, 'USD',
          6000, 6000, 0, NULL,
          0, '${snapshot}', '${key}', 'bulk-test');`,
      `INSERT INTO sale_items
         (sale_id, product_id, sku, name_en, name_ar, qty,
          unit_price_usd_cents, unit_cost_usd_cents, gross_line_total_usd_cents,
          allocated_discount_usd_cents, net_line_total_usd_cents, profit_usd_cents)
       VALUES
         ((SELECT id FROM sales WHERE client_request_id = '${key}'),
          ${Number(productId)}, '${sku}', 'Bulk fixture', NULL, 1,
          6000, 1000, 6000, 0, 6000, 5000);`,
    );
  }
  const bulkSalesFile = join(tmpdir(), `barhomnz-bulk-sales-${SUFFIX}.sql`);
  writeFileSync(bulkSalesFile, `BEGIN TRANSACTION;\n${bulkSaleLines.join('\n')}\nCOMMIT;\n`, 'utf8');
  try {
    d1ExecFile(bulkSalesFile);
  } finally {
    try {
      unlinkSync(bulkSalesFile);
    } catch {
      // temp file cleanup is best-effort
    }
  }

  const afterBulkSales = await req('GET', `/api/sales?from=${today}&to=${today}`);
  eq(afterBulkSales.status, 200, 'GET /api/sales?from&to after bulk insert → 200 (chunked loadItems)');
  check(
    Array.isArray(afterBulkSales.body) && afterBulkSales.body.length >= baselineSalesCount + 101,
    `today's sales count grew by ≥101 (baseline ${baselineSalesCount}, now ${afterBulkSales.body?.length})`,
  );
  const bulkSaleRow = (afterBulkSales.body ?? []).find(
    (row) => row.receiptNo === `BULK-${SUFFIX}-100`,
  );
  check(Boolean(bulkSaleRow), 'bulk sale #100 is present in the list');
  eq(bulkSaleRow?.lines?.length, 1, 'bulk sale carries its line');
  eq(bulkSaleRow?.lines?.[0]?.netLineTotalMinor, 6000, 'bulk sale line net minor = 6000');

  // ---- Close our shift; sales then require an open shift ------------------
  const closed = await req('POST', `/api/shifts/${shiftId}/close`, {
    countedCash: ZERO_COUNTS,
    countedShamCash: ZERO_COUNTS,
    notes: 'closed by tests/api/sales.mjs',
  });
  eq(closed.status, 200, 'close our shift → 200 (best-effort cleanup)');

  const noShiftKey = `sale-${SUFFIX}-noshift`;
  const noShiftRes = await req('POST', '/api/sales', {
    clientRequestId: noShiftKey,
    lines: [{ productId, qty: 1 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
  });
  eq(noShiftRes.status, 422, 'sale with no open shift → 422');
  eq(errorCode(noShiftRes), 'NO_OPEN_SHIFT', 'error code NO_OPEN_SHIFT');
  eq((await stockOf(productId)) - baseline, -6, 'no-open-shift rejection left stock unchanged');

  console.log(`\n${checks - failures}/${checks} checks passed.`);
  if (failures > 0) {
    console.error(`sales.mjs: ${failures} FAILURE(S)`);
    process.exit(1);
  }
  console.log('sales.mjs: ALL GREEN');
}

main().catch((err) => {
  console.error('sales.mjs crashed:', err);
  process.exit(1);
});

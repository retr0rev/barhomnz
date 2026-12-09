/**
 * Task 16 concurrency integration test (Review Focus #1 and #4 at the API
 * level).
 *
 * Plain Node fetch script against a local `wrangler pages dev` server:
 *
 *   npm run build
 *   npm run db:migrate:local
 *   npx wrangler pages dev dist --port 8795
 *   node tests/api/concurrency.mjs
 *
 * BASE override: TEST_BASE_URL (default http://127.0.0.1:8795).
 *
 * RE-RUNNABLE, like tests/api/sales.mjs: the SKU / clientRequestIds carry a
 * random suffix, every stock assertion reads a baseline first, and the
 * script closes any stale open shift before opening its own. It leaves
 * nothing to restore except the shift, which is closed best-effort at the
 * end (fixtures are additive).
 *
 * Cases:
 *
 * - Race 1 (oversell, Review Focus #4): 10 concurrent cash-USD sales of
 *   qty 1 against a product with on_hand 5, ten DISTINCT clientRequestIds.
 *   Exactly 5 must succeed with 201 and exactly 5 must fail with
 *   422 INSUFFICIENT_STOCK; on_hand must end at 0 and the ledger must hold
 *   exactly 5 sale rows / 5 negative sale movements for the product. No
 *   sale row may survive for a rejected request (atomic batch backstop).
 *
 * - Race 2 (idempotency, Review Focus #1): restock +10, then 5 concurrent
 *   checkouts carrying the SAME clientRequestId. Every response must be a
 *   200/201 for the same sale id, stock must drop by exactly 1, and exactly
 *   one `sales` row may exist for the key.
 *
 * - Race 3 (close-vs-close, review I4): two concurrent closes of one shift
 *   with different counted values. Exactly one wins with 200 (gate-first);
 *   the loser gets 409 SHIFT_NOT_OPEN, the stored counted value equals the
 *   winner's, and a third close is 409.
 *
 * Ledger/sales counts are read through the local D1 with
 * `wrangler d1 execute --local --json` (child_process), matching
 * tests/api/catalog.mjs. Exit code is non-zero on any failure.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:8795';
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

/**
 * `attempts` defaults to 3 for setup/read calls (the wrangler CLI runs
 * between them and can reap idle sockets — see sales.mjs). The raced
 * checkouts pass `attempts = 1` so a retry can never change the counted
 * status codes.
 */
async function req(method, path, body, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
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

/** Query the local D1 through the wrangler CLI (test-harness only). */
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

/** Current on_hand straight from the API (GET /api/products?q=<sku>). */
async function onHandOf(sku) {
  const res = await req('GET', `/api/products?q=${encodeURIComponent(sku)}`);
  eq(res.status, 200, `GET /api/products?q=${sku} → 200`);
  const row = Array.isArray(res.body)
    ? res.body.find((product) => product?.sku === sku)
    : null;
  if (!row) throw new Error(`product ${sku} missing from GET /api/products`);
  return row.onHand;
}

async function closeStaleShift() {
  const current = await req('GET', '/api/shifts/current');
  eq(current.status, 200, 'GET /api/shifts/current → 200');
  if (current.body?.open) {
    const closed = await req('POST', `/api/shifts/${current.body.open.id}/close`, {
      countedCash: ZERO_COUNTS,
      countedShamCash: ZERO_COUNTS,
      notes: 'closed by tests/api/concurrency.mjs pre-run cleanup',
    });
    eq(closed.status, 200, 'stale open shift closed for a clean slate');
  } else {
    check(true, 'no stale open shift to close');
  }
}

async function main() {
  console.log(`Barhomnz Task 16 concurrency tests against ${BASE}`);

  // ---- Clean slate: own shift + today's TL rate -------------------------
  await closeStaleShift();

  const dateRes = await req('GET', '/api/rates');
  eq(dateRes.status, 200, 'GET /api/rates → 200');
  check(
    typeof dateRes.body?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateRes.body.date),
    `business date resolved (${dateRes.body?.date})`,
  );
  today = dateRes.body.date;

  const tlRate = await req('POST', '/api/rates', {
    currency: 'TL',
    effectiveDate: today,
    unitsPerUsd: '38.50',
  });
  eq(tlRate.status, 201, "POST today's TL rate → 201");

  const opened = await req('POST', '/api/shifts/open', {
    floats: { USD: 0, TL: 0, SYP: 0 },
  });
  eq(opened.status, 201, 'POST /api/shifts/open (zero floats) → 201');
  const shiftId = opened.body?.id;
  check(Number.isSafeInteger(shiftId) && shiftId > 0, `own shift opened (id ${shiftId})`);

  // ---- Fixture: on_hand 5, price 1000c, cost 400c -----------------------
  const sku = `CONC-${SUFFIX}`;
  const productRes = await req('POST', '/api/products', {
    sku,
    nameEn: `Concurrency fixture ${SUFFIX}`,
    nameAr: `أداة تزامن ${SUFFIX}`,
    costUsdCents: 400,
    priceUsdCents: 1000,
    onHand: 5,
    unit: 'piece',
  });
  eq(productRes.status, 201, 'POST /api/products (on_hand 5) → 201');
  const productId = productRes.body?.id;
  check(Number.isSafeInteger(productId) && productId > 0, `fixture product id ${productId}`);
  eq(productRes.body?.onHand, 5, 'fixture baseline on_hand = 5');

  // =====================================================================
  // Race 1 — 10 concurrent qty-1 sales, distinct keys, stock 5
  // =====================================================================
  const raceOneKeys = Array.from({ length: 10 }, (_, index) => `conc-r1-${SUFFIX}-${index}`);
  const raceOneBody = (clientRequestId) => ({
    clientRequestId,
    lines: [{ productId, qty: 1 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 1000,
  });

  const raceOneResponses = await Promise.all(
    raceOneKeys.map((key) => req('POST', '/api/sales', raceOneBody(key), 1)),
  );

  const succeeded = raceOneResponses.filter((res) => res.status === 201);
  const rejected = raceOneResponses.filter((res) => res.status === 422);
  const unexpected = raceOneResponses.filter(
    (res) => res.status !== 201 && res.status !== 422,
  );

  eq(succeeded.length, 5, 'race 1: exactly 5 concurrent sales succeed with 201');
  eq(rejected.length, 5, 'race 1: exactly 5 concurrent sales are rejected with 422');
  eq(
    unexpected.length,
    0,
    `race 1: no unexpected statuses (got ${unexpected
      .map((res) => `${res.status}:${JSON.stringify(errorCode(res))}`)
      .join(', ')})`,
  );
  for (const res of rejected) {
    eq(errorCode(res), 'INSUFFICIENT_STOCK', 'race 1: every rejection is INSUFFICIENT_STOCK');
  }

  const successIds = succeeded.map((res) => res.body?.id);
  check(
    successIds.every((id) => Number.isSafeInteger(id) && id > 0),
    'race 1: every success returns a positive sale id',
  );
  eq(new Set(successIds).size, 5, 'race 1: the 5 successes are 5 distinct sales');
  for (const res of succeeded) {
    eq(res.body?.totalDueMinor, 1000, 'race 1: successful sale total due = 1000');
    eq(res.body?.tenderedMinor, 1000, 'race 1: successful sale tendered = 1000');
    eq(res.body?.changeMinor, 0, 'race 1: successful sale change = 0');
    eq(res.body?.lines?.[0]?.qty, 1, 'race 1: successful sale line qty = 1');
  }

  eq(await onHandOf(sku), 0, "race 1: final product on_hand = 0 (no oversell, no leak)");

  // GET /api/sales?shiftId= → exactly 5 sales carry this product.
  const shiftSales = await req(
    'GET',
    `/api/sales?from=${today}&to=${today}&shiftId=${shiftId}`,
  );
  eq(shiftSales.status, 200, 'race 1: GET /api/sales?shiftId → 200');
  const productSaleRows = (shiftSales.body ?? []).filter((sale) =>
    (sale.lines ?? []).some((line) => line.productId === productId),
  );
  eq(productSaleRows.length, 5, 'race 1: shift sales list shows exactly 5 product sales');
  for (const res of succeeded) {
    check(
      productSaleRows.some((sale) => sale.id === res.body?.id),
      `race 1: sale ${res.body?.id} is present in the shift sales list`,
    );
  }

  // D1: 5 sale_items rows, 5 negative sale movements, 5 sales for the keys.
  const itemCount = d1Query(
    `SELECT COUNT(*) AS c FROM sale_items WHERE product_id = ${Number(productId)}`,
  );
  eq(itemCount[0]?.c, 5, 'race 1: D1 sale_items count for the product = 5');

  const movementRows = d1Query(
    `SELECT qty_delta, type FROM inventory_movements
      WHERE product_id = ${Number(productId)} AND type = 'sale'`,
  );
  eq(movementRows.length, 5, 'race 1: D1 sale movements for the product = 5');
  check(
    movementRows.every((row) => row.type === 'sale' && row.qty_delta === -1),
    'race 1: every sale movement is type sale with qty_delta -1',
  );

  const keyList = raceOneKeys.map((key) => `'${key}'`).join(', ');
  const keyRows = d1Query(
    `SELECT COUNT(*) AS c FROM sales WHERE client_request_id IN (${keyList})`,
  );
  eq(keyRows[0]?.c, 5, 'race 1: D1 holds exactly 5 sales for the 10 raced keys');

  // Each rejected request must have left no partial sale row.
  for (const res of rejected) {
    const key = raceOneKeys[raceOneResponses.indexOf(res)];
    const rows = d1Query(
      `SELECT COUNT(*) AS c FROM sales WHERE client_request_id = '${key}'`,
    );
    eq(rows[0]?.c, 0, `race 1: rejected request ${key} created no sale row`);
  }

  // =====================================================================
  // Race 2 — 5 concurrent retries of ONE clientRequestId (idempotency)
  // =====================================================================
  const restock = await req('POST', `/api/products/${productId}/adjust`, {
    clientRequestId: `conc-restock-${SUFFIX}`,
    delta: 10,
    reason: 'count_correction',
    note: `concurrency restock ${SUFFIX}`,
  });
  eq(restock.status, 200, 'race 2: restock +10 → 200');
  eq(restock.body?.onHand, 10, 'race 2: on_hand after restock = 10');

  const sharedKey = `conc-r2-${SUFFIX}`;
  const raceTwoBody = {
    clientRequestId: sharedKey,
    lines: [{ productId, qty: 1 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 1000,
  };
  const raceTwoResponses = await Promise.all(
    Array.from({ length: 5 }, () => req('POST', '/api/sales', raceTwoBody, 1)),
  );

  const allowedStatuses = raceTwoResponses.every(
    (res) => res.status === 200 || res.status === 201,
  );
  check(
    allowedStatuses,
    `race 2: every response is 200 or 201 (got ${raceTwoResponses
      .map((res) => res.status)
      .join(', ')})`,
  );
  eq(
    raceTwoResponses.filter((res) => res.status === 201).length,
    1,
    'race 2: exactly one request creates the sale with 201',
  );
  eq(
    raceTwoResponses.filter((res) => res.status === 200).length,
    4,
    'race 2: the other four replay the same sale with 200',
  );

  const raceTwoIds = raceTwoResponses.map((res) => res.body?.id);
  check(
    raceTwoIds.every((id) => Number.isSafeInteger(id) && id > 0),
    'race 2: every response carries a positive sale id',
  );
  eq(new Set(raceTwoIds).size, 1, 'race 2: all five responses share one sale id');
  const sharedSaleId = raceTwoIds[0];

  eq(await onHandOf(sku), 9, 'race 2: on_hand decreased by exactly 1 (10 → 9)');

  const sharedKeyRows = d1Query(
    `SELECT COUNT(*) AS c FROM sales WHERE client_request_id = '${sharedKey}'`,
  );
  eq(sharedKeyRows[0]?.c, 1, 'race 2: exactly one sales row for the shared clientRequestId');

  const raceTwoItemCount = d1Query(
    `SELECT COUNT(*) AS c FROM sale_items WHERE sale_id = ${Number(sharedSaleId)}`,
  );
  eq(raceTwoItemCount[0]?.c, 1, 'race 2: exactly one sale_items row for the shared sale');

  const raceTwoMovementRows = d1Query(
    `SELECT qty_delta FROM inventory_movements
      WHERE product_id = ${Number(productId)} AND type = 'sale'
      ORDER BY id ASC`,
  );
  eq(raceTwoMovementRows.length, 6, 'race 2: 6 total sale movements (5 from race 1 + 1)');
  const raceTwoMovement = raceTwoMovementRows[raceTwoMovementRows.length - 1];
  eq(raceTwoMovement?.qty_delta, -1, 'race 2: the shared sale moved stock exactly once');

  const totalItems = d1Query(
    `SELECT COUNT(*) AS c FROM sale_items WHERE product_id = ${Number(productId)}`,
  );
  eq(totalItems[0]?.c, 6, 'race 2: D1 sale_items count for the product = 6');

  // =====================================================================
  // Race 3 — close-vs-close: two concurrent closes, different counted
  // =====================================================================
  const closedFirst = await req('POST', `/api/shifts/${shiftId}/close`, {
    countedCash: ZERO_COUNTS,
    countedShamCash: ZERO_COUNTS,
    notes: 'closed by tests/api/concurrency.mjs before the close race',
  });
  eq(closedFirst.status, 200, 'race 3 setup: first shift closed → 200');

  const raceShift = await req('POST', '/api/shifts/open', {
    floats: { USD: 0, TL: 0, SYP: 0 },
  });
  eq(raceShift.status, 201, 'race 3 setup: race shift opened → 201');
  const raceShiftId = raceShift.body?.id;
  check(Number.isSafeInteger(raceShiftId) && raceShiftId > 0, `race shift id ${raceShiftId}`);

  const closeBodies = [
    {
      countedCash: { USD: 11111, TL: 0, SYP: 0 },
      countedShamCash: ZERO_COUNTS,
      notes: 'race 3 close A',
    },
    {
      countedCash: { USD: 22222, TL: 0, SYP: 0 },
      countedShamCash: ZERO_COUNTS,
      notes: 'race 3 close B',
    },
  ];
  const closeResponses = await Promise.all(
    closeBodies.map((body) => req('POST', `/api/shifts/${raceShiftId}/close`, body, 1)),
  );

  eq(
    closeResponses.filter((res) => res.status === 200).length,
    1,
    'race 3: exactly one concurrent close succeeds with 200',
  );
  eq(
    closeResponses.filter((res) => res.status === 409).length,
    1,
    'race 3: exactly one concurrent close loses with 409',
  );
  const winnerIndex = closeResponses.findIndex((res) => res.status === 200);
  const loserIndex = closeResponses.findIndex((res) => res.status === 409);
  check(
    winnerIndex !== -1 && loserIndex !== -1 && winnerIndex !== loserIndex,
    'race 3: distinct winner and loser responses',
  );
  if (loserIndex !== -1) {
    eq(errorCode(closeResponses[loserIndex]), 'SHIFT_NOT_OPEN', 'race 3: loser fails SHIFT_NOT_OPEN');
  }
  const winnerCountedUsd = winnerIndex === -1 ? null : closeBodies[winnerIndex].countedCash.USD;
  const winnerTotals = Object.fromEntries(
    (closeResponses[winnerIndex]?.body?.currencyTotals ?? []).map((total) => [total.currency, total]),
  );
  eq(
    winnerTotals.USD?.countedCashMinor,
    winnerCountedUsd,
    "race 3: winner's 200 DTO carries its own counted USD",
  );
  const storedTotals = d1Query(
    `SELECT counted_cash_minor FROM shift_currency_totals
      WHERE shift_id = ${Number(raceShiftId)} AND currency = 'USD'`,
  );
  eq(
    storedTotals[0]?.counted_cash_minor,
    winnerCountedUsd,
    "race 3: stored counted USD equals the winner's counted value",
  );

  const thirdClose = await req('POST', `/api/shifts/${raceShiftId}/close`, {
    countedCash: { USD: 33333, TL: 0, SYP: 0 },
    countedShamCash: ZERO_COUNTS,
  });
  eq(thirdClose.status, 409, 'race 3: third close after completion → 409');
  eq(errorCode(thirdClose), 'SHIFT_NOT_OPEN', 'race 3: third close fails SHIFT_NOT_OPEN');

  // ---- Cleanup: close our shift (best-effort) ---------------------------
  try {
    const current = await req('GET', '/api/shifts/current');
    if (current.body?.open?.id === shiftId) {
      const closed = await req('POST', `/api/shifts/${shiftId}/close`, {
        countedCash: ZERO_COUNTS,
        countedShamCash: ZERO_COUNTS,
        notes: 'closed by tests/api/concurrency.mjs',
      });
      eq(closed.status, 200, 'cleanup: own shift closed → 200');
    } else {
      check(true, 'cleanup: own shift was already closed');
    }
  } catch (err) {
    console.warn(`cleanup: could not close the shift (${String(err)})`);
  }

  console.log(`\n${checks - failures}/${checks} checks passed.`);
  if (failures > 0) {
    console.error(`concurrency.mjs: ${failures} FAILURE(S)`);
    process.exit(1);
  }
  console.log('concurrency.mjs: ALL GREEN');
}

main().catch((err) => {
  console.error('concurrency.mjs crashed:', err);
  process.exit(1);
});

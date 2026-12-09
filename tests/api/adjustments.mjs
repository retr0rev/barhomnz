/**
 * Task 7 stock-adjustment API integration test.
 *
 * Plain Node fetch script against a local `wrangler pages dev` server:
 *
 *   npm run build
 *   npm run db:migrate:local
 *   npx wrangler pages dev dist --port 8789
 *   node tests/api/adjustments.mjs            (base URL: TEST_BASE_URL)
 *
 * RE-RUNNABLE: the product SKU carries a random suffix, so leftover
 * data from earlier runs never collides. The movement row is verified
 * through the local D1 via `wrangler d1 execute --local --json`
 * (no endpoint exposes the ledger yet). Exit code non-zero on failure.
 *
 * Flow: create product (opening stock 5) → adjust −2 (damage) → onHand 3
 * + `adjustment` movement row → adjust −99 → 422 INSUFFICIENT_STOCK with
 * onHand and movement count unchanged → adjust without a reason → 400 →
 * adjust unknown product → 404.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.TEST_BASE_URL ?? 'http://127.0.0.1:8789';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SUFFIX = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`.toLowerCase();

let checks = 0;
let failures = 0;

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

/** Accept either the bare product DTO or a `{ product }` wrapper. */
function productOf(body) {
  return body?.product ?? body;
}

async function main() {
  // ---- Create product with opening stock 5 ------------------------------
  const sku = `T7-${SUFFIX}`;
  const createRes = await req('POST', '/api/products', {
    sku,
    nameEn: `Adjust fixture ${SUFFIX}`,
    nameAr: `منتج تسوية ${SUFFIX}`,
    costUsdCents: 150,
    priceUsdCents: 250,
    onHand: 5,
    reorderPoint: 1,
    unit: 'piece',
  });
  eq(createRes.status, 201, 'POST /api/products → 201');
  const product = productOf(createRes.body);
  check(Number.isSafeInteger(product?.id) && product.id > 0, 'fixture product has a positive id');
  eq(product?.onHand, 5, 'fixture opening onHand = 5');

  const movementRows = () =>
    d1Query(
      `SELECT qty_delta, type, reason, note, reference_type, reference_id, actor
         FROM inventory_movements
        WHERE product_id = ${Number(product.id)} AND type = 'adjustment'
        ORDER BY id ASC`,
    );

  // ---- Adjust −2 (damage) → onHand 3 + movement row ---------------------
  const adjustRes = await req('POST', `/api/products/${product.id}/adjust`, {
    delta: -2,
    reason: 'damage',
    note: `broken in transit ${SUFFIX}`,
  });
  eq(adjustRes.status, 200, 'POST /adjust −2 damage → 200');
  eq(productOf(adjustRes.body)?.id, product.id, 'adjust returns the same product');
  eq(productOf(adjustRes.body)?.onHand, 3, 'adjusted onHand = 3 (5 − 2)');

  const listRes = await req('GET', `/api/products?q=${encodeURIComponent(sku)}`);
  eq(listRes.body?.[0]?.onHand, 3, 'GET /api/products confirms onHand = 3');

  // Opening stock (+5 count_correction) + this adjustment (−2 damage).
  const movements = movementRows();
  eq(movements.length, 2, 'two adjustment movements (opening stock + damage)');
  const damage = movements[1];
  eq(damage?.qty_delta, -2, 'damage movement qty_delta = −2');
  eq(damage?.type, 'adjustment', "damage movement type = 'adjustment'");
  eq(damage?.reason, 'damage', 'damage movement reason stored');
  eq(damage?.note, `broken in transit ${SUFFIX}`, 'damage movement note stored');
  eq(damage?.reference_type, 'product', 'damage movement reference_type = product');
  eq(damage?.reference_id, product.id, 'damage movement reference_id = product id');
  check(
    typeof damage?.actor === 'string' && damage.actor.length > 0,
    `damage movement actor recorded (got ${JSON.stringify(damage?.actor)})`,
  );

  // ---- Adjust −99 → 422 INSUFFICIENT_STOCK, nothing changes -------------
  const belowZeroRes = await req('POST', `/api/products/${product.id}/adjust`, {
    delta: -99,
    reason: 'loss',
  });
  eq(belowZeroRes.status, 422, 'adjust −99 below zero → 422');
  eq(belowZeroRes.body?.error?.code, 'INSUFFICIENT_STOCK', 'error code = INSUFFICIENT_STOCK');

  const afterBelowZero = await req('GET', `/api/products?q=${encodeURIComponent(sku)}`);
  eq(afterBelowZero.body?.[0]?.onHand, 3, 'onHand unchanged after 422 (still 3)');
  eq(movementRows().length, 2, 'no movement row written for the rejected adjustment');

  // ---- Missing reason → 400 ----------------------------------------------
  const missingReasonRes = await req('POST', `/api/products/${product.id}/adjust`, {
    delta: -1,
  });
  eq(missingReasonRes.status, 400, 'adjust without reason → 400');
  eq(
    missingReasonRes.body?.error?.code,
    'VALIDATION_ERROR',
    'missing-reason error code = VALIDATION_ERROR',
  );
  const afterMissing = await req('GET', `/api/products?q=${encodeURIComponent(sku)}`);
  eq(afterMissing.body?.[0]?.onHand, 3, 'onHand unchanged after 400 (still 3)');
  eq(movementRows().length, 2, 'no movement row written for the invalid adjustment');

  // ---- Zero delta → 400 (adjustmentCreate refine) -------------------------
  const zeroRes = await req('POST', `/api/products/${product.id}/adjust`, {
    delta: 0,
    reason: 'count_correction',
  });
  eq(zeroRes.status, 400, 'adjust with delta 0 → 400');

  // ---- Unknown product → 404 ----------------------------------------------
  const ghostId = 900000000 + Math.floor(Math.random() * 99999999);
  const ghostRes = await req('POST', `/api/products/${ghostId}/adjust`, {
    delta: 1,
    reason: 'count_correction',
    note: 'ghost product adjustment',
  });
  eq(ghostRes.status, 404, 'adjust unknown product → 404');

  // ---- Summary -------------------------------------------------------------
  console.log(`\n${checks - failures}/${checks} checks passed.`);
  if (failures > 0) {
    console.error(`adjustments.mjs: ${failures} FAILURE(S)`);
    process.exit(1);
  }
  console.log('adjustments.mjs: ALL GREEN');
}

main().catch((err) => {
  console.error('adjustments.mjs crashed:', err);
  process.exit(1);
});

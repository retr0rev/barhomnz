/**
 * Task 8 purchases/suppliers API integration test.
 *
 * Plain Node fetch script against a local `wrangler pages dev` server:
 *
 *   npm run build
 *   npm run db:migrate:local
 *   npx wrangler pages dev dist --port 8788
 *   node tests/api/purchases.mjs
 *
 * RE-RUNNABLE: supplier names, SKUs, invoice refs and client request ids
 * all carry a random suffix, and every stock assertion is a DELTA against
 * a baseline read before the receipt is posted (parallel agents share the
 * local D1), so leftover data from earlier runs never breaks the test.
 *
 * Product fixture path: the script tries `POST /api/products` first
 * (Task 6 may not have landed yet) and falls back to a direct local D1
 * INSERT via `wrangler d1 execute --local` only when the endpoint is
 * unavailable (404/405/501). Which path ran is printed.
 *
 * Purchase receipt: 10 units @ 250c → +10 on_hand, cost := 250,
 * one `purchase` movement, total 2500c. Replay with the same
 * clientRequestId returns the same purchase id with no second stock move.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.PURCHASES_BASE_URL ?? 'http://127.0.0.1:8788';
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

/** Escape a single-quoted SQL string literal (fixtures only, no user data). */
function sqlText(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Read one product's stock/cost: prefer `GET /api/products` (Task 6) and
 * fall back to a direct D1 read if the endpoint is unavailable.
 */
async function productState(productId, sku) {
  const res = await req('GET', `/api/products?active=all&q=${encodeURIComponent(sku)}`);
  if (res.status === 200 && Array.isArray(res.body)) {
    const row = res.body.find((product) => product.id === productId);
    if (row) {
      return { onHand: row.onHand, costUsdCents: row.costUsdCents, source: 'API' };
    }
  }
  const rows = d1Query(
    `SELECT on_hand, cost_usd_cents FROM products WHERE id = ${Number(productId)}`,
  );
  if (rows.length !== 1) {
    throw new Error(`product ${productId} not found via API or D1`);
  }
  return {
    onHand: rows[0].on_hand,
    costUsdCents: rows[0].cost_usd_cents,
    source: 'D1',
  };
}

async function main() {
  // ---- Supplier create + list + patch --------------------------------
  const supplierRes = await req('POST', '/api/suppliers', {
    name: `Supplier ${SUFFIX}`,
    phone: '+963 900 000',
    notes: 'purchases integration test',
  });
  eq(supplierRes.status, 201, 'POST /api/suppliers → 201');
  const supplier = supplierRes.body;
  check(Number.isSafeInteger(supplier?.id) && supplier.id > 0, 'supplier has a positive id');
  eq(supplier?.name, `Supplier ${SUFFIX}`, 'supplier name echoes');
  eq(supplier?.phone, '+963 900 000', 'supplier phone echoes');
  eq(supplier?.notes, 'purchases integration test', 'supplier notes echo');
  eq(supplier?.active, true, 'new supplier is active');

  const supplierList = await req('GET', '/api/suppliers');
  eq(supplierList.status, 200, 'GET /api/suppliers → 200');
  check(
    Array.isArray(supplierList.body) && supplierList.body.some((row) => row.id === supplier.id),
    'GET /api/suppliers includes the new supplier',
  );

  const supplierPatch = await req('PATCH', `/api/suppliers/${supplier.id}`, {
    phone: '+963 911 111',
  });
  eq(supplierPatch.status, 200, 'PATCH /api/suppliers/:id → 200');
  eq(supplierPatch.body?.phone, '+963 911 111', 'PATCH updates the phone');

  const archiveRes = await req('PATCH', `/api/suppliers/${supplier.id}`, { active: false });
  eq(archiveRes.status, 200, 'PATCH supplier archive → 200');
  eq(archiveRes.body?.active, false, 'archived supplier active = false');
  const activeList = await req('GET', '/api/suppliers');
  check(
    !activeList.body.some((row) => row.id === supplier.id),
    'archived supplier excluded from the default list',
  );
  const allList = await req('GET', '/api/suppliers?includeInactive=1');
  check(
    allList.body.some((row) => row.id === supplier.id),
    'archived supplier included with ?includeInactive=1',
  );
  const restoreRes = await req('PATCH', `/api/suppliers/${supplier.id}`, { active: true });
  eq(restoreRes.status, 200, 'PATCH supplier restore → 200');
  eq(restoreRes.body?.active, true, 'restored supplier active = true');

  // ---- Product fixture ------------------------------------------------
  const sku = `T8-${SUFFIX}`;
  const productRes = await req('POST', '/api/products', {
    sku,
    nameEn: `Purchase fixture ${SUFFIX}`,
    costUsdCents: 100,
    priceUsdCents: 200,
  });

  let productId;
  let fixturePath;
  if (productRes.status === 201 && Number.isSafeInteger(productRes.body?.id)) {
    productId = productRes.body.id;
    fixturePath = 'POST /api/products (catalog endpoint available)';
  } else {
    const unavailable = [404, 405, 501].includes(productRes.status);
    check(
      unavailable,
      `POST /api/products unavailable for fallback (status ${productRes.status}, code ${productRes.body?.error?.code ?? 'n/a'})`,
    );
    d1Query(
      `INSERT INTO products (sku, name_en, cost_usd_cents, price_usd_cents, on_hand)
       VALUES (${sqlText(sku)}, ${sqlText(`Purchase fixture ${SUFFIX}`)}, 100, 200, 0)`,
    );
    const rows = d1Query(`SELECT id FROM products WHERE sku = ${sqlText(sku)}`);
    productId = rows[0]?.id;
    fixturePath = 'direct D1 INSERT (products endpoint unavailable)';
  }
  check(
    Number.isSafeInteger(productId) && productId > 0,
    `product fixture created (id ${productId})`,
  );
  console.log(`product fixture path: ${fixturePath}`);

  const baseline = await productState(productId, sku);
  check(Number.isFinite(baseline.onHand), `baseline on_hand read via ${baseline.source}`);
  eq(baseline.onHand, 0, 'baseline on_hand = 0');

  // ---- Post a purchase ------------------------------------------------
  const clientRequestId = `purch-${SUFFIX}-1`;
  const purchaseBody = {
    clientRequestId,
    supplierId: supplier.id,
    invoiceRef: `INV-${SUFFIX}`,
    note: 'receiving integration test',
    lines: [{ productId, qty: 10, unitCostUsdCents: 250 }],
  };

  const purchaseRes = await req('POST', '/api/purchases', purchaseBody);
  eq(purchaseRes.status, 201, 'POST /api/purchases → 201');
  const purchase = purchaseRes.body;
  check(Number.isSafeInteger(purchase?.id) && purchase.id > 0, 'purchase has a positive id');
  eq(purchase?.supplierId, supplier.id, 'purchase supplierId echoes');
  eq(purchase?.supplierName, `Supplier ${SUFFIX}`, 'purchase supplierName joins the supplier');
  eq(purchase?.invoiceRef, `INV-${SUFFIX}`, 'purchase invoiceRef echoes');
  eq(purchase?.clientRequestId, clientRequestId, 'purchase clientRequestId echoes');
  eq(purchase?.totalCostUsdCents, 2500, 'purchase total = 10 × 250 = 2500c');
  check(
    typeof purchase?.receivedAt === 'string' && !Number.isNaN(Date.parse(purchase.receivedAt)),
    'purchase receivedAt is a parseable timestamp',
  );
  eq(purchase?.lines?.length, 1, 'purchase has one line');
  eq(purchase?.lines?.[0]?.productId, productId, 'line productId echoes');
  eq(purchase?.lines?.[0]?.qty, 10, 'line qty = 10');
  eq(purchase?.lines?.[0]?.unitCostUsdCents, 250, 'line unit cost = 250c');
  eq(purchase?.lines?.[0]?.lineTotalUsdCents, 2500, 'line total = 2500c');
  check(
    typeof purchase?.lines?.[0]?.sku === 'string' && purchase.lines[0].sku.length > 0,
    'line carries the product SKU for display',
  );

  const afterPurchase = await productState(productId, sku);
  eq(
    afterPurchase.onHand - baseline.onHand,
    10,
    `on_hand +10 after receiving (read via ${afterPurchase.source})`,
  );
  eq(afterPurchase.costUsdCents, 250, 'product cost updated to the latest received cost (250c)');

  const movements = d1Query(
    `SELECT qty_delta, type, reference_type, reference_id, actor
       FROM inventory_movements
      WHERE product_id = ${Number(productId)} AND type = 'purchase'
      ORDER BY id DESC LIMIT 1`,
  );
  eq(movements.length, 1, 'one purchase movement row exists');
  eq(movements[0]?.qty_delta, 10, 'movement qty_delta = +10');
  eq(movements[0]?.type, 'purchase', "movement type = 'purchase'");
  eq(movements[0]?.reference_type, 'purchase', "movement reference_type = 'purchase'");
  eq(movements[0]?.reference_id, purchase.id, 'movement reference_id = purchase id');
  check(
    typeof movements[0]?.actor === 'string' && movements[0].actor.length > 0,
    `movement actor recorded (got ${JSON.stringify(movements[0]?.actor)})`,
  );

  // ---- Idempotent replay ----------------------------------------------
  const replayRes = await req('POST', '/api/purchases', purchaseBody);
  eq(replayRes.status, 200, 'replayed clientRequestId → 200');
  eq(replayRes.body?.id, purchase.id, 'replay returns the original purchase id');
  eq(replayRes.body?.totalCostUsdCents, 2500, 'replay returns the original total');

  const afterReplay = await productState(productId, sku);
  eq(
    afterReplay.onHand - baseline.onHand,
    10,
    `replay did not double stock (on_hand still +10, read via ${afterReplay.source})`,
  );
  const itemCount = d1Query(
    `SELECT COUNT(*) AS c FROM purchase_items WHERE purchase_id = ${Number(purchase.id)}`,
  );
  eq(itemCount[0]?.c, 1, 'replay did not duplicate purchase_items rows');
  const movementCount = d1Query(
    `SELECT COUNT(*) AS c FROM inventory_movements
      WHERE reference_type = 'purchase' AND reference_id = ${Number(purchase.id)}`,
  );
  eq(movementCount[0]?.c, 1, 'replay did not duplicate inventory_movements rows');

  // ---- Unknown supplier → 404, no writes ------------------------------
  const unknownSupplierId = 900000000 + Math.floor(Math.random() * 99999999);
  const ghostRequestId = `purch-${SUFFIX}-ghost`;
  const ghostRes = await req('POST', '/api/purchases', {
    clientRequestId: ghostRequestId,
    supplierId: unknownSupplierId,
    lines: [{ productId, qty: 5, unitCostUsdCents: 100 }],
  });
  eq(ghostRes.status, 404, 'unknown supplier → 404');
  eq(ghostRes.body?.error?.code, 'SUPPLIER_NOT_FOUND', 'error code = SUPPLIER_NOT_FOUND');
  const afterGhost = await productState(productId, sku);
  eq(
    afterGhost.onHand,
    afterReplay.onHand,
    'unknown supplier left on_hand unchanged (no partial write)',
  );
  const ghostRows = d1Query(
    `SELECT COUNT(*) AS c FROM purchases WHERE client_request_id = ${sqlText(ghostRequestId)}`,
  );
  eq(ghostRows[0]?.c, 0, 'unknown supplier created no purchase row');

  // ---- Unknown product → 422, no writes -------------------------------
  const missingProductId = 900000000 + Math.floor(Math.random() * 99999999);
  const missingProductRes = await req('POST', '/api/purchases', {
    clientRequestId: `purch-${SUFFIX}-missing-product`,
    supplierId: supplier.id,
    lines: [{ productId: missingProductId, qty: 1, unitCostUsdCents: 100 }],
  });
  eq(missingProductRes.status, 422, 'unknown product → 422');
  eq(missingProductRes.body?.error?.code, 'PRODUCT_NOT_FOUND', 'error code = PRODUCT_NOT_FOUND');
  eq(
    missingProductRes.body?.error?.details?.productId,
    missingProductId,
    'PRODUCT_NOT_FOUND details carry the product id',
  );
  const afterMissing = await productState(productId, sku);
  eq(
    afterMissing.onHand,
    afterReplay.onHand,
    'unknown product left the fixture on_hand unchanged',
  );

  // ---- Purchase history listing ---------------------------------------
  const history = await req('GET', `/api/purchases?supplierId=${supplier.id}`);
  eq(history.status, 200, 'GET /api/purchases?supplierId= → 200');
  check(Array.isArray(history.body), 'purchase list is an array');
  const listed = history.body.find((row) => row.id === purchase.id);
  check(Boolean(listed), 'purchase list includes the posted purchase');
  eq(listed?.supplierName, `Supplier ${SUFFIX}`, 'list row carries the supplier name');
  eq(listed?.lines?.length, 1, 'list row carries its lines');
  eq(listed?.lines?.[0]?.lineTotalUsdCents, 2500, 'list line total = 2500c');

  const businessDate = purchase.receivedAt.slice(0, 10);
  const filtered = await req(
    'GET',
    `/api/purchases?supplierId=${supplier.id}&from=${businessDate}&to=${businessDate}`,
  );
  eq(filtered.status, 200, 'GET /api/purchases?from=&to= → 200');
  check(
    filtered.body.some((row) => row.id === purchase.id),
    'date range filter includes the purchase received today',
  );

  const otherSupplier = await req('GET', '/api/purchases?supplierId=900000001');
  check(
    !otherSupplier.body.some((row) => row.id === purchase.id),
    'supplierId filter excludes other suppliers',
  );

  // ---- Bulk history: >100 purchases (D1 bind-limit chunking, review I5) -
  const bulkBaseline = await req('GET', '/api/purchases');
  eq(bulkBaseline.status, 200, 'GET /api/purchases (bulk baseline) → 200');
  check(Array.isArray(bulkBaseline.body), 'bulk baseline list is an array');
  const baselineCount = bulkBaseline.body?.length ?? 0;

  const receivedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const bulkLines = [];
  for (let i = 0; i < 101; i += 1) {
    const key = `bulk-purch-${SUFFIX}-${i}`;
    bulkLines.push(
      `INSERT INTO purchases (supplier_id, invoice_ref, received_at, total_cost_usd_cents, note, actor, client_request_id)
       VALUES (${supplier.id}, 'BULK-INV-${SUFFIX}-${i}', '${receivedAt}', 250, 'bulk chunking fixture', 'bulk-test', '${key}');`,
      `INSERT INTO purchase_items (purchase_id, product_id, qty, unit_cost_usd_cents, line_total_usd_cents)
       VALUES ((SELECT id FROM purchases WHERE client_request_id = '${key}'), ${Number(productId)}, 1, 250, 250);`,
    );
  }
  const bulkFile = join(tmpdir(), `barhomnz-bulk-purchases-${SUFFIX}.sql`);
  writeFileSync(bulkFile, `BEGIN TRANSACTION;\n${bulkLines.join('\n')}\nCOMMIT;\n`, 'utf8');
  try {
    d1ExecFile(bulkFile);
  } finally {
    try {
      unlinkSync(bulkFile);
    } catch {
      // temp file cleanup is best-effort
    }
  }

  const afterBulk = await req('GET', '/api/purchases');
  eq(afterBulk.status, 200, 'GET /api/purchases after bulk insert → 200 (chunked loadItems)');
  check(
    Array.isArray(afterBulk.body) && afterBulk.body.length >= baselineCount + 101,
    `purchase count grew by ≥101 (baseline ${baselineCount}, now ${afterBulk.body?.length})`,
  );
  const bulkRow = (afterBulk.body ?? []).find((row) => row.invoiceRef === `BULK-INV-${SUFFIX}-100`);
  check(Boolean(bulkRow), 'bulk purchase #100 is present in the list');
  eq(bulkRow?.lines?.length, 1, 'bulk purchase carries its line');
  eq(bulkRow?.lines?.[0]?.lineTotalUsdCents, 250, 'bulk purchase line total = 250c');

  // ---- Summary ----------------------------------------------------------
  console.log(`\n${checks - failures}/${checks} checks passed.`);
  if (failures > 0) {
    console.error(`purchases.mjs: ${failures} FAILURE(S)`);
    process.exit(1);
  }
  console.log('purchases.mjs: ALL GREEN');
}

main().catch((err) => {
  console.error('purchases.mjs crashed:', err);
  process.exit(1);
});

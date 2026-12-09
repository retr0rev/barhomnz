/**
 * Task 6 catalog API integration test (categories / products / KPIs).
 *
 * Plain Node fetch script against a local `wrangler pages dev` server:
 *
 *   npm run build
 *   npm run db:migrate:local
 *   npx wrangler pages dev dist --port 8788
 *   node tests/api/catalog.mjs
 *
 * RE-RUNNABLE: every SKU / category name / bin label carries a random
 * suffix, and KPI assertions compare DELTAS against a baseline read
 * before the fixtures are created, so leftover data from earlier runs
 * does not break the test. Exit code is non-zero on any failure.
 *
 * KPI fixture (baseline → after creating 3 products):
 *   - P0:   onHand 0,  reorder 5, bin `A-<suffix>`, cost 100c (value 0)
 *   - PLOW: onHand 2,  reorder 5, bin `A-<suffix>`, cost 200c (value 400c)
 *   - PIN:  onHand 10, reorder 1, bin `B-<suffix>`, cost 300c (value 3000c)
 *   Expected deltas: totalSkus +3, lowStockCount +1, binsInUse +2,
 *   totalUnits +12, stockValueUsdCents +3400.
 *
 * NOTE (plan-vs-spec discrepancy): the implementation plan's Task 6
 * Step 1 expects `lowStockCount: 2` for a similar fixture (one 0-qty,
 * one ≤ reorder), i.e. low + out-of-stock combined. Spec §3 C14 and
 * `KpiDto` define low stock as `on_hand > 0 && on_hand <= reorder_point`
 * (out-of-stock is a separate status), so this test asserts +1 per
 * C14. See the agent report for the discrepancy flag.
 *
 * Opening-stock verification: no endpoint exposes inventory movements
 * yet (that is Task 7+), so the test queries the local D1 directly via
 * `wrangler d1 execute --local --json` (child_process) and asserts the
 * `adjustment` / `count_correction` / `opening stock` row.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.CATALOG_BASE_URL ?? 'http://127.0.0.1:8788';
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
function d1Query(sql) {
  const wranglerBin = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const out = execFileSync(
    process.execPath,
    [wranglerBin, 'd1', 'execute', 'barhomnz', '--local', '--json', '--command', sql],
    { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const start = out.indexOf('[');
  const end = out.lastIndexOf(']');
  const parsed = JSON.parse(out.slice(start, end + 1));
  return parsed[0].results;
}

async function getKpis() {
  const res = await req('GET', '/api/inventory/kpis');
  eq(res.status, 200, 'GET /api/inventory/kpis → 200');
  return res.body;
}

async function main() {
  // ---- Baseline KPIs -------------------------------------------------
  const baseline = await getKpis();
  check(
    baseline && typeof baseline === 'object' && !Array.isArray(baseline),
    'baseline KPIs is a DTO object',
  );
  eq(
    Object.keys(baseline).sort().join(','),
    'binsInUse,lowStockCount,stockValueUsdCents,totalSkus,totalUnits',
    'baseline KPIs has exactly the KpiDto fields',
  );
  for (const field of ['totalSkus', 'lowStockCount', 'binsInUse', 'totalUnits', 'stockValueUsdCents']) {
    check(Number.isFinite(baseline[field]), `baseline ${field} is a number`);
  }

  // ---- Category create + list ----------------------------------------
  const catRes = await req('POST', '/api/categories', {
    nameEn: `Catalog ${SUFFIX}`,
    nameAr: `تصنيف ${SUFFIX}`,
  });
  eq(catRes.status, 201, 'POST /api/categories → 201');
  const category = catRes.body;
  check(Number.isSafeInteger(category?.id) && category.id > 0, 'category has a positive id');
  eq(category?.active, true, 'new category is active');
  eq(category?.nameEn, `Catalog ${SUFFIX}`, 'category nameEn echoes');

  const catsRes = await req('GET', '/api/categories');
  eq(catsRes.status, 200, 'GET /api/categories → 200');
  check(
    Array.isArray(catsRes.body) && catsRes.body.some((c) => c.id === category.id),
    'GET /api/categories includes the new category',
  );

  // ---- Product fixtures ----------------------------------------------
  const binA = `A-${SUFFIX}`;
  const binB = `B-${SUFFIX}`;
  const fixtures = [
    { key: 'ZERO', onHand: 0, reorderPoint: 5, binLabel: binA, costUsdCents: 100, priceUsdCents: 150 },
    { key: 'LOW', onHand: 2, reorderPoint: 5, binLabel: binA, costUsdCents: 200, priceUsdCents: 250 },
    { key: 'IN', onHand: 10, reorderPoint: 1, binLabel: binB, costUsdCents: 300, priceUsdCents: 400 },
  ];
  const products = {};
  for (const fx of fixtures) {
    const sku = `T6-${SUFFIX}-${fx.key}`;
    const res = await req('POST', '/api/products', {
      sku,
      nameEn: `Product ${fx.key} ${SUFFIX}`,
      nameAr: `منتج ${fx.key} ${SUFFIX}`,
      categoryId: category.id,
      costUsdCents: fx.costUsdCents,
      priceUsdCents: fx.priceUsdCents,
      onHand: fx.onHand,
      binLabel: fx.binLabel,
      reorderPoint: fx.reorderPoint,
      unit: 'piece',
    });
    eq(res.status, 201, `POST /api/products (${fx.key}) → 201`);
    eq(res.body?.sku, sku, `${fx.key} sku echoes`);
    eq(res.body?.onHand, fx.onHand, `${fx.key} onHand echoes`);
    eq(res.body?.active, true, `${fx.key} is active`);
    products[fx.key] = res.body;
  }

  // ---- KPI deltas ------------------------------------------------------
  const after = await getKpis();
  eq(after.totalSkus - baseline.totalSkus, 3, 'ΔtotalSkus = 3');
  // C14: low excludes on_hand = 0, so only PLOW counts (see header note).
  eq(after.lowStockCount - baseline.lowStockCount, 1, 'ΔlowStockCount = 1 (C14: 0-qty excluded)');
  eq(after.binsInUse - baseline.binsInUse, 2, 'ΔbinsInUse = 2 (A holds stock via PLOW, B via PIN)');
  eq(after.totalUnits - baseline.totalUnits, 12, 'ΔtotalUnits = 12');
  eq(
    after.stockValueUsdCents - baseline.stockValueUsdCents,
    0 * 100 + 2 * 200 + 10 * 300,
    'ΔstockValueUsdCents = Σ onHand×cost = 3400',
  );

  // ---- Duplicate SKU (different case) → 409 ---------------------------
  const dupRes = await req('POST', '/api/products', {
    sku: products.LOW.sku.toLowerCase(),
    nameEn: `Duplicate ${SUFFIX}`,
    costUsdCents: 200,
    priceUsdCents: 250,
  });
  eq(dupRes.status, 409, 'duplicate SKU different case → 409');
  eq(dupRes.body?.error?.code, 'SKU_CONFLICT', 'duplicate SKU error code is SKU_CONFLICT');

  const dupList = await req('GET', `/api/products?q=${encodeURIComponent(products.LOW.sku)}`);
  eq(dupList.status, 200, 'GET /api/products?q=<sku> → 200');
  eq(dupList.body?.length, 1, 'exactly one product row for the duplicated SKU');

  // ---- Product filters --------------------------------------------------
  const byCategory = await req(
    'GET',
    `/api/products?categoryId=${category.id}&q=${encodeURIComponent(SUFFIX)}`,
  );
  eq(byCategory.body?.length, 3, 'GET ?categoryId=&q= returns the 3 fixtures');
  const byQ = await req('GET', `/api/products?q=${encodeURIComponent(products.LOW.sku.toLowerCase())}`);
  eq(byQ.body?.length, 1, 'GET ?q= matches SKU case-insensitively');
  eq(byQ.body?.[0]?.id, products.LOW.id, 'GET ?q= returns the LOW product');

  // ---- Opening-stock movement via local D1 ----------------------------
  const inMovements = d1Query(
    `SELECT qty_delta, type, reason, note, actor FROM inventory_movements WHERE product_id = ${products.IN.id} ORDER BY id ASC`,
  );
  eq(inMovements.length, 1, 'opening-stock movement row exists for PIN (onHand 10)');
  eq(inMovements[0]?.qty_delta, 10, 'opening movement qty_delta = 10');
  eq(inMovements[0]?.type, 'adjustment', 'opening movement type = adjustment');
  eq(inMovements[0]?.reason, 'count_correction', 'opening movement reason = count_correction');
  eq(inMovements[0]?.note, 'opening stock', 'opening movement note = "opening stock"');
  check(
    typeof inMovements[0]?.actor === 'string' && inMovements[0].actor.length > 0,
    `opening movement actor recorded (got ${JSON.stringify(inMovements[0]?.actor)})`,
  );

  const zeroMovements = d1Query(
    `SELECT COUNT(*) AS c FROM inventory_movements WHERE product_id = ${products.ZERO.id}`,
  );
  eq(zeroMovements[0]?.c, 0, 'no movement row for P0 (onHand 0, opening stock skipped)');

  // ---- PATCH product: fields, SKU conflict, onHand ignored -----------
  const patchRes = await req('PATCH', `/api/products/${products.LOW.id}`, {
    priceUsdCents: 999,
    onHand: 999, // must be ignored — quantities change via Task 7 adjustments
  });
  eq(patchRes.status, 200, 'PATCH /api/products/:id → 200');
  eq(patchRes.body?.priceUsdCents, 999, 'PATCH updates priceUsdCents');
  eq(patchRes.body?.onHand, 2, 'PATCH ignores onHand (not patchable)');

  const patchSkuRes = await req('PATCH', `/api/products/${products.LOW.id}`, {
    sku: products.IN.sku.toLowerCase(),
  });
  eq(patchSkuRes.status, 409, 'PATCH sku to existing (different case) → 409');
  eq(patchSkuRes.body?.error?.code, 'SKU_CONFLICT', 'PATCH sku conflict code is SKU_CONFLICT');

  const patchMissing = await req('PATCH', '/api/products/999999937', { priceUsdCents: 1 });
  eq(patchMissing.status, 404, 'PATCH unknown product → 404');

  // ---- PATCH category: merge, ≥1 name rule, archive --------------------
  const cat2Res = await req('POST', '/api/categories', { nameEn: `PatchTarget ${SUFFIX}` });
  eq(cat2Res.status, 201, 'POST single-name category → 201');
  const cat2 = cat2Res.body;

  const catPatchRes = await req('PATCH', `/api/categories/${cat2.id}`, {
    nameEn: '',
    nameAr: `بديل ${SUFFIX}`,
  });
  eq(catPatchRes.status, 200, 'PATCH category replacing the only name → 200');
  eq(catPatchRes.body?.nameEn, null, 'PATCH clearing nameEn yields null');
  eq(catPatchRes.body?.nameAr, `بديل ${SUFFIX}`, 'PATCH sets nameAr');

  const catClearRes = await req('PATCH', `/api/categories/${cat2.id}`, { nameAr: null });
  eq(catClearRes.status, 422, 'PATCH clearing the last remaining name → 422');

  const catArchiveRes = await req('PATCH', `/api/categories/${cat2.id}`, { active: false });
  eq(catArchiveRes.status, 200, 'PATCH archive category → 200');
  eq(catArchiveRes.body?.active, false, 'archived category active = false');

  const catsActive = await req('GET', '/api/categories');
  check(
    !catsActive.body.some((c) => c.id === cat2.id),
    'archived category excluded from GET /api/categories',
  );
  const catsAll = await req('GET', '/api/categories?includeInactive=1');
  const archivedRow = catsAll.body.find((c) => c.id === cat2.id);
  check(Boolean(archivedRow), 'archived category included with ?includeInactive=1');
  eq(archivedRow?.active, false, 'includeInactive row carries active = false');

  // ---- Product archive (after KPI assertions) --------------------------
  const archiveRes = await req('PATCH', `/api/products/${products.ZERO.id}`, { active: false });
  eq(archiveRes.status, 200, 'PATCH archive product → 200');
  eq(archiveRes.body?.active, false, 'archived product active = false');

  const activeList = await req('GET', `/api/products?q=${encodeURIComponent(products.ZERO.sku)}`);
  eq(activeList.body?.length, 0, 'archived product excluded by default active filter');
  const archivedList = await req(
    'GET',
    `/api/products?active=0&q=${encodeURIComponent(products.ZERO.sku)}`,
  );
  eq(archivedList.body?.length, 1, 'archived product returned with ?active=0');

  // ---- Summary ----------------------------------------------------------
  console.log(`\n${checks - failures}/${checks} checks passed.`);
  if (failures > 0) {
    console.error(`catalog.mjs: ${failures} FAILURE(S)`);
    process.exit(1);
  }
  console.log('catalog.mjs: ALL GREEN');
}

main().catch((err) => {
  console.error('catalog.mjs crashed:', err);
  process.exit(1);
});

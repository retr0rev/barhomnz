/**
 * Barhomnz 2.0 end-to-end API integration suite.
 *
 * Starts the bundled local server (`server/dist/main.mjs`) against a fresh
 * temporary data directory, then walks the full v2 contract: auth/PIN,
 * settings, catalog, purchase orders, legacy + v2 sales (discount, tax,
 * split payments, loyalty, credit, ShamCash), refunds, reports, shifts,
 * CSV exports, backup, and system reset.
 *
 * Usage:
 *   npm run server:build && node tests/integration/v2-api.mjs
 *
 * Never touches the real data directory or %APPDATA% database.
 */
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const { startServer } = await import('../../server/dist/main.mjs');

const dataDir = mkdtempSync(join(tmpdir(), 'barhomnz-v2-int-'));
process.env.BARHOMNZ_OWNER_USER = 'Ahmad';
process.env.BARHOMNZ_OWNER_PASSWORD = 'Ahmad123##';

let passed = 0;
const failures = [];
function check(cond, label, extra) {
  if (cond) {
    passed += 1;
  } else {
    failures.push({ label, extra });
    console.error(`  ✗ FAIL: ${label}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
  }
}
function eq(actual, expected, label) {
  check(actual === expected, label, { actual, expected });
}
function section(name) {
  console.log(`\n== ${name} ==`);
}

const logLines = [];
let serverHandle = null;
let cookie = '';
let base = '';

async function api(method, path, body) {
  const headers = { Origin: base };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of setCookies) {
    const m = /^bh_session=([^;]*)/.exec(c);
    if (m) cookie = m[1] ? `bh_session=${m[1]}` : '';
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
}

function errCode(res) {
  return res.data?.error?.code ?? null;
}

async function main() {
  const started = await startServer({
    dataDir,
    port: 0,
    distDir: join(ROOT, 'dist'),
    log: (m) => logLines.push(String(m)),
  });
  serverHandle = started;
  base = `http://127.0.0.1:${started.port}`;
  console.log(`Server: ${base}  data: ${dataDir}`);

  /* ------------------------------------------------------------------ */
  section('Auth');
  const unauth = await api('GET', '/api/products');
  eq(unauth.status, 401, 'unauthenticated products → 401');

  const badLogin = await api('POST', '/api/auth/login', { username: 'Ahmad', password: 'wrong' });
  eq(badLogin.status, 401, 'wrong password → 401');
  eq(errCode(badLogin), 'INVALID_CREDENTIALS', 'wrong password code');

  const login = await api('POST', '/api/auth/login', { username: 'Ahmad', password: 'Ahmad123##' });
  eq(login.status, 200, 'login → 200');
  check(cookie.startsWith('bh_session='), 'session cookie set');

  const me = await api('GET', '/api/auth/me');
  eq(me.status, 200, 'auth/me → 200');
  eq(me.data?.username, 'Ahmad', 'auth/me username');

  /* ------------------------------------------------------------------ */
  section('Settings + PIN');
  const settings0 = await api('GET', '/api/settings');
  eq(settings0.status, 200, 'GET settings');
  for (const key of [
    'tax_rate_bp',
    'tax_inclusive',
    'low_stock_threshold',
    'receipt_footer',
    'loyalty_earn_rate',
    'loyalty_point_value_usd_cents',
    'cashier_name',
    'default_currency',
    'tax_number',
  ]) {
    check(key in (settings0.data ?? {}), `settings has default ${key}`);
  }
  eq(settings0.data?.tax_rate_bp, '0', 'default tax 0');

  const setSettings = await api('PUT', '/api/settings', {
    values: {
      tax_rate_bp: '1500',
      tax_inclusive: '0',
      low_stock_threshold: '2',
      receipt_footer: 'شكراً لتسوقكم',
      loyalty_earn_rate: '2',
      loyalty_point_value_usd_cents: '1',
      cashier_name: 'مدير الاختبار',
      default_currency: 'USD',
      tax_number: '1234567890',
    },
  });
  eq(setSettings.status, 200, 'PUT settings v2 keys → 200');
  eq(setSettings.data?.tax_rate_bp, '1500', 'setting saved');
  const badSetting = await api('PUT', '/api/settings', { values: { tax_rate_bp: '99999' } });
  eq(badSetting.status, 422, 'invalid tax_rate_bp → 422');

  const pin0 = await api('GET', '/api/auth/pin');
  eq(pin0.status, 200, 'GET pin status');
  eq(pin0.data?.enabled, false, 'pin disabled initially');
  const verify0 = await api('POST', '/api/auth/pin/verify', { pin: '1234' });
  eq(verify0.data?.ok, false, 'verify without pin → ok:false');
  const setShort = await api('POST', '/api/auth/pin/set', { newPin: '12' });
  eq(setShort.status, 400, 'short pin → 400');
  eq(errCode(setShort), 'INVALID_PIN', 'short pin code');
  const setPin = await api('POST', '/api/auth/pin/set', { newPin: '1234' });
  eq(setPin.data?.enabled, true, 'set pin → enabled');
  eq((await api('POST', '/api/auth/pin/verify', { pin: '1234' })).data?.ok, true, 'verify pin ok');
  eq((await api('POST', '/api/auth/pin/verify', { pin: '9999' })).data?.ok, false, 'verify wrong pin false');
  const changeBad = await api('POST', '/api/auth/pin/set', { currentPin: '0000', newPin: '5678' });
  eq(changeBad.status, 401, 'change pin wrong current → 401');
  eq((await api('POST', '/api/auth/pin/set', { currentPin: '1234', newPin: '5678' })).data?.enabled, true, 'change pin ok');
  eq((await api('POST', '/api/auth/pin/remove', { currentPin: '0000' })).status, 401, 'remove pin wrong → 401');
  eq((await api('POST', '/api/auth/pin/remove', { currentPin: '5678' })).data?.enabled, false, 'remove pin ok');

  /* ------------------------------------------------------------------ */
  section('Categories + Products');
  const cat = await api('POST', '/api/categories', {
    nameEn: 'Drinks',
    nameAr: 'مشروبات',
    color: '#0EA5E9',
    icon: 'coffee',
    sortOrder: 1,
  });
  eq(cat.status, 201, 'create category v2 → 201');
  eq(cat.data?.color, '#0EA5E9', 'category color saved');
  eq(cat.data?.icon, 'coffee', 'category icon saved');
  const catId = cat.data?.id;

  const gen = await api('POST', '/api/products/generate-barcode');
  eq(gen.status, 200, 'generate barcode → 200');
  check(/^200\d{10}$/.test(gen.data?.barcode ?? ''), 'barcode starts 200 + 13 digits', gen.data);
  const barcodeA = gen.data?.barcode;

  const prodA = await api('POST', '/api/products', {
    sku: 'T-001',
    nameEn: 'Tea',
    nameAr: 'شاي',
    categoryId: catId,
    costUsdCents: 500,
    salePriceUsdCents: 1000,
    onHand: 20,
    unit: 'piece',
    reorderPoint: 3,
    barcode: barcodeA,
    description: 'Test tea',
    taxRateBp: 1500,
    isFavorite: true,
    lowStockThreshold: 5,
  });
  eq(prodA.status, 201, 'create product A v2 → 201');
  const a = prodA.data;
  eq(a?.salePriceUsdCents, 1000, 'product salePrice saved');
  eq(a?.barcode, barcodeA, 'product barcode saved');
  eq(a?.isFavorite, true, 'product favorite saved');
  eq(a?.lowStockThreshold, 5, 'product lowStockThreshold saved');
  eq(a?.categoryColor, '#0EA5E9', 'product joined categoryColor');
  eq(a?.categoryIcon, 'coffee', 'product joined categoryIcon');
  eq(a?.onHand, 20, 'product opening stock saved');

  const prodADup = await api('POST', '/api/products', {
    sku: 'T-001B',
    nameEn: 'Tea 2',
    costUsdCents: 100,
    barcode: barcodeA,
  });
  eq(prodADup.status, 409, 'duplicate barcode → 409');
  eq(errCode(prodADup), 'BARCODE_CONFLICT', 'duplicate barcode code');

  const prodB = await api('POST', '/api/products', {
    sku: 'B-001',
    nameEn: 'Biscuits',
    nameAr: 'بسكويت',
    costUsdCents: 800,
    salePriceUsdCents: 1500,
    onHand: 30,
    unit: 'piece',
    unitFactors: { dozen: 12 },
  });
  eq(prodB.status, 201, 'create product B → 201');
  const b = prodB.data;

  const prodD = await api('POST', '/api/products', {
    sku: 'D-001',
    nameEn: 'Inclusive Item',
    nameAr: 'سلعة شاملة',
    costUsdCents: 100,
    salePriceUsdCents: 1000,
    onHand: 10,
    unit: 'piece',
    taxRateBp: null,
  });
  eq(prodD.status, 201, 'create product D → 201');
  const d = prodD.data;

  const patchA = await api('PATCH', `/api/products/${a.id}`, { isFavorite: false, salePriceUsdCents: 1100 });
  eq(patchA.status, 200, 'PATCH product → 200');
  eq(patchA.data?.isFavorite, false, 'patch favorite');
  eq(patchA.data?.salePriceUsdCents, 1100, 'patch salePrice');

  const adj = await api('POST', `/api/products/${a.id}/adjust`, {
    clientRequestId: 'adj-opening-1',
    delta: 5,
    reason: 'opening',
    note: 'test opening',
  });
  eq(adj.status, 200, 'adjust opening → 200');
  eq(adj.data?.onHand, 25, 'adjust opening onHand');

  const movs = await api('GET', `/api/inventory/movements?productId=${a.id}&kind=opening`);
  eq(movs.status, 200, 'GET inventory movements');
  check(Array.isArray(movs.data) && movs.data.some((m) => m.kind === 'opening'), 'movement kind opening present', movs.data);
  check(movs.data.every((m) => m.qtyAfter === m.qtyBefore + m.qtyChange), 'movement before/after math');

  /* ------------------------------------------------------------------ */
  section('Suppliers + held carts');
  const sup1 = await api('POST', '/api/suppliers', {
    name: 'Supplier One',
    phone: '111',
    email: 'sup1@example.com',
    address: 'Address 1',
    notes: 'note',
  });
  eq(sup1.status, 201, 'create supplier v2 → 201');
  eq(sup1.data?.email, 'sup1@example.com', 'supplier email saved');
  eq(sup1.data?.address, 'Address 1', 'supplier address saved');
  const sup2 = await api('POST', '/api/suppliers', { name: 'Supplier Temp' });
  eq(sup2.status, 201, 'create temp supplier');
  const delSup2 = await api('DELETE', `/api/suppliers/${sup2.data.id}`);
  eq(delSup2.status, 200, 'delete unused supplier → 200');
  const delSup2Again = await api('DELETE', `/api/suppliers/${sup2.data.id}`);
  eq(delSup2Again.status, 404, 'delete missing supplier → 404');

  const held = await api('POST', '/api/held-carts', {
    label: 'Cart 1',
    payload: JSON.stringify({ v: 1 }),
    totalMinor: 1500,
    currency: 'USD',
    itemCount: 2,
  });
  eq(held.status, 201, 'hold cart → 201');
  eq((await api('GET', '/api/held-carts')).data?.length, 1, 'held carts list 1');
  eq((await api('DELETE', `/api/held-carts/${held.data.id}`)).status, 200, 'delete held cart');
  eq((await api('GET', '/api/held-carts')).data?.length, 0, 'held carts list 0');

  /* ------------------------------------------------------------------ */
  section('Rates + shift open + customers');
  const rates0 = await api('GET', '/api/rates');
  eq(rates0.status, 200, 'GET rates');
  const bizDate = rates0.data?.date;
  check(/^\d{4}-\d{2}-\d{2}$/.test(bizDate ?? ''), 'business date shape', bizDate);
  const tlRate = await api('POST', '/api/rates', { currency: 'TL', effectiveDate: bizDate, unitsPerUsd: '38.50' });
  eq(tlRate.status, 422, 'retired TL rate rejected');
  eq(errCode(tlRate), 'UNSUPPORTED_CURRENCY', 'retired TL rate error code');
  const sypRate = await api('POST', '/api/rates', { currency: 'SYP', effectiveDate: bizDate, unitsPerUsd: '14500' });
  eq(sypRate.status, 201, 'save SYP rate');
  const rates1 = await api('GET', '/api/rates');
  eq(rates1.data?.rates?.TL, null, 'retired TL rate is not served');
  eq(rates1.data?.rates?.SYP?.unitsPerUsd, '14500', 'SYP rate read back');
  check(typeof rates1.data?.rates?.SYP?.createdAt === 'string', 'rate createdAt present');

  const open = await api('POST', '/api/shifts/open', { floats: { USD: 10000, SYP: 0 } });
  eq(open.status, 201, 'open shift → 201');
  const shiftId = open.data?.id;
  const cur0 = await api('GET', '/api/shifts/current');
  eq(cur0.status, 200, 'GET current shift');
  eq(cur0.data?.summary?.expectedByCurrency?.USD?.cash, 10000, 'open shift live expected USD cash');

  const cust = await api('POST', '/api/customers', {
    name: 'Abu Ahmad',
    phone: '0900123456',
    email: 'abu@example.com',
    address: 'Idlib',
    notes: 'regular',
  });
  eq(cust.status, 201, 'create customer → 201');
  const customerId = cust.data?.id;
  eq(cust.data?.loyaltyPoints, 0, 'new customer points 0');
  const patchCust = await api('PATCH', `/api/customers/${customerId}`, { notes: 'updated' });
  eq(patchCust.status, 200, 'patch customer');
  eq(patchCust.data?.notes, 'updated', 'customer notes updated');

  /* ------------------------------------------------------------------ */
  section('Legacy sale (no tax yet)');
  // Turn global tax off temporarily for the legacy compatibility sale.
  await api('PUT', '/api/settings', { values: { tax_rate_bp: '0' } });
  const legacySaleReq = {
    clientRequestId: 'sale-legacy-usd-1',
    lines: [{ productId: d.id, qty: 2, unit: 'piece', unitPriceMinor: 1000 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 2500,
    shamcashReceiptNo: null,
  };
  const legacySale = await api('POST', '/api/sales', legacySaleReq);
  eq(legacySale.status, 201, 'legacy cash sale → 201');
  const ls = legacySale.data;
  eq(ls?.totalDueMinor, 2000, 'legacy sale total 2000');
  eq(ls?.subtotalUsdCents, 2000, 'legacy sale subtotal 2000');
  eq(ls?.discountUsdCents, 0, 'legacy sale discount 0');
  eq(ls?.netUsdCents, 2000, 'legacy sale net 2000');
  eq(ls?.tenderedMinor, 2500, 'legacy sale tendered 2500');
  eq(ls?.changeMinor, 500, 'legacy sale change 500');
  eq(ls?.refundState, 'completed', 'legacy sale refundState completed');
  eq(ls?.paymentMethod, 'cash', 'legacy sale paymentMethod cash');
  check(Array.isArray(ls?.payments) && ls.payments.length === 1 && ls.payments[0].amountMinor === 2000, 'legacy sale payments synthesized', ls?.payments);
  check(Array.isArray(ls?.lines) && ls.lines.length === 1 && ls.lines[0].qty === 2, 'legacy sale lines');

  const replaySale = await api('POST', '/api/sales', legacySaleReq);
  eq(replaySale.status, 200, 'sale replay → 200');
  eq(replaySale.data?.id, ls?.id, 'sale replay same id');

  // ShamCash legacy + duplicate ack
  await api('PUT', '/api/settings', { values: { tax_rate_bp: '0' } });
  const shamReq = {
    clientRequestId: 'sale-shamcash-1',
    lines: [{ productId: d.id, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    paymentMethod: 'shamcash',
    paymentCurrency: 'USD',
    shamcashReceiptNo: 'SC-0001',
  };
  const shamSale = await api('POST', '/api/sales', shamReq);
  eq(shamSale.status, 201, 'legacy shamcash sale → 201');
  eq(shamSale.data?.tenderedMinor, null, 'shamcash sale tendered null');
  const dupReq = {
    clientRequestId: 'sale-shamcash-dup-1',
    lines: [{ productId: d.id, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    paymentMethod: 'shamcash',
    paymentCurrency: 'USD',
    shamcashReceiptNo: 'SC-0001',
  };
  const dupe = await api('POST', '/api/sales', dupReq);
  eq(dupe.status, 409, 'duplicate shamcash → 409');
  eq(errCode(dupe), 'DUPLICATE_SHAMCASH', 'duplicate shamcash code');
  check(dupe.data?.error?.details?.earlier?.receiptNo, 'duplicate details earlier');
  const dupeAck = await api('POST', '/api/sales', { ...dupReq, acknowledgeDuplicateShamcash: true });
  eq(dupeAck.status, 201, 'duplicate shamcash acknowledged → 201');
  eq(dupeAck.data?.duplicateAcknowledged, true, 'duplicateAcknowledged true');

  /* ------------------------------------------------------------------ */
  section('Tax-exclusive discount + split payment + loyalty');
  await api('PUT', '/api/settings', { values: { tax_rate_bp: '1500', tax_inclusive: '0' } });
  const sale2 = await api('POST', '/api/sales', {
    clientRequestId: 'sale-tax-discount-split-1',
    lines: [
      { productId: a.id, qty: 2, unit: 'piece', unitPriceMinor: 1000 },
      { productId: b.id, qty: 1, unit: 'piece', unitPriceMinor: 1500 },
    ],
    paymentCurrency: 'USD',
    payments: [
      { method: 'card', amountMinor: 1450 },
      { method: 'cash', amountMinor: 3000 },
    ],
    discountTotalMinor: 500,
    customerId,
    note: 'split order',
  });
  eq(sale2.status, 201, 'tax+discount+split sale → 201', sale2.data);
  const s2 = sale2.data;
  // gross 3500, discount 500, exclusive tax 15% on lines (1714/1286) → 257 + 193 = 450, total 3450
  eq(s2?.totalDueMinor, 3450, 'split sale total 3450');
  eq(s2?.discountPaymentMinor, 500, 'split sale discount 500');
  eq(s2?.taxPaymentMinor, 450, 'split sale tax 450');
  eq(s2?.convertedSubtotalMinor, 3950, 'split sale converted subtotal 3950 (gross+taxexcl)');
  check(Array.isArray(s2?.payments) && s2.payments.length === 2, 'two payment rows');
  const cashRow = s2?.payments?.find((p) => p.method === 'cash');
  const cardRow = s2?.payments?.find((p) => p.method === 'card');
  eq(cardRow?.amountMinor, 1450, 'card row applied 1450');
  eq(cashRow?.tenderedMinor, 3000, 'cash row tendered 3000');
  eq(cashRow?.changeMinor, 1000, 'cash row change 1000');
  eq(cashRow?.amountMinor, 2000, 'cash row applied 2000');
  eq(s2?.pointsEarned, 69, 'points earned floor(3450/100*2)=69');
  const custAfter = (await api('GET', '/api/customers')).data?.find((c) => c.id === customerId);
  eq(custAfter?.loyaltyPoints, 69, 'customer points 69');
  eq(custAfter?.visits, 1, 'customer visits 1');
  eq(custAfter?.totalSpentUsdCents, 3450, 'customer total spent 3450');

  // Non-cash exceeds total + insufficient payment + customer required
  const ncExceed = await api('POST', '/api/sales', {
    clientRequestId: 'sale-bad-noncash-1',
    lines: [{ productId: a.id, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    paymentCurrency: 'USD',
    payments: [{ method: 'card', amountMinor: 5000 }],
  });
  eq(ncExceed.status, 422, 'non-cash exceeds total → 422');
  eq(errCode(ncExceed), 'NON_CASH_EXCEEDS_TOTAL', 'non-cash exceeds code');
  const insuf = await api('POST', '/api/sales', {
    clientRequestId: 'sale-bad-insuf-1',
    lines: [{ productId: a.id, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    paymentCurrency: 'USD',
    payments: [{ method: 'cash', amountMinor: 500 }],
  });
  eq(insuf.status, 422, 'insufficient payment → 422');
  eq(errCode(insuf), 'INSUFFICIENT_PAYMENT', 'insufficient payment code');
  const noCust = await api('POST', '/api/sales', {
    clientRequestId: 'sale-bad-cust-1',
    lines: [{ productId: a.id, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    paymentCurrency: 'USD',
    payments: [{ method: 'credit', amountMinor: 1000 }],
  });
  eq(noCust.status, 422, 'credit without customer → 422');
  eq(errCode(noCust), 'CUSTOMER_REQUIRED', 'credit without customer code');
  const belowCost = await api('POST', '/api/sales', {
    clientRequestId: 'sale-bad-price-1',
    lines: [{ productId: a.id, qty: 1, unit: 'piece', unitPriceMinor: 500 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
  });
  eq(belowCost.status, 422, 'price <= cost → 422');
  eq(errCode(belowCost), 'PRICE_NOT_ABOVE_COST', 'price <= cost code');

  /* ------------------------------------------------------------------ */
  section('Points + credit sale + debt collection');
  await api('PUT', '/api/settings', { values: { tax_rate_bp: '0', tax_inclusive: '0' } });
  const sale3 = await api('POST', '/api/sales', {
    clientRequestId: 'sale-points-credit-1',
    lines: [{ productId: d.id, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    paymentCurrency: 'USD',
    payments: [
      { method: 'points', points: 20 },
      { method: 'credit', amountMinor: 980 },
    ],
    customerId,
  });
  eq(sale3.status, 201, 'points+credit sale → 201', sale3.data);
  const s3 = sale3.data;
  eq(s3?.pointsRedeemed, 20, 'points redeemed 20');
  eq(s3?.pointsEarned, 19, 'points earned floor((1000-20)/100*2)=19');
  eq(s3?.pointsPaidUsdCents, 20, 'points paid USD 20');
  const pRow = s3?.payments?.find((p) => p.method === 'points');
  eq(pRow?.points, 20, 'payment row points 20');
  eq(pRow?.amountMinor, 20, 'payment row applied minor 20');
  const cRow = s3?.payments?.find((p) => p.method === 'credit');
  eq(cRow?.amountMinor, 980, 'credit row 980');
  const cust3 = (await api('GET', '/api/customers')).data?.find((c) => c.id === customerId);
  eq(cust3?.loyaltyPoints, 68, 'customer points 69-20+19=68');
  eq(cust3?.creditBalanceUsdCents, 980, 'customer debt 980');

  const collectBad = await api('POST', `/api/customers/${customerId}/collect-debt`, {
    amountUsdCents: 5000,
    method: 'cash',
  });
  eq(collectBad.status, 422, 'over-collect debt → 422');
  eq(errCode(collectBad), 'DEBT_EXCEEDS_BALANCE', 'over-collect code');
  const collect = await api('POST', `/api/customers/${customerId}/collect-debt`, {
    clientRequestId: 'debt-1',
    amountUsdCents: 500,
    method: 'cash',
    note: 'partial',
  });
  eq(collect.status, 200, 'collect debt → 200');
  eq(collect.data?.creditBalanceUsdCents, 480, 'customer debt 480 after collect');
  eq(collect.data?.loyaltyPoints, 68, 'points untouched by collect');

  /* ------------------------------------------------------------------ */
  section('Tax-inclusive sale + multi-unit');
  await api('PUT', '/api/settings', { values: { tax_rate_bp: '1500', tax_inclusive: '1' } });
  const sale4 = await api('POST', '/api/sales', {
    clientRequestId: 'sale-inclusive-1',
    lines: [{ productId: d.id, qty: 1, unit: 'piece', unitPriceMinor: 1150 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 1150,
  });
  eq(sale4.status, 201, 'tax-inclusive sale → 201', sale4.data);
  eq(sale4.data?.taxPaymentMinor, 150, 'inclusive tax 150');
  eq(sale4.data?.taxUsdCents, 150, 'inclusive tax USD 150');
  eq(sale4.data?.totalDueMinor, 1150, 'inclusive total 1150');
  eq(sale4.data?.netUsdCents, 1150, 'inclusive netUsd 1150');

  await api('PUT', '/api/settings', { values: { tax_rate_bp: '0', tax_inclusive: '0' } });
  const stockBBefore = (await api('GET', '/api/products')).data?.find((p) => p.id === b.id)?.onHand;
  const sale5 = await api('POST', '/api/sales', {
    clientRequestId: 'sale-multiunit-1',
    lines: [{ productId: b.id, qty: 1, unit: 'dozen', unitPriceMinor: 10000 }],
    paymentMethod: 'cash',
    paymentCurrency: 'USD',
    tenderedMinor: 10000,
  });
  eq(sale5.status, 201, 'multi-unit dozen sale → 201', sale5.data);
  eq(sale5.data?.lines?.[0]?.baseQty, 12, 'dozen sale baseQty 12');
  const stockBAfter = (await api('GET', '/api/products')).data?.find((p) => p.id === b.id)?.onHand;
  eq(stockBAfter, stockBBefore - 12, 'dozen sale decremented 12 base units');

  /* ------------------------------------------------------------------ */
  section('Refunds v2');
  // Partial refund of sale2 (tax-exclusive split sale)
  const detail2 = await api('GET', `/api/sales/${s2.id}`);
  eq(detail2.status, 200, 'GET sale detail');
  const lineA2 = detail2.data?.lines?.find((l) => l.productId === a.id);
  const lineB2 = detail2.data?.lines?.find((l) => l.productId === b.id);
  check(lineA2 && lineB2, 'sale2 lines present');
  const stockABeforeRefund = (await api('GET', '/api/products')).data?.find((p) => p.id === a.id)?.onHand;

  const refund1 = await api('POST', `/api/sales/${s2.id}/refunds`, {
    clientRequestId: 'refund-sale2-1',
    lines: [{ saleItemId: lineA2.id, qty: 1, restock: true }],
    reason: 'defective',
    reasonText: 'قطعة تالفة',
    refundMethod: 'cash',
    note: 'partial return',
  });
  eq(refund1.status, 201, 'partial refund → 201', refund1.data);
  const r1 = refund1.data;
  eq(r1?.paymentMethod, 'cash', 'refund legacy paymentMethod cash');
  eq(r1?.refundMethod, 'cash', 'refundMethod cash');
  eq(r1?.reasonText, 'قطعة تالفة', 'refund reasonText');
  eq(r1?.totalDueMinor, 985, 'refund total floor(1971/2)=985');
  eq(r1?.taxPaymentMinor, 128, 'refund tax floor(257/2)=128');
  eq(r1?.items?.[0]?.qty, 1, 'refund item qty 1');
  check(typeof r1?.pointsReversed === 'number' && r1.pointsReversed >= 0, 'pointsReversed numeric');
  const stockAAfterRefund = (await api('GET', '/api/products')).data?.find((p) => p.id === a.id)?.onHand;
  eq(stockAAfterRefund, stockABeforeRefund + 1, 'restock incremented stock');

  const detail2b = await api('GET', `/api/sales/${s2.id}`);
  eq(detail2b.data?.refundState, 'partially_refunded', 'sale2 refundState partially_refunded');
  eq(detail2b.data?.status, 'completed', 'sale2 legacy status stays completed');

  // Store-credit refunds are unsupported. Reject explicitly without changing
  // customer debt, points or the refundable sale state.
  const custBeforeRejectedCredit = (await api('GET', '/api/customers')).data?.find(
    (c) => c.id === customerId,
  );
  eq(custBeforeRejectedCredit?.creditBalanceUsdCents, 480, 'customer debt 480 before rejected credit refund');
  const rejectedCreditRefund = await api('POST', `/api/sales/${s2.id}/refunds`, {
    clientRequestId: 'refund-sale2-credit-rejected',
    lines: [
      { saleItemId: lineA2.id, qty: 1, restock: true },
      { saleItemId: lineB2.id, qty: 1, restock: false },
    ],
    reasonText: 'رفض رصيد المتجر',
    refundMethod: 'credit',
  });
  eq(rejectedCreditRefund.status, 422, 'store-credit refund → 422', rejectedCreditRefund.data);
  eq(
    errCode(rejectedCreditRefund),
    'STORE_CREDIT_UNSUPPORTED',
    'store-credit refund error code',
  );
  const custAfterRejectedCredit = (await api('GET', '/api/customers')).data?.find(
    (c) => c.id === customerId,
  );
  eq(
    custAfterRejectedCredit?.creditBalanceUsdCents,
    480,
    'rejected credit refund did not increase customer debt',
  );
  eq(
    custAfterRejectedCredit?.loyaltyPoints,
    custBeforeRejectedCredit?.loyaltyPoints,
    'rejected credit refund did not change customer points',
  );
  const afterRejectedCredit = await api('GET', `/api/sales/${s2.id}`);
  eq(afterRejectedCredit.data?.refundState, 'partially_refunded', 'rejected credit refund kept sale state');

  // Return remaining lines with cash → points/status still settle correctly
  const refund2 = await api('POST', `/api/sales/${s2.id}/refunds`, {
    clientRequestId: 'refund-sale2-2',
    lines: [
      { saleItemId: lineA2.id, qty: 1, restock: true },
      { saleItemId: lineB2.id, qty: 1, restock: false },
    ],
    reasonText: 'إرجاع الباقي',
    refundMethod: 'cash',
  });
  eq(refund2.status, 201, 'second refund (cash) → 201', refund2.data);
  eq(refund2.data?.refundMethod, 'cash', 'refund2 method cash');
  eq(refund2.data?.totalDueMinor, 3450 - 985, 'refund2 remaining total 2465');
  eq(refund2.data?.creditUsdCents, 0, 'cash refund records zero customer credit');
  const custAfterRefund2 = (await api('GET', '/api/customers')).data?.find((c) => c.id === customerId);
  eq(custAfterRefund2?.creditBalanceUsdCents, 480, 'cash refund did not change customer debt');
  eq(r1?.pointsReversed, 20, 'partial refund reversed 20 points (roundDiv 69*985/3450)');
  eq(refund2.data?.pointsReversed, 49, 'remaining refund reversed 49 points (69 - 20)');
  eq(custAfterRefund2?.loyaltyPoints, 0, 'customer points deducted and clamped at zero');
  const detail2c = await api('GET', `/api/sales/${s2.id}`);
  eq(detail2c.data?.refundState, 'refunded', 'sale2 refundState refunded');

  // Credit refund without customer is rejected by the same unsupported-method gate.
  const refundNoCust = await api('POST', `/api/sales/${sale4.data.id}/refunds`, {
    clientRequestId: 'refund-nocust-1',
    refundMethod: 'credit',
  });
  eq(refundNoCust.status, 422, 'credit refund without customer → 422');
  eq(errCode(refundNoCust), 'STORE_CREDIT_UNSUPPORTED', 'credit refund no customer code');

  // ShamCash refund confirmation gate
  const shamRefundNoConfirm = await api('POST', `/api/sales/${shamSale.data.id}/refunds`, {
    clientRequestId: 'refund-sham-1',
    refundMethod: 'shamcash',
  });
  eq(shamRefundNoConfirm.status, 422, 'shamcash refund unconfirmed → 422');
  eq(errCode(shamRefundNoConfirm), 'SHAMCASH_REFUND_NOT_CONFIRMED', 'shamcash confirm code');
  const shamRefund = await api('POST', `/api/sales/${shamSale.data.id}/refunds`, {
    clientRequestId: 'refund-sham-2',
    refundMethod: 'shamcash',
    shamcashSentConfirmed: true,
  });
  eq(shamRefund.status, 201, 'shamcash refund confirmed → 201');
  eq(shamRefund.data?.pointsReversed, 0, 'legacy sale points reversal 0');

  // Legacy refund request (no lines, no method) on legacy sale
  const legacyRefund = await api('POST', `/api/sales/${sale5.data.id}/refunds`, {
    clientRequestId: 'refund-legacy-1',
  });
  eq(legacyRefund.status, 201, 'legacy refund request → 201');
  eq(legacyRefund.data?.totalDueMinor, 10000, 'legacy refund total 10000');
  eq(legacyRefund.data?.refundMethod, 'cash', 'legacy refund effective method cash');

  /* ------------------------------------------------------------------ */
  section('Purchase orders');
  const po = await api('POST', '/api/purchase-orders', {
    clientRequestId: 'po-1',
    supplierId: sup1.data.id,
    expectedAt: bizDate,
    notes: 'first order',
    items: [
      { productId: a.id, qty: 10, unit: 'piece', unitCostUsdCents: 600 },
      { productId: b.id, qty: 2, unit: 'dozen', unitCostUsdCents: 10000 },
    ],
  });
  eq(po.status, 201, 'create PO → 201', po.data);
  const poDetail = po.data;
  const poHead = poDetail?.purchaseOrder ?? poDetail;
  const poItems = poDetail?.items ?? [];
  check(/^PO-\d{8}-\d{4}$/.test(poHead?.poNo ?? ''), 'poNo format', poHead?.poNo);
  eq(poHead?.status, 'ordered', 'PO ordered');
  eq(poHead?.totalUsdCents, 26000, 'PO total 26000');
  eq(poItems.length, 2, 'PO two items');
  eq(poItems[1]?.unitFactor, 12, 'PO dozen factor 12');
  const stockA0 = (await api('GET', '/api/products')).data?.find((p) => p.id === a.id)?.onHand;

  const recv1 = await api('POST', `/api/purchase-orders/${poHead.id}/receive`, {
    clientRequestId: 'po-recv-1',
    items: [{ purchaseOrderItemId: poItems[0].id, qty: 4 }],
    note: 'first batch',
  });
  eq(recv1.status, 200, 'receive PO partial → 200', recv1.data);
  const recv1Detail = recv1.data;
  eq((recv1Detail?.purchaseOrder ?? recv1Detail)?.status, 'partial', 'PO partial');
  eq((recv1Detail?.items ?? []).find((i) => i.id === poItems[0].id)?.qtyReceived, 4, 'PO item received 4');
  const stockA1 = (await api('GET', '/api/products')).data?.find((p) => p.id === a.id);
  eq(stockA1?.onHand, stockA0 + 4, 'PO partial receipt added stock 4');
  eq(stockA1?.costUsdCents, 600, 'PO partial receipt latest cost 600');
  eq((recv1Detail?.purchases ?? []).length, 1, 'PO linked purchase created');

  const recv2 = await api('POST', `/api/purchase-orders/${poHead.id}/receive`, {
    clientRequestId: 'po-recv-2',
    items: [
      { purchaseOrderItemId: poItems[0].id, qty: 6 },
      { purchaseOrderItemId: poItems[1].id, qty: 2 },
    ],
  });
  eq(recv2.status, 200, 'receive PO rest → 200', recv2.data);
  eq((recv2.data?.purchaseOrder ?? recv2.data)?.status, 'received', 'PO received');
  check(Boolean((recv2.data?.purchaseOrder ?? recv2.data)?.receivedAt), 'PO receivedAt set');
  // B: -12 (dozen sale) +12 (legacy refund of that sale restocked) +24 (PO 2 dozen)
  const stockBAfterPO = (await api('GET', '/api/products')).data?.find((p) => p.id === b.id)?.onHand;
  eq(stockBAfterPO, stockBBefore + 24, 'PO received B 24 base units');

  // Over-receive on a fresh PO
  const po2 = await api('POST', '/api/purchase-orders', {
    clientRequestId: 'po-2',
    supplierId: sup1.data.id,
    items: [{ productId: a.id, qty: 5, unit: 'piece', unitCostUsdCents: 600 }],
  });
  eq(po2.status, 201, 'create PO 2');
  const po2Head = po2.data?.purchaseOrder ?? po2.data;
  const po2Item = (po2.data?.items ?? [])[0];
  const overRecv = await api('POST', `/api/purchase-orders/${po2Head.id}/receive`, {
    clientRequestId: 'po2-recv-over',
    items: [{ purchaseOrderItemId: po2Item.id, qty: 99 }],
  });
  eq(overRecv.status, 422, 'PO over-receive → 422');
  eq(errCode(overRecv), 'PO_RECEIVE_EXCEEDS', 'PO over-receive code');
  const cancel2 = await api('POST', `/api/purchase-orders/${po2Head.id}/cancel`, {});
  eq(cancel2.status, 200, 'cancel ordered PO → 200');
  eq((cancel2.data?.purchaseOrder ?? cancel2.data)?.status, 'cancelled', 'PO cancelled');
  const recvCancelled = await api('POST', `/api/purchase-orders/${po2Head.id}/receive`, {
    clientRequestId: 'po2-recv-cancelled',
    items: [{ purchaseOrderItemId: po2Item.id, qty: 1 }],
  });
  eq(recvCancelled.status, 409, 'receive cancelled PO → 409');
  eq(errCode(recvCancelled), 'PO_ALREADY_CANCELLED', 'receive cancelled code');

  const supDelBlocked = await api('DELETE', `/api/suppliers/${sup1.data.id}`);
  eq(supDelBlocked.status, 409, 'delete referenced supplier → 409');
  eq(errCode(supDelBlocked), 'SUPPLIER_IN_USE', 'supplier in use code');

  // Purchase edit regression (previously 500 ReferenceError)
  const purchasesList = await api('GET', '/api/purchases');
  eq(purchasesList.status, 200, 'GET purchases');
  check(Array.isArray(purchasesList.data) && purchasesList.data.length >= 2, 'PO receipts appear in purchases ledger', purchasesList.data?.length);
  const linkedPurchase = purchasesList.data[purchasesList.data.length - 1];
  const editPurchase = await api('PATCH', `/api/purchases/${linkedPurchase.id}`, {
    clientRequestId: 'edit-purchase-1',
    supplierId: linkedPurchase.supplierId,
    invoiceRef: linkedPurchase.invoiceRef,
    note: 'edited note',
    receivedDate: String(linkedPurchase.receivedAt ?? '').slice(0, 10) || bizDate,
    lines: (linkedPurchase.lines ?? []).map((l) => ({
      productId: l.productId,
      qty: l.qty,
      unit: l.unit,
      unitCostUsdCents: l.unitCostUsdCents,
    })),
  });
  eq(editPurchase.status, 200, 'PATCH purchase (bug fix) → 200', editPurchase.data);
  check(editPurchase.data?.note === 'edited note' || editPurchase.data?.purchase?.note === 'edited note', 'purchase note updated');

  /* ------------------------------------------------------------------ */
  section('Expenses + reports + CSV');
  const exp = await api('POST', '/api/expenses', {
    clientRequestId: 'exp-1',
    category: 'rent',
    amountMinor: 500,
    currency: 'USD',
    paymentMethod: 'cash',
    note: 'rent test',
  });
  eq(exp.status, 201, 'create expense → 201');
  const expVoid = await api('DELETE', `/api/expenses/${exp.data.id}`, {
    clientRequestId: 'exp-void-1',
    reason: 'mistake',
  });
  eq(expVoid.status, 200, 'void expense → 200');
  check(Boolean(expVoid.data?.voidedAt), 'expense voidedAt set');

  const overview = await api('GET', '/api/reports/overview?days=7');
  eq(overview.status, 200, 'reports overview → 200');
  const ov = overview.data;
  check(ov?.summary && typeof ov.summary.revenue === 'number', 'overview summary revenue');
  eq(ov?.salesSeries?.length, 7, 'overview series 7 days');
  eq(ov?.hourly?.length, 24, 'overview hourly 24');
  check(Array.isArray(ov?.topProducts), 'overview topProducts array');
  check(Array.isArray(ov?.categoryBreakdown), 'overview categoryBreakdown array');
  check(Array.isArray(ov?.paymentBreakdown), 'overview paymentBreakdown array');
  check(ov.summary.revenue === ov.summary.grossSales - ov.summary.refunds, 'overview revenue = gross - refunds', ov.summary);
  check(ov.summary.profit === ov.summary.subtotal - ov.summary.cogs - ov.summary.expenses, 'overview profit formula', ov.summary);
  const methods = new Set((ov?.paymentBreakdown ?? []).map((p) => p.method));
  check(methods.has('card') || methods.has('cash'), 'payment breakdown includes legacy methods', [...methods]);

  const dash = await api('GET', '/api/reports/dashboard');
  eq(dash.status, 200, 'reports dashboard → 200');
  check(dash.data?.today && dash.data?.month, 'dashboard today+month');
  eq(dash.data?.salesSeries?.length, 14, 'dashboard series 14');
  check(Array.isArray(dash.data?.recentSales), 'dashboard recentSales');
  check(Array.isArray(dash.data?.lowStock), 'dashboard lowStock');
  check(typeof dash.data?.inventoryRetailValueUsdCents === 'number', 'dashboard retail value');
  check((dash.data?.totalCustomers ?? 0) >= 1, 'dashboard totalCustomers');

  const daily = await api('GET', `/api/reports/daily?date=${bizDate}`);
  eq(daily.status, 200, 'legacy daily report → 200');
  check(Array.isArray(daily.data?.buckets), 'daily buckets array');
  const profit = await api('GET', `/api/reports/profit?from=${bizDate}&to=${bizDate}`);
  eq(profit.status, 200, 'legacy profit report → 200');

  for (const [type, headerNeedle] of [
    ['products', 'salePriceUsd'],
    ['customers', 'loyaltyPoints'],
    ['sales', 'refundState'],
    ['inventory', 'onHand'],
    ['returns', 'refundMethod'],
    ['expenses', 'amountUsd'],
  ]) {
    const csv = await api('GET', `/api/reports/export.csv?type=${type}`);
    eq(csv.status, 200, `CSV export ${type} → 200`);
    check((csv.headers.get('content-type') ?? '').includes('text/csv'), `CSV ${type} content-type`);
    check(String(csv.text).split(/\r?\n/)[0]?.includes(headerNeedle), `CSV ${type} header has ${headerNeedle}`, String(csv.text).slice(0, 200));
  }

  /* ------------------------------------------------------------------ */
  section('Shifts history + close');
  const cur = await api('GET', '/api/shifts/current');
  eq(cur.status, 200, 'GET current shift again');
  check(cur.data?.open?.id === shiftId, 'current open shift id');
  check(cur.data?.summary?.expectedByCurrency?.USD?.cash > 0, 'live USD expected cash > 0');
  const history = await api('GET', '/api/shifts/history');
  eq(history.status, 200, 'shifts history → 200');
  check(Array.isArray(history.data) && history.data.length === 1, 'history has 1 shift');
  eq(history.data?.[0]?.salesCount >= 1, true, 'history shift salesCount >= 1');
  const close = await api('POST', `/api/shifts/${shiftId}/close`, {
    countedCash: { USD: 50000, SYP: 1000 },
    countedShamCash: { USD: 0, SYP: 0 },
    notes: 'closed test',
  });
  eq(close.status, 200, 'close shift → 200');
  eq(close.data?.status, 'closed', 'shift closed');
  check(close.data?.currencyTotals?.every((c) => c.expectedCashMinor !== null), 'closed shift expected stored');
  const curAfter = await api('GET', '/api/shifts/current');
  eq(curAfter.data?.open, null, 'no open shift after close');
  eq(curAfter.data?.summary, null, 'no summary after close');
  const history2 = await api('GET', '/api/shifts/history');
  eq(history2.data?.[0]?.shift?.status, 'closed', 'history shows closed shift');

  /* ------------------------------------------------------------------ */
  section('DB info + backup + reset');
  const dbinfo = await api('GET', '/api/system/db-info');
  eq(dbinfo.status, 200, 'db-info → 200');
  check(String(dbinfo.data?.path ?? '').endsWith('barhomnz.db'), 'db-info path');
  eq(dbinfo.data?.productCount, 3, 'db-info productCount 3');
  check(dbinfo.data?.salesCount >= 5, 'db-info salesCount');

  const backupList0 = await api('GET', '/api/backup');
  eq(backupList0.status, 200, 'GET backup status');
  check(backupList0.data?.dbPath, 'backup dbPath present');

  const resetBad = await api('POST', '/api/system/reset', { mode: 'clear', password: 'wrong' });
  eq(resetBad.status, 401, 'reset wrong password → 401');
  eq(errCode(resetBad), 'INVALID_CREDENTIALS', 'reset wrong password code');

  const backupDir = backupList0.data?.dir ?? join(dataDir, 'backups');
  const beforeClear = existsSync(backupDir) ? readdirSync(backupDir).length : 0;
  const resetClear = await api('POST', '/api/system/reset', { mode: 'clear', password: 'Ahmad123##' });
  eq(resetClear.status, 200, 'reset clear → 200', resetClear.data);
  check(Boolean(resetClear.data?.backupFile), 'reset returns backupFile');
  const afterClear = existsSync(backupDir) ? readdirSync(backupDir).length : 0;
  check(afterClear > beforeClear, 'reset created safety backup file');
  eq((await api('GET', '/api/products')).data?.length, 0, 'reset clear emptied products');
  eq((await api('GET', '/api/customers')).data?.length, 0, 'reset clear emptied customers');
  eq((await api('GET', '/api/sales')).data?.length, 0, 'reset clear emptied sales');
  eq((await api('GET', '/api/auth/me')).status, 200, 'owner session survives reset');
  const settingsAfter = await api('GET', '/api/settings');
  eq(settingsAfter.data?.cashier_name, 'مدير الاختبار', 'settings survive reset');

  const resetDemo = await api('POST', '/api/system/reset', { mode: 'demo', password: 'Ahmad123##' });
  eq(resetDemo.status, 200, 'reset demo → 200', resetDemo.data);
  const demoProducts = await api('GET', '/api/products');
  eq(demoProducts.data?.length, 10, 'demo seeded 10 products');
  check((await api('GET', '/api/customers')).data?.length === 0, 'demo no longer seeds customers');
  check((await api('GET', '/api/suppliers')).data?.length >= 2, 'demo seeded suppliers');
  const demoKpis = await api('GET', '/api/inventory/kpis');
  eq(demoKpis.status, 200, 'demo inventory kpis');
  // foreign key / integrity check on live DB handle
  const { DatabaseSync } = await import('node:sqlite');
  const checkDb = new DatabaseSync(started.dbPath, { readOnly: true });
  const fk = checkDb.prepare('PRAGMA foreign_key_check').all();
  check(fk.length === 0, 'foreign_key_check clean after full flow', fk);
  const integrity = checkDb.prepare('PRAGMA integrity_check').all();
  check(integrity[0]?.integrity_check === 'ok', 'integrity_check ok after full flow', integrity);
  checkDb.close();
}

try {
  await main();
} catch (err) {
  console.error('\nUNEXPECTED ERROR:', err?.stack ?? err);
  failures.push({ label: 'unexpected error', extra: String(err?.message ?? err) });
} finally {
  try {
    if (serverHandle?.server) {
      await new Promise((resolveClose) => serverHandle.server.close(resolveClose));
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof serverHandle?.db?.close === 'function') serverHandle.db.close();
  } catch {
    /* ignore */
  }
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`\n================ RESULT: ${passed} passed, ${failures.length} failed ================`);
if (failures.length > 0) {
  for (const f of failures) console.log(`- ${f.label} ${f.extra !== undefined ? JSON.stringify(f.extra) : ''}`);
  process.exit(1);
}
process.exit(0);

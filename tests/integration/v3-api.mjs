/**
 * Barhomnz 3.0 end-to-end API integration suite, kept current for 5.1.
 *
 * Starts the bundled local server (`server/dist/main.mjs`) against a fresh
 * temporary data directory, then walks all 10 v3 features through real HTTP:
 * multi-user roles/permissions/audit, product pricing fields + images,
 * promotions + pricing + sales + cross-currency split payments + manager
 * approvals, ESC/POS printing (against a fake TCP printer) + shifts + cash
 * movements + X/Z reports, stocktakes, inventory reports (reorder, dead
 * stock, inventory age + CSV), purchase returns / landed cost / supplier
 * price comparison, and settings validation.
 *
 * 5.1 note: Turkish Lira is retired. Valid catalogs, promotions, sales,
 * drawers, cash movements and X/Z reports use USD/SYP only; the suite also
 * asserts explicit retirement responses for TL settings, rates, prices,
 * payment rows and non-zero TL floats/cash movements.
 *
 * Usage:
 *   npm run server:build && node tests/integration/v3-api.mjs
 *
 * Never touches the real data directory or %APPDATA% database.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const { startServer } = await import('../../server/dist/main.mjs');

const dataDir = mkdtempSync(join(tmpdir(), 'barhomnz-v3-int-'));
process.env.BARHOMNZ_OWNER_USER = 'Ahmad';
process.env.BARHOMNZ_OWNER_PASSWORD = 'Ahmad123##';
const OWNER_USER = 'Ahmad';
const OWNER_PASSWORD = 'Ahmad123##';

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
function deepEq(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  check(ok, label, ok ? undefined : { actual, expected });
}
function section(name) {
  console.log(`\n== ${name} ==`);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const logLines = [];
let serverHandle = null;
let base = '';
const state = { cookie: '' };

async function api(method, path, body, opts = {}) {
  const headers = { Origin: base };
  const useCookie = opts.cookie === undefined ? state.cookie : opts.cookie;
  if (useCookie) headers.Cookie = useCookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const init = {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
  if (opts.timeoutMs) init.signal = AbortSignal.timeout(opts.timeoutMs);
  const res = await fetch(base + path, init);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
}

async function apiRaw(method, path, body, opts = {}) {
  const headers = { Origin: base };
  const useCookie = opts.cookie === undefined ? state.cookie : opts.cookie;
  if (useCookie) headers.Cookie = useCookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const init = {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
  if (opts.timeoutMs) init.signal = AbortSignal.timeout(opts.timeoutMs);
  const res = await fetch(base + path, init);
  const bytes = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, bytes };
}

function errCode(res) {
  return res.data?.error?.code ?? null;
}

async function loginAs(username, password) {
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  let cookie = '';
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
  return { status: res.status, data, cookie, headers: res.headers };
}

/* ------------------------------------------------------------------ */
/* Fake TCP ESC/POS printer                                           */
/* ------------------------------------------------------------------ */

const printer = { server: null, port: 0, connections: [] };

function startFakePrinter() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer((socket) => {
      const entry = { chunks: [], done: false };
      printer.connections.push(entry);
      socket.on('data', (chunk) => entry.chunks.push(Buffer.from(chunk)));
      socket.on('end', () => {
        entry.done = true;
        try {
          socket.end();
        } catch {
          /* ignore */
        }
      });
      socket.on('error', () => {
        entry.done = true;
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      printer.server = server;
      printer.port = server.address().port;
      resolvePort(printer.port);
    });
  });
}

async function waitForPrinterConnections(fromIndex, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const fresh = printer.connections.slice(fromIndex);
    if (fresh.length > 0 && fresh.every((c) => c.done && c.chunks.length > 0)) break;
    await sleep(15);
  }
  await sleep(25);
  return printer.connections.slice(fromIndex).map((c) => Buffer.concat(c.chunks));
}

function bufHas(buf, bytes) {
  return buf.indexOf(Buffer.from(bytes)) !== -1;
}
const ESC_INIT = [0x1b, 0x40];
const CUT_BYTES = [0x1d, 0x56, 0x66, 0x00];
const KICK_BYTES = [0x1b, 0x70, 0x00, 0x19, 0xfa];

/* ------------------------------------------------------------------ */
/* Small helpers                                                      */
/* ------------------------------------------------------------------ */

function readPurchaseItems(purchaseId) {
  const db = new DatabaseSync(serverHandle.dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT id, product_id, qty FROM purchase_items WHERE purchase_id = ? ORDER BY id ASC')
      .all(purchaseId);
  } finally {
    db.close();
  }
}

function readSaleRow(saleId) {
  const db = new DatabaseSync(serverHandle.dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT id, receipt_no, receipt_snapshot, promotions_snapshot, promo_discount_payment_minor, promo_discount_usd_cents FROM sales WHERE id = ?')
      .get(saleId);
  } finally {
    db.close();
  }
}

async function getProducts() {
  const res = await api('GET', '/api/products?active=all');
  return { res, list: Array.isArray(res.data) ? res.data : [] };
}

async function findProduct(id) {
  const { list } = await getProducts();
  return list.find((p) => p.id === id) ?? null;
}

async function main() {
  const printerPort = await startFakePrinter();
  console.log(`Fake printer TCP listening on 127.0.0.1:${printerPort}`);

  const started = await startServer({
    dataDir,
    port: 0,
    distDir: join(ROOT, 'dist'),
    log: (m) => logLines.push(String(m)),
  });
  serverHandle = started;
  base = `http://127.0.0.1:${started.port}`;
  console.log(`Server: ${base}  data: ${dataDir}`);

  const S = {};
  const cookies = {};

  /* ================================================================== */
  section('Auth — owner login + /api/auth/me');
  /* ================================================================== */
  const unauth = await api('GET', '/api/products', undefined, { cookie: null });
  eq(unauth.status, 401, 'unauthenticated products → 401');

  const badLogin = await api('POST', '/api/auth/login', { username: OWNER_USER, password: 'wrong' }, { cookie: null });
  eq(badLogin.status, 401, 'wrong password → 401');
  eq(errCode(badLogin), 'INVALID_CREDENTIALS', 'wrong password code INVALID_CREDENTIALS');

  const ownerLogin = await loginAs(OWNER_USER, OWNER_PASSWORD);
  eq(ownerLogin.status, 200, 'owner login → 200');
  check(ownerLogin.cookie.startsWith('bh_session='), 'owner session cookie set');
  cookies.owner = ownerLogin.cookie;
  state.cookie = cookies.owner;
  eq(ownerLogin.data?.username, OWNER_USER, 'login response username');
  eq(ownerLogin.data?.role, 'owner', 'login response role owner');
  check(Array.isArray(ownerLogin.data?.permissions) && ownerLogin.data.permissions.includes('*'), 'login response permissions includes *', ownerLogin.data?.permissions);
  check(typeof ownerLogin.data?.maxDiscountPercent === 'number', 'login response maxDiscountPercent number', ownerLogin.data?.maxDiscountPercent);

  const me = await api('GET', '/api/auth/me');
  eq(me.status, 200, 'auth/me → 200');
  eq(me.data?.username, OWNER_USER, 'auth/me username');
  eq(me.data?.role, 'owner', 'auth/me role owner');
  check(Array.isArray(me.data?.permissions) && me.data.permissions.includes('*'), 'auth/me permissions includes *', me.data?.permissions);
  check(typeof me.data?.maxDiscountPercent === 'number', 'auth/me maxDiscountPercent number');

  const health = await api('GET', '/api/health');
  eq(health.status, 200, 'legacy health → 200');
  eq(health.data?.ok, true, 'legacy health ok true');

  /* ================================================================== */
  section('Settings — v3 defaults + validation + persistence');
  /* ================================================================== */
  const settings0 = await api('GET', '/api/settings');
  eq(settings0.status, 200, 'GET settings → 200');
  // Includes retired TL keys: legacy rows remain readable through GET even
  // though new writes to them are rejected (asserted below).
  const v3Defaults = [
    'printer_enabled', 'printer_connection', 'printer_host', 'printer_port',
    'printer_name', 'printer_encoding', 'printer_codepage', 'printer_cols',
    'auto_print_receipt', 'auto_open_drawer', 'print_copies', 'receipt_show_qr',
    'label_width_mm', 'label_height_mm', 'blind_shift_close',
    'cash_denom_usd', 'cash_denom_tl', 'cash_denom_syp',
    'reorder_lead_days', 'reorder_cover_days', 'dead_stock_days',
    'rounding_step_tl', 'rounding_step_syp', 'label_show_cost',
  ];
  for (const key of v3Defaults) {
    check(typeof settings0.data?.[key] === 'string', `settings has v3 default string ${key}`, settings0.data?.[key]);
  }
  eq(settings0.data?.printer_enabled, '0', 'default printer_enabled 0');
  eq(settings0.data?.printer_connection, 'network', 'default printer_connection network');
  eq(settings0.data?.printer_port, '9100', 'default printer_port 9100');
  eq(settings0.data?.printer_encoding, 'cp1256', 'default printer_encoding cp1256');
  eq(settings0.data?.printer_cols, '42', 'default printer_cols 42');
  eq(settings0.data?.print_copies, '1', 'default print_copies 1');
  eq(settings0.data?.label_width_mm, '40', 'default label_width_mm 40');
  eq(settings0.data?.label_height_mm, '30', 'default label_height_mm 30');
  eq(settings0.data?.reorder_lead_days, '7', 'default reorder_lead_days 7');
  eq(settings0.data?.reorder_cover_days, '14', 'default reorder_cover_days 14');
  eq(settings0.data?.dead_stock_days, '60', 'default dead_stock_days 60');
  check(String(settings0.data?.cash_denom_usd ?? '').startsWith('10000,5000,2000'), 'default cash_denom_usd list', settings0.data?.cash_denom_usd);

  // Workshop settings used by the rest of the run.
  const initSettings = await api('PUT', '/api/settings', {
    values: {
      tax_rate_bp: '0',
      tax_inclusive: '0',
      low_stock_threshold: '0',
      loyalty_earn_rate: '0',
      loyalty_point_value_usd_cents: '1',
      default_currency: 'USD',
      shop_name_en: 'Barhomnz V3 Test Shop',
      shop_name_ar: 'Barhomnz V3 Test Shop AR',
      shop_phone: '0900000000',
      tax_number: 'TAX-V3-001',
      receipt_footer: 'Thanks for shopping V3',
    },
  });
  eq(initSettings.status, 200, 'PUT initial settings → 200');
  eq(initSettings.data?.shop_name_en, 'Barhomnz V3 Test Shop', 'settings shop_name_en saved');
  eq(initSettings.data?.tax_rate_bp, '0', 'settings tax_rate_bp saved');

  const invalidSettings = [
    [{ printer_port: 'abc' }, 422, 'printer_port abc'],
    [{ printer_port: '99999' }, 422, 'printer_port 99999'],
    [{ printer_port: '0' }, 422, 'printer_port 0'],
    [{ printer_connection: 'wifi' }, 422, 'printer_connection wifi'],
    [{ printer_encoding: 'ascii' }, 422, 'printer_encoding ascii'],
    [{ printer_codepage: '999' }, 422, 'printer_codepage 999'],
    [{ printer_cols: '20' }, 422, 'printer_cols 20'],
    [{ printer_cols: '99' }, 422, 'printer_cols 99'],
    [{ print_copies: '9' }, 422, 'print_copies 9'],
    [{ printer_enabled: '2' }, 422, 'printer_enabled 2'],
    [{ auto_print_receipt: 'yes' }, 422, 'auto_print_receipt yes'],
    [{ blind_shift_close: 'true' }, 422, 'blind_shift_close true'],
    [{ cash_denom_usd: '1,0,-2' }, 422, 'cash_denom_usd negative'],
    [{ cash_denom_usd: '1,a' }, 422, 'cash_denom_usd letter'],
    [{ cash_denom_syp: Array.from({ length: 31 }, (_, i) => String(i + 1)).join(',') }, 422, 'cash_denom_syp 31 items'],
    [{ dead_stock_days: '0' }, 422, 'dead_stock_days 0'],
    [{ dead_stock_days: '3651' }, 422, 'dead_stock_days 3651'],
    [{ label_width_mm: '5' }, 422, 'label_width_mm 5'],
    [{ label_height_mm: '5' }, 422, 'label_height_mm 5'],
    [{ reorder_lead_days: '400' }, 422, 'reorder_lead_days 400'],
    [{ printer_host: 'h'.repeat(121) }, 422, 'printer_host too long'],
  ];
  for (const [values, expectedStatus, name] of invalidSettings) {
    const r = await api('PUT', '/api/settings', { values });
    eq(r.status, expectedStatus, `settings invalid ${name} → ${expectedStatus}`);
    eq(errCode(r), 'VALIDATION_ERROR', `settings invalid ${name} code`);
  }
  // Turkish Lira was retired in 4.1: new writes of the TL-only settings are
  // rejected with 422 UNSUPPORTED_CURRENCY (not a generic validation error),
  // and legacy stored rows stay readable and untouched.
  const legacyBeforeRetired = await api('GET', '/api/settings');
  for (const [values, name] of [
    [{ cash_denom_tl: '' }, 'cash_denom_tl empty'],
    [{ cash_denom_tl: '1000,500' }, 'cash_denom_tl value'],
    [{ rounding_step_tl: '-5' }, 'rounding_step_tl -5'],
    [{ rounding_step_tl: '0' }, 'rounding_step_tl 0'],
  ]) {
    const r = await api('PUT', '/api/settings', { values });
    eq(r.status, 422, `settings retired ${name} → 422`);
    eq(errCode(r), 'UNSUPPORTED_CURRENCY', `settings retired ${name} code UNSUPPORTED_CURRENCY`);
    check(
      Array.isArray(r.data?.error?.details?.keys) && r.data.error.details.keys.includes(Object.keys(values)[0]),
      `settings retired ${name} details.keys`,
      r.data,
    );
  }
  const retiredDefaultCurrency = await api('PUT', '/api/settings', { values: { default_currency: 'TL' } });
  eq(retiredDefaultCurrency.status, 422, 'settings retired default_currency TL → 422');
  eq(errCode(retiredDefaultCurrency), 'UNSUPPORTED_CURRENCY', 'settings retired default_currency TL code UNSUPPORTED_CURRENCY');
  eq(retiredDefaultCurrency.data?.error?.details?.key, 'default_currency', 'settings retired default_currency TL details.key');
  const legacyAfterRetired = await api('GET', '/api/settings');
  eq(legacyAfterRetired.data?.cash_denom_tl, legacyBeforeRetired.data?.cash_denom_tl, 'retired cash_denom_tl legacy value readable and unchanged');
  eq(legacyAfterRetired.data?.rounding_step_tl, legacyBeforeRetired.data?.rounding_step_tl, 'retired rounding_step_tl legacy value readable and unchanged');
  eq(legacyAfterRetired.data?.default_currency, 'USD', 'rejected default_currency TL left current setting unchanged');
  const unknownKey = await api('PUT', '/api/settings', { values: { totally_unknown_v3: '1' } });
  eq(unknownKey.status, 400, 'settings unknown key → 400');
  eq(errCode(unknownKey), 'VALIDATION_ERROR', 'settings unknown key code');
  check(
    Array.isArray(unknownKey.data?.error?.details?.unknownKeys) &&
      unknownKey.data.error.details.unknownKeys.includes('totally_unknown_v3'),
    'settings unknown key details.unknownKeys',
    unknownKey.data,
  );
  const badAtomic = await api('PUT', '/api/settings', { values: { printer_cols: '44', printer_port: 'abc' } });
  eq(badAtomic.status, 422, 'settings mixed valid+invalid → 422');
  const afterBad = await api('GET', '/api/settings');
  eq(afterBad.data?.printer_cols, '42', 'rejected settings write was atomic (printer_cols unchanged)');

  const validSettings = await api('PUT', '/api/settings', {
    values: {
      printer_cols: '42',
      label_width_mm: '50',
      label_height_mm: '40',
      dead_stock_days: '60',
      cash_denom_usd: ' 1000 , 500 , 100 ',
      cash_denom_syp: '5000,1000',
      rounding_step_syp: '0',
      reorder_lead_days: '7',
      reorder_cover_days: '14',
    },
  });
  eq(validSettings.status, 200, 'PUT valid v3 settings → 200');
  eq(validSettings.data?.label_width_mm, '50', 'valid settings label_width_mm saved');
  eq(validSettings.data?.label_height_mm, '40', 'valid settings label_height_mm saved');
  eq(validSettings.data?.cash_denom_usd, '1000,500,100', 'cash_denom_usd normalized without spaces');
  eq(validSettings.data?.cash_denom_syp, '5000,1000', 'cash_denom_syp saved');
  eq(validSettings.data?.reorder_lead_days, '7', 'reorder_lead_days saved');
  const getSettingsAfterValid = await api('GET', '/api/settings');
  eq(getSettingsAfterValid.data?.cash_denom_usd, '1000,500,100', 'GET settings reflects normalized cash_denom_usd');
  eq(getSettingsAfterValid.data?.label_width_mm, '50', 'GET settings reflects label_width_mm');
  eq(getSettingsAfterValid.data?.cash_denom_tl, legacyBeforeRetired.data?.cash_denom_tl, 'valid settings write does not overwrite legacy cash_denom_tl');
  eq(getSettingsAfterValid.data?.rounding_step_tl, legacyBeforeRetired.data?.rounding_step_tl, 'valid settings write does not overwrite legacy rounding_step_tl');
  check(Object.values(getSettingsAfterValid.data ?? {}).every((v) => typeof v === 'string'), 'all settings values serialized as strings');

  /* ================================================================== */
  section('Users / roles / permissions');
  /* ================================================================== */
  const createMgr = await api('POST', '/api/users', {
    username: 'v3mgr',
    password: 'Manager123##',
    role: 'manager',
    maxDiscountPercent: 100,
    approvalPin: '4321',
  });
  eq(createMgr.status, 201, 'create manager → 201');
  eq(createMgr.data?.username, 'v3mgr', 'manager username');
  eq(createMgr.data?.role, 'manager', 'manager role');
  eq(createMgr.data?.active, true, 'manager active');
  eq(createMgr.data?.hasApprovalPin, true, 'manager hasApprovalPin true');
  eq(createMgr.data?.maxDiscountPercent, 100, 'manager maxDiscountPercent');
  S.managerId = createMgr.data?.id;

  const createCashier = await api('POST', '/api/users', {
    username: 'v3cash',
    password: 'Cashier123##',
    role: 'cashier',
    maxDiscountPercent: 5,
  });
  eq(createCashier.status, 201, 'create cashier → 201');
  eq(createCashier.data?.role, 'cashier', 'cashier role');
  eq(createCashier.data?.maxDiscountPercent, 5, 'cashier maxDiscountPercent 5');
  eq(createCashier.data?.hasApprovalPin, false, 'cashier hasApprovalPin false');
  S.cashierId = createCashier.data?.id;

  const createStock = await api('POST', '/api/users', {
    username: 'v3stock',
    password: 'Stock12345##',
    role: 'stockkeeper',
  });
  eq(createStock.status, 201, 'create stockkeeper → 201');
  eq(createStock.data?.role, 'stockkeeper', 'stockkeeper role');
  S.stockId = createStock.data?.id;

  const createTemp = await api('POST', '/api/users', {
    username: 'v3temp',
    password: 'Temp12345##',
    role: 'cashier',
  });
  eq(createTemp.status, 201, 'create temp user → 201');
  S.tempId = createTemp.data?.id;

  const dupUser = await api('POST', '/api/users', { username: 'v3mgr', password: 'Another123##', role: 'cashier' });
  eq(dupUser.status, 409, 'duplicate username → 409');
  eq(errCode(dupUser), 'USERNAME_TAKEN', 'duplicate username code USERNAME_TAKEN');
  const dupCase = await api('POST', '/api/users', { username: 'V3MGR', password: 'Another123##', role: 'cashier' });
  eq(dupCase.status, 409, 'duplicate username case-insensitive → 409');

  const badRole = await api('POST', '/api/users', { username: 'v3bad1', password: 'Password123##', role: 'boss' });
  check(badRole.status === 400 || badRole.status === 422, 'bad role → 400/422', badRole.status);
  eq(errCode(badRole), 'VALIDATION_ERROR', 'bad role code');
  const shortPass = await api('POST', '/api/users', { username: 'v3bad2', password: 'short', role: 'cashier' });
  check(shortPass.status === 400 || shortPass.status === 422, 'short password → 400/422', shortPass.status);
  eq(errCode(shortPass), 'VALIDATION_ERROR', 'short password code');
  for (const [pin, label] of [['12ab', 'letters'], ['123', 'too short'], ['123456789', 'too long']]) {
    const badPin = await api('POST', '/api/users', { username: `v3badpin-${label}`, password: 'Password123##', role: 'manager', approvalPin: pin });
    check(badPin.status === 400 || badPin.status === 422, `bad approvalPin (${label}) → 400/422`, badPin.status);
    eq(errCode(badPin), 'VALIDATION_ERROR', `bad approvalPin (${label}) code`);
  }
  const badDiscount = await api('POST', '/api/users', { username: 'v3bad3', password: 'Password123##', role: 'cashier', maxDiscountPercent: 101 });
  check(badDiscount.status === 400 || badDiscount.status === 422, 'maxDiscountPercent 101 → 400/422');
  const emptyName = await api('POST', '/api/users', { username: '   ', password: 'Password123##', role: 'cashier' });
  check(emptyName.status === 400 || emptyName.status === 422, 'empty username → 400/422');

  const usersList = await api('GET', '/api/users');
  eq(usersList.status, 200, 'GET users → 200');
  check(Array.isArray(usersList.data) && usersList.data.length >= 5, 'users list has owner + created users', usersList.data?.length);
  const userKeys = new Set();
  for (const row of usersList.data ?? []) for (const k of Object.keys(row)) userKeys.add(k);
  for (const forbidden of ['password_hash', 'passwordHash', 'approval_pin_hash', 'approvalPinHash', 'password', 'approvalPin']) {
    check(!userKeys.has(forbidden), `users list hides ${forbidden}`);
  }
  check(!/pbkdf2|password_hash|approval_pin_hash/i.test(usersList.text), 'users list JSON contains no hash material');
  const listManager = usersList.data?.find((u) => u.username === 'v3mgr');
  eq(listManager?.hasApprovalPin, true, 'users list manager hasApprovalPin true');
  const listCashier = usersList.data?.find((u) => u.username === 'v3cash');
  eq(listCashier?.hasApprovalPin, false, 'users list cashier hasApprovalPin false');
  eq(listCashier?.active, true, 'users list cashier active true');
  const ownerRow = usersList.data?.find((u) => u.username === OWNER_USER);
  check(ownerRow && ownerRow.role === 'owner', 'users list includes owner');
  S.ownerId = ownerRow?.id;

  // Patch maxDiscountPercent and back.
  const patchDiscount = await api('PATCH', `/api/users/${S.cashierId}`, { maxDiscountPercent: 7 });
  eq(patchDiscount.status, 200, 'PATCH cashier maxDiscountPercent → 200');
  eq(patchDiscount.data?.maxDiscountPercent, 7, 'cashier maxDiscountPercent 7');
  const patchDiscountBack = await api('PATCH', `/api/users/${S.cashierId}`, { maxDiscountPercent: 5 });
  eq(patchDiscountBack.data?.maxDiscountPercent, 5, 'cashier maxDiscountPercent back to 5');

  // Approval PIN clear + set again.
  const clearPin = await api('PATCH', `/api/users/${S.managerId}`, { approvalPin: null });
  eq(clearPin.status, 200, 'PATCH manager approvalPin null → 200');
  eq(clearPin.data?.hasApprovalPin, false, 'manager hasApprovalPin false after clear');
  const badPinPatch = await api('PATCH', `/api/users/${S.managerId}`, { approvalPin: 'abc' });
  check(badPinPatch.status === 400 || badPinPatch.status === 422, 'PATCH bad approvalPin → 400/422');
  const setPin = await api('PATCH', `/api/users/${S.managerId}`, { approvalPin: '4321' });
  eq(setPin.status, 200, 'PATCH manager approvalPin 4321 → 200');
  eq(setPin.data?.hasApprovalPin, true, 'manager hasApprovalPin true after set');
  const patchMissing = await api('PATCH', '/api/users/999999', { active: false });
  eq(patchMissing.status, 404, 'PATCH missing user → 404');
  eq(errCode(patchMissing), 'USER_NOT_FOUND', 'PATCH missing user code');

  // Temp user lifecycle: inactive login, inactive session, role change, password rotation.
  const tempLogin1 = await loginAs('v3temp', 'Temp12345##');
  eq(tempLogin1.status, 200, 'temp user initial login → 200');
  const deactivateTemp = await api('PATCH', `/api/users/${S.tempId}`, { active: false });
  eq(deactivateTemp.status, 200, 'deactivate temp user → 200');
  eq(deactivateTemp.data?.active, false, 'temp user active false');
  const inactiveLogin = await loginAs('v3temp', 'Temp12345##');
  eq(inactiveLogin.status, 401, 'inactive user login → 401');
  eq(errCode(inactiveLogin), 'INVALID_CREDENTIALS', 'inactive login code INVALID_CREDENTIALS');
  const inactiveMe = await api('GET', '/api/auth/me', undefined, { cookie: tempLogin1.cookie });
  eq(inactiveMe.status, 401, 'inactive user existing session /me → 401');
  const inactiveReq = await api('GET', '/api/products', undefined, { cookie: tempLogin1.cookie });
  eq(inactiveReq.status, 401, 'inactive user existing session request → 401');

  const patchRole = await api('PATCH', `/api/users/${S.tempId}`, { role: 'stockkeeper', maxDiscountPercent: 15 });
  eq(patchRole.status, 200, 'PATCH temp user role stockkeeper → 200');
  eq(patchRole.data?.role, 'stockkeeper', 'temp user role stockkeeper');
  eq(patchRole.data?.maxDiscountPercent, 15, 'temp user maxDiscountPercent 15');
  const patchPass = await api('PATCH', `/api/users/${S.tempId}`, { password: 'NewTemp12345##' });
  eq(patchPass.status, 200, 'PATCH temp user password → 200');
  const reactivate = await api('PATCH', `/api/users/${S.tempId}`, { active: true });
  eq(reactivate.data?.active, true, 'reactivate temp user');
  const oldPassLogin = await loginAs('v3temp', 'Temp12345##');
  eq(oldPassLogin.status, 401, 'old password login after patch → 401');
  const newPassLogin = await loginAs('v3temp', 'NewTemp12345##');
  eq(newPassLogin.status, 200, 'new password login → 200');
  const tempMe = await api('GET', '/api/auth/me', undefined, { cookie: newPassLogin.cookie });
  eq(tempMe.data?.role, 'stockkeeper', 'temp user /me role stockkeeper');
  eq(tempMe.data?.maxDiscountPercent, 15, 'temp user /me maxDiscountPercent 15');
  // Rotate again to prove the existing session is revoked.
  const rotatePass = await api('PATCH', `/api/users/${S.tempId}`, { password: 'Temp12345##' });
  eq(rotatePass.status, 200, 'rotate temp user password back → 200');
  const revokedMe = await api('GET', '/api/auth/me', undefined, { cookie: newPassLogin.cookie });
  eq(revokedMe.status, 401, 'password patch revokes existing session → 401');
  const finalTempLogin = await loginAs('v3temp', 'Temp12345##');
  eq(finalTempLogin.status, 200, 'rotated password login → 200');

  // Last owner protection.
  const deactivateOwner = await api('PATCH', `/api/users/${S.ownerId}`, { active: false });
  eq(deactivateOwner.status, 422, 'deactivate last owner → 422');
  eq(errCode(deactivateOwner), 'LAST_OWNER', 'deactivate last owner code LAST_OWNER');
  const demoteOwner = await api('PATCH', `/api/users/${S.ownerId}`, { role: 'manager' });
  eq(demoteOwner.status, 422, 'demote last owner → 422');
  eq(errCode(demoteOwner), 'LAST_OWNER', 'demote last owner code LAST_OWNER');
  const ownerStill = await api('GET', '/api/auth/me');
  eq(ownerStill.data?.role, 'owner', 'owner still owner after LAST_OWNER rejections');

  // Log in the three role users.
  const mgrLogin = await loginAs('v3mgr', 'Manager123##');
  eq(mgrLogin.status, 200, 'manager login → 200');
  eq(mgrLogin.data?.role, 'manager', 'manager login role');
  check(Array.isArray(mgrLogin.data?.permissions) && mgrLogin.data.permissions.includes('refunds_manage') && !mgrLogin.data.permissions.includes('users_manage'), 'manager permissions matrix', mgrLogin.data?.permissions);
  cookies.manager = mgrLogin.cookie;
  const cashLogin = await loginAs('v3cash', 'Cashier123##');
  eq(cashLogin.status, 200, 'cashier login → 200');
  eq(cashLogin.data?.role, 'cashier', 'cashier login role');
  eq(cashLogin.data?.maxDiscountPercent, 5, 'cashier login maxDiscountPercent 5');
  deepEq(cashLogin.data?.permissions, ['pos_sell', 'sales_view', 'shifts_view', 'shifts_manage'], 'cashier permissions list');
  cookies.cashier = cashLogin.cookie;
  const stockLogin = await loginAs('v3stock', 'Stock12345##');
  eq(stockLogin.status, 200, 'stockkeeper login → 200');
  eq(stockLogin.data?.role, 'stockkeeper', 'stockkeeper login role');
  cookies.stock = stockLogin.cookie;

  const cashMe = await api('GET', '/api/auth/me', undefined, { cookie: cookies.cashier });
  eq(cashMe.data?.role, 'cashier', 'cashier /me role');
  eq(cashMe.data?.maxDiscountPercent, 5, 'cashier /me maxDiscountPercent');
  check(Array.isArray(cashMe.data?.permissions) && !cashMe.data.permissions.includes('*'), 'cashier permissions no *');

  /* ================================================================== */
  section('Permission matrix over HTTP');
  /* ================================================================== */
  async function forbid(method, path, cookie, body, label) {
    const r = await api(method, path, body, { cookie });
    eq(r.status, 403, `${label} → 403`);
    eq(errCode(r), 'FORBIDDEN', `${label} code FORBIDDEN`);
  }
  const tinyBody = {};

  // Cashier denials.
  await forbid('GET', '/api/users', cookies.cashier, undefined, 'cashier GET /api/users');
  await forbid('POST', '/api/users', cookies.cashier, { username: 'x', password: 'Password123##', role: 'cashier' }, 'cashier POST /api/users');
  await forbid('GET', '/api/audit', cookies.cashier, undefined, 'cashier GET /api/audit');
  await forbid('GET', '/api/audit/export.csv', cookies.cashier, undefined, 'cashier GET /api/audit/export.csv');
  await forbid('PUT', '/api/settings', cookies.cashier, { values: {} }, 'cashier PUT /api/settings');
  await forbid('GET', '/api/reports/reorder', cookies.cashier, undefined, 'cashier GET /api/reports/reorder');
  await forbid('GET', '/api/reports/dead-stock', cookies.cashier, undefined, 'cashier GET /api/reports/dead-stock');
  await forbid('GET', '/api/reports/inventory-age', cookies.cashier, undefined, 'cashier GET /api/reports/inventory-age');
  await forbid('POST', '/api/products', cookies.cashier, { sku: 'X', nameEn: 'X', costUsdCents: 1 }, 'cashier POST /api/products');
  await forbid('POST', '/api/categories', cookies.cashier, { nameEn: 'X' }, 'cashier POST /api/categories');
  await forbid('POST', '/api/promotions', cookies.cashier, { name: 'X', type: 'percent_off', percentBp: 500 }, 'cashier POST /api/promotions');
  await forbid('POST', '/api/purchases', cookies.cashier, tinyBody, 'cashier POST /api/purchases');
  await forbid('GET', '/api/purchases', cookies.cashier, undefined, 'cashier GET /api/purchases');
  await forbid('GET', '/api/stocktakes', cookies.cashier, undefined, 'cashier GET /api/stocktakes');
  await forbid('POST', '/api/stocktakes', cookies.cashier, tinyBody, 'cashier POST /api/stocktakes');
  await forbid('GET', '/api/inventory/movements', cookies.cashier, undefined, 'cashier GET /api/inventory/movements');
  await forbid('GET', '/api/supplier-prices', cookies.cashier, undefined, 'cashier GET /api/supplier-prices');
  await forbid('GET', '/api/purchase-returns', cookies.cashier, undefined, 'cashier GET /api/purchase-returns');
  await forbid('GET', '/api/system/db-info', cookies.cashier, undefined, 'cashier GET /api/system/db-info');

  // Cashier allowed.
  eq((await api('GET', '/api/products', undefined, { cookie: cookies.cashier })).status, 200, 'cashier GET /api/products → 200');
  eq((await api('GET', '/api/categories', undefined, { cookie: cookies.cashier })).status, 200, 'cashier GET /api/categories → 200');
  eq((await api('GET', '/api/sales', undefined, { cookie: cookies.cashier })).status, 200, 'cashier GET /api/sales → 200');
  eq((await api('GET', '/api/returns', undefined, { cookie: cookies.cashier })).status, 200, 'cashier GET /api/returns → 200');
  eq((await api('GET', '/api/shifts/current', undefined, { cookie: cookies.cashier })).status, 200, 'cashier GET /api/shifts/current → 200');
  eq((await api('GET', '/api/promotions', undefined, { cookie: cookies.cashier })).status, 200, 'cashier GET /api/promotions → 200');
  eq((await api('GET', '/api/rates', undefined, { cookie: cookies.cashier })).status, 200, 'cashier GET /api/rates → 200');
  eq((await api('GET', '/api/settings', undefined, { cookie: cookies.cashier })).status, 200, 'cashier GET /api/settings → 200');

  // Stockkeeper denials + allowed.
  await forbid('GET', '/api/sales', cookies.stock, undefined, 'stockkeeper GET /api/sales');
  await forbid('POST', '/api/sales', cookies.stock, tinyBody, 'stockkeeper POST /api/sales');
  await forbid('PUT', '/api/settings', cookies.stock, { values: {} }, 'stockkeeper PUT /api/settings');
  await forbid('GET', '/api/users', cookies.stock, undefined, 'stockkeeper GET /api/users');
  await forbid('GET', '/api/audit', cookies.stock, undefined, 'stockkeeper GET /api/audit');
  await forbid('GET', '/api/reports/reorder', cookies.stock, undefined, 'stockkeeper GET /api/reports/reorder');
  await forbid('GET', '/api/shifts/current', cookies.stock, undefined, 'stockkeeper GET /api/shifts/current');
  await forbid('GET', '/api/cash-movements', cookies.stock, undefined, 'stockkeeper GET /api/cash-movements');
  await forbid('POST', '/api/promotions', cookies.stock, { name: 'X', type: 'percent_off', percentBp: 500 }, 'stockkeeper POST /api/promotions');
  eq((await api('GET', '/api/products', undefined, { cookie: cookies.stock })).status, 200, 'stockkeeper GET /api/products → 200');
  eq((await api('GET', '/api/purchases', undefined, { cookie: cookies.stock })).status, 200, 'stockkeeper GET /api/purchases → 200');
  eq((await api('GET', '/api/suppliers', undefined, { cookie: cookies.stock })).status, 200, 'stockkeeper GET /api/suppliers → 200');
  eq((await api('GET', '/api/stocktakes', undefined, { cookie: cookies.stock })).status, 200, 'stockkeeper GET /api/stocktakes → 200');
  eq((await api('GET', '/api/inventory/movements', undefined, { cookie: cookies.stock })).status, 200, 'stockkeeper GET /api/inventory/movements → 200');
  eq((await api('GET', '/api/supplier-prices', undefined, { cookie: cookies.stock })).status, 200, 'stockkeeper GET /api/supplier-prices → 200');
  eq((await api('GET', '/api/purchase-returns', undefined, { cookie: cookies.stock })).status, 200, 'stockkeeper GET /api/purchase-returns → 200');
  // Stockkeeper may create a product (products_manage).
  const stockProd = await api(
    'POST',
    '/api/products',
    { sku: 'V3-STK-TMP', nameEn: 'V3 Stockkeeper Temp', costUsdCents: 10, salePriceUsdCents: 20, onHand: 0 },
    { cookie: cookies.stock },
  );
  eq(stockProd.status, 201, 'stockkeeper POST /api/products → 201');
  const stockProdDel = await api('DELETE', `/api/products/${stockProd.data.id}`, undefined, { cookie: cookies.stock });
  // Product deletion is expected to succeed for stockkeeper (products_manage).
  // NOTE: currently fails with 500 INTERNAL_ERROR — product_units rows keep a
  // non-cascading FK to products and onRequestDelete never removes them.
  check(
    stockProdDel.status === 200,
    'stockkeeper DELETE /api/products → 200',
    { status: stockProdDel.status, body: stockProdDel.data, productId: stockProd.data?.id },
  );

  // Manager denials + allowed.
  await forbid('GET', '/api/users', cookies.manager, undefined, 'manager GET /api/users');
  await forbid('POST', '/api/users', cookies.manager, tinyBody, 'manager POST /api/users');
  await forbid('POST', '/api/system/reset', cookies.manager, { mode: 'clear', password: 'x' }, 'manager POST /api/system/reset');
  await forbid('POST', '/api/backup/restore', cookies.manager, undefined, 'manager POST /api/backup/restore');
  await forbid('POST', '/api/backup/delete', cookies.manager, { file: 'x' }, 'manager POST /api/backup/delete');
  eq((await api('GET', '/api/reports/reorder', undefined, { cookie: cookies.manager })).status, 200, 'manager GET /api/reports/reorder → 200');
  eq((await api('GET', '/api/audit', undefined, { cookie: cookies.manager })).status, 200, 'manager GET /api/audit → 200');
  eq((await api('GET', '/api/users', undefined, { cookie: cookies.owner })).status, 200, 'owner GET /api/users → 200');
  eq((await api('GET', '/api/audit', undefined, { cookie: cookies.owner })).status, 200, 'owner GET /api/audit → 200');
  const mgrSettings = await api('PUT', '/api/settings', { values: { receipt_footer: 'Thanks for shopping V3' } }, { cookie: cookies.manager });
  eq(mgrSettings.status, 200, 'manager PUT /api/settings allowed → 200');
  const mgrPromoTemp = await api(
    'POST',
    '/api/promotions',
    { name: 'V3 Manager Temp Promo', type: 'percent_off', targetType: 'all', percentBp: 100, active: false },
    { cookie: cookies.manager },
  );
  eq(mgrPromoTemp.status, 201, 'manager POST /api/promotions allowed → 201');
  const mgrPromoDel = await api('DELETE', `/api/promotions/${mgrPromoTemp.data.id}`, undefined, { cookie: cookies.manager });
  eq(mgrPromoDel.status, 200, 'manager DELETE /api/promotions allowed → 200');

  /* ================================================================== */
  section('Catalog — pricing fields + product images');
  /* ================================================================== */
  const catMain = await api('POST', '/api/categories', { nameEn: 'V3 Main', nameAr: 'V3 Main AR', color: '#1d3f58', icon: 'tag', sortOrder: 1 });
  eq(catMain.status, 201, 'create category main → 201');
  S.catMain = catMain.data.id;
  const catPromo = await api('POST', '/api/categories', { nameEn: 'V3 Promo Cat', nameAr: 'V3 Promo Cat AR', color: '#537692', icon: 'percent', sortOrder: 2 });
  eq(catPromo.status, 201, 'create category promo → 201');
  S.catPromo = catPromo.data.id;
  const catStock = await api('POST', '/api/categories', { nameEn: 'V3 Stocktake Cat', nameAr: 'V3 Stocktake Cat AR', color: '#0EA5E9', icon: 'box', sortOrder: 3 });
  eq(catStock.status, 201, 'create category stocktake → 201');
  S.catStock = catStock.data.id;

  const createdProducts = {};
  const pPctRes = await api('POST', '/api/products', {
    sku: 'V3-PCT',
    nameEn: 'V3 Percent Tea',
    categoryId: S.catMain,
    costUsdCents: 400,
    salePriceUsdCents: 1000,
    wholesalePriceUsdCents: 700,
    salePriceSypMinor: 15000,
    onHand: 50,
    unit: 'piece',
    barcode: 'V3PCTBC1',
    lowStockThreshold: 5,
  });
  eq(pPctRes.status, 201, 'create product P_PCT with v3 price fields → 201', pPctRes.data);
  const pPct = pPctRes.data;
  createdProducts.pPct = pPct;
  eq(pPct?.wholesalePriceUsdCents, 700, 'product create wholesalePriceUsdCents saved');
  eq(pPct?.salePriceSypMinor, 15000, 'product create salePriceSypMinor saved');
  eq(pPct?.salePriceTlMinor, null, 'product create retired salePriceTlMinor is null');
  eq(pPct?.hasImage, false, 'new product hasImage false');
  eq(pPct?.imageUpdatedAt, null, 'new product imageUpdatedAt null');
  eq(pPct?.onHand, 50, 'product P_PCT onHand 50');
  S.pPct = pPct.id;

  const pBxyRes = await api('POST', '/api/products', {
    sku: 'V3-BXY', nameEn: 'V3 BXY Biscuit', categoryId: S.catMain,
    costUsdCents: 400, salePriceUsdCents: 1000, onHand: 50, unit: 'piece',
  });
  eq(pBxyRes.status, 201, 'create product P_BXY → 201');
  S.pBxy = pBxyRes.data.id;
  const pAmtRes = await api('POST', '/api/products', {
    sku: 'V3-AMT', nameEn: 'V3 Amount Juice', categoryId: S.catMain,
    costUsdCents: 400, salePriceUsdCents: 1000, onHand: 50, unit: 'piece',
  });
  eq(pAmtRes.status, 201, 'create product P_AMT → 201');
  S.pAmt = pAmtRes.data.id;
  const pNoRes = await api('POST', '/api/products', {
    sku: 'V3-NOP', nameEn: 'V3 NoPromo Soap', categoryId: S.catMain,
    costUsdCents: 400, salePriceUsdCents: 1000, onHand: 50, unit: 'piece',
  });
  eq(pNoRes.status, 201, 'create product P_NOPROMO → 201');
  S.pNo = pNoRes.data.id;
  const pCatRes = await api('POST', '/api/products', {
    sku: 'V3-CAT', nameEn: 'V3 Category Promo Candy', categoryId: S.catPromo,
    costUsdCents: 400, salePriceUsdCents: 1000, onHand: 50, unit: 'piece',
  });
  eq(pCatRes.status, 201, 'create product P_CAT → 201');
  S.pCat = pCatRes.data.id;

  // List includes fields.
  const prodList = await getProducts();
  eq(prodList.res.status, 200, 'GET products list → 200');
  const listPct = prodList.list.find((p) => p.id === S.pPct);
  eq(listPct?.wholesalePriceUsdCents, 700, 'list product wholesalePriceUsdCents');
  eq(listPct?.salePriceSypMinor, 15000, 'list product salePriceSypMinor');
  eq(listPct?.salePriceTlMinor, null, 'list product retired salePriceTlMinor is null');
  eq(listPct?.hasImage, false, 'list product hasImage false');
  eq(listPct?.imageUpdatedAt, null, 'list product imageUpdatedAt null');

  // PATCH pricing fields update + null clear + restore.
  const patchPrices = await api('PATCH', `/api/products/${S.pPct}`, {
    wholesalePriceUsdCents: 800, salePriceSypMinor: 16000,
  });
  eq(patchPrices.status, 200, 'PATCH product v3 prices → 200');
  eq(patchPrices.data?.wholesalePriceUsdCents, 800, 'PATCH wholesalePriceUsdCents');
  eq(patchPrices.data?.salePriceSypMinor, 16000, 'PATCH salePriceSypMinor');
  eq(patchPrices.data?.salePriceTlMinor, null, 'PATCH retired salePriceTlMinor stays null');
  const clearPrices = await api('PATCH', `/api/products/${S.pPct}`, {
    wholesalePriceUsdCents: null, salePriceTlMinor: null, salePriceSypMinor: null,
  });
  eq(clearPrices.status, 200, 'PATCH product prices null → 200');
  eq(clearPrices.data?.wholesalePriceUsdCents, null, 'explicit null clears wholesalePriceUsdCents');
  eq(clearPrices.data?.salePriceSypMinor, null, 'explicit null clears salePriceSypMinor');
  eq(clearPrices.data?.salePriceTlMinor, null, 'explicit null accepted for retired salePriceTlMinor');
  const afterClear = await findProduct(S.pPct);
  eq(afterClear?.salePriceSypMinor, null, 'list reflects cleared salePriceSypMinor');
  eq(afterClear?.salePriceTlMinor, null, 'list reflects legacy salePriceTlMinor null');
  const restorePrices = await api('PATCH', `/api/products/${S.pPct}`, {
    wholesalePriceUsdCents: 700, salePriceSypMinor: 15000,
  });
  eq(restorePrices.status, 200, 'PATCH product prices restored → 200');
  eq(restorePrices.data?.salePriceSypMinor, 15000, 'prices restored');

  // Invalid pricing fields.
  // Fixed TL prices were retired in 4.1: numeric values are rejected on
  // create/patch; only an explicit null (legacy clear) or omission is allowed.
  const retiredTlCreate = await api('POST', '/api/products', {
    sku: 'V3-BAD1', nameEn: 'Bad 1', costUsdCents: 100, salePriceTlMinor: 40000,
  });
  check(retiredTlCreate.status === 400 || retiredTlCreate.status === 422, 'POST numeric salePriceTlMinor (retired TL) → 400/422', retiredTlCreate.status);
  eq(errCode(retiredTlCreate), 'VALIDATION_ERROR', 'retired TL price create code');
  const fracWholesale = await api('POST', '/api/products', { sku: 'V3-BAD2', nameEn: 'Bad 2', costUsdCents: 100, wholesalePriceUsdCents: 1.5 });
  check(fracWholesale.status === 400 || fracWholesale.status === 422, 'POST non-int wholesalePriceUsdCents → 400/422');
  eq(errCode(fracWholesale), 'VALIDATION_ERROR', 'non-int wholesale code');
  const strSyp = await api('POST', '/api/products', { sku: 'V3-BAD3', nameEn: 'Bad 3', costUsdCents: 100, salePriceSypMinor: 'abc' });
  check(strSyp.status === 400 || strSyp.status === 422, 'POST non-numeric salePriceSypMinor → 400/422');
  const retiredTlPatch = await api('PATCH', `/api/products/${S.pPct}`, { salePriceTlMinor: 41000 });
  check(retiredTlPatch.status === 400 || retiredTlPatch.status === 422, 'PATCH numeric salePriceTlMinor (retired TL) → 400/422', retiredTlPatch.status);
  eq(errCode(retiredTlPatch), 'VALIDATION_ERROR', 'retired TL price patch code');
  eq((await findProduct(S.pPct))?.salePriceTlMinor, null, 'rejected retired TL price left legacy field null');
  const negPatch = await api('PATCH', `/api/products/${S.pPct}`, { salePriceSypMinor: -5 });
  check(negPatch.status === 400 || negPatch.status === 422, 'PATCH negative salePriceSypMinor → 400/422');
  eq(errCode(negPatch), 'VALIDATION_ERROR', 'PATCH negative salePriceSypMinor code');
  const stillPct = await findProduct(S.pPct);
  eq(stillPct?.salePriceSypMinor, 15000, 'rejected PATCH left salePriceSypMinor intact');

  // Images.
  const noImage = await api('GET', `/api/products/${S.pPct}/image`);
  eq(noImage.status, 404, 'GET image before upload → 404');
  eq(errCode(noImage), 'PRODUCT_IMAGE_NOT_FOUND', 'missing image code PRODUCT_IMAGE_NOT_FOUND');

  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('V3TESTIMAGEDATA'),
  ]);
  const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const putImg = await api('PUT', `/api/products/${S.pPct}/image`, { dataUrl: pngDataUrl });
  eq(putImg.status, 200, 'PUT product image valid PNG → 200', putImg.data);
  eq(putImg.data?.hasImage, true, 'PUT image response hasImage true');
  check(typeof putImg.data?.imageUpdatedAt === 'string' && putImg.data.imageUpdatedAt.length > 0, 'PUT image response imageUpdatedAt string', putImg.data?.imageUpdatedAt);
  S.imageUpdatedAt = putImg.data?.imageUpdatedAt;
  const imageList = await findProduct(S.pPct);
  eq(imageList?.hasImage, true, 'product list hasImage true after upload');
  eq(imageList?.imageUpdatedAt, S.imageUpdatedAt, 'product list imageUpdatedAt matches');

  const imgGet = await apiRaw('GET', `/api/products/${S.pPct}/image`);
  eq(imgGet.status, 200, 'GET product image → 200');
  check((imgGet.headers.get('content-type') ?? '').includes('image/png'), 'GET image content-type image/png', imgGet.headers.get('content-type'));
  eq(imgGet.headers.get('x-content-type-options'), 'nosniff', 'GET image X-Content-Type-Options nosniff');
  check((imgGet.headers.get('cache-control') ?? '').includes('immutable'), 'GET image Cache-Control immutable', imgGet.headers.get('cache-control'));
  check(imgGet.bytes.equals(pngBytes), 'GET image bytes equal decoded upload', { got: imgGet.bytes.length, expected: pngBytes.length });
  const imgUnauth = await apiRaw('GET', `/api/products/${S.pPct}/image`, undefined, { cookie: null });
  eq(imgUnauth.status, 401, 'GET product image unauthenticated → 401');
  const imgCashier = await apiRaw('GET', `/api/products/${S.pPct}/image`, undefined, { cookie: cookies.cashier });
  eq(imgCashier.status, 200, 'GET product image as cashier → 200');

  const imgCashierPut = await api('PUT', `/api/products/${S.pPct}/image`, { dataUrl: pngDataUrl }, { cookie: cookies.cashier });
  eq(imgCashierPut.status, 403, 'cashier PUT product image → 403');
  const imgBadUrl = await api('PUT', `/api/products/${S.pPct}/image`, { dataUrl: 'not-a-data-url' });
  eq(imgBadUrl.status, 422, 'PUT image invalid dataUrl → 422');
  eq(errCode(imgBadUrl), 'VALIDATION_ERROR', 'PUT image invalid dataUrl code');
  eq(imgBadUrl.data?.error?.details?.reason, 'INVALID_DATA_URL', 'PUT image invalid dataUrl reason');

  const jpegMagicPngUrl = `data:image/png;base64,${Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.alloc(16, 0x41),
  ]).toString('base64')}`;
  const imgMagic = await api('PUT', `/api/products/${S.pPct}/image`, { dataUrl: jpegMagicPngUrl });
  eq(imgMagic.status, 422, 'PUT image magic mismatch → 422');
  eq(imgMagic.data?.error?.details?.reason, 'MAGIC_BYTES_MISMATCH', 'PUT image magic mismatch reason');

  const tinyPngUrl = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`;
  const imgTiny = await api('PUT', `/api/products/${S.pPct}/image`, { dataUrl: tinyPngUrl });
  eq(imgTiny.status, 422, 'PUT image too small → 422');
  eq(imgTiny.data?.error?.details?.reason, 'IMAGE_TOO_SMALL', 'PUT image too small reason');

  const gifUrl = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const imgGif = await api('PUT', `/api/products/${S.pPct}/image`, { dataUrl: gifUrl });
  eq(imgGif.status, 422, 'PUT image unsupported mime → 422');
  eq(imgGif.data?.error?.details?.reason, 'INVALID_DATA_URL', 'PUT image unsupported mime reason');

  const imgMissing = await api('PUT', '/api/products/999999/image', { dataUrl: pngDataUrl });
  eq(imgMissing.status, 404, 'PUT image nonexistent product → 404');
  eq(errCode(imgMissing), 'PRODUCT_NOT_FOUND', 'PUT image nonexistent product code');
  const imgGetMissing = await api('GET', '/api/products/999999/image');
  eq(imgGetMissing.status, 404, 'GET image nonexistent product → 404');
  eq(errCode(imgGetMissing), 'PRODUCT_NOT_FOUND', 'GET image nonexistent product code');
  const imgDeleteMissing = await api('DELETE', '/api/products/999999/image');
  eq(imgDeleteMissing.status, 404, 'DELETE image nonexistent product → 404');

  // Image still intact after rejected uploads.
  const imgStill = await apiRaw('GET', `/api/products/${S.pPct}/image`);
  check(imgStill.bytes.equals(pngBytes), 'rejected image uploads did not overwrite stored PNG');

  const delImg = await api('DELETE', `/api/products/${S.pPct}/image`);
  eq(delImg.status, 200, 'DELETE product image → 200');
  eq(delImg.data?.hasImage, false, 'DELETE image response hasImage false');
  eq(delImg.data?.imageUpdatedAt, null, 'DELETE image response imageUpdatedAt null');
  const getAfterDel = await api('GET', `/api/products/${S.pPct}/image`);
  eq(getAfterDel.status, 404, 'GET image after delete → 404');
  eq(errCode(getAfterDel), 'PRODUCT_IMAGE_NOT_FOUND', 'GET image after delete code');
  const delImgAgain = await api('DELETE', `/api/products/${S.pPct}/image`);
  eq(delImgAgain.status, 200, 'DELETE image again idempotent → 200');

  /* ================================================================== */
  section('Rates + open shift');
  /* ================================================================== */
  const rates0 = await api('GET', '/api/rates');
  eq(rates0.status, 200, 'GET rates → 200');
  const bizDate = rates0.data?.date;
  check(/^\d{4}-\d{2}-\d{2}$/.test(bizDate ?? ''), 'business date shape YYYY-MM-DD', bizDate);
  S.bizDate = bizDate;
  check(rates0.data?.rates?.TL === null, 'GET rates never serves legacy TL rate (null)', rates0.data?.rates);
  // Turkish Lira is retired: publishing a TL rate is explicitly rejected.
  const tlRate = await api('POST', '/api/rates', { currency: 'TL', effectiveDate: bizDate, unitsPerUsd: '38.50' });
  eq(tlRate.status, 422, 'save TL rate (retired) → 422');
  eq(errCode(tlRate), 'UNSUPPORTED_CURRENCY', 'save retired TL rate code UNSUPPORTED_CURRENCY');
  eq(tlRate.data?.error?.details?.currency, 'TL', 'save retired TL rate details.currency TL');
  const sypRate = await api('POST', '/api/rates', { currency: 'SYP', effectiveDate: bizDate, unitsPerUsd: '14500' });
  eq(sypRate.status, 201, 'save SYP rate → 201');
  S.sypRateId = sypRate.data?.id;
  const rates1 = await api('GET', '/api/rates');
  eq(rates1.data?.rates?.SYP?.unitsPerUsd, '14500', 'SYP rate read back 14500');
  check(rates1.data?.rates?.TL === null, 'GET rates keeps legacy TL slot null after SYP save');
  check(typeof rates1.data?.rates?.SYP?.id === 'number', 'SYP rate has id');

  // Non-zero TL floats are rejected for new writes; TL is only a legacy
  // zero placeholder. No shift is opened by the rejected attempt.
  const tlFloatOpen = await api('POST', '/api/shifts/open', { floats: { USD: 10000, TL: 100, SYP: 0 } });
  check(tlFloatOpen.status === 400 || tlFloatOpen.status === 422, 'open shift with non-zero TL float (retired) → 400/422', tlFloatOpen.status);
  eq(errCode(tlFloatOpen), 'VALIDATION_ERROR', 'open shift non-zero TL float code');
  eq((await api('GET', '/api/shifts/current')).data?.open ?? null, null, 'rejected TL float did not open a shift');
  const openShift = await api('POST', '/api/shifts/open', { floats: { USD: 10000, SYP: 0 } });
  eq(openShift.status, 201, 'open shift → 201');
  eq(openShift.data?.status, 'open', 'shift status open');
  S.shiftId = openShift.data?.id;
  const openAgain = await api('POST', '/api/shifts/open', { floats: { USD: 0, SYP: 0 } });
  eq(openAgain.status, 409, 'second open shift → 409');
  eq(errCode(openAgain), 'SHIFT_ALREADY_OPEN', 'second open shift code SHIFT_ALREADY_OPEN');
  const curShift0 = await api('GET', '/api/shifts/current');
  eq(curShift0.status, 200, 'GET current shift → 200');
  eq(curShift0.data?.open?.id, S.shiftId, 'current shift id');
  eq(curShift0.data?.summary?.expectedByCurrency?.USD?.cash, 10000, 'opening expected USD cash 10000');

  /* ================================================================== */
  section('Promotions CRUD + activeNow filtering');
  /* ================================================================== */
  const nowMs = Date.now();
  const promoPctRes = await api('POST', '/api/promotions', {
    name: 'V3 Ten Percent', type: 'percent_off', targetType: 'product', productId: S.pPct,
    percentBp: 1000, minQty: 1, active: true,
  });
  eq(promoPctRes.status, 201, 'create percent_off promotion → 201', promoPctRes.data);
  eq(promoPctRes.data?.type, 'percent_off', 'promo percent type');
  eq(promoPctRes.data?.targetType, 'product', 'promo percent targetType');
  eq(promoPctRes.data?.productId, S.pPct, 'promo percent productId');
  eq(promoPctRes.data?.percentBp, 1000, 'promo percent percentBp');
  eq(promoPctRes.data?.active, true, 'promo percent active boolean true');
  eq(promoPctRes.data?.startsAt, null, 'promo percent startsAt null');
  eq(promoPctRes.data?.endsAt, null, 'promo percent endsAt null');
  check(typeof promoPctRes.data?.createdAt === 'string' && typeof promoPctRes.data?.updatedAt === 'string', 'promo percent timestamps');
  S.promoPct = promoPctRes.data.id;

  const promoBxyRes = await api('POST', '/api/promotions', {
    name: 'V3 Buy2Get1', type: 'buy_x_get_y', targetType: 'product', productId: S.pBxy,
    buyQty: 2, getQty: 1, active: true,
  });
  eq(promoBxyRes.status, 201, 'create buy_x_get_y promotion → 201', promoBxyRes.data);
  eq(promoBxyRes.data?.buyQty, 2, 'promo bxy buyQty 2');
  eq(promoBxyRes.data?.getQty, 1, 'promo bxy getQty 1');
  S.promoBxy = promoBxyRes.data.id;

  const promoAmtRes = await api('POST', '/api/promotions', {
    name: 'V3 Amount Off', type: 'amount_off', targetType: 'product', productId: S.pAmt,
    amountUsdCents: 150, minQty: 2, active: true,
  });
  eq(promoAmtRes.status, 201, 'create amount_off promotion → 201', promoAmtRes.data);
  eq(promoAmtRes.data?.amountUsdCents, 150, 'promo amount amountUsdCents 150');
  eq(promoAmtRes.data?.minQty, 2, 'promo amount minQty 2');
  S.promoAmt = promoAmtRes.data.id;

  const promoCatRes = await api('POST', '/api/promotions', {
    name: 'V3 Category Five', type: 'percent_off', targetType: 'category', categoryId: S.catPromo,
    percentBp: 500, active: true,
  });
  eq(promoCatRes.status, 201, 'create category promotion → 201', promoCatRes.data);
  eq(promoCatRes.data?.categoryId, S.catPromo, 'promo category id');
  eq(promoCatRes.data?.productId, null, 'promo category productId null');
  S.promoCat = promoCatRes.data.id;

  const promoInactiveRes = await api('POST', '/api/promotions', {
    name: 'V3 Inactive', type: 'percent_off', targetType: 'all', percentBp: 500, active: false,
  });
  eq(promoInactiveRes.status, 201, 'create inactive all promo → 201');
  eq(promoInactiveRes.data?.active, false, 'inactive promo active false');
  S.promoInactive = promoInactiveRes.data.id;
  const promoFutureRes = await api('POST', '/api/promotions', {
    name: 'V3 Future', type: 'percent_off', targetType: 'all', percentBp: 500, active: true, startsAt: nowMs + 3600000,
  });
  eq(promoFutureRes.status, 201, 'create future promo → 201');
  eq(promoFutureRes.data?.startsAt, nowMs + 3600000, 'future promo startsAt saved');
  S.promoFuture = promoFutureRes.data.id;
  const promoExpiredRes = await api('POST', '/api/promotions', {
    name: 'V3 Expired', type: 'percent_off', targetType: 'all', percentBp: 500, active: true,
    startsAt: nowMs - 7200000, endsAt: nowMs - 3600000,
  });
  eq(promoExpiredRes.status, 201, 'create expired promo → 201');
  eq(promoExpiredRes.data?.endsAt, nowMs - 3600000, 'expired promo endsAt saved');
  S.promoExpired = promoExpiredRes.data.id;
  const promoWindowRes = await api('POST', '/api/promotions', {
    name: 'V3 Window', type: 'percent_off', targetType: 'all', percentBp: 500, active: true,
    startsAt: nowMs - 3600000, endsAt: nowMs + 3600000,
  });
  eq(promoWindowRes.status, 201, 'create time-bound current promo → 201');
  S.promoWindow = promoWindowRes.data.id;
  const promoPatchRes = await api('POST', '/api/promotions', {
    name: 'V3 Patch Me', type: 'percent_off', targetType: 'product', productId: S.pPct,
    percentBp: 500, active: false,
  });
  eq(promoPatchRes.status, 201, 'create patchable promo → 201');
  S.promoPatch = promoPatchRes.data.id;

  const promoList = await api('GET', '/api/promotions');
  eq(promoList.status, 200, 'GET promotions all → 200');
  check(Array.isArray(promoList.data), 'promotions list is array');
  const promoIds = new Set((promoList.data ?? []).map((p) => p.id));
  for (const [id, name] of [
    [S.promoPct, 'percent'], [S.promoBxy, 'bxy'], [S.promoAmt, 'amount'], [S.promoCat, 'category'],
    [S.promoInactive, 'inactive'], [S.promoFuture, 'future'], [S.promoExpired, 'expired'],
    [S.promoWindow, 'window'], [S.promoPatch, 'patch'],
  ]) {
    check(promoIds.has(id), `promotions all list contains ${name} promo`);
  }
  const promoActive = await api('GET', '/api/promotions?activeNow=1');
  eq(promoActive.status, 200, 'GET promotions activeNow=1 → 200');
  const activeIds = new Set((promoActive.data ?? []).map((p) => p.id));
  check(activeIds.has(S.promoPct) && activeIds.has(S.promoBxy) && activeIds.has(S.promoAmt) && activeIds.has(S.promoCat), 'activeNow includes permanent active product/category promos');
  check(activeIds.has(S.promoWindow), 'activeNow includes current time-bound promo');
  check(!activeIds.has(S.promoInactive), 'activeNow excludes inactive promo');
  check(!activeIds.has(S.promoFuture), 'activeNow excludes future promo');
  check(!activeIds.has(S.promoExpired), 'activeNow excludes expired promo');
  check(!activeIds.has(S.promoPatch), 'activeNow excludes inactive patchable promo');
  const activeTrue = await api('GET', '/api/promotions?activeNow=true');
  check((activeTrue.data ?? []).some((p) => p.id === S.promoWindow), 'activeNow=true accepted too');

  // Validation errors.
  const promoBadCases = [
    [{ name: 'Bad Type', type: 'bogus' }, 'bad type'],
    [{ name: 'Bad Percent High', type: 'percent_off', percentBp: 10001 }, 'percentBp 10001'],
    [{ name: 'Bad Percent Zero', type: 'percent_off', percentBp: 0 }, 'percentBp 0'],
    [{ name: 'Bad Percent Neg', type: 'percent_off', percentBp: -5 }, 'percentBp -5'],
    [{ name: 'Bad Target Type', type: 'percent_off', targetType: 'supplier', percentBp: 500 }, 'bad targetType'],
    [{ name: 'Missing Product', type: 'percent_off', targetType: 'product', percentBp: 500 }, 'missing product target'],
    [{ name: 'Missing Product Id', type: 'percent_off', targetType: 'product', productId: 999999, percentBp: 500 }, 'nonexistent product target'],
    [{ name: 'Missing Category', type: 'percent_off', targetType: 'category', percentBp: 500 }, 'missing category target'],
    [{ name: 'Missing Category Id', type: 'percent_off', targetType: 'category', categoryId: 999999, percentBp: 500 }, 'nonexistent category target'],
    [{ name: 'Zero Amount', type: 'amount_off', percentBp: 0, amountUsdCents: 0 }, 'amount_off missing amount'],
    [{ name: 'Bad BuyQty', type: 'buy_x_get_y', buyQty: 0, getQty: 1 }, 'buy_x_get_y buyQty 0'],
    [{ name: 'Bad GetQty', type: 'buy_x_get_y', buyQty: 1, getQty: 0 }, 'buy_x_get_y getQty 0'],
    [{ name: 'Bad MinQty', type: 'percent_off', percentBp: 500, minQty: 0 }, 'minQty 0'],
    [{ name: '   ', type: 'percent_off', percentBp: 500 }, 'blank name'],
    [{ name: 'Bad Window', type: 'percent_off', percentBp: 500, startsAt: nowMs, endsAt: nowMs - 1000 }, 'endsAt before startsAt'],
  ];
  for (const [body, name] of promoBadCases) {
    const r = await api('POST', '/api/promotions', body);
    check(r.status === 400 || r.status === 422, `promotion validation ${name} → 400/422`, r.status);
    eq(errCode(r), 'VALIDATION_ERROR', `promotion validation ${name} code`);
  }

  // PATCH partial + merged validation + deactivate/delete window promo.
  const patchWindow = await api('PATCH', `/api/promotions/${S.promoWindow}`, { active: false });
  eq(patchWindow.status, 200, 'PATCH promoWindow active false → 200');
  eq(patchWindow.data?.active, false, 'promoWindow active false');
  eq(patchWindow.data?.percentBp, 500, 'PATCH partial keeps percentBp');
  const activeAfterWindowOff = await api('GET', '/api/promotions?activeNow=1');
  check(!(activeAfterWindowOff.data ?? []).some((p) => p.id === S.promoWindow), 'activeNow excludes window promo after deactivate');
  const delWindow = await api('DELETE', `/api/promotions/${S.promoWindow}`);
  eq(delWindow.status, 200, 'DELETE promoWindow → 200');
  deepEq(delWindow.data, { deleted: S.promoWindow }, 'DELETE promoWindow returns {deleted:id}');
  const delWindowAgain = await api('DELETE', `/api/promotions/${S.promoWindow}`);
  eq(delWindowAgain.status, 404, 'DELETE promoWindow again → 404');
  eq(errCode(delWindowAgain), 'PROMOTION_NOT_FOUND', 'DELETE deleted promo code');

  const patchName = await api('PATCH', `/api/promotions/${S.promoPatch}`, { name: 'V3 Patch Updated' });
  eq(patchName.status, 200, 'PATCH promo name → 200');
  eq(patchName.data?.name, 'V3 Patch Updated', 'promo name updated');
  eq(patchName.data?.percentBp, 500, 'promo percentBp unchanged');
  const patchBadPct = await api('PATCH', `/api/promotions/${S.promoPatch}`, { percentBp: 0 });
  check(patchBadPct.status === 400 || patchBadPct.status === 422, 'PATCH percent_off percentBp 0 (merged validation) → 400/422');
  eq(errCode(patchBadPct), 'VALIDATION_ERROR', 'PATCH merged validation code');
  const patchBadType = await api('PATCH', `/api/promotions/${S.promoPatch}`, { type: 'amount_off' });
  check(patchBadType.status === 400 || patchBadType.status === 422, 'PATCH type amount_off without amount (merged) → 400/422');
  const patchToAmt = await api('PATCH', `/api/promotions/${S.promoPatch}`, { type: 'amount_off', amountUsdCents: 200 });
  eq(patchToAmt.status, 200, 'PATCH promo to amount_off with amount → 200');
  eq(patchToAmt.data?.type, 'amount_off', 'promo type changed to amount_off');
  eq(patchToAmt.data?.amountUsdCents, 200, 'promo amountUsdCents 200');
  const patchBadWindow = await api('PATCH', `/api/promotions/${S.promoPatch}`, { startsAt: nowMs + 1000, endsAt: nowMs - 1000 });
  check(patchBadWindow.status === 400 || patchBadWindow.status === 422, 'PATCH inverted window → 400/422');
  const patchClearWindow = await api('PATCH', `/api/promotions/${S.promoPatch}`, { startsAt: null, endsAt: null });
  eq(patchClearWindow.status, 200, 'PATCH clear window nulls → 200');
  const promoPatchMissing = await api('PATCH', '/api/promotions/999999', { name: 'X' });
  eq(promoPatchMissing.status, 404, 'PATCH missing promo → 404');
  eq(errCode(promoPatchMissing), 'PROMOTION_NOT_FOUND', 'PATCH missing promo code');
  const delPatch = await api('DELETE', `/api/promotions/${S.promoPatch}`);
  eq(delPatch.status, 200, 'DELETE promoPatch → 200');
  const promoListAfter = await api('GET', '/api/promotions');
  check(!(promoListAfter.data ?? []).some((p) => p.id === S.promoPatch), 'deleted promo absent from list');

  /* ================================================================== */
  section('Sales — promotions pricing');
  /* ================================================================== */
  function saleBody(id, lines, extra = {}) {
    return {
      clientRequestId: id,
      paymentCurrency: 'USD',
      paymentMethod: 'cash',
      lines,
      ...extra,
    };
  }

  // No-promo sale.
  const saleNoPromoRes = await api('POST', '/api/sales', saleBody('v3-sale-nopromo', [
    { productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 },
  ], { tenderedMinor: 1000 }));
  eq(saleNoPromoRes.status, 201, 'no-promo sale → 201', saleNoPromoRes.data);
  const saleNoPromo = saleNoPromoRes.data;
  eq(saleNoPromo?.promoDiscountUsdCents, 0, 'no-promo sale promoDiscountUsdCents 0');
  eq(saleNoPromo?.promoDiscountPaymentMinor, 0, 'no-promo sale promoDiscountPaymentMinor 0');
  deepEq(saleNoPromo?.appliedPromotions, [], 'no-promo sale appliedPromotions []');
  eq(saleNoPromo?.lines?.[0]?.promoDiscountMinor, 0, 'no-promo line promoDiscountMinor 0');
  eq(saleNoPromo?.lines?.[0]?.promoDiscountUsdCents, 0, 'no-promo line promoDiscountUsdCents 0');
  eq(saleNoPromo?.totalDueMinor, 1000, 'no-promo sale total 1000');
  S.saleNoPromo = saleNoPromo.id;

  // percent_off sale.
  const salePctRes = await api('POST', '/api/sales', saleBody('v3-sale-pct', [
    { productId: S.pPct, qty: 2, unit: 'piece', unitPriceMinor: 1000 },
  ], { tenderedMinor: 2000 }));
  eq(salePctRes.status, 201, 'percent promo sale → 201', salePctRes.data);
  const salePct = salePctRes.data;
  S.salePct = salePct.id;
  eq(salePct?.convertedSubtotalMinor, 2000, 'percent sale convertedSubtotalMinor 2000');
  eq(salePct?.discountPaymentMinor, 200, 'percent sale total discount 200');
  eq(salePct?.promoDiscountPaymentMinor, 200, 'percent sale promoDiscountPaymentMinor 200');
  eq(salePct?.promoDiscountUsdCents, 200, 'percent sale promoDiscountUsdCents 200');
  eq(salePct?.subtotalUsdCents, 2000, 'percent sale subtotalUsdCents 2000');
  eq(salePct?.discountUsdCents, 200, 'percent sale discountUsdCents 200');
  eq(salePct?.netUsdCents, 1800, 'percent sale netUsdCents 1800');
  eq(salePct?.totalDueMinor, 1800, 'percent sale totalDueMinor 1800');
  eq(salePct?.tenderedMinor, 2000, 'percent sale tenderedMinor 2000');
  eq(salePct?.changeMinor, 200, 'percent sale changeMinor 200');
  check(salePct?.discountPaymentMinor < salePct?.convertedSubtotalMinor, 'percent sale discount < subtotal');
  eq(salePct?.totalDueMinor, salePct?.convertedSubtotalMinor - salePct?.discountPaymentMinor, 'percent sale totals consistent');
  check(Array.isArray(salePct?.appliedPromotions) && salePct.appliedPromotions.length === 1, 'percent sale appliedPromotions length 1', salePct?.appliedPromotions);
  eq(salePct?.appliedPromotions?.[0]?.promotionId, S.promoPct, 'percent sale appliedPromotions promoId');
  eq(salePct?.appliedPromotions?.[0]?.name, 'V3 Ten Percent', 'percent sale appliedPromotions name');
  eq(salePct?.appliedPromotions?.[0]?.type, 'percent_off', 'percent sale appliedPromotions type');
  eq(salePct?.appliedPromotions?.[0]?.discountMinor, 200, 'percent sale appliedPromotions discountMinor 200');
  const pctLine = salePct?.lines?.[0];
  eq(pctLine?.promoDiscountMinor, 200, 'percent sale line promoDiscountMinor 200');
  eq(pctLine?.promoDiscountUsdCents, 200, 'percent sale line promoDiscountUsdCents 200');
  eq(pctLine?.netLineTotalMinor, 1800, 'percent sale line netLineTotalMinor 1800');
  eq(pctLine?.allocatedDiscountPaymentMinor, 200, 'percent sale line allocated discount 200');

  // buy_x_get_y sale.
  const saleBxyRes = await api('POST', '/api/sales', saleBody('v3-sale-bxy', [
    { productId: S.pBxy, qty: 3, unit: 'piece', unitPriceMinor: 1000 },
  ], { tenderedMinor: 2000 }));
  eq(saleBxyRes.status, 201, 'buy_x_get_y sale → 201', saleBxyRes.data);
  const saleBxy = saleBxyRes.data;
  eq(saleBxy?.promoDiscountPaymentMinor, 1000, 'bxy sale promoDiscountPaymentMinor 1000');
  eq(saleBxy?.promoDiscountUsdCents, 1000, 'bxy sale promoDiscountUsdCents 1000');
  eq(saleBxy?.totalDueMinor, 2000, 'bxy sale totalDueMinor 2000');
  eq(saleBxy?.changeMinor, 0, 'bxy sale change 0');
  eq(saleBxy?.appliedPromotions?.[0]?.type, 'buy_x_get_y', 'bxy appliedPromotions type');
  eq(saleBxy?.appliedPromotions?.[0]?.discountMinor, 1000, 'bxy appliedPromotions discount 1000');
  eq(saleBxy?.lines?.[0]?.promoDiscountMinor, 1000, 'bxy line promoDiscountMinor 1000');

  // amount_off sale.
  const saleAmtRes = await api('POST', '/api/sales', saleBody('v3-sale-amt', [
    { productId: S.pAmt, qty: 2, unit: 'piece', unitPriceMinor: 1000 },
  ], { tenderedMinor: 1700 }));
  eq(saleAmtRes.status, 201, 'amount_off sale → 201', saleAmtRes.data);
  const saleAmt = saleAmtRes.data;
  eq(saleAmt?.promoDiscountPaymentMinor, 300, 'amount_off sale promoDiscount 300');
  eq(saleAmt?.totalDueMinor, 1700, 'amount_off sale totalDueMinor 1700');
  eq(saleAmt?.appliedPromotions?.[0]?.type, 'amount_off', 'amount_off appliedPromotions type');
  eq(saleAmt?.appliedPromotions?.[0]?.discountMinor, 300, 'amount_off appliedPromotions discount 300');

  // category sale.
  const saleCatRes = await api('POST', '/api/sales', saleBody('v3-sale-cat', [
    { productId: S.pCat, qty: 2, unit: 'piece', unitPriceMinor: 1000 },
  ], { tenderedMinor: 1900 }));
  eq(saleCatRes.status, 201, 'category promo sale → 201', saleCatRes.data);
  const saleCat = saleCatRes.data;
  eq(saleCat?.promoDiscountPaymentMinor, 100, 'category promo sale promoDiscount 100');
  eq(saleCat?.totalDueMinor, 1900, 'category promo sale totalDueMinor 1900');
  eq(saleCat?.appliedPromotions?.[0]?.promotionId, S.promoCat, 'category promo appliedPromotions promoId');
  eq(saleCat?.appliedPromotions?.[0]?.discountMinor, 100, 'category promo appliedPromotions discount 100');

  // Detail + snapshot check via DB.
  const salePctDetail = await api('GET', `/api/sales/${S.salePct}`);
  eq(salePctDetail.status, 200, 'GET promo sale detail → 200');
  eq(salePctDetail.data?.promoDiscountPaymentMinor, 200, 'GET sale detail promoDiscountPaymentMinor 200');
  eq(salePctDetail.data?.appliedPromotions?.[0]?.promotionId, S.promoPct, 'GET sale detail appliedPromotions promoId');
  eq(salePctDetail.data?.lines?.[0]?.promoDiscountMinor, 200, 'GET sale detail line promoDiscountMinor 200');
  eq(salePctDetail.data?.netUsdCents, 1800, 'GET sale detail netUsdCents 1800');
  const salePctRow = readSaleRow(S.salePct);
  let snapshot = null;
  try {
    snapshot = JSON.parse(salePctRow?.receipt_snapshot ?? 'null');
  } catch {
    snapshot = null;
  }
  check(Array.isArray(snapshot?.appliedPromotions) && snapshot.appliedPromotions.length === 1, 'stored receipt snapshot includes appliedPromotions', snapshot?.appliedPromotions);
  eq(snapshot?.appliedPromotions?.[0]?.name, 'V3 Ten Percent', 'receipt snapshot appliedPromotions name');
  eq(snapshot?.promoDiscountPaymentMinor, 200, 'receipt snapshot promoDiscountPaymentMinor 200');
  let promoSnap = null;
  try {
    promoSnap = JSON.parse(salePctRow?.promotions_snapshot ?? 'null');
  } catch {
    promoSnap = null;
  }
  check(Array.isArray(promoSnap?.appliedPromotions) && promoSnap.appliedPromotions.length === 1, 'stored promotions_snapshot includes appliedPromotions');
  eq(salePctRow?.promo_discount_payment_minor, 200, 'sale row promo_discount_payment_minor 200');
  eq(salePctRow?.promo_discount_usd_cents, 200, 'sale row promo_discount_usd_cents 200');
  const salesList = await api('GET', '/api/sales');
  eq(salesList.status, 200, 'GET sales list → 200');
  check(Array.isArray(salesList.data) && salesList.data.some((s) => s.id === S.salePct), 'sales list includes promo sale');
  const listedPct = salesList.data.find((s) => s.id === S.salePct);
  eq(listedPct?.promoDiscountPaymentMinor, 200, 'sales list promoDiscountPaymentMinor');

  /* ================================================================== */
  section('Sales — cross-currency split payments');
  /* ================================================================== */
  // Invoice USD 3000 minor: card SYP 145000 (= $10), cash SYP 145000 (= $10),
  // cash USD 1500 ($15 -> applied $10, change $5). TL is retired, so the
  // foreign-currency rows use SYP instead of the legacy TL card row.
  const crossRes = await api('POST', '/api/sales', {
    clientRequestId: 'v3-sale-cross-1',
    paymentCurrency: 'USD',
    lines: [{ productId: S.pNo, qty: 3, unit: 'piece', unitPriceMinor: 1000 }],
    payments: [
      { method: 'card', currency: 'SYP', amountMinor: 145000 },
      { method: 'cash', currency: 'SYP', amountMinor: 145000 },
      { method: 'cash', currency: 'USD', amountMinor: 1500 },
    ],
  });
  eq(crossRes.status, 201, 'cross-currency split sale → 201', crossRes.data);
  const crossSale = crossRes.data;
  S.crossSale = crossSale.id;
  eq(crossSale?.totalDueMinor, 3000, 'cross sale totalDueMinor 3000');
  eq(crossSale?.paymentCurrency, 'USD', 'cross sale paymentCurrency USD');
  eq(crossSale?.paymentMethod, 'cash', 'cross sale legacy paymentMethod cash');
  eq(crossSale?.tenderedMinor, 3000, 'cross sale legacy tenderedMinor totalDue');
  eq(crossSale?.changeMinor, 0, 'cross sale legacy changeMinor 0');
  eq(crossSale?.promoDiscountPaymentMinor, 0, 'cross sale promo 0');
  check(Array.isArray(crossSale?.payments) && crossSale.payments.length === 3, 'cross sale 3 payment rows', crossSale?.payments?.length);
  const pCardSYP = crossSale.payments?.[0];
  eq(pCardSYP?.method, 'card', 'cross row 0 method card');
  eq(pCardSYP?.currency, 'SYP', 'cross row 0 currency SYP');
  eq(pCardSYP?.amountMinor, 145000, 'cross row 0 amountMinor 145000');
  eq(pCardSYP?.tenderedMinor, null, 'cross row 0 tenderedMinor null');
  eq(pCardSYP?.changeMinor, null, 'cross row 0 changeMinor null');
  eq(pCardSYP?.rateId, S.sypRateId, 'cross row 0 rateId SYP');
  eq(pCardSYP?.rateUnitsPerUsd, '14500', 'cross row 0 rateUnitsPerUsd 14500');
  eq(pCardSYP?.appliedInvoiceMinor, 1000, 'cross row 0 appliedInvoiceMinor 1000');
  eq(pCardSYP?.tenderedInvoiceMinor, null, 'cross row 0 tenderedInvoiceMinor null');
  eq(pCardSYP?.changeInvoiceMinor, null, 'cross row 0 changeInvoiceMinor null');
  eq(pCardSYP?.usdCents, 1000, 'cross row 0 usdCents 1000');

  const pSYP = crossSale.payments?.[1];
  eq(pSYP?.method, 'cash', 'cross row 1 method cash');
  eq(pSYP?.currency, 'SYP', 'cross row 1 currency SYP');
  eq(pSYP?.amountMinor, 145000, 'cross row 1 amountMinor 145000');
  eq(pSYP?.tenderedMinor, 145000, 'cross row 1 tenderedMinor 145000');
  eq(pSYP?.changeMinor, 0, 'cross row 1 changeMinor 0');
  eq(pSYP?.rateId, S.sypRateId, 'cross row 1 rateId SYP');
  eq(pSYP?.rateUnitsPerUsd, '14500', 'cross row 1 rateUnitsPerUsd 14500');
  eq(pSYP?.appliedInvoiceMinor, 1000, 'cross row 1 appliedInvoiceMinor 1000');
  eq(pSYP?.tenderedInvoiceMinor, 1000, 'cross row 1 tenderedInvoiceMinor 1000');
  eq(pSYP?.changeInvoiceMinor, 0, 'cross row 1 changeInvoiceMinor 0');
  eq(pSYP?.usdCents, 1000, 'cross row 1 usdCents 1000');

  const pUSD = crossSale.payments?.[2];
  eq(pUSD?.method, 'cash', 'cross row 2 method cash');
  eq(pUSD?.currency, 'USD', 'cross row 2 currency USD');
  eq(pUSD?.amountMinor, 1000, 'cross row 2 applied amountMinor 1000');
  eq(pUSD?.tenderedMinor, 1500, 'cross row 2 tenderedMinor 1500');
  eq(pUSD?.changeMinor, 500, 'cross row 2 changeMinor 500');
  eq(pUSD?.rateId, null, 'cross row 2 rateId null');
  eq(pUSD?.rateUnitsPerUsd, null, 'cross row 2 rateUnitsPerUsd null');
  eq(pUSD?.appliedInvoiceMinor, 1000, 'cross row 2 appliedInvoiceMinor 1000');
  eq(pUSD?.tenderedInvoiceMinor, 1500, 'cross row 2 tenderedInvoiceMinor 1500');
  eq(pUSD?.changeInvoiceMinor, 500, 'cross row 2 changeInvoiceMinor 500');
  eq(pUSD?.usdCents, 1000, 'cross row 2 usdCents 1000');
  const appliedInvSum = (crossSale.payments ?? []).reduce((sum, p) => sum + (p.appliedInvoiceMinor ?? 0), 0);
  eq(appliedInvSum, crossSale.totalDueMinor, 'cross sale applied invoice shares sum to totalDue');

  const crossDetail = await api('GET', `/api/sales/${S.crossSale}`);
  eq(crossDetail.status, 200, 'GET cross sale detail → 200');
  eq(crossDetail.data?.payments?.length, 3, 'GET cross sale detail 3 payments');
  eq(crossDetail.data?.payments?.[0]?.rateUnitsPerUsd, '14500', 'GET cross detail row 0 rate');
  eq(crossDetail.data?.payments?.[2]?.changeMinor, 500, 'GET cross detail row 2 change 500');
  const crossRow = readSaleRow(S.crossSale);

  // Errors.
  const crossNonCash = await api('POST', '/api/sales', {
    clientRequestId: 'v3-cross-err-noncash',
    paymentCurrency: 'USD',
    lines: [{ productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    payments: [
      { method: 'card', currency: 'SYP', amountMinor: 145000 },
      { method: 'card', currency: 'SYP', amountMinor: 145000 },
    ],
  });
  eq(crossNonCash.status, 422, 'cross card rows exceed total → 422');
  eq(errCode(crossNonCash), 'NON_CASH_EXCEEDS_TOTAL', 'cross non-cash exceeds code');
  const crossInsuf = await api('POST', '/api/sales', {
    clientRequestId: 'v3-cross-err-insuf',
    paymentCurrency: 'USD',
    lines: [{ productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    payments: [{ method: 'cash', currency: 'SYP', amountMinor: 72500 }],
  });
  eq(crossInsuf.status, 422, 'cross cash insufficient → 422');
  eq(errCode(crossInsuf), 'INSUFFICIENT_PAYMENT', 'cross cash insufficient code');
  eq(crossInsuf.data?.error?.details?.remainingMinor, 500, 'cross cash insufficient remainingMinor 500');
  for (const [method, extra, name] of [
    ['credit', { amountMinor: 145000 }, 'credit'],
    ['points', { points: 5 }, 'points'],
  ]) {
    const bad = await api('POST', '/api/sales', {
      clientRequestId: `v3-cross-err-${method}`,
      paymentCurrency: 'USD',
      lines: [{ productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
      payments: [
        { method, currency: 'SYP', ...(method === 'credit' ? { amountMinor: 145000 } : { points: 5 }) },
        { method: 'cash', currency: 'USD', amountMinor: 2000 },
      ],
    });
    eq(bad.status, 422, `cross-currency ${name} method → 422`);
    eq(errCode(bad), 'INVALID_PAYMENT', `cross-currency ${name} method code INVALID_PAYMENT`);
  }
  // Turkish Lira was retired from new sale writes: a TL payment row or a TL
  // payment currency is a schema validation error and never creates a sale.
  const tlPaymentRow = await api('POST', '/api/sales', {
    clientRequestId: 'v3-cross-err-tl-row',
    paymentCurrency: 'USD',
    lines: [{ productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    payments: [{ method: 'card', currency: 'TL', amountMinor: 38500 }],
  });
  check(tlPaymentRow.status === 400 || tlPaymentRow.status === 422, 'retired TL payment row → 400/422', tlPaymentRow.status);
  eq(errCode(tlPaymentRow), 'VALIDATION_ERROR', 'retired TL payment row code VALIDATION_ERROR');
  const tlPaymentCurrency = await api('POST', '/api/sales', {
    clientRequestId: 'v3-cross-err-tl-currency',
    paymentCurrency: 'TL',
    paymentMethod: 'cash',
    tenderedMinor: 1000,
    lines: [{ productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
  });
  check(tlPaymentCurrency.status === 400 || tlPaymentCurrency.status === 422, 'retired TL paymentCurrency → 400/422', tlPaymentCurrency.status);
  eq(errCode(tlPaymentCurrency), 'VALIDATION_ERROR', 'retired TL paymentCurrency code VALIDATION_ERROR');

  /* ================================================================== */
  section('Approvals — cashier discount limit & refunds');
  /* ================================================================== */
  // Cashier > 5% manual discount without approval.
  const cashHighReq = {
    clientRequestId: 'v3-cashier-high-discount',
    paymentCurrency: 'USD',
    paymentMethod: 'cash',
    tenderedMinor: 1000,
    discountTotalMinor: 100,
    lines: [{ productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
  };
  const cashHighNoApproval = await api('POST', '/api/sales', cashHighReq, { cookie: cookies.cashier });
  eq(cashHighNoApproval.status, 403, 'cashier 10% discount without approval → 403', cashHighNoApproval.data);
  eq(errCode(cashHighNoApproval), 'APPROVAL_REQUIRED', 'cashier discount limit code APPROVAL_REQUIRED');
  eq(cashHighNoApproval.data?.error?.details?.limitPercent, 5, 'approval details limitPercent 5');
  eq(cashHighNoApproval.data?.error?.details?.required, true, 'approval details required true');

  const cashHighWrongPin = await api('POST', '/api/sales', {
    ...cashHighReq,
    managerApproval: { username: 'v3mgr', pin: '9999' },
  }, { cookie: cookies.cashier });
  eq(cashHighWrongPin.status, 403, 'cashier discount wrong manager PIN → 403');
  eq(errCode(cashHighWrongPin), 'APPROVAL_INVALID', 'cashier discount wrong PIN code APPROVAL_INVALID');

  const cashHighCashierPin = await api('POST', '/api/sales', {
    ...cashHighReq,
    managerApproval: { username: 'v3cash', pin: '1234' },
  }, { cookie: cookies.cashier });
  eq(cashHighCashierPin.status, 403, 'cashier discount with cashier username approval → 403');
  eq(errCode(cashHighCashierPin), 'APPROVAL_INVALID', 'cashier approver role rejected APPROVAL_INVALID');

  const cashHighApproved = await api('POST', '/api/sales', {
    ...cashHighReq,
    managerApproval: { username: 'v3mgr', pin: '4321' },
  }, { cookie: cookies.cashier });
  eq(cashHighApproved.status, 201, 'cashier discount with manager approval → 201', cashHighApproved.data);
  const cashierApprovalSale = cashHighApproved.data;
  S.cashierApprovalSale = cashierApprovalSale?.id;
  eq(cashierApprovalSale?.discountPaymentMinor, 100, 'cashier approved sale discount 100');
  eq(cashierApprovalSale?.totalDueMinor, 900, 'cashier approved sale total 900');
  eq(cashierApprovalSale?.changeMinor, 100, 'cashier approved sale change 100');

  // Cashier <= 5% manual discount succeeds without approval (this sale is refunded below).
  const cashLowRes = await api('POST', '/api/sales', {
    clientRequestId: 'v3-cashier-low-discount',
    paymentCurrency: 'USD',
    paymentMethod: 'cash',
    tenderedMinor: 950,
    discountTotalMinor: 50,
    lines: [{ productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
  }, { cookie: cookies.cashier });
  eq(cashLowRes.status, 201, 'cashier 5% discount without approval → 201', cashLowRes.data);
  const cashierLowSale = cashLowRes.data;
  S.cashierLowSale = cashierLowSale?.id;
  eq(cashierLowSale?.totalDueMinor, 950, 'cashier low-discount sale total 950');
  eq(cashierLowSale?.discountPaymentMinor, 50, 'cashier low-discount sale discount 50');

  // Manager unlimited discount (50%).
  const mgrSaleRes = await api('POST', '/api/sales', {
    clientRequestId: 'v3-manager-discount-sale',
    paymentCurrency: 'USD',
    paymentMethod: 'cash',
    tenderedMinor: 500,
    discountTotalMinor: 500,
    lines: [{ productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
  }, { cookie: cookies.manager });
  eq(mgrSaleRes.status, 201, 'manager 50% discount without approval → 201', mgrSaleRes.data);
  const managerSale = mgrSaleRes.data;
  S.managerSale = managerSale?.id;
  eq(managerSale?.totalDueMinor, 500, 'manager sale total 500');

  // Owner unlimited discount (80%).
  const ownerSaleRes = await api('POST', '/api/sales', {
    clientRequestId: 'v3-owner-discount-sale',
    paymentCurrency: 'USD',
    paymentMethod: 'cash',
    tenderedMinor: 200,
    discountTotalMinor: 800,
    lines: [{ productId: S.pNo, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
  }, { cookie: cookies.owner });
  eq(ownerSaleRes.status, 201, 'owner 80% discount without approval → 201', ownerSaleRes.data);
  eq(ownerSaleRes.data?.totalDueMinor, 200, 'owner sale total 200');

  // Refund approvals: cashier needs manager PIN.
  const lowDetail = await api('GET', `/api/sales/${S.cashierLowSale}`, undefined, { cookie: cookies.cashier });
  eq(lowDetail.status, 200, 'cashier GET own sale detail → 200');
  const lowLineId = lowDetail.data?.lines?.[0]?.id;
  check(typeof lowLineId === 'number', 'cashier low sale line id present');
  const refundReq = {
    clientRequestId: 'v3-refund-cashier-1',
    lines: [{ saleItemId: lowLineId, qty: 1, restock: true }],
    reason: 'defective',
    reasonText: 'V3 test refund',
    refundMethod: 'cash',
  };
  const refundNoApproval = await api('POST', `/api/sales/${S.cashierLowSale}/refunds`, refundReq, { cookie: cookies.cashier });
  eq(refundNoApproval.status, 403, 'cashier refund without approval → 403', refundNoApproval.data);
  eq(errCode(refundNoApproval), 'APPROVAL_REQUIRED', 'cashier refund code APPROVAL_REQUIRED');
  const refundWrongPin = await api('POST', `/api/sales/${S.cashierLowSale}/refunds`, {
    ...refundReq,
    managerApproval: { username: 'v3mgr', pin: '0000' },
  }, { cookie: cookies.cashier });
  eq(refundWrongPin.status, 403, 'cashier refund wrong PIN → 403');
  eq(errCode(refundWrongPin), 'APPROVAL_INVALID', 'cashier refund wrong PIN code APPROVAL_INVALID');
  const refundApproved = await api('POST', `/api/sales/${S.cashierLowSale}/refunds`, {
    ...refundReq,
    managerApproval: { username: 'v3mgr', pin: '4321' },
  }, { cookie: cookies.cashier });
  eq(refundApproved.status, 201, 'cashier refund with manager approval → 201', refundApproved.data);
  const cashierRefund = refundApproved.data;
  eq(cashierRefund?.refundMethod, 'cash', 'cashier refund method cash');
  eq(cashierRefund?.totalDueMinor, 950, 'cashier refund total 950');
  eq(cashierRefund?.items?.[0]?.qty, 1, 'cashier refund item qty 1');
  S.cashierRefund = cashierRefund?.id;

  // Manager refunds directly (no approval).
  const mgrDetail = await api('GET', `/api/sales/${S.managerSale}`, undefined, { cookie: cookies.manager });
  eq(mgrDetail.status, 200, 'manager GET own sale detail → 200');
  const mgrLineId = mgrDetail.data?.lines?.[0]?.id;
  const mgrRefundRes = await api('POST', `/api/sales/${S.managerSale}/refunds`, {
    clientRequestId: 'v3-refund-manager-1',
    lines: [{ saleItemId: mgrLineId, qty: 1, restock: true }],
    reason: 'other',
    reasonText: 'manager direct refund',
    refundMethod: 'cash',
  }, { cookie: cookies.manager });
  eq(mgrRefundRes.status, 201, 'manager refund without approval → 201', mgrRefundRes.data);
  eq(mgrRefundRes.data?.totalDueMinor, 500, 'manager refund total 500');
  eq(mgrRefundRes.data?.refundMethod, 'cash', 'manager refund method cash');
  S.managerRefund = mgrRefundRes.data?.id;

  /* ================================================================== */
  section('Printing — ESC/POS receipts, drawer, shift report');
  /* ================================================================== */
  // Printer disabled → 422 PRINTER_NOT_CONFIGURED.
  const printDisabled = await api('POST', '/api/print/test');
  eq(printDisabled.status, 422, 'print test while disabled → 422');
  eq(errCode(printDisabled), 'PRINTER_NOT_CONFIGURED', 'print test disabled code PRINTER_NOT_CONFIGURED');
  const drawerDisabled = await api('POST', '/api/print/open-drawer');
  eq(drawerDisabled.status, 422, 'open drawer while disabled → 422');
  eq(errCode(drawerDisabled), 'PRINTER_NOT_CONFIGURED', 'open drawer disabled code');

  const printerSettings = await api('PUT', '/api/settings', {
    values: {
      printer_enabled: '1',
      printer_connection: 'network',
      printer_host: '127.0.0.1',
      printer_port: String(printerPort),
      printer_encoding: 'utf8',
      printer_codepage: '22',
      printer_cols: '42',
      print_copies: '1',
      auto_print_receipt: '0',
      auto_open_drawer: '0',
      receipt_show_qr: '0',
    },
  });
  eq(printerSettings.status, 200, 'PUT printer settings → 200');
  eq(printerSettings.data?.printer_enabled, '1', 'printer_enabled saved 1');
  eq(printerSettings.data?.printer_port, String(printerPort), 'printer_port saved');

  // Test print.
  let before = printer.connections.length;
  const printTest = await api('POST', '/api/print/test');
  eq(printTest.status, 200, 'POST /api/print/test → 200', printTest.data);
  eq(printTest.data?.ok, true, 'print test returns ok true');
  let bufs = await waitForPrinterConnections(before);
  check(bufs.length === 1, 'print test opened one TCP connection', bufs.length);
  let bytes = Buffer.concat(bufs);
  check(bytes.length > 0, 'print test sent non-empty bytes', bytes.length);
  check(bufHas(bytes, ESC_INIT), 'test print contains ESC @ init');
  check(bufHas(bytes, CUT_BYTES), 'test print contains cut bytes GS V 66 00');
  check(bytes.includes(Buffer.from('Barhomnz V3 Test Shop', 'utf8')), 'test print contains shop name');
  check(bytes.includes(Buffer.from('Test Receipt', 'utf8')), 'test print contains Test Receipt text');
  check(bytes.includes(Buffer.from('Printer is working', 'utf8')), 'test print contains Printer is working text');
  check(bytes.includes(Buffer.from('utf8', 'utf8')), 'test print reports utf8 encoding');
  check(!bufHas(bytes, KICK_BYTES), 'test print has no drawer kick');

  // Receipt with openDrawer.
  before = printer.connections.length;
  const printReceipt = await api('POST', '/api/print/receipt', { saleId: S.salePct, openDrawer: true });
  eq(printReceipt.status, 200, 'print receipt with openDrawer → 200', printReceipt.data);
  eq(printReceipt.data?.ok, true, 'print receipt ok true');
  bufs = await waitForPrinterConnections(before);
  check(bufs.length === 1, 'print receipt opened one connection', bufs.length);
  bytes = Buffer.concat(bufs);
  check(bufHas(bytes, ESC_INIT), 'receipt has ESC @ init');
  check(bufHas(bytes, CUT_BYTES), 'receipt has cut bytes');
  check(bufHas(bytes, KICK_BYTES), 'receipt with openDrawer has drawer kick bytes');
  check(bytes.includes(Buffer.from('Barhomnz V3 Test Shop', 'utf8')), 'receipt has shop name');
  check(bytes.includes(Buffer.from(salePct?.receiptNo ?? 'NO-RECEIPT', 'utf8')), 'receipt has receiptNo', salePct?.receiptNo);
  check(bytes.includes(Buffer.from('$18.00', 'utf8')), 'receipt has formatted total $18.00');
  check(bytes.includes(Buffer.from('-$2.00', 'utf8')), 'receipt has promo discount -$2.00');

  // Receipt without openDrawer: no kick.
  before = printer.connections.length;
  const printReceiptNoDrawer = await api('POST', '/api/print/receipt', { saleId: S.salePct });
  eq(printReceiptNoDrawer.status, 200, 'print receipt without openDrawer → 200');
  bufs = await waitForPrinterConnections(before);
  bytes = Buffer.concat(bufs);
  check(bufHas(bytes, ESC_INIT) && bufHas(bytes, CUT_BYTES), 'receipt without drawer has init + cut');
  check(!bufHas(bytes, KICK_BYTES), 'receipt without openDrawer has no drawer kick');
  check(bytes.includes(Buffer.from(salePct?.receiptNo ?? 'NO-RECEIPT', 'utf8')), 'receipt without drawer has receiptNo');

  // Cross-currency receipt.
  before = printer.connections.length;
  const printCross = await api('POST', '/api/print/receipt', { saleId: S.crossSale });
  eq(printCross.status, 200, 'print cross-currency receipt → 200');
  bufs = await waitForPrinterConnections(before);
  bytes = Buffer.concat(bufs);
  check(bufHas(bytes, CUT_BYTES), 'cross receipt has cut bytes');
  check(bytes.includes(Buffer.from(crossSale?.receiptNo ?? 'NO-RECEIPT', 'utf8')), 'cross receipt has receiptNo');
  check(bytes.includes(Buffer.from('SYP', 'utf8')), 'cross receipt mentions SYP payment currency');
  check(bytes.includes(Buffer.from('USD', 'utf8')), 'cross receipt mentions USD payment currency');

  // Open drawer standalone.
  before = printer.connections.length;
  const openDrawer = await api('POST', '/api/print/open-drawer');
  eq(openDrawer.status, 200, 'POST /api/print/open-drawer → 200', openDrawer.data);
  eq(openDrawer.data?.ok, true, 'open drawer ok true');
  bufs = await waitForPrinterConnections(before);
  check(bufs.length === 1, 'open drawer one connection');
  bytes = Buffer.concat(bufs);
  check(bufHas(bytes, KICK_BYTES), 'open drawer received kick bytes');
  eq(bytes.length, KICK_BYTES.length, 'open drawer sent only the kick bytes');

  // Cashier (any authenticated) can open drawer.
  before = printer.connections.length;
  const cashierDrawer = await api('POST', '/api/print/open-drawer', undefined, { cookie: cookies.cashier });
  eq(cashierDrawer.status, 200, 'cashier POST /api/print/open-drawer → 200');
  bufs = await waitForPrinterConnections(before);
  check(bufHas(Buffer.concat(bufs), KICK_BYTES), 'cashier open drawer sent kick bytes');

  // Copies = 2.
  await api('PUT', '/api/settings', { values: { print_copies: '2' } });
  before = printer.connections.length;
  const printCopies = await api('POST', '/api/print/receipt', { saleId: S.saleNoPromo });
  eq(printCopies.status, 200, 'print receipt copies=2 → 200');
  bufs = await waitForPrinterConnections(before);
  check(bufs.length === 2, 'print_copies=2 opened two connections', bufs.length);
  check(bufs.length === 2 && bufs.every((b) => bufHas(b, ESC_INIT) && bufHas(b, CUT_BYTES)), 'both copies have init + cut');
  await api('PUT', '/api/settings', { values: { print_copies: '1' } });

  // Receipt errors.
  const printMissingSale = await api('POST', '/api/print/receipt', { saleId: 999999 });
  eq(printMissingSale.status, 404, 'print receipt nonexistent sale → 404');
  eq(errCode(printMissingSale), 'SALE_NOT_FOUND', 'print receipt nonexistent sale code');

  // Shift report print (X while open).
  before = printer.connections.length;
  const printX = await api('POST', '/api/print/shift-report', { shiftId: S.shiftId, kind: 'x' });
  eq(printX.status, 200, 'print X shift report → 200', printX.data);
  bufs = await waitForPrinterConnections(before);
  bytes = Buffer.concat(bufs);
  check(bytes.length > 0, 'X shift report bytes non-empty');
  check(bufHas(bytes, ESC_INIT) && bufHas(bytes, CUT_BYTES), 'X shift report has init + cut');
  check(bytes.includes(Buffer.from('Barhomnz V3 Test Shop', 'utf8')), 'X shift report has shop name');
  check(bytes.includes(Buffer.from('USD', 'utf8')), 'X shift report mentions USD');

  const printBadKind = await api('POST', '/api/print/shift-report', { shiftId: S.shiftId, kind: 'q' });
  eq(printBadKind.status, 400, 'print shift report invalid kind → 400');
  eq(errCode(printBadKind), 'VALIDATION_ERROR', 'print shift report invalid kind code');
  const printZOpen = await api('POST', '/api/print/shift-report', { shiftId: S.shiftId, kind: 'z' });
  eq(printZOpen.status, 409, 'print Z report on open shift → 409');
  eq(errCode(printZOpen), 'SHIFT_NOT_CLOSED', 'print Z report on open shift code');
  const printMissingShift = await api('POST', '/api/print/shift-report', { shiftId: 999999, kind: 'x' });
  eq(printMissingShift.status, 404, 'print shift report nonexistent shift → 404');
  eq(errCode(printMissingShift), 'SHIFT_NOT_FOUND', 'print shift report nonexistent shift code');

  // GET /api/print/printers — wired; accepts 200 {printers} or 502 PRINTER_ERROR.
  const printersRes = await api('GET', '/api/print/printers', undefined, { timeoutMs: 45000 });
  check(printersRes.status === 200 || printersRes.status === 502, 'GET /api/print/printers wired → 200 or 502', printersRes.status);
  if (printersRes.status === 200) {
    check(Array.isArray(printersRes.data?.printers) && printersRes.data.printers.every((p) => typeof p === 'string'), 'printers response {printers:string[]}', printersRes.data);
  } else {
    eq(errCode(printersRes), 'PRINTER_ERROR', 'printers 502 code PRINTER_ERROR');
  }

  /* ================================================================== */
  section('Cash movements + X report');
  /* ================================================================== */
  const x0Res = await api('GET', `/api/shifts/${S.shiftId}/report?kind=x`);
  eq(x0Res.status, 200, 'GET X report before cash movements → 200', x0Res.data);
  const x0 = x0Res.data;
  S.x0 = x0;

  const cmMissingReason = await api('POST', '/api/cash-movements', { kind: 'pay_in', currency: 'USD', amountMinor: 500, reason: '   ' });
  check(cmMissingReason.status === 400 || cmMissingReason.status === 422, 'cash movement missing reason → 400/422', cmMissingReason.status);
  eq(errCode(cmMissingReason), 'VALIDATION_ERROR', 'cash movement missing reason code');
  const cmNoSaleBad = await api('POST', '/api/cash-movements', { kind: 'no_sale', currency: 'USD', amountMinor: 100, reason: 'open drawer' });
  eq(cmNoSaleBad.status, 422, 'no_sale with amount > 0 → 422');
  eq(errCode(cmNoSaleBad), 'VALIDATION_ERROR', 'no_sale amount > 0 code');
  const cmZeroPayIn = await api('POST', '/api/cash-movements', { kind: 'pay_in', currency: 'USD', amountMinor: 0, reason: 'zero' });
  eq(cmZeroPayIn.status, 422, 'pay_in amount 0 → 422');
  const cmBadKind = await api('POST', '/api/cash-movements', { kind: 'loan', currency: 'USD', amountMinor: 100, reason: 'x' });
  check(cmBadKind.status === 400 || cmBadKind.status === 422, 'cash movement invalid kind → 400/422');

  // TL was retired as an active currency; cash movements now use USD / SYP.
  const cmTlRetired = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-tl-retired', kind: 'pay_in', currency: 'TL', amountMinor: 5000, reason: 'retired TL float',
  });
  check(cmTlRetired.status === 400 || cmTlRetired.status === 422, 'cash movement with retired TL currency → 400/422', cmTlRetired.status);
  eq(errCode(cmTlRetired), 'VALIDATION_ERROR', 'cash movement retired TL currency code VALIDATION_ERROR');

  const cmPayInSYP = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-syp-in', kind: 'pay_in', currency: 'SYP', amountMinor: 5000, reason: 'change float', note: 'SYP float',
  });
  eq(cmPayInSYP.status, 201, 'pay_in SYP 5000 → 201', cmPayInSYP.data);
  eq(cmPayInSYP.data?.kind, 'pay_in', 'pay_in SYP kind');
  eq(cmPayInSYP.data?.currency, 'SYP', 'pay_in SYP currency');
  eq(cmPayInSYP.data?.amountMinor, 5000, 'pay_in SYP amount 5000');
  eq(cmPayInSYP.data?.shiftId, S.shiftId, 'pay_in SYP shiftId');
  eq(cmPayInSYP.data?.businessDate, S.bizDate, 'pay_in SYP businessDate today');
  eq(cmPayInSYP.data?.reason, 'change float', 'pay_in SYP reason');
  eq(cmPayInSYP.data?.note, 'SYP float', 'pay_in SYP note');
  eq(cmPayInSYP.data?.actor, OWNER_USER, 'pay_in SYP actor owner');
  eq(cmPayInSYP.data?.clientRequestId, 'v3-cm-syp-in', 'pay_in SYP clientRequestId');
  check(typeof cmPayInSYP.data?.createdAt === 'string', 'pay_in SYP createdAt');

  const cmPayOutSYP = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-syp-out', kind: 'pay_out', currency: 'SYP', amountMinor: 2000, reason: 'supplier small buy',
  });
  eq(cmPayOutSYP.status, 201, 'pay_out SYP 2000 → 201', cmPayOutSYP.data);
  const cmPayOutSYPTooMuch = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-syp-out-bad', kind: 'pay_out', currency: 'SYP', amountMinor: 150000, reason: 'too much',
  });
  eq(cmPayOutSYPTooMuch.status, 422, 'pay_out SYP exceeding expected → 422');
  eq(errCode(cmPayOutSYPTooMuch), 'INSUFFICIENT_DRAWER_CASH', 'pay_out exceeding code INSUFFICIENT_DRAWER_CASH');
  eq(cmPayOutSYPTooMuch.data?.error?.details?.currency, 'SYP', 'pay_out exceeding details.currency SYP');

  const cmPayInUSD = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-usd-in', kind: 'pay_in', currency: 'USD', amountMinor: 2000, reason: 'owner deposit',
  });
  eq(cmPayInUSD.status, 201, 'pay_in USD 2000 → 201');
  S.cmUsdInId = cmPayInUSD.data?.id;
  const cmReplay = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-usd-in', kind: 'pay_in', currency: 'USD', amountMinor: 2000, reason: 'owner deposit',
  });
  eq(cmReplay.status, 200, 'cash movement replay → 200');
  eq(cmReplay.data?.id, S.cmUsdInId, 'cash movement replay same id');
  eq(cmReplay.data?.amountMinor, 2000, 'cash movement replay same amount');

  const cmDropUSD = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-usd-drop', kind: 'drop', currency: 'USD', amountMinor: 500, reason: 'safe drop',
  });
  eq(cmDropUSD.status, 201, 'drop USD 500 → 201');
  const cmDropTooMuch = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-usd-drop-bad', kind: 'drop', currency: 'USD', amountMinor: 99999999, reason: 'too much drop',
  });
  eq(cmDropTooMuch.status, 422, 'drop exceeding expected → 422');
  eq(errCode(cmDropTooMuch), 'INSUFFICIENT_DRAWER_CASH', 'drop exceeding code');

  const cmNoSale = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-nosale', kind: 'no_sale', currency: 'USD', amountMinor: 0, reason: 'drawer open no sale',
  }, { cookie: cookies.cashier });
  eq(cmNoSale.status, 201, 'cashier no_sale amount 0 → 201', cmNoSale.data);
  eq(cmNoSale.data?.amountMinor, 0, 'no_sale amountMinor 0');
  eq(cmNoSale.data?.actor, 'v3cash', 'no_sale actor cashier');

  const cmList = await api('GET', `/api/cash-movements?shiftId=${S.shiftId}`);
  eq(cmList.status, 200, 'GET cash movements by shiftId → 200');
  check(Array.isArray(cmList.data) && cmList.data.length === 5, 'cash movements list has 5 distinct rows (replay not duplicated)', cmList.data?.length);
  const cmSorted = (cmList.data ?? []).every((row, i, arr) => i === 0 || arr[i - 1].createdAt > row.createdAt || (arr[i - 1].createdAt === row.createdAt && arr[i - 1].id > row.id));
  check(cmSorted, 'cash movements list newest first');
  const cmLimit = await api('GET', `/api/cash-movements?shiftId=${S.shiftId}&limit=2`);
  eq(cmLimit.data?.length, 2, 'cash movements limit=2 returns 2');
  const cmCashierList = await api('GET', `/api/cash-movements?shiftId=${S.shiftId}`, undefined, { cookie: cookies.cashier });
  eq(cmCashierList.status, 200, 'cashier GET cash movements → 200');
  const cmBadShift = await api('GET', '/api/cash-movements?shiftId=abc');
  eq(cmBadShift.status, 400, 'cash movements invalid shiftId → 400');

  const x1Res = await api('GET', `/api/shifts/${S.shiftId}/report?kind=x`);
  eq(x1Res.status, 200, 'GET X report after cash movements → 200', x1Res.data);
  const x1 = x1Res.data;
  S.x1 = x1;
  eq(x1?.kind, 'x', 'X report kind x');
  eq(x1?.shift?.id, S.shiftId, 'X report shift id');
  eq(x1?.shift?.status, 'open', 'X report shift open');
  check(typeof x1?.generatedAt === 'string', 'X report generatedAt string');
  eq(x1?.store?.nameEn, 'Barhomnz V3 Test Shop', 'X report store.nameEn');
  eq(x1?.store?.nameAr, 'Barhomnz V3 Test Shop AR', 'X report store.nameAr');
  eq(x1?.store?.phone, '0900000000', 'X report store.phone');
  eq(x1?.store?.taxNumber, 'TAX-V3-001', 'X report store.taxNumber');
  check(x1?.totals && typeof x1.totals.salesCount === 'number', 'X report totals.salesCount number');
  eq(x1?.totals?.salesCount, x0?.totals?.salesCount, 'X report salesCount stable between cash movements');
  check(x1?.totals?.grossSalesUsdCents > 0, 'X report grossSalesUsdCents > 0');
  check(x1?.totals?.discountsUsdCents > 0, 'X report discountsUsdCents > 0');
  check(x1?.totals?.promoDiscountsUsdCents > 0, 'X report promoDiscountsUsdCents > 0');
  check(x1?.totals?.refundsUsdCents > 0, 'X report refundsUsdCents > 0');
  eq(x1?.totals?.expensesUsdCents, 0, 'X report expensesUsdCents 0');
  eq(x1?.totals?.netSalesUsdCents, x1.totals.grossSalesUsdCents - x1.totals.discountsUsdCents - x1.totals.refundsUsdCents, 'X report netSales = gross - discounts - refunds');
  eq(x1?.totals?.grossSalesUsdCents, x0?.totals?.grossSalesUsdCents, 'X report gross stable between cash movements');
  eq(x1?.totals?.discountsUsdCents, x0?.totals?.discountsUsdCents, 'X report discounts stable between cash movements');
  check(Array.isArray(x1?.paymentTotals), 'X report paymentTotals array');
  const ptCardSYP = (x1?.paymentTotals ?? []).find((p) => p.method === 'card' && p.currency === 'SYP');
  check(ptCardSYP && ptCardSYP.amountMinor === 145000 && ptCardSYP.count === 1, 'X report paymentTotals card SYP 145000 x1', ptCardSYP);
  const ptCashSYP = (x1?.paymentTotals ?? []).find((p) => p.method === 'cash' && p.currency === 'SYP');
  check(ptCashSYP && ptCashSYP.amountMinor === 145000 && ptCashSYP.count === 1, 'X report paymentTotals cash SYP 145000 x1', ptCashSYP);
  const ptCashUSD = (x1?.paymentTotals ?? []).find((p) => p.method === 'cash' && p.currency === 'USD');
  check(ptCashUSD && ptCashUSD.amountMinor > 0 && ptCashUSD.count >= 1, 'X report paymentTotals cash USD present', ptCashUSD);
  check(ptCardSYP && typeof ptCardSYP.count === 'number' && typeof ptCardSYP.amountMinor === 'number', 'paymentTotals rows shape');
  deepEq(x1?.cashMovements?.payIn, { USD: 2000, TL: 0, SYP: 5000 }, 'X report cashMovements.payIn');
  deepEq(x1?.cashMovements?.payOut, { USD: 0, TL: 0, SYP: 2000 }, 'X report cashMovements.payOut');
  deepEq(x1?.cashMovements?.drop, { USD: 500, TL: 0, SYP: 0 }, 'X report cashMovements.drop');
  eq(x1?.cashMovements?.noSaleCount, 1, 'X report cashMovements.noSaleCount 1');
  deepEq(x1?.opening, { USD: 10000, TL: 0, SYP: 0 }, 'X report opening floats');
  eq(x1?.expected?.USD?.cash, x0?.expected?.USD?.cash + 2000 - 500, 'X report expected USD cash reflects pay_in - drop');
  eq(x1?.expected?.SYP?.cash, x0?.expected?.SYP?.cash + 5000 - 2000, 'X report expected SYP cash reflects pay_in - pay_out');
  eq(x1?.expected?.TL?.cash, 0, 'X report expected TL cash stays 0 (retired bucket)');
  eq(x0?.expected?.USD?.cash, 10000 + 1800 + 2000 + 1700 + 1900 + 1000 + 1000 + 900 + 950 + 500 + 200 - 950 - 500, 'X expected USD cash matches expected sale/refund flows');
  eq(x0?.expected?.TL?.cash, 0, 'X expected TL cash 0 (retired bucket, card SYP not drawer)');
  eq(x0?.expected?.SYP?.cash, 145000, 'X expected SYP cash 145000 from cross-currency cash row');
  eq(x1?.counted, null, 'X report open counted null');
  eq(x1?.variance, null, 'X report open variance null');
  eq(x1?.notes, null, 'X report open notes null');
  check(typeof x1?.text === 'string' && x1.text.split('\n').length > 20, 'X report text is multi-line');
  check(x1?.text?.includes('(X)'), 'X report text includes (X) title');
  check(x1?.text?.includes('USD'), 'X report text includes USD');
  check(x1?.text?.includes('Barhomnz V3 Test Shop'), 'X report text includes shop name');

  const xBadKind = await api('GET', `/api/shifts/${S.shiftId}/report?kind=q`);
  check(xBadKind.status === 422 || xBadKind.status === 400, 'GET shift report invalid kind → 400/422', xBadKind.status);
  eq(errCode(xBadKind), 'VALIDATION_ERROR', 'GET shift report invalid kind code');
  const xMissingShift = await api('GET', '/api/shifts/999999/report?kind=x');
  eq(xMissingShift.status, 404, 'GET shift report nonexistent shift → 404');
  eq(errCode(xMissingShift), 'SHIFT_NOT_FOUND', 'GET shift report nonexistent shift code');
  const zOpen = await api('GET', `/api/shifts/${S.shiftId}/report?kind=z`);
  eq(zOpen.status, 409, 'GET Z report on open shift → 409');
  eq(errCode(zOpen), 'SHIFT_NOT_CLOSED', 'GET Z report on open shift code');

  /* ================================================================== */
  section('Purchasing — landed cost + supplier price comparison');
  /* ================================================================== */
  const supA = await api('POST', '/api/suppliers', { name: 'V3 Supplier Alpha', phone: '111', email: 'alpha@example.com' });
  eq(supA.status, 201, 'create supplier Alpha → 201');
  S.supA = supA.data.id;
  const supB = await api('POST', '/api/suppliers', { name: 'V3 Supplier Beta' });
  eq(supB.status, 201, 'create supplier Beta → 201');
  S.supB = supB.data.id;

  const lp1Res = await api('POST', '/api/products', {
    sku: 'V3-LP1', nameEn: 'V3 Landed Product One', costUsdCents: 10, salePriceUsdCents: 1000, onHand: 0, unit: 'piece',
  });
  eq(lp1Res.status, 201, 'create product LP1 → 201');
  S.lp1 = lp1Res.data.id;
  const lp2Res = await api('POST', '/api/products', {
    sku: 'V3-LP2', nameEn: 'V3 Landed Product Two', costUsdCents: 10, salePriceUsdCents: 1000, onHand: 0, unit: 'piece',
  });
  eq(lp2Res.status, 201, 'create product LP2 → 201');
  S.lp2 = lp2Res.data.id;

  const purA1Res = await api('POST', '/api/purchases', {
    clientRequestId: 'v3-pur-a1',
    supplierId: S.supA,
    invoiceRef: 'A-1',
    receivedDate: bizDate,
    lines: [
      { productId: S.lp1, qty: 5, unit: 'piece', unitCostUsdCents: 1000 },
      { productId: S.lp2, qty: 10, unit: 'piece', unitCostUsdCents: 500 },
    ],
    landedCost: { amountUsdCents: 600, method: 'qty', note: 'qty freight' },
  });
  eq(purA1Res.status, 201, 'create purchase A1 with landed cost qty → 201', purA1Res.data);
  const purA1 = purA1Res.data;
  S.purA1 = purA1.id;
  eq(purA1?.supplierName, 'V3 Supplier Alpha', 'purchase A1 supplierName');
  eq(purA1?.totalCostUsdCents, 10000, 'purchase A1 totalCostUsdCents 10000');
  eq(purA1?.landedCostUsdCents, 600, 'purchase A1 landedCostUsdCents 600');
  eq(purA1?.landedCostMethod, 'qty', 'purchase A1 landedCostMethod qty');
  eq(purA1?.landedCostNote, 'qty freight', 'purchase A1 landedCostNote');
  eq(purA1?.returnsTotalUsdCents, 0, 'purchase A1 returnsTotalUsdCents 0');
  eq(purA1?.balanceUsdCents, 10000, 'purchase A1 balanceUsdCents 10000');
  eq(purA1?.paymentStatus, 'unpaid', 'purchase A1 paymentStatus unpaid');
  eq(purA1?.lines?.length, 2, 'purchase A1 two lines');
  eq(purA1?.lines?.[0]?.lineTotalUsdCents, 5000, 'purchase A1 line 0 lineTotal 5000');
  eq(purA1?.lines?.[0]?.landedCostUsdCents, 200, 'purchase A1 line 0 landed share 200 (qty method)');
  eq(purA1?.lines?.[0]?.effectiveLineTotalUsdCents, 5200, 'purchase A1 line 0 effective total 5200');
  eq(purA1?.lines?.[1]?.landedCostUsdCents, 400, 'purchase A1 line 1 landed share 400 (qty method)');
  eq(purA1?.lines?.[1]?.effectiveLineTotalUsdCents, 5400, 'purchase A1 line 1 effective total 5400');
  eq(purA1?.lines?.[0]?.landedCostUsdCents + purA1?.lines?.[1]?.landedCostUsdCents, 600, 'purchase A1 landed shares sum to total');
  let lp1Now = await findProduct(S.lp1);
  let lp2Now = await findProduct(S.lp2);
  eq(lp1Now?.onHand, 5, 'LP1 onHand 5 after A1');
  eq(lp1Now?.costUsdCents, 1040, 'LP1 cost baseCostCeil(5200,5)=1040');
  eq(lp2Now?.onHand, 10, 'LP2 onHand 10 after A1');
  eq(lp2Now?.costUsdCents, 540, 'LP2 cost baseCostCeil(5400,10)=540');

  const patchedA1 = await api('PATCH', `/api/purchases/${S.purA1}`, {
    clientRequestId: 'v3-pur-a1-edit',
    supplierId: S.supA,
    invoiceRef: 'A-1',
    note: 'edited freight',
    receivedDate: bizDate,
    lines: [
      { productId: S.lp1, qty: 5, unit: 'piece', unitCostUsdCents: 1000 },
      { productId: S.lp2, qty: 10, unit: 'piece', unitCostUsdCents: 500 },
    ],
    landedCost: { amountUsdCents: 900, method: 'value', note: 'value freight' },
  });
  eq(patchedA1.status, 200, 'PATCH purchase A1 landed cost value → 200', patchedA1.data);
  eq(patchedA1.data?.landedCostUsdCents, 900, 'patched A1 landedCostUsdCents 900');
  eq(patchedA1.data?.landedCostMethod, 'value', 'patched A1 landedCostMethod value');
  eq(patchedA1.data?.landedCostNote, 'value freight', 'patched A1 landedCostNote');
  eq(patchedA1.data?.note, 'edited freight', 'patched A1 note');
  eq(patchedA1.data?.lines?.[0]?.landedCostUsdCents, 450, 'patched A1 line 0 landed share 450');
  eq(patchedA1.data?.lines?.[0]?.effectiveLineTotalUsdCents, 5450, 'patched A1 line 0 effective total 5450');
  eq(patchedA1.data?.lines?.[1]?.landedCostUsdCents, 450, 'patched A1 line 1 landed share 450');
  lp1Now = await findProduct(S.lp1);
  lp2Now = await findProduct(S.lp2);
  eq(lp1Now?.costUsdCents, 1090, 'LP1 cost recomputed baseCostCeil(5450,5)=1090');
  eq(lp2Now?.costUsdCents, 545, 'LP2 cost recomputed baseCostCeil(5450,10)=545');

  const purB1Res = await api('POST', '/api/purchases', {
    clientRequestId: 'v3-pur-b1',
    supplierId: S.supB,
    invoiceRef: 'B-1',
    receivedDate: bizDate,
    lines: [{ productId: S.lp1, qty: 10, unit: 'piece', unitCostUsdCents: 900 }],
    landedCost: { amountUsdCents: 500, method: 'value' },
  });
  eq(purB1Res.status, 201, 'create purchase B1 from Beta → 201', purB1Res.data);
  const purB1 = purB1Res.data;
  eq(purB1?.landedCostUsdCents, 500, 'purchase B1 landedCostUsdCents 500');
  eq(purB1?.landedCostNote, null, 'purchase B1 landedCostNote null');
  eq(purB1?.lines?.[0]?.landedCostUsdCents, 500, 'purchase B1 single line landed share 500');
  eq(purB1?.lines?.[0]?.effectiveLineTotalUsdCents, 9500, 'purchase B1 effective total 9500');
  eq(typeof purB1?.lines?.[0]?.id, 'number', 'purchase line DTO exposes purchase item id for returns');
  lp1Now = await findProduct(S.lp1);
  eq(lp1Now?.onHand, 15, 'LP1 onHand 15 after B1');
  eq(lp1Now?.costUsdCents, 950, 'LP1 cost baseCostCeil(9500,10)=950');

  const purA2Res = await api('POST', '/api/purchases', {
    clientRequestId: 'v3-pur-a2',
    supplierId: S.supA,
    invoiceRef: 'A-2',
    receivedDate: bizDate,
    lines: [
      { productId: S.lp1, qty: 4, unit: 'piece', unitCostUsdCents: 1200 },
      { productId: S.lp2, qty: 5, unit: 'piece', unitCostUsdCents: 400 },
    ],
  });
  eq(purA2Res.status, 201, 'create purchase A2 without landed cost → 201', purA2Res.data);
  eq(purA2Res.data?.landedCostUsdCents, 0, 'purchase A2 default landed 0');
  eq(purA2Res.data?.landedCostMethod, 'value', 'purchase A2 default landedCostMethod value');
  eq(purA2Res.data?.lines?.[0]?.effectiveLineTotalUsdCents, purA2Res.data?.lines?.[0]?.lineTotalUsdCents, 'purchase A2 effective = line total when no landed');
  lp1Now = await findProduct(S.lp1);
  lp2Now = await findProduct(S.lp2);
  eq(lp1Now?.costUsdCents, 1200, 'LP1 cost 1200 from latest purchase A2');
  eq(lp2Now?.costUsdCents, 400, 'LP2 cost 400 from latest purchase A2');
  eq(lp1Now?.onHand, 19, 'LP1 onHand 19 after A2');
  eq(lp2Now?.onHand, 15, 'LP2 onHand 15 after A2');

  const spLp1 = await api('GET', `/api/supplier-prices?productId=${S.lp1}`);
  eq(spLp1.status, 200, 'GET supplier-prices productId LP1 → 200');
  check(Array.isArray(spLp1.data) && spLp1.data.length === 1, 'supplier-prices LP1 one product row');
  const spRow = spLp1.data?.[0];
  eq(spRow?.productId, S.lp1, 'supplier-prices LP1 productId');
  eq(spRow?.sku, 'V3-LP1', 'supplier-prices LP1 sku');
  eq(spRow?.baseUnit, 'piece', 'supplier-prices LP1 baseUnit');
  eq(spRow?.suppliers?.length, 2, 'supplier-prices LP1 two suppliers');
  eq(spRow?.suppliers?.[0]?.supplierId, S.supB, 'supplier-prices LP1 sorted asc: Beta first');
  eq(spRow?.suppliers?.[0]?.baseUnitCostUsdCents, 950, 'supplier-prices LP1 Beta baseUnitCost 950');
  eq(spRow?.suppliers?.[1]?.supplierId, S.supA, 'supplier-prices LP1 Alpha second');
  eq(spRow?.suppliers?.[1]?.baseUnitCostUsdCents, 1200, 'supplier-prices LP1 Alpha baseUnitCost 1200');
  eq(spRow?.suppliers?.[1]?.purchaseId, purA2Res.data?.id, 'supplier-prices LP1 Alpha latest purchase A2');
  eq(spRow?.suppliers?.[1]?.unitCostUsdCents, 1200, 'supplier-prices LP1 Alpha unitCost 1200');
  eq(spRow?.suppliers?.[1]?.qty, 4, 'supplier-prices LP1 Alpha qty 4');
  eq(spRow?.bestSupplierId, S.supB, 'supplier-prices LP1 bestSupplierId Beta');
  eq(spRow?.minBaseUnitCostUsdCents, 950, 'supplier-prices LP1 min 950');
  eq(spRow?.maxBaseUnitCostUsdCents, 1200, 'supplier-prices LP1 max 1200');
  eq(spRow?.latestSupplierId, S.supA, 'supplier-prices LP1 latestSupplierId Alpha');
  eq(spRow?.latestBaseUnitCostUsdCents, 1200, 'supplier-prices LP1 latestBaseUnitCost 1200');

  const spLp2 = await api('GET', `/api/supplier-prices?productId=${S.lp2}`);
  eq(spLp2.status, 200, 'GET supplier-prices LP2 → 200');
  const spRow2 = spLp2.data?.[0];
  eq(spRow2?.suppliers?.length, 1, 'supplier-prices LP2 one supplier');
  eq(spRow2?.suppliers?.[0]?.supplierId, S.supA, 'supplier-prices LP2 supplier Alpha');
  eq(spRow2?.suppliers?.[0]?.baseUnitCostUsdCents, 400, 'supplier-prices LP2 baseUnitCost 400 (latest A2)');
  eq(spRow2?.bestSupplierId, S.supA, 'supplier-prices LP2 bestSupplier Alpha');
  eq(spRow2?.latestSupplierId, S.supA, 'supplier-prices LP2 latestSupplier Alpha');
  eq(spRow2?.minBaseUnitCostUsdCents, 400, 'supplier-prices LP2 min 400');
  eq(spRow2?.maxBaseUnitCostUsdCents, 400, 'supplier-prices LP2 max 400');

  const spNoPurchase = await api('GET', `/api/supplier-prices?productId=${S.pAmt}`);
  eq(spNoPurchase.status, 200, 'GET supplier-prices product without purchases → 200');
  check(Array.isArray(spNoPurchase.data) && spNoPurchase.data.length === 1, 'supplier-prices no-purchase row present');
  eq(spNoPurchase.data?.[0]?.productId, S.pAmt, 'supplier-prices no-purchase productId');
  deepEq(spNoPurchase.data?.[0]?.suppliers, [], 'supplier-prices no-purchase suppliers []');
  eq(spNoPurchase.data?.[0]?.latestSupplierId, null, 'supplier-prices no-purchase latestSupplierId null');
  eq(spNoPurchase.data?.[0]?.bestSupplierId, null, 'supplier-prices no-purchase bestSupplierId null');
  eq(spNoPurchase.data?.[0]?.minBaseUnitCostUsdCents, null, 'supplier-prices no-purchase min null');
  eq(spNoPurchase.data?.[0]?.maxBaseUnitCostUsdCents, null, 'supplier-prices no-purchase max null');

  const spAll = await api('GET', '/api/supplier-prices');
  eq(spAll.status, 200, 'GET supplier-prices all → 200');
  check(Array.isArray(spAll.data) && spAll.data.length >= 2, 'supplier-prices all returns purchased products (LP1 + LP2)', spAll.data?.length);
  check((spAll.data ?? []).some((r) => r.productId === S.lp1) && (spAll.data ?? []).some((r) => r.productId === S.lp2), 'supplier-prices all includes LP1 and LP2');
  const spAllSorted = (spAll.data ?? []).every((row, i, arr) => {
    if (i === 0) return true;
    const a = String(arr[i - 1].nameEn ?? arr[i - 1].nameAr ?? arr[i - 1].sku).toLowerCase();
    const b = String(row.nameEn ?? row.nameAr ?? row.sku).toLowerCase();
    return a < b || (a === b && arr[i - 1].productId <= row.productId);
  });
  check(spAllSorted, 'supplier-prices all sorted by product name');
  check((spAll.data ?? []).every((row) => Array.isArray(row.suppliers) && row.suppliers.every((s, i, arr) => i === 0 || arr[i - 1].baseUnitCostUsdCents <= s.baseUnitCostUsdCents)), 'supplier-prices suppliers sorted asc');
  const spBad = await api('GET', '/api/supplier-prices?productId=abc');
  eq(spBad.status, 400, 'supplier-prices invalid productId → 400');
  eq(errCode(spBad), 'VALIDATION_ERROR', 'supplier-prices invalid productId code');
  const spMissing = await api('GET', '/api/supplier-prices?productId=999999');
  eq(spMissing.status, 404, 'supplier-prices missing product → 404');
  eq(errCode(spMissing), 'PRODUCT_NOT_FOUND', 'supplier-prices missing product code');

  // Stockkeeper may create purchases (purchases_manage).
  const stockPurSup = await api('POST', '/api/suppliers', { name: 'V3 Supplier Stock' });
  eq(stockPurSup.status, 201, 'create stockkeeper supplier → 201');
  const stockPurProd = await api('POST', '/api/products', {
    sku: 'V3-SK-1', nameEn: 'V3 Stockkeeper Purchase Item', costUsdCents: 10, salePriceUsdCents: 100, onHand: 0, unit: 'piece',
  });
  eq(stockPurProd.status, 201, 'create stockkeeper purchase product → 201');
  const skPurchase = await api('POST', '/api/purchases', {
    clientRequestId: 'v3-sk-purchase-1',
    supplierId: stockPurSup.data.id,
    receivedDate: bizDate,
    lines: [{ productId: stockPurProd.data.id, qty: 1, unit: 'piece', unitCostUsdCents: 50 }],
  }, { cookie: cookies.stock });
  eq(skPurchase.status, 201, 'stockkeeper POST /api/purchases → 201', skPurchase.data);
  eq(skPurchase.data?.supplierName, 'V3 Supplier Stock', 'stockkeeper purchase supplierName');
  eq(skPurchase.data?.totalCostUsdCents, 50, 'stockkeeper purchase total 50');

  /* ================================================================== */
  section('Purchase returns (debit notes)');
  /* ================================================================== */
  const supRet = await api('POST', '/api/suppliers', { name: 'V3 Supplier Return' });
  eq(supRet.status, 201, 'create supplier Return → 201');
  S.supRet = supRet.data.id;
  const rp1Res = await api('POST', '/api/products', {
    sku: 'V3-RP1', nameEn: 'V3 Return Product One', costUsdCents: 10, salePriceUsdCents: 1500, onHand: 0, unit: 'piece',
  });
  eq(rp1Res.status, 201, 'create product RP1 → 201');
  S.rp1 = rp1Res.data.id;
  const rp2Res = await api('POST', '/api/products', {
    sku: 'V3-RP2', nameEn: 'V3 Return Product Two', costUsdCents: 10, salePriceUsdCents: 1000, onHand: 0, unit: 'piece',
  });
  eq(rp2Res.status, 201, 'create product RP2 → 201');
  S.rp2 = rp2Res.data.id;

  const purRetRes = await api('POST', '/api/purchases', {
    clientRequestId: 'v3-pur-ret1',
    supplierId: S.supRet,
    receivedDate: bizDate,
    lines: [
      { productId: S.rp1, qty: 5, unit: 'piece', unitCostUsdCents: 1000 },
      { productId: S.rp2, qty: 10, unit: 'piece', unitCostUsdCents: 500 },
    ],
  });
  eq(purRetRes.status, 201, 'create purchase for returns → 201', purRetRes.data);
  const purRet = purRetRes.data;
  S.purRet = purRet.id;
  eq(purRet?.totalCostUsdCents, 10000, 'purchase returns totalCost 10000');
  eq((await findProduct(S.rp1))?.onHand, 5, 'RP1 stock 5 after purchase');
  eq((await findProduct(S.rp2))?.onHand, 10, 'RP2 stock 10 after purchase');
  eq((await findProduct(S.rp1))?.costUsdCents, 1000, 'RP1 cost 1000 after purchase');
  eq((await findProduct(S.rp2))?.costUsdCents, 500, 'RP2 cost 500 after purchase');

  // NOTE: PurchaseLineDto does not expose the purchase-item id, so the test
  // fixture reads the ids straight from the read-only DB copy (see report).
  const retItems = readPurchaseItems(S.purRet);
  check(retItems.length === 2, 'DB fixture read 2 purchase items for return purchase', retItems);
  const retItem1 = retItems.find((i) => i.product_id === S.rp1)?.id;
  const retItem2 = retItems.find((i) => i.product_id === S.rp2)?.id;
  const foreignItem = readPurchaseItems(S.purA1)[0]?.id;
  check(typeof retItem1 === 'number' && typeof retItem2 === 'number' && typeof foreignItem === 'number', 'purchase item ids available for fixtures');

  // Deplete RP1 stock via adjustment: 5 → 2.
  const adjRp1 = await api('POST', `/api/products/${S.rp1}/adjust`, {
    clientRequestId: 'v3-adj-rp1', delta: -3, reason: 'damage', note: 'V3 return test shrink',
  });
  eq(adjRp1.status, 200, 'adjust RP1 -3 → 200');
  eq(adjRp1.data?.onHand, 2, 'RP1 onHand 2 after adjustment');

  const retMissingPurchase = await api('POST', '/api/purchase-returns', {
    clientRequestId: 'v3-ret-no-pur', purchaseId: 999999, lines: [{ purchaseItemId: retItem1, qty: 1 }],
  });
  eq(retMissingPurchase.status, 404, 'purchase return missing purchase → 404');
  eq(errCode(retMissingPurchase), 'PURCHASE_NOT_FOUND', 'purchase return missing purchase code');
  const retEmptyLines = await api('POST', '/api/purchase-returns', {
    clientRequestId: 'v3-ret-empty', purchaseId: S.purRet, lines: [],
  });
  check(retEmptyLines.status === 400 || retEmptyLines.status === 422, 'purchase return empty lines → 400/422');
  const retDupLines = await api('POST', '/api/purchase-returns', {
    clientRequestId: 'v3-ret-dup', purchaseId: S.purRet,
    lines: [{ purchaseItemId: retItem1, qty: 1 }, { purchaseItemId: retItem1, qty: 1 }],
  });
  eq(retDupLines.status, 422, 'purchase return duplicate item id → 422');
  eq(errCode(retDupLines), 'INVALID_RETURN_LINES', 'purchase return duplicate code INVALID_RETURN_LINES');
  const retForeign = await api('POST', '/api/purchase-returns', {
    clientRequestId: 'v3-ret-foreign', purchaseId: S.purRet,
    lines: [{ purchaseItemId: foreignItem, qty: 1 }],
  });
  eq(retForeign.status, 422, 'purchase return foreign item id → 422');
  eq(errCode(retForeign), 'INVALID_RETURN_LINES', 'purchase return foreign code INVALID_RETURN_LINES');
  const retExceeds = await api('POST', '/api/purchase-returns', {
    clientRequestId: 'v3-ret-exceeds', purchaseId: S.purRet,
    lines: [{ purchaseItemId: retItem1, qty: 6 }],
  });
  eq(retExceeds.status, 422, 'purchase return qty exceeding purchased → 422');
  eq(errCode(retExceeds), 'RETURN_QTY_EXCEEDS', 'purchase return exceeds code RETURN_QTY_EXCEEDS');
  eq(retExceeds.data?.error?.details?.purchaseItemId, retItem1, 'RETURN_QTY_EXCEEDS details.purchaseItemId');
  eq(retExceeds.data?.error?.details?.remainingQty, 5, 'RETURN_QTY_EXCEEDS details.remainingQty 5');
  const retInsufStock = await api('POST', '/api/purchase-returns', {
    clientRequestId: 'v3-ret-insuf-stock', purchaseId: S.purRet,
    lines: [{ purchaseItemId: retItem1, qty: 3 }],
  });
  eq(retInsufStock.status, 422, 'purchase return exceeding on-hand stock → 422');
  eq(errCode(retInsufStock), 'INSUFFICIENT_STOCK', 'purchase return insufficient stock code INSUFFICIENT_STOCK');
  eq(retInsufStock.data?.error?.details?.productId, S.rp1, 'INSUFFICIENT_STOCK details.productId');
  eq(retInsufStock.data?.error?.details?.onHand, 2, 'INSUFFICIENT_STOCK details.onHand 2');
  eq(retInsufStock.data?.error?.details?.requestedBaseQty, 3, 'INSUFFICIENT_STOCK details.requestedBaseQty 3');

  const retSuccessReq = {
    clientRequestId: 'v3-pr-ret-1',
    purchaseId: S.purRet,
    lines: [{ purchaseItemId: retItem1, qty: 2, reason: 'damaged' }],
    reason: 'damaged',
    note: 'broken boxes',
  };
  const retSuccess = await api('POST', '/api/purchase-returns', retSuccessReq);
  eq(retSuccess.status, 201, 'create purchase return success → 201', retSuccess.data);
  const ret1 = retSuccess.data;
  S.purchaseReturn1 = ret1?.id;
  check(/^PR-\d{8}-\d+$/.test(ret1?.returnNo ?? ''), 'purchase return returnNo format PR-YYYYMMDD-<id>', ret1?.returnNo);
  eq(ret1?.returnNo, `PR-${bizDate.replace(/-/g, '')}-${ret1?.id}`, 'purchase return returnNo exact');
  eq(ret1?.purchaseId, S.purRet, 'purchase return purchaseId');
  eq(ret1?.supplierId, S.supRet, 'purchase return supplierId');
  eq(ret1?.supplierName, 'V3 Supplier Return', 'purchase return supplierName');
  eq(ret1?.businessDate, bizDate, 'purchase return businessDate');
  eq(ret1?.reason, 'damaged', 'purchase return reason');
  eq(ret1?.note, 'broken boxes', 'purchase return note');
  eq(ret1?.totalUsdCents, 2000, 'purchase return totalUsdCents 2000');
  eq(ret1?.actor, OWNER_USER, 'purchase return actor');
  eq(ret1?.clientRequestId, 'v3-pr-ret-1', 'purchase return clientRequestId');
  eq(ret1?.items?.length, 1, 'purchase return one item');
  eq(ret1?.items?.[0]?.purchaseItemId, retItem1, 'purchase return item purchaseItemId');
  eq(ret1?.items?.[0]?.productId, S.rp1, 'purchase return item productId');
  eq(ret1?.items?.[0]?.sku, 'V3-RP1', 'purchase return item sku snapshot');
  eq(ret1?.items?.[0]?.nameEn, 'V3 Return Product One', 'purchase return item nameEn snapshot');
  eq(ret1?.items?.[0]?.qty, 2, 'purchase return item qty 2');
  eq(ret1?.items?.[0]?.baseQty, 2, 'purchase return item baseQty 2');
  eq(ret1?.items?.[0]?.unitCostUsdCents, 1000, 'purchase return item unitCost 1000');
  eq(ret1?.items?.[0]?.lineTotalUsdCents, 2000, 'purchase return item lineTotal 2000');
  eq(ret1?.items?.[0]?.reason, 'damaged', 'purchase return item reason');
  eq((await findProduct(S.rp1))?.onHand, 0, 'RP1 stock decreased to 0 by return');
  eq((await findProduct(S.rp1))?.costUsdCents, 1000, 'RP1 cost unchanged by return');

  const retMov = await api('GET', `/api/inventory/movements?productId=${S.rp1}`);
  eq(retMov.status, 200, 'GET RP1 inventory movements → 200');
  const retMovRow = (retMov.data ?? []).find((m) => m.reason === 'return_to_supplier' && String(m.referenceId) === String(ret1?.id));
  check(Boolean(retMovRow), 'return_to_supplier movement recorded for RP1', retMov.data);
  if (retMovRow) {
    eq(retMovRow.referenceType, 'purchase_return', 'return movement referenceType purchase_return');
    eq(retMovRow.kind, 'other', 'return movement kind other');
    eq(retMovRow.qtyChange, -2, 'return movement qtyChange -2');
  }

  const retReplay = await api('POST', '/api/purchase-returns', retSuccessReq);
  eq(retReplay.status, 200, 'purchase return replay → 200');
  eq(retReplay.data?.id, ret1?.id, 'purchase return replay same id');
  eq(retReplay.data?.returnNo, ret1?.returnNo, 'purchase return replay same returnNo');
  eq((await findProduct(S.rp1))?.onHand, 0, 'purchase return replay did not decrement stock again');

  const retExceeds2 = await api('POST', '/api/purchase-returns', {
    clientRequestId: 'v3-ret-exceeds-2', purchaseId: S.purRet,
    lines: [{ purchaseItemId: retItem1, qty: 4 }],
  });
  eq(retExceeds2.status, 422, 'purchase return exceeding remaining after prior return → 422');
  eq(errCode(retExceeds2), 'RETURN_QTY_EXCEEDS', 'second return exceeds code');
  eq(retExceeds2.data?.error?.details?.remainingQty, 3, 'second return remainingQty 3 (5-2)');

  const retSecondRes = await api('POST', '/api/purchase-returns', {
    clientRequestId: 'v3-pr-ret-2',
    purchaseId: S.purRet,
    lines: [{ purchaseItemId: retItem2, qty: 4 }],
    reason: 'expired',
  });
  eq(retSecondRes.status, 201, 'second purchase return (RP2 qty 4) → 201', retSecondRes.data);
  const ret2 = retSecondRes.data;
  S.purchaseReturn2 = ret2?.id;
  eq(ret2?.totalUsdCents, 2000, 'second return total 2000');
  eq((await findProduct(S.rp2))?.onHand, 6, 'RP2 stock 6 after returning 4 of 10');

  const returnsByPurchase = await api('GET', `/api/purchase-returns?purchaseId=${S.purRet}`);
  eq(returnsByPurchase.status, 200, 'GET purchase-returns?purchaseId → 200');
  check(Array.isArray(returnsByPurchase.data) && returnsByPurchase.data.length === 2, 'purchase-returns filter purchaseId returns 2');
  eq(returnsByPurchase.data?.[0]?.id, ret2?.id, 'purchase-returns newest first');
  check((returnsByPurchase.data ?? []).every((r) => r.items?.length === 1), 'purchase-returns include items');
  const returnsBySupplier = await api('GET', `/api/purchase-returns?supplierId=${S.supRet}`);
  eq(returnsBySupplier.status, 200, 'GET purchase-returns?supplierId → 200');
  eq(returnsBySupplier.data?.length, 2, 'purchase-returns filter supplierId returns 2');
  const returnsOtherSupplier = await api('GET', `/api/purchase-returns?supplierId=${S.supA}`);
  eq(returnsOtherSupplier.data?.length, 0, 'purchase-returns filter other supplier returns 0');
  const returnsByA1 = await api('GET', `/api/purchase-returns?purchaseId=${S.purA1}`);
  eq(returnsByA1.data?.length, 0, 'purchase-returns filter purchase without returns returns 0');

  const purchasesAfterReturns = await api('GET', '/api/purchases');
  eq(purchasesAfterReturns.status, 200, 'GET purchases after returns → 200');
  const retPurchaseDto = (purchasesAfterReturns.data ?? []).find((p) => p.id === S.purRet);
  eq(retPurchaseDto?.returnsTotalUsdCents, 4000, 'purchase DTO returnsTotalUsdCents 4000');
  eq(retPurchaseDto?.totalCostUsdCents, 10000, 'purchase DTO totalCostUsdCents 10000');
  eq(retPurchaseDto?.balanceUsdCents, 6000, 'purchase DTO balanceUsdCents 6000 (total - returns)');
  eq(retPurchaseDto?.paymentStatus, 'unpaid', 'purchase DTO paymentStatus unpaid');

  const supPayRes = await api('POST', '/api/supplier-payments', {
    clientRequestId: 'v3-sp-1', purchaseId: S.purRet, amountUsdCents: 2000, method: 'cash', note: 'partial after return',
  });
  eq(supPayRes.status, 201, 'supplier payment 2000 → 201', supPayRes.data);
  const purchasesAfterPay = await api('GET', '/api/purchases');
  const retPurchasePaid = (purchasesAfterPay.data ?? []).find((p) => p.id === S.purRet);
  eq(retPurchasePaid?.paidUsdCents, 2000, 'purchase DTO paidUsdCents 2000');
  eq(retPurchasePaid?.balanceUsdCents, 4000, 'purchase DTO balanceUsdCents 4000 after payment');
  eq(retPurchasePaid?.paymentStatus, 'partial', 'purchase DTO paymentStatus partial');
  const supPayExceed = await api('POST', '/api/supplier-payments', {
    clientRequestId: 'v3-sp-2', purchaseId: S.purRet, amountUsdCents: 4001, method: 'cash',
  });
  eq(supPayExceed.status, 422, 'supplier payment exceeding remaining after returns → 422');
  eq(errCode(supPayExceed), 'PAYMENT_EXCEEDS_BALANCE', 'supplier payment exceeds code');
  eq(supPayExceed.data?.error?.details?.remainingUsdCents, 4000, 'supplier payment exceeds remainingUsdCents 4000');

  const patchWithReturns = await api('PATCH', `/api/purchases/${S.purRet}`, {
    clientRequestId: 'v3-pur-ret-edit',
    supplierId: S.supRet,
    receivedDate: bizDate,
    lines: [
      { productId: S.rp1, qty: 5, unit: 'piece', unitCostUsdCents: 1000 },
      { productId: S.rp2, qty: 10, unit: 'piece', unitCostUsdCents: 500 },
    ],
  });
  eq(patchWithReturns.status, 422, 'PATCH purchase with returns → 422');
  eq(errCode(patchWithReturns), 'PURCHASE_HAS_RETURNS', 'PATCH purchase with returns code');
  const deleteWithReturns = await api('DELETE', `/api/purchases/${S.purRet}`, { clientRequestId: 'v3-pur-ret-del' });
  eq(deleteWithReturns.status, 409, 'DELETE purchase with returns → 409');
  eq(errCode(deleteWithReturns), 'PURCHASE_HAS_RETURNS', 'DELETE purchase with returns code');

  /* ================================================================== */
  section('Inventory reports — reorder, dead stock, inventory age + CSV');
  /* ================================================================== */
  const catReports = await api('POST', '/api/categories', { nameEn: 'V3 Reports Cat', nameAr: 'V3 Reports Cat AR', color: '#001b2e', icon: 'chart', sortOrder: 4 });
  eq(catReports.status, 201, 'create category reports → 201');
  S.catReports = catReports.data.id;
  const repSup = await api('POST', '/api/suppliers', { name: 'V3 Report Supplier' });
  eq(repSup.status, 201, 'create report supplier → 201');
  S.repSup = repSup.data.id;

  const rSoldRes = await api('POST', '/api/products', {
    sku: 'V3-REP-SOLD', nameEn: 'V3 Report Sold', categoryId: S.catReports,
    costUsdCents: 500, salePriceUsdCents: 1000, onHand: 10, unit: 'piece', lowStockThreshold: 2,
  });
  eq(rSoldRes.status, 201, 'create report product SOLD → 201');
  S.rSold = rSoldRes.data.id;
  const rOutRes = await api('POST', '/api/products', {
    sku: 'V3-REP-OUT', nameEn: 'V3 Report Out', categoryId: S.catReports,
    costUsdCents: 300, salePriceUsdCents: 1000, onHand: 2, unit: 'piece',
  });
  eq(rOutRes.status, 201, 'create report product OUT → 201');
  S.rOut = rOutRes.data.id;
  const rLowRes = await api('POST', '/api/products', {
    sku: 'V3-REP-LOW', nameEn: 'V3 Report Low', categoryId: S.catReports,
    costUsdCents: 100, salePriceUsdCents: 500, onHand: 2, unit: 'piece', lowStockThreshold: 5,
  });
  eq(rLowRes.status, 201, 'create report product LOW → 201');
  S.rLow = rLowRes.data.id;
  const rDeadRes = await api('POST', '/api/products', {
    sku: 'V3-REP-DEAD', nameEn: 'V3 Report Dead', categoryId: S.catReports,
    costUsdCents: 200, salePriceUsdCents: 1000, onHand: 5, unit: 'piece',
  });
  eq(rDeadRes.status, 201, 'create report product DEAD → 201');
  S.rDead = rDeadRes.data.id;
  const rRecentRes = await api('POST', '/api/products', {
    sku: 'V3-REP-RECENT', nameEn: 'V3 Report Recent', categoryId: S.catReports,
    costUsdCents: 200, salePriceUsdCents: 1000, onHand: 5, unit: 'piece',
  });
  eq(rRecentRes.status, 201, 'create report product RECENT → 201');
  S.rRecent = rRecentRes.data.id;

  // R_SOLD: purchase 25 @ 500 (stock 10 → 35), PO 4 ordered, then sell 30 (stock 5).
  const repPurchase = await api('POST', '/api/purchases', {
    clientRequestId: 'v3-rep-purchase-1',
    supplierId: S.repSup,
    receivedDate: bizDate,
    lines: [{ productId: S.rSold, qty: 25, unit: 'piece', unitCostUsdCents: 500 }],
  });
  eq(repPurchase.status, 201, 'report purchase R_SOLD x25 → 201', repPurchase.data);
  const repPo = await api('POST', '/api/purchase-orders', {
    clientRequestId: 'v3-rep-po-1',
    supplierId: S.repSup,
    expectedAt: bizDate,
    notes: 'V3 report reorder PO',
    items: [{ productId: S.rSold, qty: 4, unit: 'piece', unitCostUsdCents: 500 }],
  });
  eq(repPo.status, 201, 'create ordered PO for R_SOLD qty 4 → 201', repPo.data);
  const repPoHead = repPo.data?.purchaseOrder ?? repPo.data;
  eq(repPoHead?.status, 'ordered', 'report PO status ordered');
  eq((await findProduct(S.rSold))?.onHand, 35, 'R_SOLD onHand 35 before sale');

  const repSaleSold = await api('POST', '/api/sales', saleBody('v3-sale-rep-sold', [
    { productId: S.rSold, qty: 30, unit: 'piece', unitPriceMinor: 1000 },
  ], { tenderedMinor: 30000 }));
  eq(repSaleSold.status, 201, 'report sale R_SOLD x30 → 201', repSaleSold.data);
  eq((await findProduct(S.rSold))?.onHand, 5, 'R_SOLD onHand 5 after sale');
  const repSaleOut = await api('POST', '/api/sales', saleBody('v3-sale-rep-out', [
    { productId: S.rOut, qty: 2, unit: 'piece', unitPriceMinor: 1000 },
  ], { tenderedMinor: 2000 }));
  eq(repSaleOut.status, 201, 'report sale R_OUT x2 → 201', repSaleOut.data);
  eq((await findProduct(S.rOut))?.onHand, 0, 'R_OUT onHand 0 after sale');
  const repSaleRecent = await api('POST', '/api/sales', saleBody('v3-sale-rep-recent', [
    { productId: S.rRecent, qty: 1, unit: 'piece', unitPriceMinor: 1000 },
  ], { tenderedMinor: 1000 }));
  eq(repSaleRecent.status, 201, 'report sale R_RECENT x1 → 201', repSaleRecent.data);
  eq((await findProduct(S.rRecent))?.onHand, 4, 'R_RECENT onHand 4 after sale');

  // Reorder report.
  const reorderRes = await api('GET', '/api/reports/reorder');
  eq(reorderRes.status, 200, 'GET /api/reports/reorder → 200');
  const reorder = reorderRes.data;
  eq(reorder?.leadDays, 7, 'reorder leadDays 7');
  eq(reorder?.coverDays, 14, 'reorder coverDays 14');
  check(typeof reorder?.generatedAt === 'string' && reorder.generatedAt.length > 0, 'reorder generatedAt string');
  check(Array.isArray(reorder?.rows) && reorder.rows.length >= 3, 'reorder rows array includes at least R_SOLD, R_OUT, R_LOW', reorder?.rows?.length);
  const reorderRow = (reorder?.rows ?? []).find((r) => r.productId === S.rSold);
  check(Boolean(reorderRow), 'reorder includes R_SOLD', reorder?.rows);
  if (reorderRow) {
    eq(reorderRow.sku, 'V3-REP-SOLD', 'reorder R_SOLD sku');
    eq(reorderRow.nameEn, 'V3 Report Sold', 'reorder R_SOLD nameEn');
    eq(reorderRow.onHand, 5, 'reorder R_SOLD onHand 5');
    eq(reorderRow.sold30, 30, 'reorder R_SOLD sold30 30');
    eq(reorderRow.avgDaily, 1, 'reorder R_SOLD avgDaily 1');
    eq(reorderRow.daysLeft, 5, 'reorder R_SOLD daysLeft 5');
    eq(reorderRow.onOrder, 4, 'reorder R_SOLD onOrder 4 from PO');
    eq(reorderRow.suggestedQty, 12, 'reorder R_SOLD suggestedQty 12');
    eq(reorderRow.unitCostUsdCents, 500, 'reorder R_SOLD unitCost 500');
    eq(reorderRow.estimatedCostUsdCents, 6000, 'reorder R_SOLD estimatedCost 6000');
    eq(reorderRow.lowStockThreshold, 2, 'reorder R_SOLD lowStockThreshold 2');
    eq(reorderRow.reorderPoint, 7, 'reorder R_SOLD reorderPoint 7');
    eq(reorderRow.supplierId, S.repSup, 'reorder R_SOLD supplierId');
    eq(reorderRow.supplierName, 'V3 Report Supplier', 'reorder R_SOLD supplierName');
  }
  const reorderOut = (reorder?.rows ?? []).find((r) => r.productId === S.rOut);
  check(Boolean(reorderOut), 'reorder includes out-of-stock sold R_OUT');
  if (reorderOut) {
    eq(reorderOut.onHand, 0, 'reorder R_OUT onHand 0');
    eq(reorderOut.sold30, 2, 'reorder R_OUT sold30 2');
    eq(reorderOut.suggestedQty, 2, 'reorder R_OUT suggestedQty 2');
    eq(reorderOut.daysLeft, 0, 'reorder R_OUT daysLeft 0');
    eq(reorderOut.onOrder, 0, 'reorder R_OUT onOrder 0');
    eq(reorderOut.supplierId, null, 'reorder R_OUT supplierId null');
  }
  const reorderLow = (reorder?.rows ?? []).find((r) => r.productId === S.rLow);
  check(Boolean(reorderLow), 'reorder includes low-stock R_LOW');
  if (reorderLow) {
    eq(reorderLow.onHand, 2, 'reorder R_LOW onHand 2');
    eq(reorderLow.sold30, 0, 'reorder R_LOW sold30 0');
    eq(reorderLow.avgDaily, 0, 'reorder R_LOW avgDaily 0');
    eq(reorderLow.daysLeft, null, 'reorder R_LOW daysLeft null');
    eq(reorderLow.suggestedQty, 0, 'reorder R_LOW suggestedQty 0');
    eq(reorderLow.reorderPoint, 5, 'reorder R_LOW reorderPoint 5');
    eq(reorderLow.estimatedCostUsdCents, 0, 'reorder R_LOW estimatedCost 0');
  }
  check(!(reorder?.rows ?? []).some((r) => r.productId === S.rDead), 'reorder excludes never-sold non-low R_DEAD');
  const reorderSorted = (reorder?.rows ?? []).every((row, i, arr) => i === 0 || arr[i - 1].suggestedQty > row.suggestedQty || (arr[i - 1].suggestedQty === row.suggestedQty && (arr[i - 1].onHand < row.onHand || (arr[i - 1].onHand === row.onHand && arr[i - 1].productId < row.productId))));
  check(reorderSorted, 'reorder rows sorted suggestedQty desc, onHand asc');

  const reorderCsv = await api('GET', '/api/reports/export.csv?type=reorder');
  eq(reorderCsv.status, 200, 'CSV export type=reorder → 200');
  check((reorderCsv.headers.get('content-type') ?? '').includes('text/csv'), 'CSV reorder content-type text/csv');
  const reorderHeader = String(reorderCsv.text).split(/\r?\n/)[0] ?? '';
  check(reorderHeader.includes('sold30') && reorderHeader.includes('suggestedQty') && reorderHeader.includes('supplier'), 'CSV reorder header columns', reorderHeader);
  check(String(reorderCsv.text).split(/\r?\n/).some((l) => l.startsWith(`${S.rSold},`)), 'CSV reorder includes R_SOLD row');

  // Dead stock.
  await api('PUT', '/api/settings', { values: { dead_stock_days: '45' } });
  const deadDefaultRes = await api('GET', '/api/reports/dead-stock');
  eq(deadDefaultRes.status, 200, 'GET /api/reports/dead-stock default → 200');
  eq(deadDefaultRes.data?.days, 45, 'dead-stock default uses setting dead_stock_days 45');
  await api('PUT', '/api/settings', { values: { dead_stock_days: '60' } });
  const deadRes = await api('GET', '/api/reports/dead-stock?days=30');
  eq(deadRes.status, 200, 'GET /api/reports/dead-stock?days=30 → 200');
  const dead = deadRes.data;
  eq(dead?.days, 30, 'dead-stock days 30');
  check(dead?.totals && typeof dead.totals.count === 'number', 'dead-stock totals count');
  eq(dead?.totals?.count, dead?.rows?.length, 'dead-stock totals.count = rows length');
  const deadRow = (dead?.rows ?? []).find((r) => r.productId === S.rDead);
  check(Boolean(deadRow), 'dead-stock includes never-sold R_DEAD');
  if (deadRow) {
    eq(deadRow.sku, 'V3-REP-DEAD', 'dead-stock R_DEAD sku');
    eq(deadRow.onHand, 5, 'dead-stock R_DEAD onHand 5');
    eq(deadRow.unitCostUsdCents, 200, 'dead-stock R_DEAD unitCost 200');
    eq(deadRow.stockValueUsdCents, 1000, 'dead-stock R_DEAD stockValue 1000');
    eq(deadRow.retailValueUsdCents, 5000, 'dead-stock R_DEAD retailValue 5000');
    eq(deadRow.lastSoldDate, null, 'dead-stock R_DEAD lastSoldDate null');
    eq(deadRow.daysSinceLastSale, null, 'dead-stock R_DEAD daysSinceLastSale null');
  }
  check(!(dead?.rows ?? []).some((r) => r.productId === S.rRecent), 'dead-stock excludes recently sold R_RECENT');
  check(!(dead?.rows ?? []).some((r) => r.productId === S.rSold), 'dead-stock excludes recently sold R_SOLD');
  check((dead?.rows ?? []).every((r) => r.onHand > 0), 'dead-stock rows all have onHand > 0');
  check((dead?.rows ?? []).every((r, i, arr) => i === 0 || arr[i - 1].stockValueUsdCents >= r.stockValueUsdCents), 'dead-stock rows sorted stockValue desc');
  const deadStockValueSum = (dead?.rows ?? []).reduce((sum, r) => sum + r.stockValueUsdCents, 0);
  const deadRetailSum = (dead?.rows ?? []).reduce((sum, r) => sum + r.retailValueUsdCents, 0);
  eq(dead?.totals?.stockValueUsdCents, deadStockValueSum, 'dead-stock totals stockValue sum matches rows');
  eq(dead?.totals?.retailValueUsdCents, deadRetailSum, 'dead-stock totals retailValue sum matches rows');
  eq(deadRow?.stockValueUsdCents, (deadRow?.onHand ?? 0) * (deadRow?.unitCostUsdCents ?? 0), 'dead-stock row stockValue = onHand * unitCost');
  eq(deadRow?.retailValueUsdCents, (deadRow?.onHand ?? 0) * 1000, 'dead-stock row retailValue = onHand * salePrice');

  for (const [q, name] of [['days=0', 'days=0'], ['days=abc', 'days=abc'], ['days=9999', 'days=9999'], ['days=-5', 'days=-5']]) {
    const r = await api('GET', `/api/reports/dead-stock?${q}`);
    check(r.status === 400 || r.status === 422, `dead-stock invalid ${name} → 400/422`, r.status);
    eq(errCode(r), 'VALIDATION_ERROR', `dead-stock invalid ${name} code`);
  }
  const deadCsv = await api('GET', '/api/reports/export.csv?type=dead-stock&days=30');
  eq(deadCsv.status, 200, 'CSV export type=dead-stock&days=30 → 200');
  check((deadCsv.headers.get('content-type') ?? '').includes('text/csv'), 'CSV dead-stock content-type text/csv');
  const deadHeader = String(deadCsv.text).split(/\r?\n/)[0] ?? '';
  check(deadHeader.includes('stockValue') && deadHeader.includes('lastSoldDate') && deadHeader.includes('daysSinceLastSale'), 'CSV dead-stock header columns', deadHeader);
  check(String(deadCsv.text).split(/\r?\n/).some((l) => l.startsWith(`${S.rDead},`)), 'CSV dead-stock includes R_DEAD row');
  const deadCsvBad = await api('GET', '/api/reports/export.csv?type=dead-stock&days=0');
  eq(deadCsvBad.status, 400, 'CSV dead-stock invalid days → 400');

  // Inventory age.
  const ageRes = await api('GET', '/api/reports/inventory-age');
  eq(ageRes.status, 200, 'GET /api/reports/inventory-age → 200');
  const age = ageRes.data;
  check(Array.isArray(age?.buckets) && age.buckets.length === 4, 'inventory-age 4 buckets');
  deepEq((age?.buckets ?? []).map((b) => b.key), ['0_30', '31_60', '61_90', '90_plus'], 'inventory-age bucket keys order');
  check((age?.buckets ?? []).every((b) => typeof b.units === 'number' && typeof b.productsCount === 'number' && typeof b.stockValueUsdCents === 'number'), 'inventory-age bucket fields numeric');
  check(Array.isArray(age?.rows) && age.rows.length > 0, 'inventory-age rows array', age?.rows?.length);
  const ageSorted = (age?.rows ?? []).every((r, i, arr) => i === 0 || arr[i - 1].ageDays >= r.ageDays);
  check(ageSorted, 'inventory-age rows sorted ageDays desc');
  const ageRowValid = (age?.rows ?? []).every((r) => {
    const expectedBucket = r.ageDays <= 30 ? '0_30' : r.ageDays <= 60 ? '31_60' : r.ageDays <= 90 ? '61_90' : '90_plus';
    return r.bucket === expectedBucket && r.stockValueUsdCents === r.onHand * r.unitCostUsdCents && Number.isFinite(r.ageDays) && r.ageDays >= 0 && r.onHand > 0;
  });
  check(ageRowValid, 'inventory-age row bucket/value formulas hold');
  for (const b of age?.buckets ?? []) {
    const group = (age.rows ?? []).filter((r) => r.bucket === b.key);
    eq(b.units, group.reduce((sum, r) => sum + r.onHand, 0), `inventory-age bucket ${b.key} units sum`);
    eq(b.productsCount, group.length, `inventory-age bucket ${b.key} productsCount`);
    eq(b.stockValueUsdCents, group.reduce((sum, r) => sum + r.stockValueUsdCents, 0), `inventory-age bucket ${b.key} stockValue sum`);
  }
  const ageDead = (age?.rows ?? []).find((r) => r.productId === S.rDead);
  check(Boolean(ageDead), 'inventory-age includes R_DEAD');
  if (ageDead) {
    // created_at is UTC while `today` is the store timezone, so a product
    // created just after local midnight can be 1 day old by calendar date.
    check(ageDead.ageDays >= -1 && ageDead.ageDays <= 1, 'inventory-age R_DEAD ageDays within ±1 (created today, UTC vs store tz)', ageDead.ageDays);
    eq(ageDead.bucket, '0_30', 'inventory-age R_DEAD bucket 0_30');
    eq(ageDead.lastSoldDate, null, 'inventory-age R_DEAD lastSoldDate null');
  }
  const ageSold = (age?.rows ?? []).find((r) => r.productId === S.rSold);
  check(Boolean(ageSold), 'inventory-age includes R_SOLD');
  if (ageSold) {
    eq(ageSold.lastSoldDate, bizDate, 'inventory-age R_SOLD lastSoldDate today');
    eq(ageSold.ageDays, 0, 'inventory-age R_SOLD ageDays 0');
    eq(ageSold.bucket, '0_30', 'inventory-age R_SOLD bucket 0_30');
  }
  check(!(age?.rows ?? []).some((r) => r.productId === S.rOut), 'inventory-age excludes out-of-stock R_OUT');
  const ageCsv = await api('GET', '/api/reports/export.csv?type=inventory-age');
  eq(ageCsv.status, 200, 'CSV export type=inventory-age → 200');
  check((ageCsv.headers.get('content-type') ?? '').includes('text/csv'), 'CSV inventory-age content-type text/csv');
  const ageHeader = String(ageCsv.text).split(/\r?\n/)[0] ?? '';
  check(ageHeader.includes('ageDays') && ageHeader.includes('bucket') && ageHeader.includes('stockValue'), 'CSV inventory-age header columns', ageHeader);

  /* ================================================================== */
  section('Stocktakes — create, scan, patch, complete, cancel');
  /* ================================================================== */
  const st1Res = await api('POST', '/api/products', {
    sku: 'V3-ST-1', nameEn: 'V3 Stock One', categoryId: S.catStock,
    costUsdCents: 200, salePriceUsdCents: 500, onHand: 5, unit: 'piece', barcode: 'V3STBC1',
  });
  eq(st1Res.status, 201, 'create ST1 → 201');
  S.st1 = st1Res.data.id;
  const st2Res = await api('POST', '/api/products', {
    sku: 'V3-ST-2', nameEn: 'V3 Stock Two', categoryId: S.catStock,
    costUsdCents: 150, salePriceUsdCents: 400, onHand: 8, unit: 'piece', barcode: 'V3STBC2',
  });
  eq(st2Res.status, 201, 'create ST2 → 201');
  S.st2 = st2Res.data.id;
  const st3Res = await api('POST', '/api/products', {
    sku: 'V3-ST-3', nameEn: 'V3 Stock Three', categoryId: S.catStock,
    costUsdCents: 100, salePriceUsdCents: 300, onHand: 3, unit: 'piece', barcode: 'V3STBC3',
  });
  eq(st3Res.status, 201, 'create ST3 → 201');
  S.st3 = st3Res.data.id;

  // Permission check inside stocktake context.
  eq((await api('GET', '/api/stocktakes', undefined, { cookie: cookies.cashier })).status, 403, 'cashier GET /api/stocktakes → 403');
  eq((await api('GET', '/api/stocktakes', undefined, { cookie: cookies.stock })).status, 200, 'stockkeeper GET /api/stocktakes → 200');

  const stCreateReq = {
    clientRequestId: 'v3-st-create-1',
    name: 'V3 Stocktake One',
    categoryId: S.catStock,
    blindCount: true,
    note: 'cycle count',
  };
  const stCreate = await api('POST', '/api/stocktakes', stCreateReq);
  eq(stCreate.status, 201, 'create stocktake → 201', stCreate.data);
  const stDetail = stCreate.data;
  S.stocktakeId = stDetail?.session?.id;
  eq(stDetail?.session?.name, 'V3 Stocktake One', 'stocktake session name');
  eq(stDetail?.session?.status, 'counting', 'stocktake session status counting');
  eq(stDetail?.session?.categoryId, S.catStock, 'stocktake session categoryId');
  eq(stDetail?.session?.blindCount, true, 'stocktake session blindCount true');
  eq(stDetail?.session?.note, 'cycle count', 'stocktake session note');
  eq(stDetail?.session?.itemCount, 3, 'stocktake session itemCount 3 (category seeded)');
  eq(stDetail?.session?.countedCount, 0, 'stocktake session countedCount 0');
  eq(stDetail?.session?.createdBy, OWNER_USER, 'stocktake session createdBy owner');
  eq(stDetail?.items?.length, 3, 'stocktake seeded 3 items');
  const stItem1 = stDetail?.items?.find((i) => i.productId === S.st1);
  const stItem2 = stDetail?.items?.find((i) => i.productId === S.st2);
  const stItem3 = stDetail?.items?.find((i) => i.productId === S.st3);
  eq(stItem1?.expectedQty, 5, 'stocktake item ST1 expectedQty live onHand 5');
  eq(stItem2?.expectedQty, 8, 'stocktake item ST2 expectedQty live onHand 8');
  eq(stItem3?.expectedQty, 3, 'stocktake item ST3 expectedQty live onHand 3');
  check(stItem1 && stItem2 && stItem3 && [stItem1, stItem2, stItem3].every((i) => i.countedQty === null && i.variance === null), 'stocktake items seeded uncounted with null variance');
  eq(stItem1?.unitCostUsdCents, 200, 'stocktake item ST1 unitCost 200');
  eq(stItem1?.sku, 'V3-ST-1', 'stocktake item ST1 sku');

  const stCreateReplay = await api('POST', '/api/stocktakes', stCreateReq);
  eq(stCreateReplay.status, 200, 'stocktake create replay → 200');
  eq(stCreateReplay.data?.session?.id, S.stocktakeId, 'stocktake create replay same id');
  eq(stCreateReplay.data?.items?.length, 3, 'stocktake create replay same items');
  const stBadName = await api('POST', '/api/stocktakes', { clientRequestId: 'v3-st-bad-name', name: '   ' });
  check(stBadName.status === 400 || stBadName.status === 422, 'stocktake blank name → 400/422');
  const stBadCat = await api('POST', '/api/stocktakes', { clientRequestId: 'v3-st-bad-cat', name: 'Bad Cat', categoryId: 999999 });
  eq(stBadCat.status, 422, 'stocktake nonexistent category → 422');
  eq(errCode(stBadCat), 'CATEGORY_NOT_FOUND', 'stocktake nonexistent category code');
  const stMissing = await api('GET', '/api/stocktakes/999999');
  eq(stMissing.status, 404, 'GET missing stocktake → 404');
  eq(errCode(stMissing), 'STOCKTAKE_NOT_FOUND', 'GET missing stocktake code');

  const stList = await api('GET', '/api/stocktakes');
  eq(stList.status, 200, 'GET stocktakes list → 200');
  const stSummary = (stList.data ?? []).find((s) => s.id === S.stocktakeId);
  check(Boolean(stSummary), 'stocktakes list includes created session');
  eq(stSummary?.status, 'counting', 'stocktake summary status counting');
  eq(stSummary?.itemCount, 3, 'stocktake summary itemCount 3');
  eq(stSummary?.countedCount, 0, 'stocktake summary countedCount 0');
  const stGet = await api('GET', `/api/stocktakes/${S.stocktakeId}`);
  eq(stGet.status, 200, 'GET stocktake detail → 200');
  eq(stGet.data?.items?.length, 3, 'GET stocktake detail 3 items');

  // Scan by barcode, twice; by SKU; by numeric id; unknown.
  const scan1 = await api('POST', `/api/stocktakes/${S.stocktakeId}/scan`, { code: 'V3STBC1' });
  eq(scan1.status, 200, 'scan ST1 by barcode → 200', scan1.data);
  eq(scan1.data?.scanned?.productId, S.st1, 'scan1 scanned.productId ST1');
  eq(scan1.data?.scanned?.sku, 'V3-ST-1', 'scan1 scanned.sku');
  eq(scan1.data?.scanned?.countedQty, 1, 'scan1 scanned.countedQty 1');
  eq(scan1.data?.items?.find((i) => i.productId === S.st1)?.countedQty, 1, 'scan1 item ST1 counted 1');
  const scan2 = await api('POST', `/api/stocktakes/${S.stocktakeId}/scan`, { code: 'v3stbc1' });
  eq(scan2.status, 200, 'scan ST1 barcode lowercase collate nocase → 200');
  eq(scan2.data?.scanned?.countedQty, 2, 'scan2 scanned.countedQty 2 (incremented)');
  eq(scan2.data?.items?.find((i) => i.productId === S.st1)?.countedQty, 2, 'scan2 item ST1 counted 2');
  const scan3 = await api('POST', `/api/stocktakes/${S.stocktakeId}/scan`, { code: 'V3-ST-2' });
  eq(scan3.status, 200, 'scan ST2 by sku → 200');
  eq(scan3.data?.scanned?.productId, S.st2, 'scan3 scanned.productId ST2');
  eq(scan3.data?.items?.find((i) => i.productId === S.st2)?.countedQty, 1, 'scan3 item ST2 counted 1');
  const scan4 = await api('POST', `/api/stocktakes/${S.stocktakeId}/scan`, { code: String(S.st3) });
  eq(scan4.status, 200, 'scan ST3 by numeric product id → 200');
  eq(scan4.data?.scanned?.productId, S.st3, 'scan4 scanned.productId ST3');
  eq(scan4.data?.items?.find((i) => i.productId === S.st3)?.countedQty, 1, 'scan4 item ST3 counted 1');
  const scanUnknown = await api('POST', `/api/stocktakes/${S.stocktakeId}/scan`, { code: 'V3-NO-SUCH-CODE' });
  eq(scanUnknown.status, 404, 'scan unknown code → 404');
  eq(errCode(scanUnknown), 'PRODUCT_NOT_FOUND', 'scan unknown code PRODUCT_NOT_FOUND');

  // Patch item: set ST2 to 10 with note, clear ST3 to null, negative rejected.
  const stPatch2 = await api('PATCH', `/api/stocktakes/${S.stocktakeId}/items/${stItem2.id}`, { countedQty: 10, note: 'found extra' });
  eq(stPatch2.status, 200, 'PATCH stocktake item ST2 to 10 → 200');
  const patched2 = stPatch2.data?.items?.find((i) => i.productId === S.st2);
  eq(patched2?.countedQty, 10, 'PATCH item ST2 countedQty 10');
  eq(patched2?.expectedQty, 8, 'PATCH item ST2 expectedQty 8');
  eq(patched2?.variance, 2, 'PATCH item ST2 variance 2');
  eq(patched2?.varianceValueUsdCents, 300, 'PATCH item ST2 varianceValue 300 (2 * 150)');
  eq(patched2?.note, 'found extra', 'PATCH item ST2 note');
  const stPatch3 = await api('PATCH', `/api/stocktakes/${S.stocktakeId}/items/${stItem3.id}`, { countedQty: null });
  eq(stPatch3.status, 200, 'PATCH stocktake item ST3 countedQty null → 200');
  const patched3 = stPatch3.data?.items?.find((i) => i.productId === S.st3);
  eq(patched3?.countedQty, null, 'PATCH item ST3 countedQty cleared');
  eq(patched3?.variance, null, 'PATCH item ST3 variance null');
  const stPatchNeg = await api('PATCH', `/api/stocktakes/${S.stocktakeId}/items/${stItem1.id}`, { countedQty: -1 });
  check(stPatchNeg.status === 400 || stPatchNeg.status === 422, 'PATCH stocktake negative qty → 400/422');
  eq(errCode(stPatchNeg), 'VALIDATION_ERROR', 'PATCH stocktake negative qty code');
  const stPatchMissing = await api('PATCH', `/api/stocktakes/${S.stocktakeId}/items/999999`, { countedQty: 1 });
  eq(stPatchMissing.status, 404, 'PATCH stocktake missing item → 404');
  eq(errCode(stPatchMissing), 'ITEM_NOT_FOUND', 'PATCH stocktake missing item code');

  // Complete.
  const stComplete = await api('POST', `/api/stocktakes/${S.stocktakeId}/complete`, { clientRequestId: 'v3-st-complete-1' });
  eq(stComplete.status, 200, 'complete stocktake → 200', stComplete.data);
  S.stocktakeVariances = stComplete.data?.variances;
  eq(stComplete.data?.session?.status, 'completed', 'completed stocktake status completed');
  check(typeof stComplete.data?.session?.completedAt === 'string', 'completed stocktake completedAt string');
  const variances = stComplete.data?.variances ?? [];
  check(Array.isArray(variances) && variances.length === 2, 'complete variances includes only counted items (2)', variances);
  const var1 = variances.find((v) => v.productId === S.st1);
  const var2 = variances.find((v) => v.productId === S.st2);
  check(Boolean(var1), 'variances include ST1');
  eq(var1?.sku, 'V3-ST-1', 'variance ST1 sku');
  eq(var1?.expectedQty, 5, 'variance ST1 expectedQty before 5');
  eq(var1?.countedQty, 2, 'variance ST1 countedQty 2');
  eq(var1?.variance, -3, 'variance ST1 variance -3');
  eq(var1?.unitCostUsdCents, 200, 'variance ST1 unitCost 200');
  eq(var1?.varianceValueUsdCents, -600, 'variance ST1 varianceValue -600');
  check(Boolean(var2), 'variances include ST2');
  eq(var2?.expectedQty, 8, 'variance ST2 expectedQty 8');
  eq(var2?.countedQty, 10, 'variance ST2 countedQty 10');
  eq(var2?.variance, 2, 'variance ST2 variance 2');
  eq(var2?.varianceValueUsdCents, 300, 'variance ST2 varianceValue 300');
  check(!variances.some((v) => v.productId === S.st3), 'variances exclude uncounted ST3');

  const stDetailAfter = await api('GET', `/api/stocktakes/${S.stocktakeId}`);
  eq(stDetailAfter.data?.session?.status, 'completed', 'detail after completion status completed');
  eq(stDetailAfter.data?.session?.countedCount, 2, 'detail after completion countedCount 2');
  const afterItem1 = stDetailAfter.data?.items?.find((i) => i.productId === S.st1);
  const afterItem2 = stDetailAfter.data?.items?.find((i) => i.productId === S.st2);
  const afterItem3 = stDetailAfter.data?.items?.find((i) => i.productId === S.st3);
  eq(afterItem1?.expectedQty, 5, 'completed detail keeps stored expectedQty 5 for ST1 (not current onHand)');
  eq(afterItem1?.countedQty, 2, 'completed detail ST1 countedQty 2');
  eq(afterItem1?.variance, -3, 'completed detail ST1 variance -3 survives');
  eq(afterItem2?.expectedQty, 8, 'completed detail keeps stored expectedQty 8 for ST2');
  eq(afterItem2?.variance, 2, 'completed detail ST2 variance 2 survives');
  eq(afterItem3?.expectedQty, 3, 'completed detail ST3 expectedQty snapshot 3');
  eq(afterItem3?.countedQty, null, 'completed detail ST3 uncounted stays null');
  eq(afterItem3?.variance, null, 'completed detail ST3 variance null');

  eq((await findProduct(S.st1))?.onHand, 2, 'ST1 onHand adjusted to counted 2');
  eq((await findProduct(S.st2))?.onHand, 10, 'ST2 onHand adjusted to counted 10');
  eq((await findProduct(S.st3))?.onHand, 3, 'ST3 uncounted product onHand untouched 3');

  const movSt1 = await api('GET', `/api/inventory/movements?productId=${S.st1}`);
  eq(movSt1.status, 200, 'GET ST1 movements → 200');
  const st1Move = (movSt1.data ?? []).find((m) => m.reason === 'count_correction' && String(m.referenceId) === String(S.stocktakeId));
  check(Boolean(st1Move), 'ST1 count_correction movement exists', movSt1.data);
  if (st1Move) {
    eq(st1Move.referenceType, 'stocktake', 'count_correction referenceType stocktake');
    eq(st1Move.kind, 'adjustment', 'count_correction kind adjustment');
    eq(st1Move.qtyChange, -3, 'count_correction ST1 qtyChange -3');
    eq(st1Move.qtyAfter, 2, 'count_correction ST1 qtyAfter 2');
    check(String(st1Move.note ?? '').length > 0, 'count_correction movement note present');
  }
  const movSt2 = await api('GET', `/api/inventory/movements?productId=${S.st2}`);
  const st2Move = (movSt2.data ?? []).find((m) => m.reason === 'count_correction' && String(m.referenceId) === String(S.stocktakeId));
  check(Boolean(st2Move), 'ST2 count_correction movement exists');
  eq(st2Move?.qtyChange, 2, 'count_correction ST2 qtyChange 2');
  const movSt3 = await api('GET', `/api/inventory/movements?productId=${S.st3}`);
  check(!(movSt3.data ?? []).some((m) => m.reason === 'count_correction' && String(m.referenceId) === String(S.stocktakeId)), 'uncounted ST3 has no count_correction movement');

  const stListAfter = await api('GET', '/api/stocktakes');
  const stSumCompleted = (stListAfter.data ?? []).find((s) => s.id === S.stocktakeId);
  eq(stSumCompleted?.status, 'completed', 'stocktake list shows completed');
  eq(stSumCompleted?.countedCount, 2, 'stocktake list completed countedCount 2');

  // Completed session rejects mutations.
  const stCompleteAgain = await api('POST', `/api/stocktakes/${S.stocktakeId}/complete`, { clientRequestId: 'v3-st-complete-2' });
  eq(stCompleteAgain.status, 409, 'complete completed stocktake → 409');
  eq(errCode(stCompleteAgain), 'STOCKTAKE_NOT_OPEN', 'complete completed stocktake code STOCKTAKE_NOT_OPEN');
  const stScanAfter = await api('POST', `/api/stocktakes/${S.stocktakeId}/scan`, { code: 'V3STBC1' });
  eq(stScanAfter.status, 409, 'scan completed stocktake → 409');
  eq(errCode(stScanAfter), 'STOCKTAKE_NOT_OPEN', 'scan completed stocktake code');
  const stPatchAfter = await api('PATCH', `/api/stocktakes/${S.stocktakeId}/items/${afterItem1.id}`, { countedQty: 5 });
  eq(stPatchAfter.status, 409, 'PATCH item on completed stocktake → 409');
  const stCancelCompleted = await api('POST', `/api/stocktakes/${S.stocktakeId}/cancel`, {});
  eq(stCancelCompleted.status, 409, 'cancel completed stocktake → 409');

  // Second session: cancel flow.
  const st2Create = await api('POST', '/api/stocktakes', {
    clientRequestId: 'v3-st-create-2',
    name: 'V3 Stocktake Cancel Me',
    categoryId: S.catStock,
  });
  eq(st2Create.status, 201, 'create second stocktake (default blindCount) → 201');
  const st2Id = st2Create.data?.session?.id;
  eq(st2Create.data?.session?.blindCount, true, 'stocktake blindCount defaults true');
  eq(st2Create.data?.session?.itemCount, 3, 'second stocktake itemCount 3');
  eq((await api('POST', `/api/stocktakes/${st2Id}/scan`, { code: 'V3STBC1' })).status, 200, 'scan in second stocktake → 200');
  const st2Cancel = await api('POST', `/api/stocktakes/${st2Id}/cancel`, {});
  eq(st2Cancel.status, 200, 'cancel counting stocktake → 200');
  eq(st2Cancel.data?.session?.status, 'cancelled', 'cancelled stocktake status cancelled');
  const st2ScanAfter = await api('POST', `/api/stocktakes/${st2Id}/scan`, { code: 'V3STBC1' });
  eq(st2ScanAfter.status, 409, 'scan cancelled stocktake → 409');
  eq(errCode(st2ScanAfter), 'STOCKTAKE_NOT_OPEN', 'scan cancelled stocktake code');
  const st2CompleteAfter = await api('POST', `/api/stocktakes/${st2Id}/complete`, {});
  eq(st2CompleteAfter.status, 409, 'complete cancelled stocktake → 409');
  const st2CancelAgain = await api('POST', `/api/stocktakes/${st2Id}/cancel`, {});
  eq(st2CancelAgain.status, 409, 'cancel cancelled stocktake again → 409');

  /* ================================================================== */
  section('Shift close + Z report');
  /* ================================================================== */
  // Capture final open X report after all sales (including reports seeds).
  const xFinalRes = await api('GET', `/api/shifts/${S.shiftId}/report?kind=x`);
  eq(xFinalRes.status, 200, 'GET final open X report → 200', xFinalRes.data);
  const xFinal = xFinalRes.data;
  S.xFinal = xFinal;
  check(xFinal?.totals?.salesCount >= x1.totals.salesCount + 3, 'final X report includes report seed sales', { open: xFinal?.totals?.salesCount, before: x1.totals.salesCount });

  // TL was retired: valid drawer counts carry USD/SYP only. The legacy TL
  // bucket stays at its zero opening float.
  const countedCash = {
    USD: xFinal.expected.USD.cash + 100,
    SYP: xFinal.expected.SYP.cash,
  };
  const closeRes = await api('POST', `/api/shifts/${S.shiftId}/close`, {
    countedCash,
    countedShamCash: { USD: 0, SYP: 0 },
    notes: 'V3 shift closed',
  });
  eq(closeRes.status, 200, 'close shift → 200', closeRes.data);
  eq(closeRes.data?.status, 'closed', 'shift status closed');
  check(typeof closeRes.data?.closedAt === 'string', 'shift closedAt string');
  eq(closeRes.data?.notes, 'V3 shift closed', 'shift notes saved on close');
  const usdTotal = closeRes.data?.currencyTotals?.find((c) => c.currency === 'USD');
  const tlTotal = closeRes.data?.currencyTotals?.find((c) => c.currency === 'TL');
  const sypTotal = closeRes.data?.currencyTotals?.find((c) => c.currency === 'SYP');
  eq(usdTotal?.expectedCashMinor, xFinal.expected.USD.cash, 'closed shift USD expected stored');
  eq(usdTotal?.countedCashMinor, countedCash.USD, 'closed shift USD counted stored');
  eq(usdTotal?.varianceCashMinor, 100, 'closed shift USD variance +100');
  eq(tlTotal?.expectedCashMinor, 0, 'closed shift retired TL expected stays 0');
  eq(tlTotal?.countedCashMinor, 0, 'closed shift retired TL counted 0');
  eq(tlTotal?.varianceCashMinor, 0, 'closed shift TL variance 0');
  eq(sypTotal?.varianceCashMinor, 0, 'closed shift SYP variance 0');
  eq(sypTotal?.countedCashMinor, xFinal.expected.SYP.cash, 'closed shift SYP counted matches expected');

  const closeAgain = await api('POST', `/api/shifts/${S.shiftId}/close`, {
    countedCash: { USD: 0, SYP: 0 },
    countedShamCash: { USD: 0, SYP: 0 },
  });
  eq(closeAgain.status, 409, 'close shift again → 409');
  eq(errCode(closeAgain), 'SHIFT_NOT_OPEN', 'close shift again code SHIFT_NOT_OPEN');
  const curAfter = await api('GET', '/api/shifts/current');
  eq(curAfter.data?.open, null, 'no open shift after close');
  eq(curAfter.data?.summary, null, 'no summary after close');
  const cmNoShift = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-after-close', kind: 'pay_in', currency: 'USD', amountMinor: 100, reason: 'no shift',
  });
  eq(cmNoShift.status, 422, 'cash movement after close → 422');
  eq(errCode(cmNoShift), 'NO_OPEN_SHIFT', 'cash movement after close code NO_OPEN_SHIFT');
  const cmReplayAfterClose = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v3-cm-usd-in', kind: 'pay_in', currency: 'USD', amountMinor: 2000, reason: 'owner deposit',
  });
  eq(cmReplayAfterClose.status, 200, 'cash movement replay still returns stored row after close');
  eq(cmReplayAfterClose.data?.id, S.cmUsdInId, 'replay after close same id');

  const zRes = await api('GET', `/api/shifts/${S.shiftId}/report?kind=z`);
  eq(zRes.status, 200, 'GET Z report on closed shift → 200', zRes.data);
  const zReport = zRes.data;
  eq(zReport?.kind, 'z', 'Z report kind z');
  eq(zReport?.shift?.status, 'closed', 'Z report shift closed');
  eq(zReport?.totals?.salesCount, xFinal.totals.salesCount, 'Z report totals salesCount matches final X');
  eq(zReport?.totals?.grossSalesUsdCents, xFinal.totals.grossSalesUsdCents, 'Z report gross matches final X');
  eq(zReport?.totals?.discountsUsdCents, xFinal.totals.discountsUsdCents, 'Z report discounts matches final X');
  eq(zReport?.totals?.refundsUsdCents, xFinal.totals.refundsUsdCents, 'Z report refunds matches final X');
  eq(zReport?.totals?.promoDiscountsUsdCents, xFinal.totals.promoDiscountsUsdCents, 'Z report promo matches final X');
  eq(zReport?.totals?.netSalesUsdCents, xFinal.totals.netSalesUsdCents, 'Z report netSales matches final X');
  check(Array.isArray(zReport?.paymentTotals) && zReport.paymentTotals.length > 0, 'Z report paymentTotals array');
  check(zReport?.counted !== null && typeof zReport?.counted?.USD?.cash === 'number', 'Z report counted object');
  eq(zReport?.counted?.USD?.cash, countedCash.USD, 'Z report counted USD cash');
  eq(zReport?.variance?.USD?.cash, 100, 'Z report variance USD cash +100');
  eq(zReport?.counted?.TL?.cash, 0, 'Z report retired TL counted 0');
  eq(zReport?.variance?.TL?.cash, 0, 'Z report variance TL 0');
  eq(zReport?.expected?.USD?.cash, xFinal.expected.USD.cash, 'Z report expected matches X');
  deepEq(zReport?.cashMovements?.payIn, { USD: 2000, TL: 0, SYP: 5000 }, 'Z report cashMovements payIn');
  eq(zReport?.notes, 'V3 shift closed', 'Z report notes');
  check(typeof zReport?.text === 'string' && zReport.text.split('\n').length > 20, 'Z report text multi-line');
  check(zReport?.text?.includes('(Z)'), 'Z report text includes (Z) title');

  const xOnClosed = await api('GET', `/api/shifts/${S.shiftId}/report?kind=x`);
  eq(xOnClosed.status, 200, 'GET X report on closed shift → 200');
  eq(xOnClosed.data?.kind, 'x', 'closed X report kind x');
  check(xOnClosed.data?.counted !== null, 'closed X report has stored counted');
  eq(xOnClosed.data?.variance?.USD?.cash, 100, 'closed X report variance USD 100');

  // Print Z report after close.
  let beforeZ = printer.connections.length;
  const printZ = await api('POST', '/api/print/shift-report', { shiftId: S.shiftId, kind: 'z' });
  eq(printZ.status, 200, 'print Z shift report after close → 200', printZ.data);
  const zBufs = await waitForPrinterConnections(beforeZ);
  const zBytes = Buffer.concat(zBufs);
  check(bufHas(zBytes, ESC_INIT) && bufHas(zBytes, CUT_BYTES), 'Z shift report bytes have init + cut');
  check(zBytes.includes(Buffer.from('Barhomnz V3 Test Shop', 'utf8')), 'Z shift report bytes include shop name');

  /* ================================================================== */
  section('Audit log — rows, filters, CSV, approvals metadata');
  /* ================================================================== */
  const auditAllRes = await api('GET', '/api/audit?limit=1000');
  eq(auditAllRes.status, 200, 'GET /api/audit?limit=1000 → 200');
  const auditRows = Array.isArray(auditAllRes.data) ? auditAllRes.data : [];
  check(auditRows.length >= 25, 'audit has accumulated rows', auditRows.length);
  const auditSorted = auditRows.every((row, i, arr) => i === 0 || arr[i - 1].createdAt > row.createdAt || (arr[i - 1].createdAt === row.createdAt && arr[i - 1].id > row.id));
  check(auditSorted, 'audit rows newest first');
  const auditShapeOk = auditRows.every((row) =>
    typeof row.id === 'number' &&
    typeof row.action === 'string' &&
    (row.before === null || typeof row.before === 'object') &&
    (row.after === null || typeof row.after === 'object') &&
    (row.metadata === null || typeof row.metadata === 'object') &&
    typeof row.createdAt === 'string'
  );
  check(auditShapeOk, 'audit row shape (parsed before/after/metadata objects)');
  const actionSet = new Set(auditRows.map((r) => r.action));
  for (const action of [
    'user.create', 'user.update', 'promotion.create', 'promotion.update', 'promotion.delete',
    'sale.create', 'sale.refund', 'cash_movement.create', 'stocktake.create',
    'stocktake.complete', 'stocktake.cancel', 'product.image.update', 'product.image.delete',
    'purchase.return',
  ]) {
    check(actionSet.has(action), `audit contains action ${action}`);
  }

  const auditSaleCreate = await api('GET', '/api/audit?action=sale.create&limit=500');
  eq(auditSaleCreate.status, 200, 'GET audit action=sale.create → 200');
  check(Array.isArray(auditSaleCreate.data) && auditSaleCreate.data.length >= 5, 'audit action filter returns sale.create rows', auditSaleCreate.data?.length);
  check((auditSaleCreate.data ?? []).every((r) => r.action === 'sale.create'), 'audit action filter only returns sale.create');
  const approvalSaleAudit = (auditSaleCreate.data ?? []).find((r) => r.entityId === String(S.cashierApprovalSale));
  check(Boolean(approvalSaleAudit), 'audit sale.create exists for approved cashier sale');
  eq(approvalSaleAudit?.metadata?.approvedBy, 'v3mgr', 'approved cashier sale audit metadata.approvedBy manager');
  eq(approvalSaleAudit?.metadata?.discountPercent, 10, 'approved cashier sale audit metadata.discountPercent 10');
  eq(approvalSaleAudit?.metadata?.payments?.length, 1, 'approved cashier sale audit metadata.payments length 1');
  const crossSaleAudit = (auditSaleCreate.data ?? []).find((r) => r.entityId === String(S.crossSale));
  check(Boolean(crossSaleAudit), 'audit sale.create exists for cross-currency sale');
  eq(crossSaleAudit?.metadata?.payments?.length, 3, 'cross sale audit metadata.payments 3');
  deepEq((crossSaleAudit?.metadata?.payments ?? []).map((p) => p.currency), ['SYP', 'SYP', 'USD'], 'cross sale audit payments currencies');
  const promoPctSaleAudit = (auditSaleCreate.data ?? []).find((r) => r.entityId === String(S.salePct));
  eq(promoPctSaleAudit?.metadata?.promoDiscountPaymentMinor, 200, 'promo sale audit metadata.promoDiscountPaymentMinor 200');
  eq(promoPctSaleAudit?.metadata?.approvedBy, null, 'unapproved sale audit metadata.approvedBy null');
  check(Array.isArray(promoPctSaleAudit?.metadata?.appliedPromotions) && promoPctSaleAudit.metadata.appliedPromotions.length === 1, 'promo sale audit metadata.appliedPromotions');

  const auditRefund = await api('GET', '/api/audit?action=sale.refund&limit=200');
  eq(auditRefund.status, 200, 'GET audit action=sale.refund → 200');
  const cashierRefundAudit = (auditRefund.data ?? []).find((r) => r.entityId === String(S.cashierRefund));
  check(Boolean(cashierRefundAudit), 'audit sale.refund exists for cashier refund');
  eq(cashierRefundAudit?.metadata?.approvedBy, 'v3mgr', 'cashier refund audit metadata.approvedBy manager');
  eq(cashierRefundAudit?.metadata?.saleId, S.cashierLowSale, 'cashier refund audit metadata.saleId');
  const managerRefundAudit = (auditRefund.data ?? []).find((r) => r.entityId === String(S.managerRefund));
  check(Boolean(managerRefundAudit), 'audit sale.refund exists for manager refund');
  eq(managerRefundAudit?.metadata?.approvedBy, null, 'manager direct refund audit metadata.approvedBy null');

  const auditUserUpdate = await api('GET', '/api/audit?action=user.update&limit=200');
  eq(auditUserUpdate.status, 200, 'GET audit action=user.update → 200');
  const pinClearAudit = (auditUserUpdate.data ?? []).find((r) => r.after?.username === 'v3mgr' && r.metadata?.changed?.includes('approvalPin') && r.after?.hasApprovalPin === false);
  check(Boolean(pinClearAudit), 'audit has user.update clearing manager approvalPin');
  eq(pinClearAudit?.before?.hasApprovalPin, true, 'user.update before.hasApprovalPin true');
  eq(pinClearAudit?.after?.hasApprovalPin, false, 'user.update after.hasApprovalPin false');
  check(Array.isArray(pinClearAudit?.metadata?.changed) && pinClearAudit.metadata.changed.includes('approvalPin'), 'user.update metadata.changed includes approvalPin');
  const auditAllUserText = JSON.stringify(auditUserUpdate.data ?? []);
  check(!/pbkdf2|password_hash|approval_pin_hash/i.test(auditAllUserText), 'user audit rows never contain hash material');

  const auditEntityPromo = await api('GET', '/api/audit?entityType=promotion&limit=500');
  eq(auditEntityPromo.status, 200, 'GET audit entityType=promotion → 200');
  check(Array.isArray(auditEntityPromo.data) && auditEntityPromo.data.length >= 5, 'audit entityType filter returns promotion rows', auditEntityPromo.data?.length);
  check((auditEntityPromo.data ?? []).every((r) => r.entityType === 'promotion'), 'audit entityType filter only promotion rows');
  const promoCreateAudit = (auditEntityPromo.data ?? []).find((r) => r.action === 'promotion.create' && r.entityId === String(S.promoPct));
  check(Boolean(promoCreateAudit), 'audit promotion.create row for percent promo');
  eq(promoCreateAudit?.after?.name, 'V3 Ten Percent', 'promotion.create audit after.name');
  eq(promoCreateAudit?.after?.percentBp, 1000, 'promotion.create audit after.percentBp');

  const auditByUser = await api('GET', '/api/audit?username=v3mgr&limit=500');
  eq(auditByUser.status, 200, 'GET audit username=v3mgr → 200');
  check(Array.isArray(auditByUser.data) && auditByUser.data.length >= 1, 'audit username filter returns rows');
  check((auditByUser.data ?? []).every((r) => String(r.username ?? '').toLowerCase() === 'v3mgr'), 'audit username filter only v3mgr rows');
  const auditQ = await api('GET', '/api/audit?q=Ten%20Percent&limit=50');
  eq(auditQ.status, 200, 'GET audit q=Ten Percent → 200');
  check((auditQ.data ?? []).some((r) => r.action === 'promotion.create' && r.after?.name === 'V3 Ten Percent'), 'audit q filter finds promo create by summary/name');
  const auditLimit = await api('GET', '/api/audit?limit=2');
  eq(auditLimit.status, 200, 'GET audit limit=2 → 200');
  eq(auditLimit.data?.length, 2, 'audit limit=2 returns 2 rows');
  deepEq((auditLimit.data ?? []).map((r) => r.id), auditRows.slice(0, 2).map((r) => r.id), 'audit limit=2 matches newest ids');
  const auditFromFuture = await api('GET', '/api/audit?from=2999-01-01');
  eq(auditFromFuture.status, 200, 'GET audit from=2999-01-01 → 200');
  eq(auditFromFuture.data?.length, 0, 'audit from future returns 0 rows');
  // audit_log.created_at is UTC, which can be the previous calendar date of
  // `bizDate` (store timezone), so filter with the UTC date.
  const utcDate = new Date().toISOString().slice(0, 10);
  const auditToday = await api('GET', `/api/audit?from=${utcDate}&to=${utcDate}&limit=5`);
  check(Array.isArray(auditToday.data) && auditToday.data.length > 0, 'audit from/to UTC today returns rows', { utcDate, count: auditToday.data?.length });
  const auditCombo = await api('GET', '/api/audit?action=sale.create&username=v3cash&limit=100');
  check(Array.isArray(auditCombo.data) && auditCombo.data.length >= 1 && auditCombo.data.every((r) => r.action === 'sale.create' && r.username === 'v3cash'), 'audit combined action+username filter');

  const auditCsv = await api('GET', '/api/audit/export.csv?action=sale.create');
  eq(auditCsv.status, 200, 'GET /api/audit/export.csv → 200');
  check((auditCsv.headers.get('content-type') ?? '').includes('text/csv'), 'audit CSV content-type text/csv');
  const csvLines = String(auditCsv.text).split(/\r?\n/).filter((l) => l.length > 0);
  check(csvLines[0]?.includes('createdAt') && csvLines[0]?.includes('username') && csvLines[0]?.includes('action') && csvLines[0]?.includes('details'), 'audit CSV header columns', csvLines[0]);
  check(csvLines.length >= 2, 'audit CSV has data rows');
  check(csvLines.slice(1).every((l) => l.includes('sale.create')), 'audit CSV filtered rows only sale.create');
  const auditCsvAll = await api('GET', '/api/audit/export.csv');
  eq(auditCsvAll.status, 200, 'GET full audit export.csv → 200');
  check(String(auditCsvAll.text).includes('user.create'), 'full audit CSV includes user.create');

  /* ================================================================== */
  section('Legacy checks + DB integrity');
  /* ================================================================== */
  eq((await api('GET', '/api/health')).data?.ok, true, 'legacy health still ok');
  eq((await api('GET', '/api/auth/me')).data?.username, OWNER_USER, 'legacy auth/me still owner');
  const legacyRates = await api('GET', '/api/rates');
  check(legacyRates.data?.rates?.TL === null, 'legacy GET rates TL slot returned as null (retired)');
  eq(legacyRates.data?.rates?.SYP?.unitsPerUsd, '14500', 'legacy rates still readable for SYP');
  const legacySettings = await api('GET', '/api/settings');
  eq(legacySettings.data?.shop_name_en, 'Barhomnz V3 Test Shop', 'legacy settings still readable');
  const kpis = await api('GET', '/api/inventory/kpis');
  eq(kpis.status, 200, 'legacy inventory kpis → 200');
  check(typeof kpis.data?.stockValueUsdCents === 'number', 'legacy kpis stockValueUsdCents');
  const heldCart = await api('POST', '/api/held-carts', {
    label: 'V3 held cart', payload: JSON.stringify({ v: 1 }), totalMinor: 100, currency: 'USD', itemCount: 1,
  });
  eq(heldCart.status, 201, 'legacy held-cart create → 201');
  eq((await api('DELETE', `/api/held-carts/${heldCart.data.id}`)).status, 200, 'legacy held-cart delete → 200');

  // Read-only DB integrity checks.
  const checkDb = new DatabaseSync(started.dbPath, { readOnly: true });
  try {
    const fk = checkDb.prepare('PRAGMA foreign_key_check').all();
    check(fk.length === 0, 'PRAGMA foreign_key_check clean', fk);
    const integrity = checkDb.prepare('PRAGMA integrity_check').all();
    eq(integrity[0]?.integrity_check, 'ok', 'PRAGMA integrity_check ok');
    const saleRow = checkDb.prepare('SELECT payment_method, tendered_minor, change_minor FROM sales WHERE id = ?').get(S.crossSale);
    eq(saleRow?.payment_method, 'cash', 'DB cross sale legacy payment_method cash');
    eq(saleRow?.tendered_minor, 3000, 'DB cross sale legacy tendered_minor totalDue');
    eq(saleRow?.change_minor, 0, 'DB cross sale legacy change_minor 0');
    const paymentRows = checkDb.prepare('SELECT method, currency, rate_id, rate_units_per_usd, amount_payment_minor, tendered_payment_minor, change_payment_minor, applied_invoice_minor, tendered_invoice_minor, change_invoice_minor FROM sale_payments WHERE sale_id = ? ORDER BY id ASC').all(S.crossSale);
    eq(paymentRows.length, 3, 'DB cross sale 3 sale_payments rows');
    eq(paymentRows[0]?.currency, 'SYP', 'DB cross row 0 currency SYP');
    eq(paymentRows[0]?.rate_id, S.sypRateId, 'DB cross row 0 rate_id SYP');
    eq(paymentRows[0]?.applied_invoice_minor, 1000, 'DB cross row 0 applied_invoice_minor 1000');
    eq(paymentRows[1]?.currency, 'SYP', 'DB cross row 1 currency SYP');
    eq(paymentRows[1]?.applied_invoice_minor, 1000, 'DB cross row 1 applied_invoice_minor 1000');
    eq(paymentRows[2]?.currency, 'USD', 'DB cross row 2 currency USD');
    eq(paymentRows[2]?.amount_payment_minor, 1000, 'DB cross row 2 amount_payment_minor 1000');
    eq(paymentRows[2]?.tendered_payment_minor, 1500, 'DB cross row 2 tendered_payment_minor 1500');
    eq(paymentRows[2]?.change_payment_minor, 500, 'DB cross row 2 change_payment_minor 500');
    eq(paymentRows[2]?.tendered_invoice_minor, 1500, 'DB cross row 2 tendered_invoice_minor 1500');
    eq(paymentRows[2]?.change_invoice_minor, 500, 'DB cross row 2 change_invoice_minor 500');
    eq(paymentRows[2]?.rate_id, null, 'DB cross row 2 rate_id null');
    const staleRows = checkDb.prepare("SELECT COUNT(*) AS n FROM sale_payments WHERE sale_id = ? AND currency IS NULL").get(S.salePct);
    eq(staleRows?.n, 0, 'DB single-currency promo sale rows have currency populated');
    const cashMovCount = checkDb.prepare('SELECT COUNT(*) AS n FROM cash_movements WHERE shift_id = ?').get(S.shiftId);
    eq(cashMovCount?.n, 5, 'DB cash_movements rows 5');
    const auditCount = checkDb.prepare('SELECT COUNT(*) AS n FROM audit_log').get();
    check(Number(auditCount?.n ?? 0) >= auditRows.length, 'DB audit_log count >= API rows');
  } finally {
    checkDb.close();
  }
}

try {
  await main();
} catch (err) {
  console.error('\nUNEXPECTED ERROR:', err?.stack ?? err);
  failures.push({ label: 'unexpected error', extra: String(err?.message ?? err) });
} finally {
  try {
    if (printer.server) {
      await new Promise((resolveClose) => printer.server.close(resolveClose));
    }
  } catch {
    /* ignore */
  }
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

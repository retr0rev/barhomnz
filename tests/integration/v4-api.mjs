/**
 * Barhomnz 5.1 accounting suite end-to-end API integration tests.
 *
 * Starts the bundled local server (`server/dist/main.mjs`) against a fresh
 * temporary data directory (never touches the real data dir or %APPDATA% DB)
 * and walks the whole accounting surface through real HTTP:
 *   1. owner/manager/cashier/stockkeeper permissions over /api/accounting*
 *   2. 5.1 chart of accounts seeds (33 original leaf keys + 11 group headers
 *      + Input VAT receivable = 45 system accounts), hierarchy, validation,
 *      CRUD + protections
 *   3. automatic postings for sales (cash, tax+discount, cross-currency
 *      split in SYP), refunds (restock + non-restock, tax reversal),
 *      inventory adjustments, purchases (landed cost + edit repost),
 *      purchase returns, supplier payments (+ void), expenses (+ void),
 *      cash movements (pay_in/pay_out/drop/no_sale) and the opening balance
 *      + opening stock
 *   4. retired Turkish Lira writes are rejected (rates, settings, sales,
 *      cash movements, cheques, non-zero shift floats) and never reach the
 *      books; GET /api/rates keeps the legacy `TL: null` shape
 *   5. manual journals, validation edge cases, party fields, reversals, filters
 *   6. cheques lifecycle + GL (incoming/outgoing cleared/bounced/re-cleared)
 *   7. fixed assets acquisition, edit repost, depreciation schedule/cap/skips
 *   8. trial balance, ledger, income statement, balance sheet, cash flow,
 *      parties, summary, sync idempotency, date validation/defaults
 *   9. audit rows for accounting mutations & sync, DB integrity invariants and
 *      a few legacy smoke checks.
 *
 * Usage:
 *   npm run server:build && node tests/integration/v4-api.mjs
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

const dataDir = mkdtempSync(join(tmpdir(), 'barhomnz-v4-int-'));
process.env.BARHOMNZ_OWNER_USER = 'Ahmad';
process.env.BARHOMNZ_OWNER_PASSWORD = 'Ahmad123##';
const OWNER_USER = 'Ahmad';
const OWNER_PASSWORD = 'Ahmad123##';

/**
 * 5.1.0 seed: 33 original leaf accounts (0018_accounting.sql) + 11 group
 * header accounts (0020_accounting_completeness.sql) + Input VAT receivable
 * (0021_advanced_accounting.sql) = 45 system accounts. Only the 34 non-group
 * leaves carry a systemKey and accept postings; the group headers are
 * read-only roll-up rows with systemKey = null.
 */
const SEED_ACCOUNT_COUNT = 45;
const SEED_GROUP_ACCOUNT_COUNT = 11;
const SEED_KEYED_ACCOUNT_COUNT = 34;
/** 5.1 seed + the one V4-ENTRY custom account that stays in the books. */
const ACCOUNTS_WITH_V4_ENTRY = SEED_ACCOUNT_COUNT + 1;

const startedAt = Date.now();
let passed = 0;
const failures = [];

function truncJson(value, max = 1400) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > max ? `${text.slice(0, max)}…(${text.length} chars)` : text;
}
function check(cond, label, extra) {
  if (cond) {
    passed += 1;
    return true;
  }
  failures.push({ label, extra });
  console.error(`  ✗ FAIL: ${label}${extra !== undefined ? ` — ${truncJson(extra)}` : ''}`);
  return false;
}
function eq(actual, expected, label) {
  return check(actual === expected, label, { actual, expected });
}
function deepEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed += 1;
    return true;
  }
  return check(false, label, { actual: truncJson(a, 900), expected: truncJson(e, 900) });
}
function section(name) {
  console.log(`\n== ${name} ==`);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function addDays(dateStr, days) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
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
/* Fake TCP ESC/POS printer (mirrors the v3 harness cleanup contract)  */
/* ------------------------------------------------------------------ */

const printer = { server: null, port: 0 };

function startFakePrinter() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer((socket) => {
      socket.on('data', () => {});
      socket.on('end', () => {
        try {
          socket.end();
        } catch {
          /* ignore */
        }
      });
      socket.on('error', () => {});
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      printer.server = server;
      printer.port = server.address().port;
      resolvePort(printer.port);
    });
  });
}

/* ------------------------------------------------------------------ */
/* Accounting assertion helpers                                        */
/* ------------------------------------------------------------------ */

let accountIdToKey = new Map();

function setAccountIdMap(list) {
  for (const a of list ?? []) accountIdToKey.set(a.id, a.systemKey ?? `id:${a.id}`);
}

function expectLines(entry, expected, label) {
  const actual = {};
  for (const line of entry?.lines ?? []) {
    const key = accountIdToKey.get(line.accountId) ?? `unknown:${line.accountId}`;
    const cur = actual[key] ?? [0, 0];
    cur[0] += line.debitUsdCents;
    cur[1] += line.creditUsdCents;
    actual[key] = cur;
  }
  const toRows = (obj) =>
    Object.keys(obj)
      .filter((k) => obj[k][0] !== 0 || obj[k][1] !== 0)
      .sort()
      .map((k) => [k, obj[k][0], obj[k][1]]);
  deepEq(toRows(actual), toRows(expected), `${label}: journal lines per account`);
}

function assertBalanced(entry, label) {
  const ok =
    Boolean(entry) &&
    Number.isInteger(entry.totalDebitUsdCents) &&
    Number.isInteger(entry.totalCreditUsdCents) &&
    entry.totalDebitUsdCents === entry.totalCreditUsdCents &&
    entry.totalDebitUsdCents > 0 &&
    Array.isArray(entry.lines) &&
    entry.lines.length >= 2 &&
    entry.lines.reduce((s, l) => s + l.debitUsdCents, 0) === entry.totalDebitUsdCents &&
    entry.lines.reduce((s, l) => s + l.creditUsdCents, 0) === entry.totalCreditUsdCents &&
    entry.lines.every(
      (l) =>
        Number.isInteger(l.debitUsdCents) &&
        Number.isInteger(l.creditUsdCents) &&
        l.debitUsdCents >= 0 &&
        l.creditUsdCents >= 0 &&
        ((l.debitUsdCents > 0 && l.creditUsdCents === 0) ||
          (l.creditUsdCents > 0 && l.debitUsdCents === 0)),
    ) &&
    typeof entry.entryDate === 'string' &&
    entry.entryNo === `JE-${entry.entryDate.replace(/-/g, '')}-${String(entry.id).padStart(6, '0')}`;
  return check(ok, `${label}: balanced double-entry + entryNo format`, ok ? undefined : entry);
}

function sortObj(obj) {
  const out = {};
  for (const k of Object.keys(obj).sort()) out[k] = obj[k];
  return out;
}

function expectDelta(beforeMap, afterMap, expected, label) {
  const changed = {};
  const keys = new Set([...Object.keys(afterMap), ...Object.keys(beforeMap)]);
  for (const key of keys) {
    const b = beforeMap[key]?.balanceUsdCents ?? 0;
    const a = afterMap[key]?.balanceUsdCents ?? 0;
    if (a - b !== 0) changed[key] = a - b;
  }
  const want = {};
  for (const [k, v] of Object.entries(expected)) if (v !== 0) want[k] = v;
  deepEq(sortObj(changed), sortObj(want), label);
}

function compareCode(a, b) {
  const l = String(a.code).toLowerCase();
  const r = String(b.code).toLowerCase();
  if (l < r) return -1;
  if (l > r) return 1;
  return 0;
}

async function main() {
  await startFakePrinter();
  console.log(`Fake printer TCP listening on 127.0.0.1:${printer.port}`);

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

  async function getAccountBalanceMap() {
    const res = await api('GET', '/api/accounting/accounts');
    const map = {};
    for (const a of res.data ?? []) map[a.systemKey ?? `id:${a.id}`] = a;
    return map;
  }

  async function sourceEntries(sourceType, sourceId) {
    const res = await api('GET', `/api/accounting/journal?sourceType=${encodeURIComponent(sourceType)}&limit=500`);
    const entries = (res.data?.entries ?? []).filter(
      (e) => e.sourceType === sourceType && e.sourceId === sourceId,
    );
    return { res, entries, active: entries.filter((e) => !e.voided && !e.isReversal) };
  }

  async function findReversalFor(originalId) {
    const res = await api('GET', '/api/accounting/journal?sourceType=reversal&limit=500');
    return (res.data?.entries ?? []).find((e) => e.reversesEntryId === originalId) ?? null;
  }

  async function fetchAllJournalEntries() {
    const all = [];
    let offset = 0;
    let total = Infinity;
    while (all.length < total) {
      const res = await api('GET', `/api/accounting/journal?limit=500&offset=${offset}`);
      if (res.status !== 200 || !Array.isArray(res.data?.entries)) break;
      total = res.data.total;
      all.push(...res.data.entries);
      if (res.data.entries.length === 0) break;
      offset += res.data.entries.length;
    }
    return { entries: all, total };
  }

  /* ================================================================== */
  section('Boot — health, auth, migrations, settings, rate date');
  /* ================================================================== */
  const health0 = await api('GET', '/api/health', undefined, { cookie: null });
  eq(health0.status, 200, 'health public → 200');
  eq(health0.data?.ok, true, 'health ok true');

  const unauthAccounting = await api('GET', '/api/accounting/accounts', undefined, { cookie: null });
  eq(unauthAccounting.status, 401, 'unauthenticated GET /api/accounting/accounts → 401');

  const ownerLogin = await loginAs(OWNER_USER, OWNER_PASSWORD);
  eq(ownerLogin.status, 200, 'owner login → 200');
  check(ownerLogin.cookie.startsWith('bh_session='), 'owner session cookie set');
  cookies.owner = ownerLogin.cookie;
  state.cookie = cookies.owner;
  eq(ownerLogin.data?.role, 'owner', 'owner login role owner');
  const me0 = await api('GET', '/api/auth/me');
  eq(me0.status, 200, 'auth/me → 200');
  eq(me0.data?.role, 'owner', 'auth/me role owner');

  const settings0 = await api('GET', '/api/settings');
  eq(settings0.status, 200, 'GET settings → 200');
  eq(settings0.data?.tax_rate_bp, '0', 'default tax_rate_bp 0');
  eq(settings0.data?.tax_inclusive, '0', 'default tax_inclusive 0');

  // Fresh DB integrity + seeds (read-only inspection of the temp DB).
  {
    const db = new DatabaseSync(started.dbPath, { readOnly: true });
    try {
      const migRows = db.prepare('SELECT name FROM _migrations ORDER BY name').all();
      const migNames = migRows.map((r) => r.name);
      check(migNames.includes('0018_accounting.sql'), 'migration 0018_accounting.sql applied');
      check(migNames.includes('0019_cheques_fixed_assets.sql'), 'migration 0019_cheques_fixed_assets.sql applied');
      const tables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
      );
      for (const t of ['accounts', 'journal_entries', 'journal_lines', 'cheques', 'fixed_assets', 'fixed_asset_depreciations']) {
        check(tables.has(t), `table ${t} exists`);
      }
      const accCount = db.prepare('SELECT COUNT(*) AS n FROM accounts').get();
      const sysCount = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE is_system = 1').get();
      const groupCount = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE is_group = 1').get();
      const keyedCount = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE system_key IS NOT NULL').get();
      const rootGroupCount = db
        .prepare('SELECT COUNT(*) AS n FROM accounts WHERE is_group = 1 AND parent_id IS NULL')
        .get();
      eq(Number(accCount?.n), SEED_ACCOUNT_COUNT, 'fresh DB seeded 45 accounts (33 leaf + 11 group headers + input VAT)');
      eq(Number(sysCount?.n), SEED_ACCOUNT_COUNT, 'fresh DB 45 system accounts');
      eq(Number(groupCount?.n), SEED_GROUP_ACCOUNT_COUNT, 'fresh DB 11 group header accounts');
      eq(Number(keyedCount?.n), SEED_KEYED_ACCOUNT_COUNT, 'fresh DB 34 postable keyed accounts');
      eq(Number(accCount?.n) - Number(groupCount?.n), SEED_KEYED_ACCOUNT_COUNT, 'fresh DB non-group account count 34');
      eq(Number(rootGroupCount?.n), 5, 'fresh DB 5 root group headers (1/2/3/4/5)');
      const jeCount = db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get();
      eq(Number(jeCount?.n), 0, 'fresh DB journal_entries empty before any accounting activity');
      const fk = db.prepare('PRAGMA foreign_key_check').all();
      check(fk.length === 0, 'fresh DB foreign_key_check clean', fk);
      const integrity = db.prepare('PRAGMA integrity_check').all();
      eq(integrity[0]?.integrity_check, 'ok', 'fresh DB integrity_check ok');
    } finally {
      db.close();
    }
  }

  /* ================================================================== */
  section('Chart of accounts — seeds, validation, CRUD, protections');
  /* ================================================================== */
  const accList0Res = await api('GET', '/api/accounting/accounts');
  eq(accList0Res.status, 200, 'owner GET /api/accounting/accounts → 200');
  const accList0 = Array.isArray(accList0Res.data) ? accList0Res.data : [];
  eq(accList0.length, SEED_ACCOUNT_COUNT, 'seeded system accounts count 45 (33 leaf + 11 group + input VAT)');
  setAccountIdMap(accList0);
  S.acc = Object.fromEntries(
    accList0.filter((a) => a.systemKey !== null).map((a) => [a.systemKey, a.id]),
  );

  // 5.1.0 seed ordered by `code COLLATE NOCASE`: the 11 group headers are
  // interleaved with the postable leaves ('1' < '1000' < ... < '11' < '1100'
  // ... < '5' < '50' < '5000' < '51' ... < '52' < '5200').
  const expectedSeed = [
    ['1', 'asset', null, 'Assets'],
    ['1000', 'asset', 'cash', 'Cash on hand'],
    ['1010', 'asset', 'shamcash', 'ShamCash wallet'],
    ['1020', 'asset', 'bank', 'Bank & cards'],
    ['1030', 'asset', 'wallet', 'E-wallets'],
    ['1040', 'asset', 'safe', 'Safe'],
    ['11', 'asset', null, 'Current assets'],
    ['1100', 'asset', 'ar', 'Accounts receivable'],
    ['1150', 'asset', 'tax_receivable', 'Input VAT receivable'],
    ['1200', 'asset', 'inventory', 'Inventory'],
    ['13', 'asset', null, 'Fixed assets'],
    ['1300', 'asset', 'fixed_assets', 'Fixed assets'],
    ['1390', 'asset', 'accum_depreciation', 'Accumulated depreciation'],
    ['2', 'liability', null, 'Liabilities'],
    ['21', 'liability', null, 'Current liabilities'],
    ['2100', 'liability', 'ap', 'Accounts payable'],
    ['2200', 'liability', 'tax_payable', 'Sales tax payable'],
    ['2300', 'liability', 'accrued_liabilities', 'Accrued liabilities'],
    ['2400', 'liability', 'store_credit', 'Store credit'],
    ['3', 'equity', null, 'Equity'],
    ['3100', 'equity', 'capital', 'Capital'],
    ['3200', 'equity', 'retained_earnings', 'Retained earnings'],
    ['3300', 'equity', 'owner_current', 'Owner current account'],
    ['3900', 'equity', 'opening_equity', 'Opening balance equity'],
    ['4', 'revenue', null, 'Revenue'],
    ['4000', 'revenue', 'sales_revenue', 'Sales revenue'],
    ['4010', 'revenue', 'sales_returns', 'Sales returns'],
    ['4020', 'revenue', 'sales_discounts', 'Sales discounts'],
    ['4900', 'revenue', 'other_income', 'Other income'],
    ['5', 'expense', null, 'Expenses'],
    ['50', 'expense', null, 'Cost of sales'],
    ['5000', 'expense', 'cogs', 'Cost of goods sold'],
    ['51', 'expense', null, 'Operating expenses'],
    ['5100', 'expense', 'exp_rent', 'Rent expense'],
    ['5110', 'expense', 'exp_salaries', 'Salaries & wages'],
    ['5120', 'expense', 'exp_utilities', 'Utilities'],
    ['5130', 'expense', 'exp_transport', 'Transport & delivery'],
    ['5140', 'expense', 'exp_maintenance', 'Maintenance & repairs'],
    ['5150', 'expense', 'exp_supplies', 'Supplies & cleaning'],
    ['5160', 'expense', 'exp_marketing', 'Marketing & advertising'],
    ['5170', 'expense', 'exp_other', 'Other expenses'],
    ['5180', 'expense', 'inventory_adjustments', 'Inventory adjustments'],
    ['5190', 'expense', 'depreciation_expense', 'Depreciation expense'],
    ['52', 'expense', null, 'Adjustments & depreciation'],
    ['5200', 'expense', 'cash_over_short', 'Cash over & short'],
  ];
  eq(expectedSeed.length, SEED_ACCOUNT_COUNT, 'expected seed fixture covers all 45 seeded accounts');
  eq(
    expectedSeed.filter(([, , systemKey]) => systemKey === null).length,
    SEED_GROUP_ACCOUNT_COUNT,
    'expected seed fixture has 11 keyless group headers',
  );
  eq(
    expectedSeed.filter(([, , systemKey]) => systemKey !== null).length,
    SEED_KEYED_ACCOUNT_COUNT,
    'expected seed fixture has 34 keyed leaf accounts',
  );
  deepEq(
    accList0.map((a) => [a.code, a.type, a.systemKey, a.nameEn]),
    expectedSeed,
    'seeded accounts ordered by code with expected type/key/nameEn',
  );

  // Hierarchy introduced by 0020: group headers are keyless system roll-ups,
  // leaves are keyed and point at their group; 0021 added the input-VAT leaf.
  const groupRows0 = accList0.filter((a) => a.isGroup === true);
  const leafRows0 = accList0.filter((a) => a.isGroup === false);
  eq(groupRows0.length, SEED_GROUP_ACCOUNT_COUNT, 'seeded 11 group header accounts');
  eq(leafRows0.length, SEED_KEYED_ACCOUNT_COUNT, 'seeded 34 postable leaf accounts');
  check(
    accList0.every(
      (a) =>
        a.isSystem === true &&
        a.active === true &&
        typeof a.isGroup === 'boolean' &&
        (a.isGroup
          ? a.systemKey === null
          : typeof a.systemKey === 'string' && a.systemKey.length > 0) &&
        typeof a.id === 'number' &&
        typeof a.nameAr === 'string' &&
        a.nameAr.trim().length > 0 &&
        typeof a.createdAt === 'string' &&
        typeof a.updatedAt === 'string',
    ),
    'seeded accounts are system, active, DTO-shaped (group headers keyless, leaves keyed)',
  );
  check(
    leafRows0.every((a) => Number.isInteger(a.parentId)),
    'seeded leaf accounts all point at a parent group',
    leafRows0.filter((a) => !Number.isInteger(a.parentId)).map((a) => [a.code, a.parentId]),
  );
  check(
    groupRows0.every(
      (a) =>
        a.systemKey === null &&
        a.isSystem === true &&
        Number.isInteger(a.parentId) === !['1', '2', '3', '4', '5'].includes(a.code),
    ),
    'seeded group headers: null systemKey, top-level 1/2/3/4/5 root, subgroups parented',
    groupRows0.map((a) => [a.code, a.systemKey, a.parentId]),
  );
  // Expected code -> parent-code map, in the API's code order. The five class
  // roots (1/2/3/4/5) are the only seed rows without a parent.
  const expectedParents = {
    '1': null,
    '1000': '11',
    '1010': '11',
    '1020': '11',
    '1030': '11',
    '1040': '11',
    '11': '1',
    '1100': '11',
    '1150': '11',
    '1200': '11',
    '13': '1',
    '1300': '13',
    '1390': '13',
    '2': null,
    '21': '2',
    '2100': '21',
    '2200': '21',
    '2300': '21',
    '2400': '21',
    '3': null,
    '3100': '3',
    '3200': '3',
    '3300': '3',
    '3900': '3',
    '4': null,
    '4000': '4',
    '4010': '4',
    '4020': '4',
    '4900': '4',
    '5': null,
    '50': '5',
    '5000': '50',
    '51': '5',
    '5100': '51',
    '5110': '51',
    '5120': '51',
    '5130': '51',
    '5140': '51',
    '5150': '51',
    '5160': '51',
    '5170': '51',
    '5180': '52',
    '5190': '52',
    '52': '5',
    '5200': '52',
  };
  const codeById0 = new Map(accList0.map((a) => [a.id, a.code]));
  // Integer-like object keys ('1', '2', '11', ...) enumerate first in JS, so
  // sort both sides by code text order before comparing against the API order.
  const expectedParentPairs = Object.entries(expectedParents).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  deepEq(
    accList0.map((a) => [a.code, a.parentId === null ? null : codeById0.get(a.parentId) ?? `missing:${a.parentId}`]),
    expectedParentPairs,
    'seeded chart hierarchy: every account points at its expected parent code',
  );
  check(
    accList0.every((a) => a.debitUsdCents === 0 && a.creditUsdCents === 0 && a.balanceUsdCents === 0),
    'seeded accounts start with zero debit/credit/balance',
  );
  eq(new Set(accList0.map((a) => a.id)).size, SEED_ACCOUNT_COUNT, 'seeded account ids unique');
  eq(new Set(accList0.map((a) => a.code)).size, SEED_ACCOUNT_COUNT, 'seeded account codes unique');
  eq(new Set(accList0.map((a) => a.systemKey).filter((k) => k !== null)).size, SEED_KEYED_ACCOUNT_COUNT, 'seeded system keys unique (34)');

  const accAllExplicit = await api('GET', '/api/accounting/accounts?active=all');
  eq(accAllExplicit.status, 200, 'GET accounts?active=all → 200');
  eq(accAllExplicit.data?.length, SEED_ACCOUNT_COUNT, 'accounts?active=all returns 45');
  const accActive1 = await api('GET', '/api/accounting/accounts?active=1');
  eq(accActive1.status, 200, 'GET accounts?active=1 → 200');
  eq(accActive1.data?.length, SEED_ACCOUNT_COUNT, 'accounts?active=1 returns 45');
  const accInactive0 = await api('GET', '/api/accounting/accounts?active=0');
  eq(accInactive0.status, 200, 'GET accounts?active=0 → 200');
  eq(accInactive0.data?.length, 0, 'accounts?active=0 returns 0');
  const accBadFilter = await api('GET', '/api/accounting/accounts?active=maybe');
  eq(accBadFilter.status, 422, 'GET accounts?active=maybe → 422');
  eq(errCode(accBadFilter), 'VALIDATION_ERROR', 'accounts bad active filter code VALIDATION_ERROR');

  const badAccount = async (body, label, expectedCode = 'VALIDATION_ERROR') => {
    const r = await api('POST', '/api/accounting/accounts', {
      code: 'V4-BAD-ACC',
      nameAr: 'حساب',
      nameEn: 'V4 Bad Account',
      type: 'expense',
      ...body,
    });
    eq(r.status, 422, `${label} → 422`);
    eq(errCode(r), expectedCode, `${label} code ${expectedCode}`);
    return r;
  };
  await badAccount({ code: '' }, 'account blank code');
  await badAccount({ code: 'X'.repeat(21) }, 'account code too long');
  await badAccount({ nameAr: '   ' }, 'account blank nameAr');
  await badAccount({ nameEn: '' }, 'account blank nameEn');
  await badAccount({ type: 'income' }, 'account invalid type');
  await badAccount({ parentId: -1 }, 'account negative parentId');
  await badAccount({ parentId: 'abc' }, 'account non-integer parentId');
  await badAccount({ parentId: 999999 }, 'account missing parent', 'INVALID_PARENT');
  await badAccount({ note: 'n'.repeat(301) }, 'account note too long');
  await badAccount({ active: 'yes' }, 'account active non-boolean');
  await badAccount({ isGroup: true }, 'account create isGroup true (read-only)');
  const badAccountNoCode = await api('POST', '/api/accounting/accounts', {
    nameAr: 'حساب',
    nameEn: 'V4 No Code',
    type: 'expense',
  });
  eq(badAccountNoCode.status, 422, 'account missing code → 422');
  eq(errCode(badAccountNoCode), 'VALIDATION_ERROR', 'account missing code code VALIDATION_ERROR');

  const mkAcc = async (body, label) => {
    const r = await api('POST', '/api/accounting/accounts', body);
    eq(r.status, 201, `${label} → 201`, r.data);
    return r.data ?? {};
  };
  const accA = await mkAcc(
    {
      code: '  V4-EXP-1  ',
      nameAr: 'مصروف اختبار',
      nameEn: 'V4 Test Expense',
      type: 'expense',
      note: 'initial',
      active: true,
    },
    'create custom account A (trimmed code)',
  );
  eq(accA.code, 'V4-EXP-1', 'account A code trimmed');
  eq(accA.nameAr, 'مصروف اختبار', 'account A nameAr');
  eq(accA.nameEn, 'V4 Test Expense', 'account A nameEn');
  eq(accA.type, 'expense', 'account A type expense');
  eq(accA.parentId, null, 'account A parentId null');
  eq(accA.systemKey, null, 'account A systemKey null');
  eq(accA.isSystem, false, 'account A isSystem false');
  eq(accA.active, true, 'account A active true');
  eq(accA.note, 'initial', 'account A note initial');
  eq(accA.debitUsdCents, 0, 'account A debit 0');
  eq(accA.creditUsdCents, 0, 'account A credit 0');
  eq(accA.balanceUsdCents, 0, 'account A balance 0');
  check(
    typeof accA.id === 'number' && typeof accA.createdAt === 'string' && typeof accA.updatedAt === 'string',
    'account A id/createdAt/updatedAt present',
  );

  const dupCodeUpper = await api('POST', '/api/accounting/accounts', {
    code: 'v4-exp-1',
    nameAr: 'مكرر',
    nameEn: 'V4 Dup',
    type: 'expense',
  });
  eq(dupCodeUpper.status, 409, 'duplicate account code case-insensitive → 409');
  eq(errCode(dupCodeUpper), 'ACCOUNT_CODE_TAKEN', 'duplicate custom code code ACCOUNT_CODE_TAKEN');
  const dupSeedCode = await api('POST', '/api/accounting/accounts', {
    code: '1000',
    nameAr: 'مكرر',
    nameEn: 'V4 Dup Seed',
    type: 'asset',
  });
  eq(dupSeedCode.status, 409, 'duplicate system account code 1000 → 409');
  eq(errCode(dupSeedCode), 'ACCOUNT_CODE_TAKEN', 'duplicate seed code code ACCOUNT_CODE_TAKEN');

  const accB = await mkAcc(
    { code: 'V4-EXP-1-1', nameAr: 'فرعي', nameEn: 'V4 Child Expense', type: 'expense', parentId: accA.id },
    'create child account B under A',
  );
  eq(accB.parentId, accA.id, 'account B parentId A');
  const accC = await mkAcc(
    { code: 'V4-ASSET-P', nameAr: 'أصل أب', nameEn: 'V4 Parent Asset', type: 'asset' },
    'create parent account C',
  );
  const accD = await mkAcc(
    { code: 'V4-ASSET-C', nameAr: 'أصل ابن', nameEn: 'V4 Child Asset', type: 'asset', parentId: accC.id },
    'create child account D under C',
  );
  eq(accD.parentId, accC.id, 'account D parentId C');

  const cycA = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { parentId: accB.id });
  eq(cycA.status, 422, 'PATCH account parent to its child (cycle) → 422');
  eq(errCode(cycA), 'INVALID_PARENT', 'cycle parent code INVALID_PARENT');
  const selfParent = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { parentId: accA.id });
  eq(selfParent.status, 422, 'PATCH account parent to itself → 422');
  eq(errCode(selfParent), 'INVALID_PARENT', 'self parent code INVALID_PARENT');
  const missingParent = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { parentId: 999999 });
  eq(missingParent.status, 422, 'PATCH account missing parent → 422');
  eq(errCode(missingParent), 'INVALID_PARENT', 'missing parent code INVALID_PARENT');
  const cycC = await api('PATCH', `/api/accounting/accounts/${accC.id}`, { parentId: accD.id });
  eq(cycC.status, 422, 'PATCH account C parent to descendant D → 422');
  eq(errCode(cycC), 'INVALID_PARENT', 'cycle C parent code INVALID_PARENT');

  const patchA = await api('PATCH', `/api/accounting/accounts/${accA.id}`, {
    nameAr: 'مصروف محدث',
    nameEn: 'V4 Test Expense Updated',
    note: 'updated note',
  });
  eq(patchA.status, 200, 'PATCH custom account names/note → 200', patchA.data);
  eq(patchA.data?.nameAr, 'مصروف محدث', 'PATCH account nameAr updated');
  eq(patchA.data?.nameEn, 'V4 Test Expense Updated', 'PATCH account nameEn updated');
  eq(patchA.data?.note, 'updated note', 'PATCH account note updated');
  eq(patchA.data?.code, 'V4-EXP-1', 'PATCH account code preserved');
  const patchACode = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { code: 'V4-EXP-2' });
  eq(patchACode.status, 200, 'PATCH custom account code (no entries) → 200');
  eq(patchACode.data?.code, 'V4-EXP-2', 'PATCH account code updated');
  const patchADup = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { code: '1000' });
  eq(patchADup.status, 409, 'PATCH account code to existing system code → 409');
  eq(errCode(patchADup), 'ACCOUNT_CODE_TAKEN', 'PATCH account duplicate code code ACCOUNT_CODE_TAKEN');
  const patchABadType = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { type: 'income' });
  eq(patchABadType.status, 422, 'PATCH account invalid type → 422');
  eq(errCode(patchABadType), 'VALIDATION_ERROR', 'PATCH account invalid type code VALIDATION_ERROR');
  const patchAGroup = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { isGroup: true });
  eq(patchAGroup.status, 422, 'PATCH custom account isGroup true (read-only) → 422');
  eq(errCode(patchAGroup), 'VALIDATION_ERROR', 'PATCH account isGroup code VALIDATION_ERROR');
  const patchAType = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { type: 'asset' });
  eq(patchAType.status, 200, 'PATCH custom account type (no entries) → 200');
  eq(patchAType.data?.type, 'asset', 'PATCH account type updated to asset');

  const patchAInactive = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { active: false });
  eq(patchAInactive.status, 200, 'PATCH custom account active false → 200');
  eq(patchAInactive.data?.active, false, 'account A active false');
  const accInactiveFilter = await api('GET', '/api/accounting/accounts?active=0');
  check((accInactiveFilter.data ?? []).some((a) => a.id === accA.id), 'accounts?active=0 includes deactivated account A');
  const accActiveFilter2 = await api('GET', '/api/accounting/accounts?active=1');
  check(!(accActiveFilter2.data ?? []).some((a) => a.id === accA.id), 'accounts?active=1 excludes deactivated account A');
  const patchAActive = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { active: true });
  eq(patchAActive.status, 200, 'PATCH custom account reactivate → 200');
  eq(patchAActive.data?.active, true, 'account A active true again');
  const patchMissingAcc = await api('PATCH', '/api/accounting/accounts/999999', { nameEn: 'x' });
  eq(patchMissingAcc.status, 404, 'PATCH missing account → 404');
  eq(errCode(patchMissingAcc), 'ACCOUNT_NOT_FOUND', 'PATCH missing account code ACCOUNT_NOT_FOUND');

  for (const [body, label] of [
    [{ code: '10000' }, 'PATCH system account code'],
    [{ type: 'liability' }, 'PATCH system account type'],
    [{ active: false }, 'PATCH system account active false'],
    [{ systemKey: 'cash2' }, 'PATCH system account systemKey'],
  ]) {
    const r = await api('PATCH', `/api/accounting/accounts/${S.acc.cash}`, body);
    eq(r.status, 422, `${label} → 422`);
    eq(errCode(r), 'SYSTEM_ACCOUNT_PROTECTED', `${label} code SYSTEM_ACCOUNT_PROTECTED`);
  }
  const sysNoteOk = await api('PATCH', `/api/accounting/accounts/${S.acc.cash}`, {
    nameEn: 'Cash on hand',
    nameAr: 'النقدية بالدرج',
    note: 'V4 system note',
  });
  eq(sysNoteOk.status, 200, 'PATCH system account names/note allowed → 200');
  eq(sysNoteOk.data?.note, 'V4 system note', 'system account note updated');
  eq(sysNoteOk.data?.isSystem, true, 'system account still system');
  const sysNoteClear = await api('PATCH', `/api/accounting/accounts/${S.acc.cash}`, { note: null });
  eq(sysNoteClear.status, 200, 'PATCH system account note null → 200');
  eq(sysNoteClear.data?.note, null, 'system account note cleared');
  const delSys = await api('DELETE', `/api/accounting/accounts/${S.acc.cash}`);
  eq(delSys.status, 422, 'DELETE system account → 422');
  eq(errCode(delSys), 'SYSTEM_ACCOUNT_PROTECTED', 'DELETE system account code SYSTEM_ACCOUNT_PROTECTED');

  const delHasChildren = await api('DELETE', `/api/accounting/accounts/${accA.id}`);
  eq(delHasChildren.status, 422, 'DELETE account with children → 422');
  eq(errCode(delHasChildren), 'ACCOUNT_HAS_CHILDREN', 'DELETE account with children code ACCOUNT_HAS_CHILDREN');
  const delMissingAcc = await api('DELETE', '/api/accounting/accounts/999999');
  eq(delMissingAcc.status, 404, 'DELETE missing account → 404');
  eq(errCode(delMissingAcc), 'ACCOUNT_NOT_FOUND', 'DELETE missing account code ACCOUNT_NOT_FOUND');
  for (const [acct, label] of [[accB, 'B'], [accD, 'D'], [accA, 'A'], [accC, 'C']]) {
    const r = await api('DELETE', `/api/accounting/accounts/${acct.id}`);
    eq(r.status, 200, `DELETE unused custom account ${label} → 200`);
    deepEq(r.data, { deleted: acct.id }, `DELETE account ${label} returns {deleted:id}`);
  }
  const afterAccDeletes = await api('GET', '/api/accounting/accounts');
  eq(afterAccDeletes.data?.length, SEED_ACCOUNT_COUNT, 'accounts back to 45 after custom account cleanup');
  const patchDeletedAcc = await api('PATCH', `/api/accounting/accounts/${accA.id}`, { nameEn: 'x' });
  eq(patchDeletedAcc.status, 404, 'PATCH deleted account → 404');
  eq(errCode(patchDeletedAcc), 'ACCOUNT_NOT_FOUND', 'PATCH deleted account code ACCOUNT_NOT_FOUND');
  const delDeletedAcc = await api('DELETE', `/api/accounting/accounts/${accA.id}`);
  eq(delDeletedAcc.status, 404, 'DELETE deleted account → 404');

  /* ================================================================== */
  section('Users & permissions — owner/manager/cashier/stockkeeper');
  /* ================================================================== */
  const createMgr = await api('POST', '/api/users', {
    username: 'v4mgr',
    password: 'Manager123##',
    role: 'manager',
    maxDiscountPercent: 100,
    approvalPin: '4321',
  });
  eq(createMgr.status, 201, 'create manager v4mgr → 201');
  const createCashier = await api('POST', '/api/users', {
    username: 'v4cash',
    password: 'Cashier123##',
    role: 'cashier',
    maxDiscountPercent: 5,
  });
  eq(createCashier.status, 201, 'create cashier v4cash → 201');
  const createStock = await api('POST', '/api/users', {
    username: 'v4stock',
    password: 'Stock12345##',
    role: 'stockkeeper',
  });
  eq(createStock.status, 201, 'create stockkeeper v4stock → 201');

  const mgrLogin = await loginAs('v4mgr', 'Manager123##');
  eq(mgrLogin.status, 200, 'manager login → 200');
  eq(mgrLogin.data?.role, 'manager', 'manager login role manager');
  cookies.manager = mgrLogin.cookie;
  check(
    Array.isArray(mgrLogin.data?.permissions) &&
      mgrLogin.data.permissions.includes('accounting_view') &&
      mgrLogin.data.permissions.includes('accounting_manage'),
    'manager permissions include accounting_view + accounting_manage',
    mgrLogin.data?.permissions,
  );
  const cashLogin = await loginAs('v4cash', 'Cashier123##');
  eq(cashLogin.status, 200, 'cashier login → 200');
  cookies.cashier = cashLogin.cookie;
  deepEq(cashLogin.data?.permissions, ['pos_sell', 'sales_view', 'shifts_view', 'shifts_manage'], 'cashier permissions unchanged by v4');
  const stockLogin = await loginAs('v4stock', 'Stock12345##');
  eq(stockLogin.status, 200, 'stockkeeper login → 200');
  cookies.stock = stockLogin.cookie;
  check(
    Array.isArray(stockLogin.data?.permissions) &&
      !stockLogin.data.permissions.includes('accounting_view') &&
      !stockLogin.data.permissions.includes('accounting_manage') &&
      stockLogin.data.permissions.includes('purchases_manage'),
    'stockkeeper permissions have no accounting grants',
    stockLogin.data?.permissions,
  );

  const forbid = async (method, path, cookie, body, label) => {
    const r = await api(method, path, body, { cookie });
    eq(r.status, 403, `${label} → 403`);
    eq(errCode(r), 'FORBIDDEN', `${label} code FORBIDDEN`);
  };

  // Owner + manager can read every accounting surface.
  for (const [who, cookie] of [['owner', cookies.owner], ['manager', cookies.manager]]) {
    for (const [path, label] of [
      ['/api/accounting/summary', 'summary'],
      ['/api/accounting/accounts', 'accounts'],
      ['/api/accounting/journal', 'journal'],
      ['/api/accounting/reports/trial-balance', 'trial-balance'],
      ['/api/accounting/reports/income-statement', 'income-statement'],
      ['/api/accounting/reports/balance-sheet', 'balance-sheet'],
      ['/api/accounting/reports/cash-flow', 'cash-flow'],
      ['/api/accounting/reports/parties', 'parties'],
      ['/api/accounting/cheques', 'cheques'],
      ['/api/accounting/fixed-assets', 'fixed-assets'],
    ]) {
      const r = await api('GET', path, undefined, { cookie });
      eq(r.status, 200, `${who} GET ${label} → 200`);
    }
  }

  // Cashier + stockkeeper are denied all accounting reads and writes.
  const cashierStockDenials = [
    ['GET', '/api/accounting/summary', undefined, 'GET /api/accounting/summary'],
    ['GET', '/api/accounting/accounts', undefined, 'GET /api/accounting/accounts'],
    ['POST', '/api/accounting/accounts', { code: 'X', nameAr: 'x', nameEn: 'x', type: 'asset' }, 'POST /api/accounting/accounts'],
    ['GET', '/api/accounting/journal', undefined, 'GET /api/accounting/journal'],
    ['POST', '/api/accounting/journal', { entryDate: '2026-01-01', description: 'x', lines: [] }, 'POST /api/accounting/journal'],
    ['POST', '/api/accounting/sync', undefined, 'POST /api/accounting/sync'],
    ['GET', '/api/accounting/reports/trial-balance', undefined, 'GET /api/accounting/reports/trial-balance'],
    ['GET', '/api/accounting/cheques', undefined, 'GET /api/accounting/cheques'],
    ['POST', '/api/accounting/cheques', { chequeNo: 'X' }, 'POST /api/accounting/cheques'],
    ['GET', '/api/accounting/fixed-assets', undefined, 'GET /api/accounting/fixed-assets'],
    ['POST', '/api/accounting/fixed-assets', {}, 'POST /api/accounting/fixed-assets'],
  ];
  for (const [method, path, body, label] of cashierStockDenials) {
    await forbid(method, path, cookies.cashier, body, `cashier ${label}`);
    await forbid(method, path, cookies.stock, body, `stockkeeper ${label}`);
  }

  // Legacy permissions unaffected.
  for (const [cookie, who, path] of [
    [cookies.cashier, 'cashier', '/api/products'],
    [cookies.cashier, 'cashier', '/api/sales'],
    [cookies.cashier, 'cashier', '/api/settings'],
    [cookies.cashier, 'cashier', '/api/rates'],
    [cookies.stock, 'stockkeeper', '/api/products'],
    [cookies.stock, 'stockkeeper', '/api/purchases'],
    [cookies.stock, 'stockkeeper', '/api/suppliers'],
    [cookies.manager, 'manager', '/api/reports/reorder'],
    [cookies.manager, 'manager', '/api/audit'],
    [cookies.manager, 'manager', '/api/products'],
  ]) {
    const r = await api('GET', path, undefined, { cookie });
    eq(r.status, 200, `${who} legacy GET ${path} still 200`);
  }
  await forbid('GET', '/api/users', cookies.manager, undefined, 'manager GET /api/users');
  await forbid('POST', '/api/users', cookies.manager, {}, 'manager POST /api/users');

  /* ================================================================== */
  section('Business setup — settings, rates, catalog, opening shift, first sync');
  /* ================================================================== */
  const settingsPut = await api('PUT', '/api/settings', {
    values: {
      tax_rate_bp: '0',
      tax_inclusive: '0',
      loyalty_earn_rate: '0',
      low_stock_threshold: '0',
      default_currency: 'USD',
      shop_name_en: 'V4 Test Shop',
      shop_name_ar: 'V4 Test Shop AR',
      shop_phone: '0900000000',
    },
  });
  eq(settingsPut.status, 200, 'PUT workshop settings → 200');
  eq(settingsPut.data?.shop_name_en, 'V4 Test Shop', 'settings shop_name_en saved');
  eq(settingsPut.data?.tax_rate_bp, '0', 'settings tax_rate_bp 0');

  // Retired TL settings may no longer be written (stored legacy values stay
  // readable). Every rejected write must leave the current settings untouched.
  for (const [values, label, expectedKeys] of [
    [{ rounding_step_tl: '100' }, 'rounding_step_tl', ['rounding_step_tl']],
    [{ cash_denom_tl: '100' }, 'cash_denom_tl', ['cash_denom_tl']],
  ]) {
    const r = await api('PUT', '/api/settings', { values });
    eq(r.status, 422, `retired TL setting ${label} → 422`);
    eq(errCode(r), 'UNSUPPORTED_CURRENCY', `retired TL setting ${label} code UNSUPPORTED_CURRENCY`);
    deepEq(r.data?.error?.details?.keys, expectedKeys, `retired TL setting ${label} names the rejected key`);
  }
  const tlDefaultCurrency = await api('PUT', '/api/settings', { values: { default_currency: 'TL' } });
  eq(tlDefaultCurrency.status, 422, 'retired TL default_currency → 422');
  eq(errCode(tlDefaultCurrency), 'UNSUPPORTED_CURRENCY', 'retired TL default_currency code UNSUPPORTED_CURRENCY');
  eq(tlDefaultCurrency.data?.error?.details?.value, 'TL', 'retired TL default_currency error echoes TL');
  const settingsAfterTl = await api('GET', '/api/settings');
  eq(settingsAfterTl.data?.default_currency, 'USD', 'rejected TL settings did not change stored default_currency');
  eq(settingsAfterTl.data?.shop_name_en, 'V4 Test Shop', 'rejected TL settings did not change other settings');

  const rates0 = await api('GET', '/api/rates');
  eq(rates0.status, 200, 'GET /api/rates → 200');
  const bizDate = rates0.data?.date;
  S.bizDate = bizDate;
  check(/^\d{4}-\d{2}-\d{2}$/.test(bizDate ?? ''), 'business date shape YYYY-MM-DD', bizDate);
  eq(rates0.data?.rates?.TL, null, 'fresh GET rates: retired TL is null in the legacy shape');
  eq(rates0.data?.rates?.SYP, null, 'fresh GET rates: SYP null before the first revision');
  check(
    Object.prototype.hasOwnProperty.call(rates0.data?.rates ?? {}, 'TL'),
    'GET rates keeps the legacy TL key (always null)',
  );
  const tlRate = await api('POST', '/api/rates', { currency: 'TL', effectiveDate: bizDate, unitsPerUsd: '38.50' });
  eq(tlRate.status, 422, 'retired TL rate write 38.50 → 422');
  eq(errCode(tlRate), 'UNSUPPORTED_CURRENCY', 'retired TL rate write code UNSUPPORTED_CURRENCY');
  eq(tlRate.data?.error?.details?.currency, 'TL', 'retired TL rate error details.currency TL');
  const sypRate = await api('POST', '/api/rates', { currency: 'SYP', effectiveDate: bizDate, unitsPerUsd: '14500' });
  eq(sypRate.status, 201, 'save SYP rate 14500 → 201');
  eq(sypRate.data?.currency, 'SYP', 'saved SYP rate currency SYP');
  eq(sypRate.data?.effectiveDate, bizDate, 'saved SYP rate effectiveDate bizDate');
  const rates1 = await api('GET', '/api/rates');
  eq(rates1.data?.rates?.TL, null, 'TL rate stays null after the rejected TL write');
  eq(rates1.data?.rates?.SYP?.unitsPerUsd, '14500', 'SYP rate read back 14500');
  eq(rates1.data?.rates?.SYP?.effectiveDate, bizDate, 'SYP rate effectiveDate read back bizDate');
  {
    const db = new DatabaseSync(started.dbPath, { readOnly: true });
    try {
      eq(
        Number(db.prepare("SELECT COUNT(*) AS n FROM exchange_rates WHERE currency = 'TL'").get()?.n),
        0,
        'DB holds no TL rate row after the rejected write',
      );
      eq(
        Number(db.prepare("SELECT COUNT(*) AS n FROM exchange_rates WHERE currency = 'SYP'").get()?.n),
        1,
        'DB holds exactly one SYP rate row',
      );
    } finally {
      db.close();
    }
  }

  const catRes = await api('POST', '/api/categories', {
    nameEn: 'V4 Main',
    nameAr: 'V4 Main AR',
    color: '#1d3f58',
    icon: 'tag',
    sortOrder: 1,
  });
  eq(catRes.status, 201, 'create category V4 Main → 201');
  S.categoryId = catRes.data?.id;

  const supRes = await api('POST', '/api/suppliers', { name: 'V4 Supplier One', phone: '111' });
  eq(supRes.status, 201, 'create supplier V4 Supplier One → 201');
  S.supplier1 = supRes.data?.id;
  eq(supRes.data?.name, 'V4 Supplier One', 'supplier name V4 Supplier One');

  const pSaleRes = await api('POST', '/api/products', {
    sku: 'V4-PROD-1',
    nameEn: 'V4 Sale Product',
    nameAr: 'منتج بيع اختبار',
    categoryId: S.categoryId,
    costUsdCents: 400,
    salePriceUsdCents: 1000,
    onHand: 20,
    unit: 'piece',
  });
  eq(pSaleRes.status, 201, 'create product P_SALE with onHand 20 → 201', pSaleRes.data);
  S.pSale = pSaleRes.data?.id;
  eq(pSaleRes.data?.onHand, 20, 'P_SALE onHand 20');
  eq(pSaleRes.data?.costUsdCents, 400, 'P_SALE cost 400');

  const pPurRes = await api('POST', '/api/products', {
    sku: 'V4-PROD-2',
    nameEn: 'V4 Purchase Product',
    nameAr: 'منتج شراء اختبار',
    costUsdCents: 100,
    salePriceUsdCents: 2000,
    onHand: 0,
    unit: 'piece',
  });
  eq(pPurRes.status, 201, 'create product P_PUR (onHand 0) → 201');
  S.pPur = pPurRes.data?.id;

  const pRetRes = await api('POST', '/api/products', {
    sku: 'V4-PROD-3',
    nameEn: 'V4 Return Product',
    nameAr: 'منتج مرتجع اختبار',
    costUsdCents: 100,
    salePriceUsdCents: 1000,
    onHand: 0,
    unit: 'piece',
  });
  eq(pRetRes.status, 201, 'create product P_RET (onHand 0) → 201');
  S.pRet = pRetRes.data?.id;

  const movRes = await api('GET', `/api/inventory/movements?productId=${S.pSale}`);
  eq(movRes.status, 200, 'GET movements for opening-stock product → 200');
  const openingMov = (movRes.data ?? []).find((m) => m.note === 'opening stock');
  check(Boolean(openingMov), 'opening stock movement exists for P_SALE', movRes.data);
  eq(openingMov?.qtyChange, 20, 'opening stock movement qtyChange 20');
  eq(openingMov?.reason, 'count_correction', 'opening stock movement reason count_correction');
  eq(openingMov?.note, 'opening stock', 'opening stock movement note opening stock');
  S.openingMovId = openingMov?.id;

  // TL is accepted only as the legacy zero float; any non-zero TL is retired
  // and must be rejected before a shift can open.
  const tlFloatRes = await api('POST', '/api/shifts/open', { floats: { USD: 10000, TL: 1, SYP: 0 } });
  eq(tlFloatRes.status, 400, 'non-zero TL shift float → 400');
  eq(errCode(tlFloatRes), 'VALIDATION_ERROR', 'non-zero TL shift float code VALIDATION_ERROR');
  check(
    (tlFloatRes.data?.error?.details ?? []).some(
      (d) => (d.path ?? []).join('.') === 'floats.TL' && d.received === 1,
    ),
    'TL shift float error points at floats.TL with received 1',
    tlFloatRes.data?.error?.details,
  );
  const openShift = await api('POST', '/api/shifts/open', { floats: { USD: 10000, TL: 0, SYP: 0 } });
  eq(openShift.status, 201, 'open shift with USD 10000 float (legacy TL:0 accepted) → 201', openShift.data);
  eq(openShift.data?.status, 'open', 'open shift status open');
  S.shiftId = openShift.data?.id;
  check(typeof S.shiftId === 'number', 'open shift id present');

  const accZero = await api('GET', '/api/accounting/accounts');
  eq(accZero.status, 200, 'GET accounts before first sync → 200');
  eq(accZero.data?.length, SEED_ACCOUNT_COUNT, 'accounts still 45 before business flows');
  check(
    (accZero.data ?? []).every((a) => a.debitUsdCents === 0 && a.creditUsdCents === 0 && a.balanceUsdCents === 0),
    'all accounts still zero before first sync',
  );

  const sync1 = await api('POST', '/api/accounting/sync');
  eq(sync1.status, 200, 'POST /api/accounting/sync → 200');
  eq(sync1.data?.ok, true, 'first sync ok true');
  eq(sync1.data?.posted, 2, 'first sync posted 2 (opening balance + opening stock adjustment)');
  eq(sync1.data?.skipped, 0, 'first sync skipped 0');
  eq(sync1.data?.entriesCount, 2, 'first sync entriesCount 2');

  // Opening balance entry
  const openSrc = await sourceEntries('opening_balance', 1);
  eq(openSrc.active.length, 1, 'opening_balance entry exists (sourceId 1)');
  const openEntry = openSrc.active[0];
  assertBalanced(openEntry, 'opening balance entry');
  eq(openEntry?.entryDate, bizDate, 'opening balance entry date earliest shift business date');
  eq(openEntry?.sourceType, 'opening_balance', 'opening balance sourceType opening_balance');
  eq(openEntry?.sourceRef, 'OPENING', 'opening balance sourceRef OPENING');
  eq(openEntry?.description, 'الرصيد الافتتاحي للنقدية', 'opening balance description');
  eq(openEntry?.createdBy, 'system', 'opening balance createdBy system');
  expectLines(openEntry, { cash: [10000, 0], opening_equity: [0, 10000] }, 'opening balance');

  // Opening stock adjustment entry
  const adjSrc = await sourceEntries('inventory_adjustment', S.openingMovId);
  eq(adjSrc.active.length, 1, 'opening stock inventory_adjustment entry exists');
  const adjEntry = adjSrc.active[0];
  assertBalanced(adjEntry, 'opening stock adjustment entry');
  eq(adjEntry?.sourceType, 'inventory_adjustment', 'opening stock adjustment sourceType inventory_adjustment');
  eq(adjEntry?.sourceId, S.openingMovId, 'opening stock adjustment sourceId movement id');
  eq(adjEntry?.sourceRef, String(S.openingMovId), 'opening stock adjustment sourceRef movement id');
  eq(adjEntry?.description, `تسوية مخزون — منتج بيع اختبار #${S.openingMovId}`, 'opening stock adjustment description');
  eq(adjEntry?.entryDate, String(openingMov?.createdAt ?? '').slice(0, 10), 'opening stock adjustment entry date created_at UTC date');
  expectLines(adjEntry, { inventory: [8000, 0], opening_equity: [0, 8000] }, 'opening stock adjustment');

  const accountsAfterSync = await getAccountBalanceMap();
  eq(accountsAfterSync.cash?.balanceUsdCents, 10000, 'cash account balance 10000 after opening sync');
  const zeroAccountMap = Object.fromEntries((accZero.data ?? []).map((a) => [a.systemKey, a]));
  expectDelta(
    zeroAccountMap,
    accountsAfterSync,
    { cash: 10000, opening_equity: -18000, inventory: 8000 },
    'opening sync account balance deltas',
  );

  const sync2 = await api('POST', '/api/accounting/sync');
  eq(sync2.status, 200, 'second sync immediately → 200');
  eq(sync2.data?.posted, 0, 'second sync posted 0');
  eq(sync2.data?.skipped, 0, 'second sync skipped 0');
  eq(sync2.data?.entriesCount, 2, 'second sync entriesCount stays 2');

  // Summary on the pristine post-opening books.
  const summary0Res = await api('GET', '/api/accounting/summary');
  eq(summary0Res.status, 200, 'GET summary after opening sync → 200');
  const summary0 = summary0Res.data ?? {};
  eq(summary0.asOf, bizDate, 'summary0 asOf store today');
  eq(summary0.currency, 'USD', 'summary0 currency USD');
  eq(summary0.trialBalance?.balanced, true, 'summary0 trial balance balanced');
  eq(summary0.trialBalance?.totalDebitUsdCents, 18000, 'summary0 trial debit 18000');
  eq(summary0.trialBalance?.totalCreditUsdCents, 18000, 'summary0 trial credit 18000');
  eq(summary0.assetsUsdCents, 18000, 'summary0 assets 18000');
  eq(summary0.liabilitiesUsdCents, 0, 'summary0 liabilities 0');
  eq(summary0.equityAccountsUsdCents, 18000, 'summary0 equityAccounts 18000');
  eq(summary0.currentEarningsUsdCents, 0, 'summary0 currentEarnings 0');
  eq(summary0.totalEquityUsdCents, 18000, 'summary0 totalEquity 18000');
  eq(summary0.balanceCheckUsdCents, 0, 'summary0 balanceCheck 0');
  eq(summary0.revenueUsdCents, 0, 'summary0 revenue 0');
  eq(summary0.expensesUsdCents, 0, 'summary0 expenses 0');
  eq(summary0.netIncomeUsdCents, 0, 'summary0 netIncome 0');
  eq(summary0.cashAndBankUsdCents, 10000, 'summary0 cashAndBank 10000');
  eq(summary0.receivablesUsdCents, 0, 'summary0 receivables 0');
  eq(summary0.payablesUsdCents, 0, 'summary0 payables 0');
  eq(summary0.inventoryUsdCents, 8000, 'summary0 inventory 8000');
  eq(summary0.entriesCount, 2, 'summary0 entriesCount 2');
  eq(summary0.accountsCount, SEED_ACCOUNT_COUNT, 'summary0 accountsCount 45 (incl. group headers)');
  eq(summary0.activeAccountsCount, SEED_ACCOUNT_COUNT, 'summary0 activeAccountsCount 45');
  eq(summary0.recentEntries?.length, 2, 'summary0 recentEntries length 2');
  eq(
    summary0.systemBalances?.length,
    SEED_KEYED_ACCOUNT_COUNT,
    'summary0 systemBalances length 34 (keyed accounts only; group headers excluded)',
  );
  check(
    (summary0.systemBalances ?? []).every((b) => typeof b.systemKey === 'string' && b.systemKey.length > 0),
    'summary0 systemBalances carry a non-null systemKey',
  );
  check(
    (summary0.systemBalances ?? []).every(
      (b) => !['1', '11', '13', '2', '21', '3', '4', '5', '50', '51', '52'].includes(b.code),
    ),
    'summary0 systemBalances exclude the 11 group header codes',
  );
  eq(summary0.month?.from, `${bizDate.slice(0, 7)}-01`, 'summary0 month.from first day of month');
  eq(summary0.month?.to, bizDate, 'summary0 month.to today');
  eq(summary0.month?.revenueUsdCents, 0, 'summary0 month revenue 0');
  eq(summary0.month?.expensesUsdCents, 0, 'summary0 month expenses 0');
  eq(summary0.month?.netIncomeUsdCents, 0, 'summary0 month netIncome 0');
  const sysBal0 = Object.fromEntries((summary0.systemBalances ?? []).map((b) => [b.systemKey, b]));
  eq(sysBal0.cash?.balanceUsdCents, 10000, 'summary0 system balance cash 10000');
  eq(sysBal0.opening_equity?.balanceUsdCents, -18000, 'summary0 system balance opening_equity -18000');
  eq(sysBal0.inventory?.balanceUsdCents, 8000, 'summary0 system balance inventory 8000');
  eq(sysBal0.cash?.code, '1000', 'summary0 system balance cash code 1000');
  check(
    (summary0.systemBalances ?? []).every(
      (b, i, arr) => i === 0 || arr[i - 1].code.toLowerCase() <= b.code.toLowerCase(),
    ),
    'summary0 systemBalances sorted by code',
  );

  /* ================================================================== */
  section('Auto-posting — sales (cash, tax+discount, cross-currency split)');
  /* ================================================================== */

  // Sale 1: plain cash USD sale.
  const beforeSale1 = await getAccountBalanceMap();
  const sale1Res = await api('POST', '/api/sales', {
    clientRequestId: 'v4-sale-1',
    paymentCurrency: 'USD',
    paymentMethod: 'cash',
    tenderedMinor: 2000,
    lines: [{ productId: S.pSale, qty: 2, unit: 'piece', unitPriceMinor: 1000 }],
  });
  eq(sale1Res.status, 201, 'sale 1 cash USD → 201', sale1Res.data);
  const sale1 = sale1Res.data ?? {};
  S.sale1 = sale1.id;
  eq(sale1.subtotalUsdCents, 2000, 'sale 1 subtotal 2000');
  eq(sale1.discountUsdCents, 0, 'sale 1 discount 0');
  eq(sale1.taxUsdCents, 0, 'sale 1 tax 0');
  eq(sale1.netUsdCents, 2000, 'sale 1 net 2000');
  eq(sale1.totalDueMinor, 2000, 'sale 1 totalDue 2000');
  eq(sale1.lines?.[0]?.baseQty, 2, 'sale 1 line baseQty 2');
  eq(sale1.lines?.[0]?.unitCostUsdCents, 400, 'sale 1 line unitCostUsdCents 400');
  eq(sale1.refundState, 'completed', 'sale 1 refundState completed');
  check(/^BH-\d{8}-\d+$/.test(sale1.receiptNo ?? ''), 'sale 1 receiptNo format BH-YYYYMMDD-<id>', sale1.receiptNo);
  eq(sale1.receiptNo, `BH-${bizDate.replace(/-/g, '')}-${sale1.id}`, 'sale 1 receiptNo exact');

  const afterSale1 = await getAccountBalanceMap();
  const sale1Src = await sourceEntries('sale', S.sale1);
  eq(sale1Src.active.length, 1, 'sale 1 has 1 active journal entry');
  const sale1Entry = sale1Src.active[0];
  assertBalanced(sale1Entry, 'sale 1 entry');
  eq(sale1Entry?.sourceType, 'sale', 'sale 1 entry sourceType sale');
  eq(sale1Entry?.sourceId, S.sale1, 'sale 1 entry sourceId');
  eq(sale1Entry?.entryDate, bizDate, 'sale 1 entry date bizDate');
  eq(sale1Entry?.sourceRef, sale1.receiptNo, 'sale 1 entry sourceRef receiptNo');
  eq(sale1Entry?.description, `فاتورة بيع ${sale1.receiptNo}`, 'sale 1 entry description');
  eq(sale1Entry?.createdBy, OWNER_USER, 'sale 1 entry createdBy owner');
  expectLines(sale1Entry, { cash: [2000, 0], sales_revenue: [0, 2000], cogs: [800, 0], inventory: [0, 800] }, 'sale 1');
  expectDelta(beforeSale1, afterSale1, { cash: 2000, sales_revenue: -2000, cogs: 800, inventory: -800 }, 'sale 1 balance deltas');

  // Sale 2: exclusive 5% tax + 100 discount on 1000.
  const taxOn = await api('PUT', '/api/settings', { values: { tax_rate_bp: '500', tax_inclusive: '0' } });
  eq(taxOn.status, 200, 'enable 5% tax-exclusive setting → 200');
  eq(taxOn.data?.tax_rate_bp, '500', 'tax_rate_bp set 500');
  const beforeSale2 = await getAccountBalanceMap();
  const sale2Res = await api('POST', '/api/sales', {
    clientRequestId: 'v4-sale-2',
    paymentCurrency: 'USD',
    paymentMethod: 'cash',
    tenderedMinor: 1000,
    discountTotalMinor: 100,
    lines: [{ productId: S.pSale, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
  });
  eq(sale2Res.status, 201, 'sale 2 tax-exclusive + discount → 201', sale2Res.data);
  const sale2 = sale2Res.data ?? {};
  S.sale2 = sale2.id;
  eq(sale2.subtotalUsdCents, 1045, 'sale 2 subtotalUsdCents 1045 (net 945 + discount 100)');
  eq(sale2.discountUsdCents, 100, 'sale 2 discount 100');
  eq(sale2.taxUsdCents, 45, 'sale 2 tax 45 (5% of 900)');
  eq(sale2.netUsdCents, 945, 'sale 2 net 945');
  eq(sale2.totalDueMinor, 945, 'sale 2 totalDue 945');
  eq(sale2.lines?.[0]?.netExTaxUsdCents, 900, 'sale 2 line netExTaxUsdCents 900');
  eq(sale2.lines?.[0]?.taxUsdCents, 45, 'sale 2 line taxUsdCents 45');
  const taxOff = await api('PUT', '/api/settings', { values: { tax_rate_bp: '0', tax_inclusive: '0' } });
  eq(taxOff.status, 200, 'restore tax_rate_bp 0 → 200');
  eq(taxOff.data?.tax_rate_bp, '0', 'tax_rate_bp back to 0');
  const afterSale2 = await getAccountBalanceMap();
  const sale2Src = await sourceEntries('sale', S.sale2);
  eq(sale2Src.active.length, 1, 'sale 2 has 1 active journal entry');
  const sale2Entry = sale2Src.active[0];
  assertBalanced(sale2Entry, 'sale 2 entry');
  eq(sale2Entry?.entryDate, bizDate, 'sale 2 entry date bizDate');
  eq(sale2Entry?.sourceRef, sale2.receiptNo, 'sale 2 entry sourceRef receiptNo');
  expectLines(
    sale2Entry,
    { cash: [945, 0], sales_discounts: [100, 0], cogs: [400, 0], sales_revenue: [0, 1000], tax_payable: [0, 45], inventory: [0, 400] },
    'sale 2',
  );
  expectDelta(
    beforeSale2,
    afterSale2,
    { cash: 945, sales_discounts: 100, cogs: 400, sales_revenue: -1000, tax_payable: -45, inventory: -400 },
    'sale 2 balance deltas',
  );

  // Sale 3: cross-currency split (card SYP + cash SYP + cash USD change).
  // 145000 SYP = $10 at the 14500 SYP/USD rate (SYP minor units are whole
  // pounds); card gets $10 -> bank, cash gets $10 (SYP) + $10 (USD).
  const beforeSale3 = await getAccountBalanceMap();
  const sale3Res = await api('POST', '/api/sales', {
    clientRequestId: 'v4-sale-3',
    paymentCurrency: 'USD',
    lines: [{ productId: S.pSale, qty: 3, unit: 'piece', unitPriceMinor: 1000 }],
    payments: [
      { method: 'card', currency: 'SYP', amountMinor: 145000 },
      { method: 'cash', currency: 'SYP', amountMinor: 145000 },
      { method: 'cash', currency: 'USD', amountMinor: 1500 },
    ],
  });
  eq(sale3Res.status, 201, 'sale 3 cross-currency split → 201', sale3Res.data);
  const sale3 = sale3Res.data ?? {};
  S.sale3 = sale3.id;
  eq(sale3.totalDueMinor, 3000, 'sale 3 totalDue 3000');
  eq(sale3.netUsdCents, 3000, 'sale 3 net 3000');
  eq(sale3.taxUsdCents, 0, 'sale 3 tax 0');
  eq(sale3.payments?.length, 3, 'sale 3 has 3 payment rows');
  eq(sale3.payments?.[0]?.currency, 'SYP', 'sale 3 card payment row currency SYP');
  eq(sale3.payments?.[0]?.usdCents, 1000, 'sale 3 card SYP usdCents 1000');
  eq(sale3.payments?.[1]?.usdCents, 1000, 'sale 3 cash SYP usdCents 1000');
  eq(sale3.payments?.[2]?.usdCents, 1000, 'sale 3 cash USD usdCents 1000 (change 500 excluded)');
  eq(sale3.payments?.[2]?.changeMinor, 500, 'sale 3 cash USD changeMinor 500');
  const afterSale3 = await getAccountBalanceMap();
  const sale3Src = await sourceEntries('sale', S.sale3);
  eq(sale3Src.active.length, 1, 'sale 3 has 1 active journal entry');
  const sale3Entry = sale3Src.active[0];
  assertBalanced(sale3Entry, 'sale 3 entry');
  eq(sale3Entry?.entryDate, bizDate, 'sale 3 entry date bizDate');
  eq(sale3Entry?.sourceRef, sale3.receiptNo, 'sale 3 entry sourceRef receiptNo');
  expectLines(
    sale3Entry,
    { bank: [1000, 0], cash: [2000, 0], sales_revenue: [0, 3000], cogs: [1200, 0], inventory: [0, 1200] },
    'sale 3',
  );
  expectDelta(
    beforeSale3,
    afterSale3,
    { bank: 1000, cash: 2000, sales_revenue: -3000, cogs: 1200, inventory: -1200 },
    'sale 3 balance deltas',
  );

  // Retired TL must never enter a new sale: both an invoice currency and a
  // split-payment row are rejected during validation, before stock or GL move.
  const salesBeforeTl = await api('GET', '/api/sales');
  const journalBeforeTl = (await api('GET', '/api/accounting/journal?limit=1')).data?.total;
  const beforeTlSale = await getAccountBalanceMap();
  const tlSaleRow = await api('POST', '/api/sales', {
    clientRequestId: 'v4-sale-tl-row',
    paymentCurrency: 'USD',
    lines: [{ productId: S.pSale, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
    payments: [{ method: 'card', currency: 'TL', amountMinor: 38500 }],
  });
  eq(tlSaleRow.status, 400, 'retired TL sale payment row → 400');
  eq(errCode(tlSaleRow), 'VALIDATION_ERROR', 'retired TL sale payment row code VALIDATION_ERROR');
  const tlRowIssue = (tlSaleRow.data?.error?.details ?? []).find(
    (d) => (d.path ?? []).join('.') === 'payments.0.currency',
  );
  check(Boolean(tlRowIssue), 'TL sale row error points at payments.0.currency', tlSaleRow.data?.error?.details);
  eq(tlRowIssue?.received, 'TL', 'TL sale row error echoes received TL');
  deepEq(tlRowIssue?.options, ['USD', 'SYP'], 'TL sale row error options are the active USD/SYP currencies');
  const tlSaleCurrency = await api('POST', '/api/sales', {
    clientRequestId: 'v4-sale-tl-currency',
    paymentCurrency: 'TL',
    paymentMethod: 'cash',
    tenderedMinor: 1000,
    lines: [{ productId: S.pSale, qty: 1, unit: 'piece', unitPriceMinor: 1000 }],
  });
  eq(tlSaleCurrency.status, 400, 'retired TL invoice currency → 400');
  eq(errCode(tlSaleCurrency), 'VALIDATION_ERROR', 'retired TL invoice currency code VALIDATION_ERROR');
  check(
    (tlSaleCurrency.data?.error?.details ?? []).some(
      (d) => (d.path ?? []).join('.') === 'paymentCurrency' && d.received === 'TL',
    ),
    'TL invoice currency error points at paymentCurrency with received TL',
    tlSaleCurrency.data?.error?.details,
  );
  const salesAfterTl = await api('GET', '/api/sales');
  eq(salesAfterTl.data?.length, salesBeforeTl.data?.length, 'rejected TL sales create no sale rows');
  const productAfterTl = (await api('GET', '/api/products?active=all')).data?.find((p) => p.id === S.pSale);
  eq(productAfterTl?.onHand, 14, 'rejected TL sales leave P_SALE onHand 14 (20 - 2 - 1 - 3)');
  const journalAfterTl = (await api('GET', '/api/accounting/journal?limit=1')).data?.total;
  eq(journalAfterTl, journalBeforeTl, 'rejected TL sales post no journal entries');
  expectDelta(beforeTlSale, await getAccountBalanceMap(), {}, 'rejected TL sales leave account balances unchanged');

  /* ================================================================== */
  section('Auto-posting — refunds (restock + non-restock / tax reversal)');
  /* ================================================================== */
  const sale1Detail = await api('GET', `/api/sales/${S.sale1}`);
  eq(sale1Detail.status, 200, 'GET sale 1 detail → 200');
  const sale1ItemId = sale1Detail.data?.lines?.[0]?.id;
  check(typeof sale1ItemId === 'number', 'sale 1 line id present for refund fixture');

  const beforeRef1 = await getAccountBalanceMap();
  const ref1Res = await api('POST', `/api/sales/${S.sale1}/refunds`, {
    clientRequestId: 'v4-refund-1',
    lines: [{ saleItemId: sale1ItemId, qty: 2, restock: true }],
    reason: 'changed_mind',
    note: 'v4 refund restock',
    refundMethod: 'cash',
  });
  eq(ref1Res.status, 201, 'refund 1 full restock=true → 201', ref1Res.data);
  const ref1 = ref1Res.data ?? {};
  S.refund1 = ref1.id;
  eq(ref1.netUsdCents, 2000, 'refund 1 netUsdCents 2000');
  eq(ref1.taxUsdCents, 0, 'refund 1 taxUsdCents 0');
  eq(ref1.refundMethod, 'cash', 'refund 1 refundMethod cash');
  eq(ref1.items?.[0]?.qty, 2, 'refund 1 item qty 2');
  eq(ref1.items?.[0]?.restock, true, 'refund 1 item restock true');
  eq(ref1.items?.[0]?.costUsdCents, 800, 'refund 1 item costUsdCents 800');
  const afterRef1 = await getAccountBalanceMap();
  const ref1Src = await sourceEntries('refund', S.refund1);
  eq(ref1Src.active.length, 1, 'refund 1 has 1 active journal entry');
  const ref1Entry = ref1Src.active[0];
  assertBalanced(ref1Entry, 'refund 1 entry');
  eq(ref1Entry?.entryDate, bizDate, 'refund 1 entry date bizDate');
  eq(ref1Entry?.sourceType, 'refund', 'refund 1 entry sourceType refund');
  eq(ref1Entry?.sourceRef, sale1.receiptNo, 'refund 1 entry sourceRef sale receiptNo');
  eq(ref1Entry?.description, `مرتجع بيع — فاتورة ${sale1.receiptNo}`, 'refund 1 entry description');
  expectLines(ref1Entry, { sales_returns: [2000, 0], cash: [0, 2000], inventory: [800, 0], cogs: [0, 800] }, 'refund 1');
  expectDelta(beforeRef1, afterRef1, { sales_returns: 2000, cash: -2000, inventory: 800, cogs: -800 }, 'refund 1 balance deltas');

  const sale2Detail = await api('GET', `/api/sales/${S.sale2}`);
  eq(sale2Detail.status, 200, 'GET sale 2 detail → 200');
  const sale2ItemId = sale2Detail.data?.lines?.[0]?.id;
  check(typeof sale2ItemId === 'number', 'sale 2 line id present for refund fixture');

  const beforeRef2 = await getAccountBalanceMap();
  const ref2Res = await api('POST', `/api/sales/${S.sale2}/refunds`, {
    clientRequestId: 'v4-refund-2',
    lines: [{ saleItemId: sale2ItemId, qty: 1, restock: false }],
    reason: 'defective',
    note: 'v4 refund no restock',
    refundMethod: 'cash',
  });
  eq(ref2Res.status, 201, 'refund 2 tax sale restock=false → 201', ref2Res.data);
  const ref2 = ref2Res.data ?? {};
  S.refund2 = ref2.id;
  eq(ref2.netUsdCents, 945, 'refund 2 netUsdCents 945');
  eq(ref2.taxUsdCents, 45, 'refund 2 taxUsdCents 45');
  eq(ref2.items?.[0]?.restock, false, 'refund 2 item restock false');
  eq(ref2.items?.[0]?.costUsdCents, 400, 'refund 2 item costUsdCents 400');
  const afterRef2 = await getAccountBalanceMap();
  const ref2Src = await sourceEntries('refund', S.refund2);
  eq(ref2Src.active.length, 1, 'refund 2 has 1 active journal entry');
  const ref2Entry = ref2Src.active[0];
  assertBalanced(ref2Entry, 'refund 2 entry');
  eq(ref2Entry?.entryDate, bizDate, 'refund 2 entry date bizDate');
  eq(ref2Entry?.sourceRef, sale2.receiptNo, 'refund 2 entry sourceRef sale receiptNo');
  expectLines(ref2Entry, { sales_returns: [900, 0], tax_payable: [45, 0], cash: [0, 945] }, 'refund 2');
  expectDelta(beforeRef2, afterRef2, { sales_returns: 900, tax_payable: 45, cash: -945 }, 'refund 2 balance deltas');

  const prodAfterRefunds = await api('GET', '/api/products?active=all');
  const pSaleAfterRefunds = (prodAfterRefunds.data ?? []).find((p) => p.id === S.pSale);
  eq(pSaleAfterRefunds?.onHand, 16, 'P_SALE onHand 16 after sales and refunds (restock only for refund 1)');

  /* ================================================================== */
  section('Sync — manual stock adjustment posts on demand, then idempotent');
  /* ================================================================== */
  const beforeAdj = await getAccountBalanceMap();
  const adjRes = await api('POST', `/api/products/${S.pSale}/adjust`, {
    clientRequestId: 'v4-adj-1',
    delta: -1,
    reason: 'damage',
    note: 'v4 damaged unit',
  });
  eq(adjRes.status, 200, 'POST product adjust -1 damage → 200', adjRes.data);
  const syncAdj = await api('POST', '/api/accounting/sync');
  eq(syncAdj.status, 200, 'POST sync after manual adjustment → 200');
  eq(syncAdj.data?.posted, 1, 'sync posts 1 pending inventory adjustment');
  eq(syncAdj.data?.skipped, 0, 'sync after adjustment skipped 0');
  const afterAdj = await getAccountBalanceMap();
  const adjMovRes = await api('GET', `/api/inventory/movements?productId=${S.pSale}`);
  const damageMov = (adjMovRes.data ?? []).find((m) => m.reason === 'damage' && m.note === 'v4 damaged unit');
  check(Boolean(damageMov), 'damage movement recorded for P_SALE', adjMovRes.data);
  const adjListRes = await api('GET', '/api/accounting/journal?sourceType=inventory_adjustment&limit=100');
  const activeAdjEntries = (adjListRes.data?.entries ?? []).filter((e) => !e.voided && !e.isReversal);
  eq(activeAdjEntries.length, 2, 'two active inventory_adjustment entries (opening stock + damage)');
  const damageEntry = activeAdjEntries.find((e) => e.sourceId === damageMov?.id);
  check(Boolean(damageEntry), 'damage adjustment journal entry found by sourceId');
  assertBalanced(damageEntry, 'damage adjustment entry');
  eq(damageEntry?.entryDate, String(damageMov?.createdAt ?? '').slice(0, 10), 'damage adjustment entry date created_at UTC date');
  eq(damageEntry?.sourceRef, String(damageMov?.id ?? ''), 'damage adjustment sourceRef movement id');
  eq(damageEntry?.description, `تسوية مخزون — منتج بيع اختبار #${damageMov?.id}`, 'damage adjustment description');
  expectLines(damageEntry, { inventory_adjustments: [400, 0], inventory: [0, 400] }, 'damage adjustment');
  expectDelta(beforeAdj, afterAdj, { inventory_adjustments: 400, inventory: -400 }, 'damage adjustment balance deltas');
  const syncAdj2 = await api('POST', '/api/accounting/sync');
  eq(syncAdj2.data?.posted, 0, 'repeat sync posts nothing');
  eq(syncAdj2.data?.skipped, 0, 'repeat sync skips nothing');

  /* ================================================================== */
  section('Auto-posting — purchases (landed + edit repost), return, payment void');
  /* ================================================================== */
  const beforePur1 = await getAccountBalanceMap();
  const pur1Res = await api('POST', '/api/purchases', {
    clientRequestId: 'v4-pur-1',
    supplierId: S.supplier1,
    invoiceRef: 'V4-INV-1',
    receivedDate: bizDate,
    lines: [{ productId: S.pPur, qty: 10, unit: 'piece', unitCostUsdCents: 500 }],
    landedCost: { amountUsdCents: 500, method: 'value', note: 'freight' },
  });
  eq(pur1Res.status, 201, 'create purchase 1 with landed cost → 201', pur1Res.data);
  const pur1 = pur1Res.data ?? {};
  S.purchase1 = pur1.id;
  eq(pur1.totalCostUsdCents, 5000, 'purchase 1 totalCostUsdCents 5000');
  eq(pur1.landedCostUsdCents, 500, 'purchase 1 landedCostUsdCents 500');
  eq(pur1.supplierName, 'V4 Supplier One', 'purchase 1 supplierName');
  const afterPur1 = await getAccountBalanceMap();
  const pur1Src = await sourceEntries('purchase', S.purchase1);
  eq(pur1Src.active.length, 1, 'purchase 1 has 1 active entry');
  const pur1Entry = pur1Src.active[0];
  assertBalanced(pur1Entry, 'purchase 1 entry');
  eq(pur1Entry?.entryDate, bizDate, 'purchase 1 entry date bizDate');
  eq(pur1Entry?.sourceRef, 'V4-INV-1', 'purchase 1 entry sourceRef invoiceRef');
  eq(pur1Entry?.description, 'فاتورة شراء V4-INV-1 — V4 Supplier One', 'purchase 1 entry description');
  eq(pur1Entry?.createdBy, OWNER_USER, 'purchase 1 entry createdBy owner');
  expectLines(pur1Entry, { inventory: [5500, 0], ap: [0, 5000], accrued_liabilities: [0, 500] }, 'purchase 1');
  const pur1ApLine = pur1Entry?.lines?.find((l) => l.accountId === S.acc.ap);
  eq(pur1ApLine?.partyType, 'supplier', 'purchase 1 AP line partyType supplier');
  eq(pur1ApLine?.partyId, S.supplier1, 'purchase 1 AP line partyId supplier');
  eq(pur1ApLine?.partyName, 'V4 Supplier One', 'purchase 1 AP line partyName');
  expectDelta(beforePur1, afterPur1, { inventory: 5500, ap: -5000, accrued_liabilities: -500 }, 'purchase 1 balance deltas');

  const patch1Res = await api('PATCH', `/api/purchases/${S.purchase1}`, {
    clientRequestId: 'v4-pur-1-edit',
    supplierId: S.supplier1,
    invoiceRef: 'V4-INV-1',
    receivedDate: bizDate,
    lines: [{ productId: S.pPur, qty: 10, unit: 'piece', unitCostUsdCents: 600 }],
    landedCost: { amountUsdCents: 900, method: 'value', note: 'freight revised' },
  });
  eq(patch1Res.status, 200, 'PATCH purchase 1 lines/costs → 200', patch1Res.data);
  eq(patch1Res.data?.totalCostUsdCents, 6000, 'patched purchase 1 totalCostUsdCents 6000');
  eq(patch1Res.data?.landedCostUsdCents, 900, 'patched purchase 1 landedCostUsdCents 900');
  const afterPur1Edit = await getAccountBalanceMap();
  const pur1EditSrc = await sourceEntries('purchase', S.purchase1);
  eq(pur1EditSrc.entries.length, 2, 'purchase 1 has 2 entries after edit (old voided + new active)');
  eq(pur1EditSrc.active.length, 1, 'purchase 1 has 1 active entry after edit');
  const pur1Old = pur1EditSrc.entries.find((e) => e.voided === true);
  const pur1New = pur1EditSrc.active[0];
  check(Boolean(pur1Old), 'purchase 1 old entry is voided after edit');
  check(pur1Old?.id !== pur1New?.id, 'purchase 1 new entry has a different id');
  const pur1Reversal = pur1Old ? await findReversalFor(pur1Old.id) : null;
  check(Boolean(pur1Reversal), 'purchase 1 edit reversal entry exists');
  eq(pur1Old?.voidedByEntryId, pur1Reversal?.id ?? null, 'purchase 1 old voidedByEntryId points at reversal');
  eq(pur1Reversal?.entryDate, bizDate, 'purchase 1 reversal entry date today store date');
  assertBalanced(pur1Reversal, 'purchase 1 edit reversal');
  expectLines(pur1Reversal, { inventory: [0, 5500], ap: [5000, 0], accrued_liabilities: [500, 0] }, 'purchase 1 reversal');
  assertBalanced(pur1New, 'purchase 1 new active entry');
  eq(pur1New?.entryDate, bizDate, 'purchase 1 new entry date bizDate');
  eq(pur1New?.sourceRef, 'V4-INV-1', 'purchase 1 new entry sourceRef');
  eq(pur1New?.description, 'فاتورة شراء V4-INV-1 — V4 Supplier One', 'purchase 1 new entry description');
  expectLines(pur1New, { inventory: [6900, 0], ap: [0, 6000], accrued_liabilities: [0, 900] }, 'purchase 1 new');
  expectDelta(
    beforePur1,
    afterPur1Edit,
    { inventory: 6900, ap: -6000, accrued_liabilities: -900 },
    'purchase 1 edit net deltas from pre-purchase balances',
  );

  const beforePur2 = await getAccountBalanceMap();
  const pur2Res = await api('POST', '/api/purchases', {
    clientRequestId: 'v4-pur-2',
    supplierId: S.supplier1,
    invoiceRef: 'V4-INV-2',
    receivedDate: bizDate,
    lines: [{ productId: S.pRet, qty: 20, unit: 'piece', unitCostUsdCents: 250 }],
  });
  eq(pur2Res.status, 201, 'create purchase 2 (no landed) → 201', pur2Res.data);
  const pur2 = pur2Res.data ?? {};
  S.purchase2 = pur2.id;
  const pur2ItemId = pur2.lines?.[0]?.id;
  check(typeof pur2ItemId === 'number', 'purchase 2 line DTO exposes purchase item id');
  eq(pur2.landedCostUsdCents, 0, 'purchase 2 landedCostUsdCents 0');
  const afterPur2 = await getAccountBalanceMap();
  const pur2Src = await sourceEntries('purchase', S.purchase2);
  eq(pur2Src.active.length, 1, 'purchase 2 has 1 active entry');
  const pur2Entry = pur2Src.active[0];
  assertBalanced(pur2Entry, 'purchase 2 entry');
  eq(pur2Entry?.entryDate, bizDate, 'purchase 2 entry date bizDate');
  eq(pur2Entry?.sourceRef, 'V4-INV-2', 'purchase 2 entry sourceRef');
  expectLines(pur2Entry, { inventory: [5000, 0], ap: [0, 5000] }, 'purchase 2');
  expectDelta(beforePur2, afterPur2, { inventory: 5000, ap: -5000 }, 'purchase 2 balance deltas');

  const beforeRet = await getAccountBalanceMap();
  const prRes = await api('POST', '/api/purchase-returns', {
    clientRequestId: 'v4-pr-1',
    purchaseId: S.purchase2,
    lines: [{ purchaseItemId: pur2ItemId, qty: 4, reason: 'damaged' }],
    reason: 'damaged',
    note: 'v4 purchase return',
  });
  eq(prRes.status, 201, 'create purchase return qty 4 → 201', prRes.data);
  const pr = prRes.data ?? {};
  S.purchaseReturn = pr.id;
  check(/^PR-\d{8}-\d+$/.test(pr.returnNo ?? ''), 'purchase return returnNo format PR-YYYYMMDD-<id>', pr.returnNo);
  eq(pr.returnNo, `PR-${bizDate.replace(/-/g, '')}-${pr.id}`, 'purchase return returnNo exact');
  eq(pr.totalUsdCents, 1000, 'purchase return totalUsdCents 1000');
  eq(pr.supplierName, 'V4 Supplier One', 'purchase return supplierName');
  const afterRet = await getAccountBalanceMap();
  const prSrc = await sourceEntries('purchase_return', S.purchaseReturn);
  eq(prSrc.active.length, 1, 'purchase return has 1 active entry');
  const prEntry = prSrc.active[0];
  assertBalanced(prEntry, 'purchase return entry');
  eq(prEntry?.entryDate, bizDate, 'purchase return entry date bizDate');
  eq(prEntry?.sourceType, 'purchase_return', 'purchase return entry sourceType purchase_return');
  eq(prEntry?.sourceRef, pr.returnNo, 'purchase return entry sourceRef returnNo');
  eq(prEntry?.description, `مرتجع مشتريات ${pr.returnNo}`, 'purchase return entry description');
  expectLines(prEntry, { ap: [1000, 0], inventory: [0, 1000] }, 'purchase return');
  const prApLine = prEntry?.lines?.find((l) => l.accountId === S.acc.ap);
  eq(prApLine?.partyType, 'supplier', 'purchase return AP line partyType supplier');
  eq(prApLine?.partyId, S.supplier1, 'purchase return AP line partyId supplier');
  eq(prApLine?.partyName, 'V4 Supplier One', 'purchase return AP line partyName');
  expectDelta(beforeRet, afterRet, { ap: 1000, inventory: -1000 }, 'purchase return balance deltas');

  const beforeSp = await getAccountBalanceMap();
  const spRes = await api('POST', '/api/supplier-payments', {
    clientRequestId: 'v4-sp-1',
    purchaseId: S.purchase2,
    amountUsdCents: 2000,
    method: 'cash',
    note: 'v4 supplier payment',
  });
  eq(spRes.status, 201, 'supplier payment 2000 cash → 201', spRes.data);
  const sp = spRes.data ?? {};
  S.supplierPayment = sp.id;
  const afterSp = await getAccountBalanceMap();
  const spSrc = await sourceEntries('supplier_payment', S.supplierPayment);
  eq(spSrc.active.length, 1, 'supplier payment has 1 active entry');
  const spEntry = spSrc.active[0];
  assertBalanced(spEntry, 'supplier payment entry');
  check(
    typeof spEntry?.entryDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(spEntry.entryDate) && spEntry.entryDate <= bizDate,
    'supplier payment entry date is valid and not after bizDate',
    spEntry?.entryDate,
  );
  eq(spEntry?.sourceRef, String(S.supplierPayment), 'supplier payment sourceRef id when no reference');
  eq(spEntry?.description, `سند دفع مورد ${S.supplierPayment} — V4 Supplier One`, 'supplier payment description');
  expectLines(spEntry, { ap: [2000, 0], cash: [0, 2000] }, 'supplier payment');
  const spApLine = spEntry?.lines?.find((l) => l.accountId === S.acc.ap);
  eq(spApLine?.partyType, 'supplier', 'supplier payment AP line partyType supplier');
  eq(spApLine?.partyId, S.supplier1, 'supplier payment AP line partyId supplier');
  eq(spApLine?.partyName, 'V4 Supplier One', 'supplier payment AP line partyName');
  expectDelta(beforeSp, afterSp, { ap: 2000, cash: -2000 }, 'supplier payment balance deltas');

  const delSpRes = await api('DELETE', `/api/supplier-payments/${S.supplierPayment}`);
  eq(delSpRes.status, 200, 'DELETE supplier payment (void) → 200');
  eq(delSpRes.data?.voided, true, 'supplier payment delete voided true');
  const afterSpVoid = await getAccountBalanceMap();
  const spVoidSrc = await sourceEntries('supplier_payment', S.supplierPayment);
  eq(spVoidSrc.entries.length, 1, 'supplier payment has 1 voided source entry after void');
  eq(spVoidSrc.active.length, 0, 'supplier payment has no active entry after void');
  eq(spVoidSrc.entries[0]?.voided, true, 'supplier payment original entry voided true');
  const spReversal = spVoidSrc.entries[0] ? await findReversalFor(spVoidSrc.entries[0].id) : null;
  check(Boolean(spReversal), 'supplier payment void reversal entry exists');
  eq(spVoidSrc.entries[0]?.voidedByEntryId, spReversal?.id ?? null, 'supplier payment voidedByEntryId reversal id');
  expectLines(spReversal, { ap: [0, 2000], cash: [2000, 0] }, 'supplier payment void reversal');
  expectDelta(beforeSp, afterSpVoid, {}, 'supplier payment void nets account deltas to zero');

  /* ================================================================== */
  section('Auto-posting — expense (cash USD) + void reversal');
  /* ================================================================== */
  const beforeExp = await getAccountBalanceMap();
  const expRes = await api('POST', '/api/expenses', {
    clientRequestId: 'v4-exp-1',
    category: 'rent',
    amountMinor: 1500,
    currency: 'USD',
    paymentMethod: 'cash',
    note: 'v4 rent',
  });
  eq(expRes.status, 201, 'create expense rent 1500 cash USD → 201', expRes.data);
  const exp = expRes.data ?? {};
  S.expense = exp.id;
  eq(exp.category, 'rent', 'expense category rent');
  eq(exp.amountUsdCents, 1500, 'expense amountUsdCents 1500');
  eq(exp.paymentMethod, 'cash', 'expense paymentMethod cash');
  const afterExp = await getAccountBalanceMap();
  const expSrc = await sourceEntries('expense', S.expense);
  eq(expSrc.active.length, 1, 'expense has 1 active entry');
  const expEntry = expSrc.active[0];
  assertBalanced(expEntry, 'expense entry');
  eq(expEntry?.entryDate, bizDate, 'expense entry date bizDate');
  eq(expEntry?.sourceType, 'expense', 'expense entry sourceType expense');
  eq(expEntry?.description, 'مصروف rent', 'expense entry description');
  eq(expEntry?.sourceRef, String(S.expense), 'expense entry sourceRef id');
  expectLines(expEntry, { exp_rent: [1500, 0], cash: [0, 1500] }, 'expense');
  expectDelta(beforeExp, afterExp, { exp_rent: 1500, cash: -1500 }, 'expense balance deltas');

  const voidExpRes = await api('DELETE', `/api/expenses/${S.expense}`, {
    clientRequestId: 'v4-exp-void-1',
    reason: 'mistake',
  });
  eq(voidExpRes.status, 200, 'DELETE expense (void) → 200', voidExpRes.data);
  check(Boolean(voidExpRes.data?.voidedAt), 'expense voidedAt set');
  const afterExpVoid = await getAccountBalanceMap();
  const expVoidSrc = await sourceEntries('expense', S.expense);
  eq(expVoidSrc.entries.length, 1, 'expense has 1 voided source entry after void');
  eq(expVoidSrc.active.length, 0, 'expense has no active entry after void');
  eq(expVoidSrc.entries[0]?.voided, true, 'expense original entry voided true');
  const expReversal = expVoidSrc.entries[0] ? await findReversalFor(expVoidSrc.entries[0].id) : null;
  check(Boolean(expReversal), 'expense void reversal entry exists');
  eq(expVoidSrc.entries[0]?.voidedByEntryId, expReversal?.id ?? null, 'expense voidedByEntryId reversal id');
  assertBalanced(expReversal, 'expense void reversal');
  expectLines(expReversal, { exp_rent: [0, 1500], cash: [1500, 0] }, 'expense void reversal');
  expectDelta(beforeExp, afterExpVoid, {}, 'expense void nets account deltas to zero');

  /* ================================================================== */
  section('Auto-posting — cash movements (pay_in/pay_out/drop/no_sale, multi-currency SYP)');
  /* ================================================================== */
  const beforeCmIn = await getAccountBalanceMap();
  const cmInRes = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v4-cm-in',
    kind: 'pay_in',
    currency: 'USD',
    amountMinor: 2000,
    reason: 'owner deposit',
  });
  eq(cmInRes.status, 201, 'cash movement pay_in USD 2000 → 201', cmInRes.data);
  S.cmIn = cmInRes.data?.id;
  const afterCmIn = await getAccountBalanceMap();
  const cmInSrc = await sourceEntries('cash_movement', S.cmIn);
  eq(cmInSrc.active.length, 1, 'pay_in has 1 active entry');
  const cmInEntry = cmInSrc.active[0];
  assertBalanced(cmInEntry, 'pay_in entry');
  eq(cmInEntry?.entryDate, bizDate, 'pay_in entry date bizDate');
  eq(cmInEntry?.sourceType, 'cash_movement', 'pay_in entry sourceType cash_movement');
  eq(cmInEntry?.sourceRef, 'owner deposit', 'pay_in entry sourceRef reason');
  eq(cmInEntry?.description, 'حركة نقدية — pay_in (owner deposit)', 'pay_in entry description');
  expectLines(cmInEntry, { cash: [2000, 0], owner_current: [0, 2000] }, 'pay_in');
  expectDelta(beforeCmIn, afterCmIn, { cash: 2000, owner_current: -2000 }, 'pay_in balance deltas');

  const beforeCmOut = await getAccountBalanceMap();
  const cmOutRes = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v4-cm-out',
    kind: 'pay_out',
    currency: 'USD',
    amountMinor: 500,
    reason: 'small buy',
  });
  eq(cmOutRes.status, 201, 'cash movement pay_out USD 500 → 201', cmOutRes.data);
  S.cmOut = cmOutRes.data?.id;
  const afterCmOut = await getAccountBalanceMap();
  const cmOutEntry = (await sourceEntries('cash_movement', S.cmOut)).active[0];
  assertBalanced(cmOutEntry, 'pay_out entry');
  eq(cmOutEntry?.description, 'حركة نقدية — pay_out (small buy)', 'pay_out entry description');
  expectLines(cmOutEntry, { owner_current: [500, 0], cash: [0, 500] }, 'pay_out');
  expectDelta(beforeCmOut, afterCmOut, { owner_current: 500, cash: -500 }, 'pay_out balance deltas');

  const beforeCmDrop = await getAccountBalanceMap();
  const cmDropRes = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v4-cm-drop',
    kind: 'drop',
    currency: 'USD',
    amountMinor: 700,
    reason: 'safe drop',
  });
  eq(cmDropRes.status, 201, 'cash movement drop USD 700 → 201', cmDropRes.data);
  S.cmDrop = cmDropRes.data?.id;
  const afterCmDrop = await getAccountBalanceMap();
  const cmDropEntry = (await sourceEntries('cash_movement', S.cmDrop)).active[0];
  assertBalanced(cmDropEntry, 'drop entry');
  eq(cmDropEntry?.description, 'حركة نقدية — drop (safe drop)', 'drop entry description');
  expectLines(cmDropEntry, { safe: [700, 0], cash: [0, 700] }, 'drop');
  expectDelta(beforeCmDrop, afterCmDrop, { safe: 700, cash: -700 }, 'drop balance deltas');

  const beforeCmNoSale = await getAccountBalanceMap();
  const cmNoSaleRes = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v4-cm-nosale',
    kind: 'no_sale',
    currency: 'USD',
    amountMinor: 0,
    reason: 'drawer open no sale',
  });
  eq(cmNoSaleRes.status, 201, 'cash movement no_sale → 201', cmNoSaleRes.data);
  const noSaleId = cmNoSaleRes.data?.id;
  const afterCmNoSale = await getAccountBalanceMap();
  eq((await sourceEntries('cash_movement', noSaleId)).entries.length, 0, 'no_sale creates no journal entry');
  expectDelta(beforeCmNoSale, afterCmNoSale, {}, 'no_sale leaves balances unchanged');

  // Multi-currency cash movement: 145000 SYP at 14500 SYP/USD = $10 = 1000
  // USD cents (SYP minor units are whole pounds). The USD effect is identical
  // to the old TL float, so every downstream USD balance stays comparable.
  const beforeCmSyp = await getAccountBalanceMap();
  const cmSypRes = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v4-cm-syp-in',
    kind: 'pay_in',
    currency: 'SYP',
    amountMinor: 145000,
    reason: 'SYP float',
  });
  eq(cmSypRes.status, 201, 'cash movement pay_in SYP 145000 minor → 201', cmSypRes.data);
  eq(cmSypRes.data?.currency, 'SYP', 'pay_in SYP movement currency SYP');
  eq(cmSypRes.data?.amountMinor, 145000, 'pay_in SYP movement amountMinor 145000');
  const cmSypId = cmSypRes.data?.id;
  const afterCmSyp = await getAccountBalanceMap();
  const cmSypSrc = await sourceEntries('cash_movement', cmSypId);
  eq(cmSypSrc.active.length, 1, 'pay_in SYP has 1 active entry');
  const cmSypEntry = cmSypSrc.active[0];
  assertBalanced(cmSypEntry, 'pay_in SYP entry');
  eq(cmSypEntry?.entryDate, bizDate, 'pay_in SYP entry date bizDate');
  eq(cmSypEntry?.description, 'حركة نقدية — pay_in (SYP float)', 'pay_in SYP entry description');
  expectLines(cmSypEntry, { cash: [1000, 0], owner_current: [0, 1000] }, 'pay_in SYP');
  check(
    (cmSypEntry?.lines ?? []).every(
      (l) => l.currency === 'SYP' && l.amountMinor === 145000 && l.memo === 'SYP float',
    ),
    'pay_in SYP lines carry currency SYP / amountMinor 145000 / memo',
    cmSypEntry?.lines,
  );
  expectDelta(beforeCmSyp, afterCmSyp, { cash: 1000, owner_current: -1000 }, 'pay_in SYP balance deltas');

  // Retired TL: a cash movement in TL is a validation error and must not
  // create a movement row, journal entry or balance change.
  const cmListBefore = await api('GET', `/api/cash-movements?shiftId=${S.shiftId}&limit=1000`);
  eq(cmListBefore.status, 200, 'GET cash-movements for shift → 200');
  const cmListBeforeIds = (cmListBefore.data ?? []).map((m) => m.id);
  const journalBeforeCmTl = (await api('GET', '/api/accounting/journal?limit=1')).data?.total;
  const beforeCmTl = await getAccountBalanceMap();
  const cmTlReject = await api('POST', '/api/cash-movements', {
    clientRequestId: 'v4-cm-tl-in',
    kind: 'pay_in',
    currency: 'TL',
    amountMinor: 38500,
    reason: 'TL float',
  });
  eq(cmTlReject.status, 400, 'retired TL cash movement pay_in → 400');
  eq(errCode(cmTlReject), 'VALIDATION_ERROR', 'retired TL cash movement code VALIDATION_ERROR');
  const cmTlIssue = (cmTlReject.data?.error?.details ?? []).find((d) => (d.path ?? []).join('.') === 'currency');
  check(Boolean(cmTlIssue), 'TL cash movement error points at currency', cmTlReject.data?.error?.details);
  eq(cmTlIssue?.received, 'TL', 'TL cash movement error echoes received TL');
  deepEq(cmTlIssue?.options, ['USD', 'SYP'], 'TL cash movement error options are the active USD/SYP currencies');
  const cmListAfter = await api('GET', `/api/cash-movements?shiftId=${S.shiftId}&limit=1000`);
  deepEq(
    (cmListAfter.data ?? []).map((m) => m.id),
    cmListBeforeIds,
    'rejected TL cash movement adds no movement row',
  );
  eq(
    (await api('GET', '/api/accounting/journal?limit=1')).data?.total,
    journalBeforeCmTl,
    'rejected TL cash movement posts no journal entry',
  );
  expectDelta(beforeCmTl, await getAccountBalanceMap(), {}, 'rejected TL cash movement leaves balances unchanged');

  /* ================================================================== */
  section('Manual journal — validation, parties, detail, reversals');
  /* ================================================================== */
  const e1 = await mkAcc(
    { code: 'V4-ENTRY', nameAr: 'حساب قيود', nameEn: 'V4 Entry Account', type: 'expense', note: 'entry guard account' },
    'create V4-ENTRY account for entry guards',
  );
  S.e1Id = e1.id;
  accountIdToKey.set(e1.id, `id:${e1.id}`);
  const e1Key = `id:${e1.id}`;

  const inactiveAcc = await mkAcc(
    { code: 'V4-INACTIVE', nameAr: 'حساب معطل', nameEn: 'V4 Inactive Account', type: 'expense' },
    'create V4-INACTIVE test account',
  );
  const deactInactive = await api('PATCH', `/api/accounting/accounts/${inactiveAcc.id}`, { active: false });
  eq(deactInactive.status, 200, 'PATCH V4-INACTIVE active false → 200');
  eq(deactInactive.data?.active, false, 'V4-INACTIVE active false');

  // Manual entry M1 with AR customer + AP supplier party lines.
  const beforeM1 = await getAccountBalanceMap();
  const m1Res = await api('POST', '/api/accounting/journal', {
    entryDate: bizDate,
    description: 'V4 manual accrual',
    note: 'manual note v4',
    lines: [
      { accountId: S.acc.ar, debitUsdCents: 2500, memo: 'customer invoice', partyType: 'customer', partyName: 'V4 Walk-in Customer' },
      { accountId: S.acc.ap, debitUsdCents: 1000, memo: 'supplier prepay', partyType: 'supplier', partyName: 'V4 Supplier One' },
      { accountId: S.acc.sales_revenue, creditUsdCents: 3000, memo: 'revenue part' },
      { accountId: S.e1Id, creditUsdCents: 500, memo: 'other part' },
    ],
  });
  eq(m1Res.status, 201, 'manual balanced journal entry M1 → 201', m1Res.data);
  const m1 = m1Res.data ?? {};
  S.m1 = m1.id;
  check(/^JE-\d{8}-\d{6}$/.test(m1.entryNo ?? ''), 'manual entryNo format JE-YYYYMMDD-######', m1.entryNo);
  eq(m1.entryNo, `JE-${bizDate.replace(/-/g, '')}-${String(m1.id).padStart(6, '0')}`, 'manual entryNo derived from date + id');
  eq(m1.entryDate, bizDate, 'manual entryDate bizDate');
  eq(m1.description, 'V4 manual accrual', 'manual description');
  eq(m1.note, 'manual note v4', 'manual note');
  eq(m1.sourceType, null, 'manual sourceType null');
  eq(m1.sourceId, null, 'manual sourceId null');
  eq(m1.sourceRef, null, 'manual sourceRef null');
  eq(m1.reversesEntryId, null, 'manual reversesEntryId null');
  eq(m1.voidedByEntryId, null, 'manual voidedByEntryId null');
  eq(m1.voided, false, 'manual voided false');
  eq(m1.isReversal, false, 'manual isReversal false');
  eq(m1.createdBy, OWNER_USER, 'manual createdBy owner username');
  eq(m1.totalDebitUsdCents, 3500, 'manual totalDebitUsdCents 3500');
  eq(m1.totalCreditUsdCents, 3500, 'manual totalCreditUsdCents 3500');
  eq(m1.lines?.length, 4, 'manual lines length 4');
  assertBalanced(m1, 'manual M1');
  const m1Ar = m1.lines?.find((l) => l.accountId === S.acc.ar);
  eq(m1Ar?.partyType, 'customer', 'M1 AR line partyType customer');
  eq(m1Ar?.partyName, 'V4 Walk-in Customer', 'M1 AR line partyName');
  eq(m1Ar?.memo, 'customer invoice', 'M1 AR line memo');
  eq(m1Ar?.debitUsdCents, 2500, 'M1 AR line debit 2500');
  eq(m1Ar?.creditUsdCents, 0, 'M1 AR line credit 0');
  eq(m1Ar?.accountCode, '1100', 'M1 AR line accountCode 1100');
  eq(m1Ar?.accountNameEn, 'Accounts receivable', 'M1 AR line accountNameEn');
  eq(m1Ar?.accountType, 'asset', 'M1 AR line accountType asset');
  eq(m1Ar?.currency, null, 'M1 AR line currency null');
  eq(m1Ar?.amountMinor, null, 'M1 AR line amountMinor null');
  eq(m1Ar?.partyId, null, 'M1 AR line partyId null');
  const m1Ap = m1.lines?.find((l) => l.accountId === S.acc.ap);
  eq(m1Ap?.partyType, 'supplier', 'M1 AP line partyType supplier');
  eq(m1Ap?.partyName, 'V4 Supplier One', 'M1 AP line partyName');
  const m1RevLine = m1.lines?.find((l) => l.accountId === S.acc.sales_revenue);
  eq(m1RevLine?.creditUsdCents, 3000, 'M1 revenue line credit 3000');
  eq(m1RevLine?.memo, 'revenue part', 'M1 revenue line memo');
  eq(m1RevLine?.debitUsdCents, 0, 'M1 revenue line debit 0');
  const afterM1 = await getAccountBalanceMap();
  expectLines(m1, { ar: [2500, 0], ap: [1000, 0], sales_revenue: [0, 3000], [e1Key]: [0, 500] }, 'manual M1');
  expectDelta(beforeM1, afterM1, { ar: 2500, ap: 1000, sales_revenue: -3000, [e1Key]: -500 }, 'manual M1 balance deltas');

  const m1Detail = await api('GET', `/api/accounting/journal/${S.m1}`);
  eq(m1Detail.status, 200, 'GET manual entry detail → 200');
  deepEq(m1Detail.data, m1, 'GET manual entry detail matches create response');

  // Account entry guards (E1 now has journal lines).
  const patchE1Code = await api('PATCH', `/api/accounting/accounts/${S.e1Id}`, { code: 'V4-ENTRY-X' });
  eq(patchE1Code.status, 422, 'PATCH code on account with entries → 422');
  eq(errCode(patchE1Code), 'ACCOUNT_HAS_ENTRIES', 'PATCH code with entries code ACCOUNT_HAS_ENTRIES');
  const patchE1Type = await api('PATCH', `/api/accounting/accounts/${S.e1Id}`, { type: 'liability' });
  eq(patchE1Type.status, 422, 'PATCH type on account with entries → 422');
  eq(errCode(patchE1Type), 'ACCOUNT_HAS_ENTRIES', 'PATCH type with entries code ACCOUNT_HAS_ENTRIES');
  const delE1 = await api('DELETE', `/api/accounting/accounts/${S.e1Id}`);
  eq(delE1.status, 409, 'DELETE account with entries → 409');
  eq(errCode(delE1), 'ACCOUNT_HAS_ENTRIES', 'DELETE account with entries code ACCOUNT_HAS_ENTRIES');
  const patchE1Name = await api('PATCH', `/api/accounting/accounts/${S.e1Id}`, { nameEn: 'V4 Entry Renamed', note: 'entries guard' });
  eq(patchE1Name.status, 200, 'PATCH name/note allowed on non-system account with entries → 200');
  eq(patchE1Name.data?.nameEn, 'V4 Entry Renamed', 'PATCH nameEn applied with entries');
  eq(patchE1Name.data?.code, 'V4-ENTRY', 'PATCH nameEn left code unchanged');
  eq(patchE1Name.data?.note, 'entries guard', 'PATCH note applied with entries');

  // Validation errors.
  const manualBase = (over = {}) => ({
    entryDate: bizDate,
    description: 'V4 invalid manual',
    lines: [
      { accountId: S.acc.cash, debitUsdCents: 1000 },
      { accountId: S.acc.capital, creditUsdCents: 1000 },
    ],
    ...over,
  });
  const badManual = async (over, label, expectedStatus = 422, expectedCode = 'VALIDATION_ERROR') => {
    const r = await api('POST', '/api/accounting/journal', manualBase(over));
    eq(r.status, expectedStatus, `${label} → ${expectedStatus}`);
    eq(errCode(r), expectedCode, `${label} code ${expectedCode}`);
    return r;
  };
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 1000 }, { accountId: S.acc.capital, creditUsdCents: 900 }] }, 'manual unbalanced lines');
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 1000, creditUsdCents: 1000 }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual line with both debit and credit');
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 0, creditUsdCents: 0 }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual zero line');
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 1000 }] }, 'manual fewer than 2 lines');
  await badManual({ lines: [] }, 'manual empty lines array');
  await badManual({ lines: 'not-an-array' }, 'manual lines not array');
  await badManual({ description: '   ' }, 'manual blank description');
  await badManual({ description: 'd'.repeat(301) }, 'manual description too long');
  await badManual({ entryDate: '2999-01-01' }, 'manual future entryDate', 422, 'INVALID_DATE');
  await badManual({ entryDate: '2026-02-30' }, 'manual invalid calendar entryDate', 422, 'INVALID_DATE');
  await badManual({ entryDate: '2026-2-3' }, 'manual malformed entryDate', 422, 'INVALID_DATE');
  await badManual({ entryDate: undefined, description: 'no date' }, 'manual missing entryDate', 422, 'INVALID_DATE');
  await badManual({ lines: [{ accountId: 999999, debitUsdCents: 1000 }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual missing account id', 422, 'ACCOUNT_NOT_FOUND');
  await badManual({ lines: [{ accountId: inactiveAcc.id, debitUsdCents: 1000 }, { accountId: S.acc.cash, creditUsdCents: 1000 }] }, 'manual inactive account', 422, 'ACCOUNT_INACTIVE');
  // 5.1 group headers are read-only roll-ups: they cannot receive postings.
  const groupHeader = accList0.find((a) => a.isGroup === true && a.code === '11');
  const journalBeforeGroup = (await api('GET', '/api/accounting/journal?limit=1')).data?.total;
  const groupPost = await api(
    'POST',
    '/api/accounting/journal',
    manualBase({
      lines: [
        { accountId: groupHeader.id, debitUsdCents: 1000 },
        { accountId: S.acc.capital, creditUsdCents: 1000 },
      ],
    }),
  );
  eq(groupPost.status, 422, 'manual posting to group header → 422');
  eq(errCode(groupPost), 'ACCOUNT_IS_GROUP', 'manual group header posting code ACCOUNT_IS_GROUP');
  eq(
    (await api('GET', '/api/accounting/journal?limit=1')).data?.total,
    journalBeforeGroup,
    'rejected group-header posting creates no journal entry',
  );
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 1000, partyType: 'customer' }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual partyType without partyName');
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 1000, currency: 'USD' }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual currency without amountMinor');
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 1000, amountMinor: 1000 }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual amountMinor without currency');
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: -5 }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual negative debit');
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 10.5 }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual fractional debit');
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 1000, memo: 'm'.repeat(201) }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual line memo too long');
  await badManual({ lines: [{ accountId: S.acc.cash, debitUsdCents: 1000, partyType: 'boss', partyName: 'X' }, { accountId: S.acc.capital, creditUsdCents: 1000 }] }, 'manual invalid partyType');

  // Clean up inactive test account.
  const reactInactive = await api('PATCH', `/api/accounting/accounts/${S.inactiveAccId ?? inactiveAcc.id}`, { active: true });
  eq(reactInactive.status, 200, 'reactivate V4-INACTIVE → 200');
  const delInactive = await api('DELETE', `/api/accounting/accounts/${inactiveAcc.id}`);
  eq(delInactive.status, 200, 'DELETE unused V4-INACTIVE → 200');
  deepEq(delInactive.data, { deleted: inactiveAcc.id }, 'DELETE V4-INACTIVE returns {deleted:id}');

  // Reverse M1 (manual) and verify reports/journal behavior.
  const beforeM1Rev = await getAccountBalanceMap();
  const revRes = await api('POST', `/api/accounting/journal/${S.m1}/reverse`, { entryDate: bizDate, reason: 'duplicate entry' });
  eq(revRes.status, 201, 'reverse manual entry M1 → 201', revRes.data);
  const rev = revRes.data ?? {};
  S.m1Reversal = rev.id;
  check(rev.id !== m1.id, 'reversal id differs from original id');
  check(/^JE-\d{8}-\d{6}$/.test(rev.entryNo ?? ''), 'reversal entryNo format');
  eq(rev.entryDate, bizDate, 'reversal entryDate bizDate');
  eq(rev.description, `عكس القيد ${m1.entryNo} — duplicate entry`, 'reversal description includes original entryNo + reason');
  eq(rev.note, 'duplicate entry', 'reversal note holds reason');
  eq(rev.sourceType, 'reversal', 'reversal sourceType reversal');
  eq(rev.sourceId, m1.id, 'reversal sourceId original id');
  eq(rev.sourceRef, m1.entryNo, 'reversal sourceRef original entryNo');
  eq(rev.reversesEntryId, m1.id, 'reversal reversesEntryId original id');
  eq(rev.voidedByEntryId, null, 'reversal voidedByEntryId null');
  eq(rev.voided, false, 'reversal voided false');
  eq(rev.isReversal, true, 'reversal isReversal true');
  eq(rev.createdBy, OWNER_USER, 'reversal createdBy owner');
  eq(rev.totalDebitUsdCents, 3500, 'reversal totalDebit 3500');
  eq(rev.totalCreditUsdCents, 3500, 'reversal totalCredit 3500');
  assertBalanced(rev, 'manual M1 reversal');
  expectLines(rev, { ar: [0, 2500], ap: [0, 1000], sales_revenue: [3000, 0], [e1Key]: [500, 0] }, 'manual M1 reversal');
  const revAr = rev.lines?.find((l) => l.accountId === S.acc.ar);
  eq(revAr?.partyType, 'customer', 'reversal AR line preserves partyType customer');
  eq(revAr?.partyName, 'V4 Walk-in Customer', 'reversal AR line preserves partyName');
  eq(revAr?.creditUsdCents, 2500, 'reversal AR line credit 2500');
  const m1AfterRev = await api('GET', `/api/accounting/journal/${S.m1}`);
  eq(m1AfterRev.status, 200, 'GET original entry M1 after reversal → 200');
  eq(m1AfterRev.data?.voided, true, 'original M1 voided true after reverse');
  eq(m1AfterRev.data?.voidedByEntryId, rev.id, 'original M1 voidedByEntryId reversal id');
  eq(m1AfterRev.data?.totalDebitUsdCents, 3500, 'original M1 totals preserved');
  const revDetail = await api('GET', `/api/accounting/journal/${rev.id}`);
  eq(revDetail.status, 200, 'GET reversal entry detail → 200');
  eq(revDetail.data?.isReversal, true, 'reversal detail isReversal true');
  eq(revDetail.data?.reversesEntryId, m1.id, 'reversal detail reversesEntryId original');
  deepEq(revDetail.data, rev, 'reversal detail matches create response');
  const afterM1Rev = await getAccountBalanceMap();
  expectDelta(beforeM1Rev, afterM1Rev, { ar: -2500, ap: -1000, sales_revenue: 3000, [e1Key]: 500 }, 'manual M1 + reversal net account deltas');
  expectDelta(beforeM1, afterM1Rev, {}, 'manual M1 + reversal balances equal pre-M1 balances');

  const partiesAfterRev = await api('GET', '/api/accounting/reports/parties');
  eq(partiesAfterRev.status, 200, 'GET parties after reversal → 200');
  check(
    !(partiesAfterRev.data?.customers ?? []).some((c) => c.partyName === 'V4 Walk-in Customer'),
    'parties customers exclude party only present on reversed manual entry',
  );
  eq(partiesAfterRev.data?.totalReceivableUsdCents, 0, 'parties totalReceivable 0 after reversal (before M3)');
  const summaryAfterRev = await api('GET', '/api/accounting/summary');
  eq(summaryAfterRev.status, 200, 'GET summary after M1 reversal → 200');
  eq(summaryAfterRev.data?.balanceCheckUsdCents, 0, 'summary balance check 0 after manual reversal');
  eq(summaryAfterRev.data?.trialBalance?.balanced, true, 'summary trial balance balanced after manual reversal');

  // Reverse error matrix.
  const revAgain = await api('POST', `/api/accounting/journal/${S.m1}/reverse`, {});
  eq(revAgain.status, 422, 'reverse already-reversed M1 → 422');
  eq(errCode(revAgain), 'ENTRY_NOT_REVERSIBLE', 'reverse already reversed code ENTRY_NOT_REVERSIBLE');
  const revRev = await api('POST', `/api/accounting/journal/${S.m1Reversal}/reverse`, {});
  eq(revRev.status, 422, 'reverse a reversal entry → 422');
  eq(errCode(revRev), 'ENTRY_NOT_REVERSIBLE', 'reverse reversal code ENTRY_NOT_REVERSIBLE');
  const revSale = await api('POST', `/api/accounting/journal/${sale1Entry.id}/reverse`, {});
  eq(revSale.status, 422, 'reverse auto sale entry → 422');
  eq(errCode(revSale), 'ENTRY_NOT_REVERSIBLE', 'reverse auto sale entry code ENTRY_NOT_REVERSIBLE');
  eq(revSale.data?.error?.details?.sourceType, 'sale', 'reverse auto entry details.sourceType sale');
  const revMissing = await api('POST', '/api/accounting/journal/999999/reverse', {});
  eq(revMissing.status, 404, 'reverse missing entry → 404');
  eq(errCode(revMissing), 'ENTRY_NOT_FOUND', 'reverse missing entry code ENTRY_NOT_FOUND');

  // M3: active manual AR customer seed kept for parties/ledger reports.
  const beforeM3 = await getAccountBalanceMap();
  const m3Res = await api('POST', '/api/accounting/journal', {
    entryDate: bizDate,
    description: 'V4 opening receivable',
    lines: [
      { accountId: S.acc.ar, debitUsdCents: 2500, memo: 'receivable seed', partyType: 'customer', partyName: 'V4 Customer Alpha' },
      { accountId: S.acc.capital, creditUsdCents: 2500, memo: 'contra' },
    ],
  });
  eq(m3Res.status, 201, 'manual M3 AR customer entry → 201', m3Res.data);
  const m3 = m3Res.data ?? {};
  S.m3 = m3.id;
  eq(m3.sourceType, null, 'M3 sourceType null');
  eq(m3.totalDebitUsdCents, 2500, 'M3 totalDebit 2500');
  eq(m3.totalCreditUsdCents, 2500, 'M3 totalCredit 2500');
  eq(m3.lines?.[0]?.partyType, 'customer', 'M3 AR line partyType customer');
  eq(m3.lines?.[0]?.partyName, 'V4 Customer Alpha', 'M3 AR line partyName V4 Customer Alpha');
  eq(m3.lines?.[1]?.memo, 'contra', 'M3 capital line memo contra');
  assertBalanced(m3, 'manual M3');
  const afterM3 = await getAccountBalanceMap();
  expectLines(m3, { ar: [2500, 0], capital: [0, 2500] }, 'manual M3');
  expectDelta(beforeM3, afterM3, { ar: 2500, capital: -2500 }, 'manual M3 balance deltas');
  const revM3Future = await api('POST', `/api/accounting/journal/${S.m3}/reverse`, { entryDate: '2999-01-01' });
  eq(revM3Future.status, 422, 'reverse with future date → 422');
  eq(errCode(revM3Future), 'INVALID_DATE', 'reverse future date code INVALID_DATE');
  const m3Still = await api('GET', `/api/accounting/journal/${S.m3}`);
  eq(m3Still.data?.voided, false, 'M3 still active after rejected future-date reverse');

  // M4: partyName-only defaults partyType 'other', currency/amountMinor memo pair.
  const beforeM4 = await getAccountBalanceMap();
  const m4Res = await api('POST', '/api/accounting/journal', {
    entryDate: bizDate,
    description: 'V4 manual other party',
    lines: [
      { accountId: S.acc.cash, debitUsdCents: 700, memo: 'other receipt', partyName: 'V4 Other Party', currency: 'USD', amountMinor: 700 },
      { accountId: S.acc.capital, creditUsdCents: 700 },
    ],
  });
  eq(m4Res.status, 201, 'manual M4 partyName-only entry → 201', m4Res.data);
  const m4 = m4Res.data ?? {};
  S.m4 = m4.id;
  eq(m4.lines?.[0]?.partyType, 'other', 'M4 partyName-only line defaults partyType other');
  eq(m4.lines?.[0]?.partyName, 'V4 Other Party', 'M4 partyName preserved');
  eq(m4.lines?.[0]?.currency, 'USD', 'M4 currency USD preserved');
  eq(m4.lines?.[0]?.amountMinor, 700, 'M4 amountMinor 700 preserved');
  eq(m4.lines?.[1]?.partyType, null, 'M4 line without party has partyType null');
  const afterM4 = await getAccountBalanceMap();
  expectDelta(beforeM4, afterM4, { cash: 700, capital: -700 }, 'manual M4 balance deltas');
  const m4RevRes = await api('POST', `/api/accounting/journal/${S.m4}/reverse`, { entryDate: bizDate });
  eq(m4RevRes.status, 201, 'reverse M4 → 201', m4RevRes.data);
  const m4RevLine = m4RevRes.data?.lines?.find((l) => l.accountId === S.acc.cash);
  eq(m4RevLine?.creditUsdCents, 700, 'M4 reversal cash line credit 700');
  eq(m4RevLine?.currency, 'USD', 'M4 reversal preserves currency USD');
  eq(m4RevLine?.amountMinor, 700, 'M4 reversal preserves amountMinor 700');
  eq(m4RevLine?.partyType, 'other', 'M4 reversal preserves partyType other');
  eq(m4RevLine?.partyName, 'V4 Other Party', 'M4 reversal preserves partyName');
  expectDelta(beforeM4, await getAccountBalanceMap(), {}, 'M4 + reversal nets account deltas to zero');

  // Journal list filters.
  const allRes = await api('GET', '/api/accounting/journal?limit=500');
  eq(allRes.status, 200, 'GET journal list limit=500 → 200');
  eq(allRes.data?.limit, 500, 'journal list echoes limit 500');
  eq(allRes.data?.offset, 0, 'journal list echoes offset 0');
  const allEntries = allRes.data?.entries ?? [];
  eq(allRes.data?.total, allEntries.length, 'journal list total equals returned entries when below limit');
  const totalBeforeFilters = allRes.data?.total ?? 0;
  check(totalBeforeFilters >= 20, 'journal has accumulated entries', totalBeforeFilters);
  check(
    allEntries.every(
      (e, i, arr) =>
        i === 0 ||
        arr[i - 1].entryDate > e.entryDate ||
        (arr[i - 1].entryDate === e.entryDate && arr[i - 1].id > e.id),
    ),
    'journal list ordered entry_date DESC, id DESC',
  );

  const page1 = await api('GET', '/api/accounting/journal?limit=2');
  eq(page1.status, 200, 'GET journal limit=2 → 200');
  eq(page1.data?.limit, 2, 'journal limit=2 echoed');
  eq(page1.data?.offset, 0, 'journal limit=2 offset 0');
  eq(page1.data?.total, totalBeforeFilters, 'journal limit=2 total unchanged');
  deepEq((page1.data?.entries ?? []).map((e) => e.id), allEntries.slice(0, 2).map((e) => e.id), 'journal limit=2 returns first page');
  const page2 = await api('GET', '/api/accounting/journal?limit=2&offset=2');
  eq(page2.status, 200, 'GET journal limit=2 offset=2 → 200');
  eq(page2.data?.offset, 2, 'journal offset=2 echoed');
  eq(page2.data?.limit, 2, 'journal offset page limit 2');
  eq(page2.data?.total, totalBeforeFilters, 'journal offset page total unchanged');
  deepEq((page2.data?.entries ?? []).map((e) => e.id), allEntries.slice(2, 4).map((e) => e.id), 'journal offset=2 returns second page');
  const pageFar = await api('GET', `/api/accounting/journal?limit=10&offset=${totalBeforeFilters + 50}`);
  eq(pageFar.status, 200, 'GET journal far offset → 200');
  eq(pageFar.data?.entries?.length, 0, 'journal far offset returns empty entries');
  eq(pageFar.data?.total, totalBeforeFilters, 'journal far offset total unchanged');
  const limitBig = await api('GET', '/api/accounting/journal?limit=9999');
  eq(limitBig.status, 200, 'GET journal limit=9999 → 200');
  eq(limitBig.data?.limit, 500, 'journal limit capped at 500');

  const allOfSource = (pred) => allEntries.filter(pred).map((e) => e.id);
  const manualList = await api('GET', '/api/accounting/journal?sourceType=manual&limit=500');
  eq(manualList.status, 200, 'GET journal sourceType=manual → 200');
  check((manualList.data?.entries ?? []).every((e) => e.sourceType === null), 'journal sourceType=manual rows have sourceType null');
  deepEq((manualList.data?.entries ?? []).map((e) => e.id), allOfSource((e) => e.sourceType === null), 'journal sourceType=manual matches all manual entries');
  deepEq((manualList.data?.entries ?? []).map((e) => e.id).sort((a, b) => a - b), [S.m1, S.m3, S.m4].sort((a, b) => a - b), 'journal sourceType=manual contains M1, M3, M4');
  const saleList = await api('GET', '/api/accounting/journal?sourceType=sale&limit=500');
  eq(saleList.status, 200, 'GET journal sourceType=sale → 200');
  check((saleList.data?.entries ?? []).every((e) => e.sourceType === 'sale'), 'journal sourceType=sale rows only sale entries');
  deepEq((saleList.data?.entries ?? []).map((e) => e.id), allOfSource((e) => e.sourceType === 'sale'), 'journal sourceType=sale matches sale entries');
  eq(saleList.data?.entries?.length, 3, 'journal sourceType=sale returns 3 sale entries');
  const purchaseList = await api('GET', '/api/accounting/journal?sourceType=purchase&limit=500');
  eq(purchaseList.status, 200, 'GET journal sourceType=purchase → 200');
  deepEq((purchaseList.data?.entries ?? []).map((e) => e.id), allOfSource((e) => e.sourceType === 'purchase'), 'journal sourceType=purchase matches purchase entries');
  eq(purchaseList.data?.entries?.length, 3, 'journal sourceType=purchase returns 3 entries (incl voided old purchase 1)');
  check((purchaseList.data?.entries ?? []).some((e) => e.voided === true), 'journal sourceType=purchase includes voided entry');
  const refundList = await api('GET', '/api/accounting/journal?sourceType=refund&limit=500');
  eq(refundList.data?.entries?.length, 2, 'journal sourceType=refund returns 2 entries');
  const reversalList = await api('GET', '/api/accounting/journal?sourceType=reversal&limit=500');
  eq(reversalList.status, 200, 'GET journal sourceType=reversal → 200');
  deepEq((reversalList.data?.entries ?? []).map((e) => e.id), allOfSource((e) => e.sourceType === 'reversal'), 'journal sourceType=reversal matches reversal entries');
  check((reversalList.data?.entries ?? []).every((e) => e.isReversal === true && typeof e.reversesEntryId === 'number'), 'journal sourceType=reversal rows are reversals');
  check((reversalList.data?.entries ?? []).some((e) => e.id === pur1Reversal?.id), 'journal sourceType=reversal includes purchase edit reversal');
  check((reversalList.data?.entries ?? []).length >= 4, 'journal has at least 4 reversal entries so far', reversalList.data?.entries?.length);
  const noneList = await api('GET', '/api/accounting/journal?sourceType=no_such_source');
  eq(noneList.status, 200, 'GET journal unknown sourceType → 200');
  eq(noneList.data?.total, 0, 'journal unknown sourceType total 0');
  deepEq(noneList.data?.entries, [], 'journal unknown sourceType entries []');

  const cashExpectedIds = allEntries.filter((e) => e.lines.some((l) => l.accountId === S.acc.cash)).map((e) => e.id);
  const cashJournal = await api('GET', `/api/accounting/journal?accountId=${S.acc.cash}&limit=500`);
  eq(cashJournal.status, 200, 'GET journal accountId=cash → 200');
  eq(cashJournal.data?.total, cashExpectedIds.length, 'journal accountId=cash total matches entries with cash lines');
  deepEq((cashJournal.data?.entries ?? []).map((e) => e.id), cashExpectedIds, 'journal accountId=cash returns entries with cash lines in order');
  check(
    (cashJournal.data?.entries ?? []).every((e) => e.lines.some((l) => l.accountId === S.acc.cash)),
    'journal accountId=cash entries each contain a cash line',
  );
  const badAccId = await api('GET', '/api/accounting/journal?accountId=abc');
  eq(badAccId.status, 422, 'journal accountId=abc → 422');
  eq(errCode(badAccId), 'VALIDATION_ERROR', 'journal accountId=abc code VALIDATION_ERROR');

  const q1 = await api('GET', '/api/accounting/journal?q=V4%20manual%20accrual&limit=500');
  eq(q1.status, 200, 'GET journal q=V4 manual accrual → 200');
  deepEq((q1.data?.entries ?? []).map((e) => e.id), [S.m1], 'journal q matches M1 by description');
  const q2 = await api('GET', `/api/accounting/journal?q=${encodeURIComponent(m3.entryNo)}&limit=500`);
  deepEq((q2.data?.entries ?? []).map((e) => e.id), [S.m3], 'journal q matches M3 by entryNo');
  const q3 = await api('GET', '/api/accounting/journal?q=V4%20Walk-in%20Customer&limit=500');
  deepEq(
    (q3.data?.entries ?? []).map((e) => e.id),
    [S.m1, S.m1Reversal].sort((a, b) => b - a),
    'journal q matches party_name on M1 + its reversal lines',
  );
  const q4 = await api('GET', '/api/accounting/journal?q=V4-INV-1&limit=500');
  deepEq((q4.data?.entries ?? []).map((e) => e.id).sort((a, b) => a - b), [pur1Old?.id, pur1New?.id].sort((a, b) => a - b), 'journal q matches purchase sourceRef (old + new)');
  const q5 = await api('GET', '/api/accounting/journal?q=zz-no-such-v4-xyz&limit=500');
  eq(q5.status, 200, 'GET journal q no match → 200');
  eq(q5.data?.total, 0, 'journal q no match total 0');
  deepEq(q5.data?.entries, [], 'journal q no match entries []');

  const rangeAll = await api('GET', '/api/accounting/journal?from=2000-01-01&to=2999-12-31&limit=500');
  eq(rangeAll.status, 200, 'GET journal wide date range → 200');
  eq(rangeAll.data?.total, totalBeforeFilters, 'journal wide date range total equals all entries');
  const sameDayExpectedIds = allEntries
    .filter((e) => e.entryDate >= bizDate && e.entryDate <= bizDate)
    .map((e) => e.id);
  const sameDayRes = await api('GET', `/api/accounting/journal?from=${bizDate}&to=${bizDate}&limit=500`);
  eq(sameDayRes.status, 200, 'GET journal from=bizDate&to=bizDate → 200');
  eq(sameDayRes.data?.total, sameDayExpectedIds.length, 'journal single-day total matches filter');
  deepEq((sameDayRes.data?.entries ?? []).map((e) => e.id), sameDayExpectedIds, 'journal single-day entries match filter');
  check((sameDayRes.data?.entries ?? []).every((e) => e.entryDate === bizDate), 'journal single-day entries all dated bizDate');
  const futureFrom = await api('GET', '/api/accounting/journal?from=2999-01-01');
  eq(futureFrom.status, 200, 'GET journal from=2999-01-01 → 200');
  eq(futureFrom.data?.total, 0, 'journal future from total 0');
  deepEq(futureFrom.data?.entries, [], 'journal future from entries []');
  for (const [qs, label] of [
    ['from=bad', 'from=bad'],
    ['to=2026-02-30', 'to=2026-02-30'],
    [`from=${bizDate}&to=2000-01-01`, 'from>to'],
    ['limit=abc', 'limit=abc'],
    ['limit=0', 'limit=0'],
    ['limit=-1', 'limit=-1'],
    ['offset=-1', 'offset=-1'],
    ['offset=abc', 'offset=abc'],
  ]) {
    const r = await api('GET', `/api/accounting/journal?${qs}`);
    eq(r.status, 422, `journal invalid query ${label} → 422`);
    eq(errCode(r), 'VALIDATION_ERROR', `journal invalid query ${label} code VALIDATION_ERROR`);
  }
  const journalMissingDetail = await api('GET', '/api/accounting/journal/999999');
  eq(journalMissingDetail.status, 404, 'GET journal/999999 → 404');
  eq(errCode(journalMissingDetail), 'ENTRY_NOT_FOUND', 'GET journal/999999 code ENTRY_NOT_FOUND');
  const journalBadDetail = await api('GET', '/api/accounting/journal/abc');
  eq(journalBadDetail.status, 404, 'GET journal/abc → 404');
  eq(errCode(journalBadDetail), 'ENTRY_NOT_FOUND', 'GET journal/abc code ENTRY_NOT_FOUND');

  /* ================================================================== */
  section('Cheques — validation, creation, filters, lifecycle + GL');
  /* ================================================================== */
  const overdueDate = addDays(bizDate, -1);
  const duePlus2 = addDays(bizDate, 2);
  const duePlus3 = addDays(bizDate, 3);
  const duePlus5 = addDays(bizDate, 5);
  const duePlus10 = addDays(bizDate, 10);

  const badCheque = async (body, label) => {
    const r = await api('POST', '/api/accounting/cheques', {
      chequeNo: 'V4-BAD-CHQ',
      direction: 'incoming',
      partyName: 'V4 Bad Party',
      currency: 'USD',
      amountMinor: 1000,
      amountUsdCents: 1000,
      dueDate: bizDate,
      ...body,
    });
    eq(r.status, 422, `${label} → 422`);
    eq(errCode(r), 'VALIDATION_ERROR', `${label} code VALIDATION_ERROR`);
  };
  await badCheque({ chequeNo: '   ' }, 'cheque blank chequeNo');
  await badCheque({ partyName: '' }, 'cheque missing partyName');
  await badCheque({ direction: 'sideways' }, 'cheque bad direction');
  await badCheque({ amountUsdCents: 900 }, 'cheque USD amountUsdCents != amountMinor');
  await badCheque({ amountMinor: 0, amountUsdCents: 0 }, 'cheque zero amountMinor');
  await badCheque({ amountMinor: 1000, amountUsdCents: 0 }, 'cheque zero amountUsdCents');
  await badCheque({ amountMinor: -5 }, 'cheque negative amount');
  await badCheque({ dueDate: '2026-02-30' }, 'cheque invalid dueDate');
  await badCheque({ issueDate: 'not-a-date' }, 'cheque invalid issueDate');
  await badCheque({ currency: 'EUR' }, 'cheque bad currency');
  await badCheque({ partyType: 'boss' }, 'cheque bad partyType');

  const beforeCheques = await getAccountBalanceMap();
  const c1Res = await api('POST', '/api/accounting/cheques', {
    chequeNo: 'V4-CHQ-IN-1',
    direction: 'incoming',
    partyType: 'customer',
    partyName: 'V4 Cheque Customer',
    bankName: 'Bank A',
    currency: 'USD',
    amountMinor: 5000,
    amountUsdCents: 5000,
    dueDate: bizDate,
    issueDate: bizDate,
    reference: 'REF-IN-1',
    notes: 'incoming cheque',
  });
  eq(c1Res.status, 201, 'create incoming cheque C1 → 201', c1Res.data);
  const c1 = c1Res.data ?? {};
  S.c1 = c1.id;
  eq(c1.chequeNo, 'V4-CHQ-IN-1', 'C1 chequeNo');
  eq(c1.direction, 'incoming', 'C1 direction incoming');
  eq(c1.partyType, 'customer', 'C1 partyType customer');
  eq(c1.partyName, 'V4 Cheque Customer', 'C1 partyName');
  eq(c1.bankName, 'Bank A', 'C1 bankName Bank A');
  eq(c1.currency, 'USD', 'C1 currency USD');
  eq(c1.amountMinor, 5000, 'C1 amountMinor 5000');
  eq(c1.amountUsdCents, 5000, 'C1 amountUsdCents 5000');
  eq(c1.dueDate, bizDate, 'C1 dueDate bizDate');
  eq(c1.issueDate, bizDate, 'C1 issueDate bizDate');
  eq(c1.status, 'pending', 'C1 status pending');
  eq(c1.clearedAt, null, 'C1 clearedAt null');
  eq(c1.reference, 'REF-IN-1', 'C1 reference');
  eq(c1.notes, 'incoming cheque', 'C1 notes');
  eq(c1.createdBy, OWNER_USER, 'C1 createdBy owner');
  eq(c1.isOverdue, false, 'C1 isOverdue false');
  check(typeof c1.createdAt === 'string' && typeof c1.updatedAt === 'string', 'C1 timestamps present');
  expectDelta(beforeCheques, await getAccountBalanceMap(), {}, 'pending cheque create posts no GL');
  eq((await sourceEntries('cheque_cleared', S.c1)).entries.length, 0, 'pending cheque C1 has no cheque_cleared entry');

  const c2Res = await api('POST', '/api/accounting/cheques', {
    chequeNo: 'V4-CHQ-IN-2',
    direction: 'incoming',
    partyName: 'V4 Overdue Customer',
    currency: 'USD',
    amountMinor: 1500,
    amountUsdCents: 1500,
    dueDate: overdueDate,
    issueDate: overdueDate,
  });
  eq(c2Res.status, 201, 'create overdue incoming cheque C2 → 201', c2Res.data);
  const c2 = c2Res.data ?? {};
  S.c2 = c2.id;
  eq(c2.isOverdue, true, 'C2 isOverdue true (due date before store today)');
  eq(c2.partyType, 'other', 'C2 omitted partyType defaults to other');
  eq(c2.issueDate, overdueDate, 'C2 issueDate');
  eq(c2.status, 'pending', 'C2 status pending');

  const c3Res = await api('POST', '/api/accounting/cheques', {
    chequeNo: 'V4-CHQ-OUT-1',
    direction: 'outgoing',
    partyType: 'supplier',
    partyName: 'V4 Supplier One',
    bankName: 'Bank C',
    currency: 'USD',
    amountMinor: 2500,
    amountUsdCents: 2500,
    dueDate: duePlus3,
    issueDate: bizDate,
    reference: 'REF-OUT-1',
  });
  eq(c3Res.status, 201, 'create outgoing cheque C3 → 201', c3Res.data);
  const c3 = c3Res.data ?? {};
  S.c3 = c3.id;
  eq(c3.direction, 'outgoing', 'C3 direction outgoing');
  eq(c3.partyType, 'supplier', 'C3 partyType supplier');
  eq(c3.status, 'pending', 'C3 status pending');
  eq(c3.isOverdue, false, 'C3 isOverdue false');

  const c4Res = await api('POST', '/api/accounting/cheques', {
    chequeNo: 'V4-CHQ-IN-4',
    direction: 'incoming',
    partyType: 'customer',
    partyName: 'V4 Due Customer',
    bankName: 'Bank D',
    currency: 'USD',
    amountMinor: 700,
    amountUsdCents: 700,
    dueDate: duePlus10,
    issueDate: bizDate,
    notes: 'due later',
  });
  eq(c4Res.status, 201, 'create pending cheque C4 → 201', c4Res.data);
  const c4 = c4Res.data ?? {};
  S.c4 = c4.id;
  eq(c4.isOverdue, false, 'C4 isOverdue false');

  // Foreign-currency cheques still work: 145000 SYP = $10 = 1000 USD cents.
  const cSypRes = await api('POST', '/api/accounting/cheques', {
    chequeNo: 'V4-CHQ-SYP-1',
    direction: 'incoming',
    partyType: 'customer',
    partyName: 'V4 SYP Customer',
    currency: 'SYP',
    amountMinor: 145000,
    amountUsdCents: 1000,
    dueDate: duePlus10,
  });
  eq(cSypRes.status, 201, 'create SYP cheque (foreign amounts allowed) → 201', cSypRes.data);
  eq(cSypRes.data?.currency, 'SYP', 'SYP cheque currency SYP');
  eq(cSypRes.data?.amountMinor, 145000, 'SYP cheque amountMinor 145000');
  eq(cSypRes.data?.amountUsdCents, 1000, 'SYP cheque amountUsdCents 1000');
  eq(cSypRes.data?.status, 'pending', 'SYP cheque starts pending');
  const cSypDel = await api('DELETE', `/api/accounting/cheques/${cSypRes.data?.id ?? -1}`);
  eq(cSypDel.status, 200, 'DELETE pending SYP cheque → 200');

  // Retired TL: creating a TL cheque is rejected explicitly (422) and stores
  // nothing; editing an existing USD cheque to TL is rejected the same way.
  const cTlRes = await api('POST', '/api/accounting/cheques', {
    chequeNo: 'V4-CHQ-TL-1',
    direction: 'incoming',
    partyType: 'customer',
    partyName: 'V4 TL Customer',
    currency: 'TL',
    amountMinor: 38500,
    amountUsdCents: 1000,
    dueDate: duePlus10,
  });
  eq(cTlRes.status, 422, 'retired TL cheque create → 422');
  eq(errCode(cTlRes), 'UNSUPPORTED_CURRENCY', 'retired TL cheque create code UNSUPPORTED_CURRENCY');
  eq(cTlRes.data?.error?.details?.currency, 'TL', 'retired TL cheque create error details.currency TL');
  const chequesAfterTl = await api('GET', '/api/accounting/cheques');
  check(!(chequesAfterTl.data ?? []).some((c) => c.chequeNo === 'V4-CHQ-TL-1'), 'rejected TL cheque is not stored');
  check(!(chequesAfterTl.data ?? []).some((c) => c.currency === 'TL'), 'cheque list contains no TL rows');
  const c4TlPatch = await api('PATCH', `/api/accounting/cheques/${S.c4}`, { currency: 'TL' });
  eq(c4TlPatch.status, 422, 'PATCH cheque currency to TL → 422');
  eq(errCode(c4TlPatch), 'UNSUPPORTED_CURRENCY', 'PATCH cheque currency to TL code UNSUPPORTED_CURRENCY');
  eq(c4TlPatch.data?.error?.details?.currency, 'TL', 'PATCH cheque to TL error details.currency TL');
  const c4AfterTlPatch = await api('GET', '/api/accounting/cheques?q=V4-CHQ-IN-4');
  eq(c4AfterTlPatch.data?.[0]?.currency, 'USD', 'rejected TL cheque PATCH leaves C4 currency USD');

  const chequesSortedOk = (list) =>
    (list ?? []).every(
      (c, i, arr) =>
        i === 0 ||
        arr[i - 1].dueDate < c.dueDate ||
        (arr[i - 1].dueDate === c.dueDate && arr[i - 1].id > c.id),
    );
  const listAllRes = await api('GET', '/api/accounting/cheques');
  eq(listAllRes.status, 200, 'GET /api/accounting/cheques → 200');
  const allCheques = listAllRes.data ?? [];
  deepEq(allCheques.map((c) => c.id), [S.c2, S.c1, S.c3, S.c4], 'cheques ordered due_date ASC: C2(-1), C1(today), C3(+3), C4(+10)');
  check(chequesSortedOk(allCheques), 'cheques list ordered due_date ASC, id DESC');
  const listIncoming = await api('GET', '/api/accounting/cheques?direction=incoming');
  deepEq((listIncoming.data ?? []).map((c) => c.id), [S.c2, S.c1, S.c4], 'cheques?direction=incoming returns incoming only in due order');
  const listOutgoing = await api('GET', '/api/accounting/cheques?direction=outgoing');
  deepEq((listOutgoing.data ?? []).map((c) => c.id), [S.c3], 'cheques?direction=outgoing returns C3');
  const listPending = await api('GET', '/api/accounting/cheques?status=pending');
  eq(listPending.data?.length, 4, 'cheques?status=pending returns 4');
  const listClearedNone = await api('GET', '/api/accounting/cheques?status=cleared');
  eq(listClearedNone.status, 200, 'GET cheques?status=cleared → 200');
  deepEq(listClearedNone.data, [], 'cheques?status=cleared empty before any clearing');
  const listCust = await api('GET', '/api/accounting/cheques?partyType=customer');
  deepEq((listCust.data ?? []).map((c) => c.id), [S.c1, S.c4], 'cheques?partyType=customer returns C1 + C4');
  const listSupp = await api('GET', '/api/accounting/cheques?partyType=supplier');
  deepEq((listSupp.data ?? []).map((c) => c.id), [S.c3], 'cheques?partyType=supplier returns C3');
  const listOther = await api('GET', '/api/accounting/cheques?partyType=other');
  deepEq((listOther.data ?? []).map((c) => c.id), [S.c2], 'cheques?partyType=other returns C2');
  const listOverdue = await api('GET', '/api/accounting/cheques?overdue=1');
  deepEq((listOverdue.data ?? []).map((c) => c.id), [S.c2], 'cheques?overdue=1 returns only overdue C2');
  const listOverdueTrue = await api('GET', '/api/accounting/cheques?overdue=true');
  deepEq((listOverdueTrue.data ?? []).map((c) => c.id), [S.c2], 'cheques?overdue=true returns only overdue C2');
  const listQNo = await api('GET', '/api/accounting/cheques?q=V4-CHQ-OUT-1');
  deepEq((listQNo.data ?? []).map((c) => c.id), [S.c3], 'cheques?q matches cheque_no');
  const listQParty = await api('GET', '/api/accounting/cheques?q=Overdue');
  deepEq((listQParty.data ?? []).map((c) => c.id), [S.c2], 'cheques?q matches party_name');
  const listQBank = await api('GET', '/api/accounting/cheques?q=Bank%20D');
  deepEq((listQBank.data ?? []).map((c) => c.id), [S.c4], 'cheques?q matches bank_name');
  const listQNone = await api('GET', '/api/accounting/cheques?q=zz-no-such-cheque');
  eq(listQNone.status, 200, 'GET cheques?q no match → 200');
  deepEq(listQNone.data, [], 'cheques?q no match empty');
  const listRange = await api('GET', `/api/accounting/cheques?from=${bizDate}&to=${duePlus3}`);
  deepEq((listRange.data ?? []).map((c) => c.id), [S.c1, S.c3], 'cheques?from/to on due_date returns C1 + C3');
  for (const [qs, label] of [
    ['direction=bad', 'direction=bad'],
    ['status=bad', 'status=bad'],
    ['partyType=bad', 'partyType=bad'],
    ['from=bad', 'from=bad'],
    ['to=2026-02-30', 'to=2026-02-30'],
    [`from=${bizDate}&to=2000-01-01`, 'from>to'],
  ]) {
    const r = await api('GET', `/api/accounting/cheques?${qs}`);
    eq(r.status, 422, `cheques invalid filter ${label} → 422`);
    eq(errCode(r), 'VALIDATION_ERROR', `cheques invalid filter ${label} code VALIDATION_ERROR`);
  }

  // C1 lifecycle: pending → deposited → PATCH → cleared → idempotent → guards → bounced → pending → cleared again.
  const c1SamePending = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'pending' });
  eq(c1SamePending.status, 200, 'C1 pending→pending same status idempotent → 200');
  eq(c1SamePending.data?.status, 'pending', 'C1 same-status stays pending');
  const c1Dep = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'deposited' });
  eq(c1Dep.status, 200, 'C1 pending→deposited → 200', c1Dep.data);
  eq(c1Dep.data?.status, 'deposited', 'C1 status deposited');
  eq(c1Dep.data?.clearedAt, null, 'C1 clearedAt null while deposited');
  expectDelta(beforeCheques, await getAccountBalanceMap(), {}, 'deposited cheque posts no GL');
  eq((await sourceEntries('cheque_cleared', S.c1)).entries.length, 0, 'deposited cheque C1 has no GL entry');

  const c1Patch = await api('PATCH', `/api/accounting/cheques/${S.c1}`, {
    bankName: 'Bank B',
    notes: 'edited while deposited',
    dueDate: duePlus5,
  });
  eq(c1Patch.status, 200, 'PATCH deposited cheque fields → 200', c1Patch.data);
  eq(c1Patch.data?.bankName, 'Bank B', 'C1 PATCH bankName Bank B');
  eq(c1Patch.data?.notes, 'edited while deposited', 'C1 PATCH notes updated');
  eq(c1Patch.data?.dueDate, duePlus5, 'C1 PATCH dueDate updated');
  eq(c1Patch.data?.status, 'deposited', 'C1 PATCH status untouched');
  eq(c1Patch.data?.isOverdue, false, 'C1 PATCH isOverdue false with later due date');
  const c1PatchStatus = await api('PATCH', `/api/accounting/cheques/${S.c1}`, { status: 'cleared' });
  eq(c1PatchStatus.status, 422, 'PATCH cheque with status field → 422');
  eq(errCode(c1PatchStatus), 'VALIDATION_ERROR', 'PATCH cheque status field code VALIDATION_ERROR');
  const c1PatchMismatch = await api('PATCH', `/api/accounting/cheques/${S.c1}`, { amountMinor: 6000, amountUsdCents: 5000 });
  eq(c1PatchMismatch.status, 422, 'PATCH cheque USD mismatch → 422');
  eq(errCode(c1PatchMismatch), 'VALIDATION_ERROR', 'PATCH cheque USD mismatch code VALIDATION_ERROR');
  const c1PatchMissing = await api('PATCH', '/api/accounting/cheques/999999', { notes: 'x' });
  eq(c1PatchMissing.status, 404, 'PATCH missing cheque → 404');
  eq(errCode(c1PatchMissing), 'CHEQUE_NOT_FOUND', 'PATCH missing cheque code CHEQUE_NOT_FOUND');

  const beforeC1Clear = await getAccountBalanceMap();
  const c1Clear = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'cleared', date: bizDate });
  eq(c1Clear.status, 200, 'C1 deposited→cleared → 200', c1Clear.data);
  eq(c1Clear.data?.status, 'cleared', 'C1 status cleared');
  eq(c1Clear.data?.clearedAt, bizDate, 'C1 clearedAt bizDate');
  eq(c1Clear.data?.isOverdue, false, 'C1 cleared not overdue');
  const afterC1Clear = await getAccountBalanceMap();
  const c1ClearSrc = await sourceEntries('cheque_cleared', S.c1);
  eq(c1ClearSrc.active.length, 1, 'C1 cleared creates 1 active cheque_cleared entry');
  const c1Entry = c1ClearSrc.active[0];
  assertBalanced(c1Entry, 'C1 cleared entry');
  eq(c1Entry?.entryDate, bizDate, 'C1 cleared entry date bizDate');
  eq(c1Entry?.sourceType, 'cheque_cleared', 'C1 cleared entry sourceType cheque_cleared');
  eq(c1Entry?.sourceRef, 'V4-CHQ-IN-1', 'C1 cleared entry sourceRef chequeNo');
  eq(c1Entry?.description, 'تحصيل شيك وارد رقم V4-CHQ-IN-1 — V4 Cheque Customer', 'C1 cleared entry description');
  eq(c1Entry?.createdBy, OWNER_USER, 'C1 cleared entry createdBy owner');
  expectLines(c1Entry, { bank: [5000, 0], ar: [0, 5000] }, 'C1 cleared');
  const c1ArLine = c1Entry?.lines?.find((l) => l.accountId === S.acc.ar);
  eq(c1ArLine?.partyType, 'customer', 'C1 cleared AR line partyType customer');
  eq(c1ArLine?.partyName, 'V4 Cheque Customer', 'C1 cleared AR line partyName');
  eq(c1ArLine?.creditUsdCents, 5000, 'C1 cleared AR line credit 5000');
  expectDelta(beforeC1Clear, afterC1Clear, { bank: 5000, ar: -5000 }, 'C1 cleared balance deltas');

  const c1SameCleared = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'cleared' });
  eq(c1SameCleared.status, 200, 'C1 cleared→cleared same status idempotent → 200');
  eq(c1SameCleared.data?.status, 'cleared', 'C1 same-status stays cleared');
  eq((await sourceEntries('cheque_cleared', S.c1)).entries.length, 1, 'same-status clear did not post a second entry');
  expectDelta(afterC1Clear, await getAccountBalanceMap(), {}, 'same-status clear idempotent leaves balances unchanged');
  const c1PatchCleared = await api('PATCH', `/api/accounting/cheques/${S.c1}`, { notes: 'locked' });
  eq(c1PatchCleared.status, 409, 'PATCH cleared cheque → 409');
  eq(errCode(c1PatchCleared), 'CHEQUE_LOCKED', 'PATCH cleared cheque code CHEQUE_LOCKED');
  const c1DelCleared = await api('DELETE', `/api/accounting/cheques/${S.c1}`);
  eq(c1DelCleared.status, 409, 'DELETE cleared cheque → 409');
  eq(errCode(c1DelCleared), 'CHEQUE_CLEARED', 'DELETE cleared cheque code CHEQUE_CLEARED');
  const c1Invalid = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'deposited' });
  eq(c1Invalid.status, 422, 'C1 cleared→deposited invalid transition → 422');
  eq(errCode(c1Invalid), 'INVALID_CHEQUE_STATUS', 'C1 invalid transition code INVALID_CHEQUE_STATUS');
  eq(c1Invalid.data?.error?.details?.from, 'cleared', 'C1 invalid transition details.from cleared');
  eq(c1Invalid.data?.error?.details?.to, 'deposited', 'C1 invalid transition details.to deposited');
  const c1Future = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'bounced', date: '2999-01-01' });
  eq(c1Future.status, 422, 'C1 status change with future date → 422');
  eq(errCode(c1Future), 'INVALID_DATE', 'C1 future status date code INVALID_DATE');
  const c1StillCleared = await api('GET', '/api/accounting/cheques?status=cleared');
  check((c1StillCleared.data ?? []).some((c) => c.id === S.c1), 'C1 still cleared after rejected future-date transition');

  const c1Bounce = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'bounced', date: bizDate });
  eq(c1Bounce.status, 200, 'C1 cleared→bounced → 200', c1Bounce.data);
  eq(c1Bounce.data?.status, 'bounced', 'C1 status bounced');
  eq(c1Bounce.data?.clearedAt, null, 'C1 clearedAt null after bounce');
  const c1BounceSrc = await sourceEntries('cheque_cleared', S.c1);
  eq(c1BounceSrc.entries.length, 1, 'C1 source entry count stays 1 after bounce');
  eq(c1BounceSrc.active.length, 0, 'C1 has no active cheque_cleared entry after bounce');
  eq(c1BounceSrc.entries[0]?.voided, true, 'C1 original GL entry voided after bounce');
  const c1BounceReversal = c1BounceSrc.entries[0] ? await findReversalFor(c1BounceSrc.entries[0].id) : null;
  check(Boolean(c1BounceReversal), 'C1 bounce reversal entry exists');
  eq(c1BounceSrc.entries[0]?.voidedByEntryId, c1BounceReversal?.id ?? null, 'C1 bounced original voidedByEntryId reversal id');
  eq(c1BounceReversal?.entryDate, bizDate, 'C1 bounce reversal date bounce date');
  assertBalanced(c1BounceReversal, 'C1 bounce reversal');
  expectLines(c1BounceReversal, { bank: [0, 5000], ar: [5000, 0] }, 'C1 bounce reversal');
  const c1BounceArLine = c1BounceReversal?.lines?.find((l) => l.accountId === S.acc.ar);
  eq(c1BounceArLine?.partyName, 'V4 Cheque Customer', 'C1 bounce reversal preserves AR partyName');
  expectDelta(beforeC1Clear, await getAccountBalanceMap(), {}, 'C1 clear + bounce nets to zero GL');

  const c1BouncedDirectClear = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'cleared' });
  eq(c1BouncedDirectClear.status, 422, 'C1 bounced→cleared direct invalid → 422');
  eq(errCode(c1BouncedDirectClear), 'INVALID_CHEQUE_STATUS', 'C1 bounced→cleared code INVALID_CHEQUE_STATUS');
  const c1ToPending = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'pending' });
  eq(c1ToPending.status, 200, 'C1 bounced→pending → 200', c1ToPending.data);
  eq(c1ToPending.data?.status, 'pending', 'C1 status pending after bounce');
  eq(c1ToPending.data?.clearedAt, null, 'C1 clearedAt null while pending');
  expectDelta(beforeC1Clear, await getAccountBalanceMap(), {}, 'bounced→pending posts no GL');
  const beforeC1ReClear = await getAccountBalanceMap();
  const c1ReClear = await api('POST', `/api/accounting/cheques/${S.c1}/status`, { status: 'cleared', date: bizDate });
  eq(c1ReClear.status, 200, 'C1 pending→cleared again → 200', c1ReClear.data);
  eq(c1ReClear.data?.status, 'cleared', 'C1 status cleared again');
  eq(c1ReClear.data?.clearedAt, bizDate, 'C1 clearedAt bizDate again');
  const c1ReSrc = await sourceEntries('cheque_cleared', S.c1);
  eq(c1ReSrc.entries.length, 2, 'C1 has 2 cheque_cleared entries after re-clear (old voided + new active)');
  eq(c1ReSrc.active.length, 1, 'C1 has 1 active cheque_cleared entry after re-clear');
  const c1ReEntry = c1ReSrc.active[0];
  check(c1ReEntry?.id !== c1Entry?.id, 'C1 re-clear entry has new id');
  assertBalanced(c1ReEntry, 'C1 re-clear entry');
  eq(c1ReEntry?.entryDate, bizDate, 'C1 re-clear entry date bizDate');
  eq(c1ReEntry?.sourceRef, 'V4-CHQ-IN-1', 'C1 re-clear sourceRef chequeNo');
  eq(c1ReEntry?.description, 'تحصيل شيك وارد رقم V4-CHQ-IN-1 — V4 Cheque Customer', 'C1 re-clear entry description');
  expectLines(c1ReEntry, { bank: [5000, 0], ar: [0, 5000] }, 'C1 re-clear');
  expectDelta(beforeC1ReClear, await getAccountBalanceMap(), { bank: 5000, ar: -5000 }, 'C1 re-clear balance deltas');

  // C2: bounced before clear (no GL), cancelled, invalid transition, delete.
  const beforeC2 = await getAccountBalanceMap();
  const c2Bounce = await api('POST', `/api/accounting/cheques/${S.c2}/status`, { status: 'bounced' });
  eq(c2Bounce.status, 200, 'C2 pending→bounced before clear → 200', c2Bounce.data);
  eq(c2Bounce.data?.status, 'bounced', 'C2 status bounced');
  eq(c2Bounce.data?.clearedAt, null, 'C2 clearedAt null');
  eq((await sourceEntries('cheque_cleared', S.c2)).entries.length, 0, 'C2 bounced before clear has no GL entry');
  expectDelta(beforeC2, await getAccountBalanceMap(), {}, 'C2 bounce before clear posts no GL');
  const c2Cancel = await api('POST', `/api/accounting/cheques/${S.c2}/status`, { status: 'cancelled', note: 'v4 cancel' });
  eq(c2Cancel.status, 200, 'C2 bounced→cancelled → 200', c2Cancel.data);
  eq(c2Cancel.data?.status, 'cancelled', 'C2 status cancelled');
  const c2CancelAgain = await api('POST', `/api/accounting/cheques/${S.c2}/status`, { status: 'cancelled' });
  eq(c2CancelAgain.status, 200, 'C2 cancelled→cancelled same status idempotent → 200');
  const c2Revive = await api('POST', `/api/accounting/cheques/${S.c2}/status`, { status: 'pending' });
  eq(c2Revive.status, 422, 'C2 cancelled→pending invalid transition → 422');
  eq(errCode(c2Revive), 'INVALID_CHEQUE_STATUS', 'C2 cancelled→pending code INVALID_CHEQUE_STATUS');
  const c2Del = await api('DELETE', `/api/accounting/cheques/${S.c2}`);
  eq(c2Del.status, 200, 'DELETE cancelled cheque C2 → 200');
  deepEq(c2Del.data, { deleted: S.c2 }, 'DELETE cheque returns {deleted:id}');
  const c2StatusAfterDel = await api('POST', `/api/accounting/cheques/${S.c2}/status`, { status: 'pending' });
  eq(c2StatusAfterDel.status, 404, 'POST status on deleted cheque → 404');
  eq(errCode(c2StatusAfterDel), 'CHEQUE_NOT_FOUND', 'status deleted cheque code CHEQUE_NOT_FOUND');
  const c2PatchAfterDel = await api('PATCH', `/api/accounting/cheques/${S.c2}`, { notes: 'x' });
  eq(c2PatchAfterDel.status, 404, 'PATCH deleted cheque → 404');
  eq(errCode(c2PatchAfterDel), 'CHEQUE_NOT_FOUND', 'PATCH deleted cheque code CHEQUE_NOT_FOUND');
  const c2DelAgain = await api('DELETE', `/api/accounting/cheques/${S.c2}`);
  eq(c2DelAgain.status, 404, 'DELETE deleted cheque twice → 404');
  eq(errCode(c2DelAgain), 'CHEQUE_NOT_FOUND', 'DELETE deleted cheque code CHEQUE_NOT_FOUND');

  // C3: outgoing pending → cleared (Dr AP / Cr bank), locked afterwards.
  const beforeC3 = await getAccountBalanceMap();
  const c3Clear = await api('POST', `/api/accounting/cheques/${S.c3}/status`, { status: 'cleared', date: bizDate });
  eq(c3Clear.status, 200, 'C3 outgoing pending→cleared → 200', c3Clear.data);
  eq(c3Clear.data?.status, 'cleared', 'C3 status cleared');
  eq(c3Clear.data?.clearedAt, bizDate, 'C3 clearedAt bizDate');
  const c3Src = await sourceEntries('cheque_cleared', S.c3);
  eq(c3Src.active.length, 1, 'C3 cleared creates 1 active entry');
  const c3Entry = c3Src.active[0];
  assertBalanced(c3Entry, 'C3 cleared entry');
  eq(c3Entry?.entryDate, bizDate, 'C3 cleared entry date bizDate');
  eq(c3Entry?.sourceType, 'cheque_cleared', 'C3 cleared entry sourceType cheque_cleared');
  eq(c3Entry?.sourceRef, 'V4-CHQ-OUT-1', 'C3 cleared entry sourceRef');
  eq(c3Entry?.description, 'صرف شيك صادر رقم V4-CHQ-OUT-1 — V4 Supplier One', 'C3 cleared entry description');
  expectLines(c3Entry, { ap: [2500, 0], bank: [0, 2500] }, 'C3 cleared');
  const c3ApLine = c3Entry?.lines?.find((l) => l.accountId === S.acc.ap);
  eq(c3ApLine?.partyType, 'supplier', 'C3 cleared AP line partyType supplier');
  eq(c3ApLine?.partyName, 'V4 Supplier One', 'C3 cleared AP line partyName');
  eq(c3ApLine?.debitUsdCents, 2500, 'C3 cleared AP line debit 2500');
  expectDelta(beforeC3, await getAccountBalanceMap(), { ap: 2500, bank: -2500 }, 'C3 cleared balance deltas');
  const c3Del = await api('DELETE', `/api/accounting/cheques/${S.c3}`);
  eq(c3Del.status, 409, 'DELETE cleared outgoing cheque → 409');
  eq(errCode(c3Del), 'CHEQUE_CLEARED', 'DELETE cleared outgoing cheque code CHEQUE_CLEARED');
  const c3Patch = await api('PATCH', `/api/accounting/cheques/${S.c3}`, { notes: 'locked' });
  eq(c3Patch.status, 409, 'PATCH cleared outgoing cheque → 409');
  eq(errCode(c3Patch), 'CHEQUE_LOCKED', 'PATCH cleared outgoing cheque code CHEQUE_LOCKED');
  const statusAfter = await api('GET', '/api/accounting/cheques?status=cleared');
  deepEq((statusAfter.data ?? []).map((c) => c.id), [S.c3, S.c1], 'cheques?status=cleared returns C3 then C1 by due date');
  const comboCheques = await api('GET', '/api/accounting/cheques?direction=incoming&status=cleared&partyType=customer');
  deepEq((comboCheques.data ?? []).map((c) => c.id), [S.c1], 'combined cheque filters return C1');

  // C5: overdue pending → PATCH due date → no longer overdue → delete. C4 pending delete.
  const c5Res = await api('POST', '/api/accounting/cheques', {
    chequeNo: 'V4-CHQ-IN-5',
    direction: 'incoming',
    partyType: 'customer',
    partyName: 'V4 Overdue Two',
    currency: 'USD',
    amountMinor: 900,
    amountUsdCents: 900,
    dueDate: overdueDate,
  });
  eq(c5Res.status, 201, 'create second overdue cheque C5 → 201', c5Res.data);
  const c5 = c5Res.data ?? {};
  S.c5 = c5.id;
  eq(c5.isOverdue, true, 'C5 isOverdue true');
  const overdueList = await api('GET', '/api/accounting/cheques?overdue=1');
  eq(overdueList.status, 200, 'GET cheques?overdue=1 with C5 → 200');
  deepEq((overdueList.data ?? []).map((c) => c.id), [S.c5], 'overdue=1 returns only C5');
  const c5Patch = await api('PATCH', `/api/accounting/cheques/${S.c5}`, { dueDate: duePlus2, notes: 'extended' });
  eq(c5Patch.status, 200, 'PATCH pending cheque due date → 200', c5Patch.data);
  eq(c5Patch.data?.isOverdue, false, 'C5 isOverdue false after due date moved forward');
  eq(c5Patch.data?.notes, 'extended', 'C5 notes updated');
  eq(c5Patch.data?.dueDate, duePlus2, 'C5 dueDate updated');
  const overdueAfter = await api('GET', '/api/accounting/cheques?overdue=1');
  eq(overdueAfter.status, 200, 'GET cheques?overdue=1 after extension → 200');
  deepEq(overdueAfter.data, [], 'overdue=1 empty after due date extended');
  const c5Del = await api('DELETE', `/api/accounting/cheques/${S.c5}`);
  eq(c5Del.status, 200, 'DELETE pending cheque C5 → 200');
  deepEq(c5Del.data, { deleted: S.c5 }, 'DELETE C5 returns {deleted:id}');
  const c4Del = await api('DELETE', `/api/accounting/cheques/${S.c4}`);
  eq(c4Del.status, 200, 'DELETE pending cheque C4 → 200');
  deepEq(c4Del.data, { deleted: S.c4 }, 'DELETE C4 returns {deleted:id}');
  const c4PatchDel = await api('PATCH', `/api/accounting/cheques/${S.c4}`, { notes: 'x' });
  eq(c4PatchDel.status, 404, 'PATCH deleted C4 → 404');
  eq(errCode(c4PatchDel), 'CHEQUE_NOT_FOUND', 'PATCH deleted C4 code CHEQUE_NOT_FOUND');

  /* ================================================================== */
  section('Fixed assets — acquisition, edit repost, depreciation, guards');
  /* ================================================================== */
  const PAST_DATE = '2025-01-15';
  const PAST_DATE_2 = '2025-01-20';
  const PAST_DATE_EARLY = '2025-01-10';
  const FUTURE_ASSET_DATE = '2025-04-10';
  const DEP_P1 = '2025-02';
  const DEP_P2 = '2025-03';
  const DEP_P3 = '2025-04';
  const DEP_P4 = '2025-05';

  const badAsset = async (body, label, expectedCode = 'VALIDATION_ERROR') => {
    const r = await api('POST', '/api/accounting/fixed-assets', {
      nameAr: 'أصل خاطئ',
      nameEn: 'V4 Bad Asset',
      purchaseDate: PAST_DATE,
      costUsdCents: 10000,
      salvageUsdCents: 0,
      usefulLifeMonths: 10,
      fundingAccountId: S.acc.bank,
      ...body,
    });
    eq(r.status, 422, `${label} → 422`);
    eq(errCode(r), expectedCode, `${label} code ${expectedCode}`);
    return r;
  };
  await badAsset({ nameEn: '   ' }, 'asset blank nameEn');
  await badAsset({ nameAr: '' }, 'asset blank nameAr');
  await badAsset({ salvageUsdCents: 20000, costUsdCents: 10000 }, 'asset salvage > cost');
  await badAsset({ usefulLifeMonths: 0 }, 'asset life 0');
  await badAsset({ usefulLifeMonths: 1201 }, 'asset life 1201');
  await badAsset({ usefulLifeMonths: 1.5 }, 'asset life fractional');
  await badAsset({ costUsdCents: 0 }, 'asset cost 0');
  await badAsset({ costUsdCents: -5 }, 'asset cost negative');
  await badAsset({ salvageUsdCents: -1 }, 'asset salvage negative');
  await badAsset({ purchaseDate: '2999-01-01' }, 'asset future purchaseDate', 'INVALID_DATE');
  await badAsset({ purchaseDate: '2025-02-30' }, 'asset invalid calendar purchaseDate', 'INVALID_DATE');
  await badAsset({ fundingAccountId: 999999 }, 'asset missing funding account', 'INVALID_FUNDING_ACCOUNT');
  await badAsset({ fundingAccountId: S.acc.sales_revenue }, 'asset revenue funding account', 'INVALID_FUNDING_ACCOUNT');
  await badAsset({ fundingAccountId: S.acc.exp_rent }, 'asset expense funding account', 'INVALID_FUNDING_ACCOUNT');

  const beforeA1 = await getAccountBalanceMap();
  const a1Res = await api('POST', '/api/accounting/fixed-assets', {
    code: 'V4-FA-1',
    nameAr: 'جهاز اختبار',
    nameEn: 'V4 Test Machine',
    category: 'Equipment',
    purchaseDate: PAST_DATE,
    costUsdCents: 120000,
    salvageUsdCents: 12000,
    usefulLifeMonths: 12,
    fundingAccountId: S.acc.bank,
    notes: 'initial asset',
  });
  eq(a1Res.status, 201, 'create fixed asset A1 → 201', a1Res.data);
  const a1 = a1Res.data ?? {};
  S.a1 = a1.id;
  eq(a1.code, 'V4-FA-1', 'A1 code');
  eq(a1.nameAr, 'جهاز اختبار', 'A1 nameAr');
  eq(a1.nameEn, 'V4 Test Machine', 'A1 nameEn');
  eq(a1.category, 'Equipment', 'A1 category');
  eq(a1.purchaseDate, PAST_DATE, 'A1 purchaseDate');
  eq(a1.costUsdCents, 120000, 'A1 costUsdCents 120000');
  eq(a1.salvageUsdCents, 12000, 'A1 salvageUsdCents 12000');
  eq(a1.usefulLifeMonths, 12, 'A1 usefulLifeMonths 12');
  eq(a1.monthlyDepreciationUsdCents, 9000, 'A1 monthlyDepreciation floor((120000-12000)/12)=9000');
  eq(a1.accumulatedDepreciationUsdCents, 0, 'A1 accumulated 0');
  eq(a1.netBookValueUsdCents, 120000, 'A1 netBookValue 120000');
  eq(a1.fundingAccountId, S.acc.bank, 'A1 fundingAccountId bank');
  eq(a1.fundingAccountCode, '1020', 'A1 fundingAccountCode 1020');
  eq(a1.fundingAccountNameEn, 'Bank & cards', 'A1 fundingAccountNameEn');
  eq(a1.status, 'active', 'A1 status active');
  eq(a1.notes, 'initial asset', 'A1 notes');
  eq(a1.createdBy, OWNER_USER, 'A1 createdBy owner');
  deepEq(a1.depreciations, [], 'A1 depreciations []');
  check(typeof a1.createdAt === 'string' && typeof a1.updatedAt === 'string', 'A1 timestamps present');
  const afterA1 = await getAccountBalanceMap();
  const a1Src = await sourceEntries('fixed_asset', S.a1);
  eq(a1Src.active.length, 1, 'A1 acquisition active entry');
  const a1Entry = a1Src.active[0];
  assertBalanced(a1Entry, 'A1 acquisition entry');
  eq(a1Entry?.entryDate, PAST_DATE, 'A1 acquisition entry date purchaseDate');
  eq(a1Entry?.sourceType, 'fixed_asset', 'A1 acquisition sourceType fixed_asset');
  eq(a1Entry?.sourceId, S.a1, 'A1 acquisition sourceId asset id');
  eq(a1Entry?.sourceRef, 'V4-FA-1', 'A1 acquisition sourceRef code');
  eq(a1Entry?.description, 'شراء أصل ثابت — جهاز اختبار', 'A1 acquisition description');
  eq(a1Entry?.createdBy, OWNER_USER, 'A1 acquisition createdBy owner');
  expectLines(a1Entry, { fixed_assets: [120000, 0], bank: [0, 120000] }, 'A1 acquisition');
  expectDelta(beforeA1, afterA1, { fixed_assets: 120000, bank: -120000 }, 'A1 acquisition balance deltas');

  // A2: create, non-financial patch (no GL), financial patch (repost old voided + new active).
  const beforeA2 = await getAccountBalanceMap();
  const a2Res = await api('POST', '/api/accounting/fixed-assets', {
    code: 'V4-FA-2',
    nameAr: 'أصل تعديل',
    nameEn: 'V4 Edit Asset',
    category: 'Office',
    purchaseDate: PAST_DATE_2,
    costUsdCents: 60000,
    salvageUsdCents: 0,
    usefulLifeMonths: 10,
    fundingAccountId: S.acc.bank,
  });
  eq(a2Res.status, 201, 'create fixed asset A2 → 201', a2Res.data);
  const a2 = a2Res.data ?? {};
  S.a2 = a2.id;
  eq(a2.monthlyDepreciationUsdCents, 6000, 'A2 monthlyDepreciation 6000');
  const afterA2 = await getAccountBalanceMap();
  expectDelta(beforeA2, afterA2, { fixed_assets: 60000, bank: -60000 }, 'A2 acquisition balance deltas');
  const a2Src0 = await sourceEntries('fixed_asset', S.a2);
  eq(a2Src0.active.length, 1, 'A2 acquisition active entry');
  const a2OldEntry = a2Src0.active[0];
  assertBalanced(a2OldEntry, 'A2 acquisition entry');
  expectLines(a2OldEntry, { fixed_assets: [60000, 0], bank: [0, 60000] }, 'A2 acquisition');

  const beforeA2Notes = await getAccountBalanceMap();
  const totalBeforeA2Notes = (await api('GET', '/api/accounting/journal?limit=1')).data?.total;
  const a2Notes = await api('PATCH', `/api/accounting/fixed-assets/${S.a2}`, {
    notes: 'note only edit',
    category: 'Office 2',
    nameEn: 'V4 Edit Asset Renamed',
  });
  eq(a2Notes.status, 200, 'PATCH A2 non-financial fields → 200', a2Notes.data);
  eq(a2Notes.data?.notes, 'note only edit', 'A2 notes updated');
  eq(a2Notes.data?.category, 'Office 2', 'A2 category updated');
  eq(a2Notes.data?.nameEn, 'V4 Edit Asset Renamed', 'A2 nameEn updated');
  eq(a2Notes.data?.costUsdCents, 60000, 'A2 cost unchanged by non-financial patch');
  eq((await api('GET', '/api/accounting/journal?limit=1')).data?.total, totalBeforeA2Notes, 'A2 non-financial PATCH creates no journal entries');
  expectDelta(beforeA2Notes, await getAccountBalanceMap(), {}, 'A2 non-financial PATCH leaves balances unchanged');

  const beforeA2Fin = await getAccountBalanceMap();
  const a2Fin = await api('PATCH', `/api/accounting/fixed-assets/${S.a2}`, {
    costUsdCents: 80000,
    usefulLifeMonths: 8,
    fundingAccountId: S.acc.capital,
    nameEn: 'V4 Edit Asset v2',
  });
  eq(a2Fin.status, 200, 'PATCH A2 financial fields → 200', a2Fin.data);
  eq(a2Fin.data?.costUsdCents, 80000, 'A2 financial PATCH cost 80000');
  eq(a2Fin.data?.usefulLifeMonths, 8, 'A2 financial PATCH life 8');
  eq(a2Fin.data?.fundingAccountId, S.acc.capital, 'A2 financial PATCH funding capital');
  eq(a2Fin.data?.fundingAccountCode, '3100', 'A2 fundingAccountCode 3100');
  eq(a2Fin.data?.monthlyDepreciationUsdCents, 10000, 'A2 monthlyDepreciation 10000 after edit');
  eq(a2Fin.data?.netBookValueUsdCents, 80000, 'A2 netBookValue 80000 after edit');
  eq(a2Fin.data?.nameEn, 'V4 Edit Asset v2', 'A2 nameEn updated');
  eq(a2Fin.data?.category, 'Office 2', 'A2 category kept');
  const afterA2Fin = await getAccountBalanceMap();
  const a2Src1 = await sourceEntries('fixed_asset', S.a2);
  eq(a2Src1.entries.length, 2, 'A2 has 2 acquisition entries after financial repost (old voided + new active)');
  eq(a2Src1.active.length, 1, 'A2 has 1 active acquisition entry after repost');
  const a2Old = a2Src1.entries.find((e) => e.voided === true);
  const a2New = a2Src1.active[0];
  check(a2Old?.id === a2OldEntry?.id, 'A2 old voided entry is the original acquisition');
  check(a2New?.id !== a2OldEntry?.id, 'A2 new active entry has a new id');
  const a2Reversal = a2Old ? await findReversalFor(a2Old.id) : null;
  check(Boolean(a2Reversal), 'A2 repost reversal entry exists');
  eq(a2Old?.voidedByEntryId, a2Reversal?.id ?? null, 'A2 old voidedByEntryId reversal id');
  eq(a2Reversal?.entryDate, bizDate, 'A2 repost reversal date today store date');
  assertBalanced(a2Reversal, 'A2 repost reversal');
  expectLines(a2Reversal, { fixed_assets: [0, 60000], bank: [60000, 0] }, 'A2 repost reversal');
  assertBalanced(a2New, 'A2 new acquisition');
  eq(a2New?.entryDate, PAST_DATE_2, 'A2 new acquisition entry date purchaseDate');
  eq(a2New?.sourceRef, 'V4-FA-2', 'A2 new acquisition sourceRef');
  expectLines(a2New, { fixed_assets: [80000, 0], capital: [0, 80000] }, 'A2 new acquisition');
  expectDelta(beforeA2, afterA2Fin, { fixed_assets: 80000, capital: -80000 }, 'A2 create + financial edit net deltas (bank restored via reversal)');

  // A_cap: capped final period schedule (3000, 3000, 1000 -> salvage 1000).
  const aCapRes = await api('POST', '/api/accounting/fixed-assets', {
    code: 'V4-FA-CAP',
    nameAr: 'أصل إهلاك',
    nameEn: 'V4 Capped Asset',
    purchaseDate: PAST_DATE,
    costUsdCents: 10000,
    salvageUsdCents: 1000,
    usefulLifeMonths: 3,
    fundingAccountId: S.acc.bank,
  });
  eq(aCapRes.status, 201, 'create capped asset → 201', aCapRes.data);
  const aCap = aCapRes.data ?? {};
  S.aCap = aCap.id;
  eq(aCap.monthlyDepreciationUsdCents, 3000, 'capped asset monthlyDepreciation floor(9000/3)=3000');

  const aZeroRes = await api('POST', '/api/accounting/fixed-assets', {
    code: 'V4-FA-ZERO',
    nameAr: 'أصل صفري',
    nameEn: 'V4 Zero Monthly Asset',
    purchaseDate: PAST_DATE_EARLY,
    costUsdCents: 100,
    salvageUsdCents: 0,
    usefulLifeMonths: 1200,
    fundingAccountId: S.acc.bank,
  });
  eq(aZeroRes.status, 201, 'create zero-monthly asset → 201', aZeroRes.data);
  const aZero = aZeroRes.data ?? {};
  S.aZero = aZero.id;
  eq(aZero.monthlyDepreciationUsdCents, 0, 'zero-monthly asset monthlyDepreciation 0');

  const aFutureRes = await api('POST', '/api/accounting/fixed-assets', {
    code: 'V4-FA-FUT',
    nameAr: 'أصل مستقبلي',
    nameEn: 'V4 Future Acquired Asset',
    purchaseDate: FUTURE_ASSET_DATE,
    costUsdCents: 30000,
    salvageUsdCents: 0,
    usefulLifeMonths: 10,
    fundingAccountId: S.acc.bank,
  });
  eq(aFutureRes.status, 201, 'create later-acquired asset → 201', aFutureRes.data);
  const aFuture = aFutureRes.data ?? {};
  S.aFuture = aFuture.id;
  eq(aFuture.monthlyDepreciationUsdCents, 3000, 'later-acquired asset monthlyDepreciation 3000');

  // Depreciate A1 for 2025-02.
  const beforeDep1 = await getAccountBalanceMap();
  const depA1P1 = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: DEP_P1, assetIds: [S.a1] });
  eq(depA1P1.status, 200, 'depreciate A1 period 2025-02 → 200', depA1P1.data);
  const dep1 = depA1P1.data ?? {};
  eq(dep1.period, '2025-02', 'depreciate result period 2025-02');
  eq(dep1.periodEndDate, '2025-02-28', 'depreciate result periodEndDate 2025-02-28');
  eq(dep1.processed?.length, 1, 'depreciate A1 processed length 1');
  eq(dep1.skipped?.length, 0, 'depreciate A1 skipped length 0');
  const proc1 = dep1.processed?.[0] ?? {};
  eq(proc1.assetId, S.a1, 'depreciation processed assetId A1');
  eq(proc1.amountUsdCents, 9000, 'depreciation processed amount 9000');
  check(typeof proc1.depreciationId === 'number' && typeof proc1.journalEntryId === 'number', 'depreciation processed ids present');
  check(/^JE-\d{8}-\d{6}$/.test(proc1.entryNo ?? ''), 'depreciation processed entryNo format');
  eq(proc1.entryNo, `JE-20250228-${String(proc1.journalEntryId).padStart(6, '0')}`, 'depreciation entryNo derived from period end date + entry id');
  const depEntry1 = await api('GET', `/api/accounting/journal/${proc1.journalEntryId}`);
  eq(depEntry1.status, 200, 'GET depreciation journal entry → 200');
  assertBalanced(depEntry1.data, 'A1 depreciation 2025-02 entry');
  eq(depEntry1.data?.entryDate, '2025-02-28', 'depreciation entry date last day of period');
  eq(depEntry1.data?.sourceType, 'fixed_asset_depreciation', 'depreciation entry sourceType fixed_asset_depreciation');
  eq(depEntry1.data?.sourceId, proc1.depreciationId, 'depreciation entry sourceId depreciation row id');
  eq(depEntry1.data?.sourceRef, 'V4-FA-1/2025-02', 'depreciation entry sourceRef code/period');
  eq(depEntry1.data?.description, 'إهلاك 2025-02 — جهاز اختبار', 'depreciation entry description');
  expectLines(depEntry1.data, { depreciation_expense: [9000, 0], accum_depreciation: [0, 9000] }, 'A1 depreciation 2025-02');
  const afterDep1 = await getAccountBalanceMap();
  expectDelta(beforeDep1, afterDep1, { depreciation_expense: 9000, accum_depreciation: -9000 }, 'A1 depreciation 2025-02 balance deltas');
  const assetsAfterDep1 = await api('GET', '/api/accounting/fixed-assets');
  eq(assetsAfterDep1.status, 200, 'GET fixed-assets after A1 depreciation → 200');
  const a1AfterDep1 = (assetsAfterDep1.data ?? []).find((a) => a.id === S.a1);
  eq(a1AfterDep1?.accumulatedDepreciationUsdCents, 9000, 'A1 accumulated 9000 after 2025-02');
  eq(a1AfterDep1?.netBookValueUsdCents, 111000, 'A1 netBookValue 111000 after 2025-02');
  eq(a1AfterDep1?.depreciations?.length, 1, 'A1 has 1 depreciation row');
  const depRow1 = a1AfterDep1?.depreciations?.[0];
  eq(depRow1?.id, proc1.depreciationId, 'A1 depreciation row id');
  eq(depRow1?.period, '2025-02', 'A1 depreciation row period');
  eq(depRow1?.amountUsdCents, 9000, 'A1 depreciation row amount 9000');
  eq(depRow1?.journalEntryId, proc1.journalEntryId, 'A1 depreciation row journalEntryId');
  check(typeof depRow1?.createdAt === 'string', 'A1 depreciation row createdAt present');

  // Duplicate same period is skipped and adds no entries.
  const totalBeforeDupDep = (await api('GET', '/api/accounting/journal?limit=1')).data?.total;
  const depDupA1 = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: DEP_P1, assetIds: [S.a1] });
  eq(depDupA1.status, 200, 'depreciate A1 same period again → 200');
  deepEq(depDupA1.data?.processed, [], 'repeat depreciation processed []');
  deepEq(depDupA1.data?.skipped, [{ assetId: S.a1, reason: 'ALREADY_DEPRECIATED' }], 'repeat depreciation skipped ALREADY_DEPRECIATED');
  eq((await api('GET', '/api/accounting/journal?limit=1')).data?.total, totalBeforeDupDep, 'repeat depreciation added no journal entries');

  // A1 second period 2025-03.
  const beforeDep2 = await getAccountBalanceMap();
  const depA1P2 = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: DEP_P2, assetIds: [S.a1] });
  eq(depA1P2.status, 200, 'depreciate A1 period 2025-03 → 200', depA1P2.data);
  eq(depA1P2.data?.periodEndDate, '2025-03-31', '2025-03 periodEndDate 2025-03-31');
  eq(depA1P2.data?.processed?.[0]?.amountUsdCents, 9000, 'A1 2025-03 amount 9000');
  expectDelta(beforeDep2, await getAccountBalanceMap(), { depreciation_expense: 9000, accum_depreciation: -9000 }, 'A1 depreciation 2025-03 balance deltas');
  const a1AfterP2 = ((await api('GET', '/api/accounting/fixed-assets')).data ?? []).find((a) => a.id === S.a1);
  eq(a1AfterP2?.accumulatedDepreciationUsdCents, 18000, 'A1 accumulated 18000 after 2025-03');
  eq(a1AfterP2?.netBookValueUsdCents, 102000, 'A1 netBookValue 102000 after 2025-03');
  eq(a1AfterP2?.depreciations?.length, 2, 'A1 has 2 depreciation rows');
  deepEq((a1AfterP2?.depreciations ?? []).map((d) => d.period), ['2025-02', '2025-03'], 'A1 depreciations sorted period ASC');

  // A1 guards after depreciation.
  const a1PatchFin = await api('PATCH', `/api/accounting/fixed-assets/${S.a1}`, { costUsdCents: 130000 });
  eq(a1PatchFin.status, 409, 'PATCH A1 financial field with depreciation → 409');
  eq(errCode(a1PatchFin), 'ASSET_HAS_DEPRECIATION', 'PATCH A1 financial code ASSET_HAS_DEPRECIATION');
  const a1PatchFunding = await api('PATCH', `/api/accounting/fixed-assets/${S.a1}`, { fundingAccountId: S.acc.cash });
  eq(a1PatchFunding.status, 409, 'PATCH A1 funding field with depreciation → 409');
  eq(errCode(a1PatchFunding), 'ASSET_HAS_DEPRECIATION', 'PATCH A1 funding code ASSET_HAS_DEPRECIATION');
  const beforeA1Notes = await getAccountBalanceMap();
  const totalBeforeA1Notes = (await api('GET', '/api/accounting/journal?limit=1')).data?.total;
  const a1PatchNames = await api('PATCH', `/api/accounting/fixed-assets/${S.a1}`, {
    nameEn: 'V4 Machine Renamed',
    nameAr: 'جهاز اختبار محدث',
    notes: 'after depreciation',
  });
  eq(a1PatchNames.status, 200, 'PATCH A1 names/notes after depreciation → 200', a1PatchNames.data);
  eq(a1PatchNames.data?.nameEn, 'V4 Machine Renamed', 'A1 nameEn updated after depreciation');
  eq(a1PatchNames.data?.nameAr, 'جهاز اختبار محدث', 'A1 nameAr updated after depreciation');
  eq(a1PatchNames.data?.notes, 'after depreciation', 'A1 notes updated after depreciation');
  eq(a1PatchNames.data?.costUsdCents, 120000, 'A1 cost unchanged by allowed patch');
  eq(a1PatchNames.data?.accumulatedDepreciationUsdCents, 18000, 'A1 accumulated unchanged 18000');
  eq((await api('GET', '/api/accounting/journal?limit=1')).data?.total, totalBeforeA1Notes, 'A1 non-financial patch after depreciation added no journal entries');
  expectDelta(beforeA1Notes, await getAccountBalanceMap(), {}, 'A1 non-financial patch after depreciation leaves balances unchanged');
  const a1Del = await api('DELETE', `/api/accounting/fixed-assets/${S.a1}`);
  eq(a1Del.status, 409, 'DELETE A1 with depreciation → 409');
  eq(errCode(a1Del), 'ASSET_HAS_DEPRECIATION', 'DELETE A1 with depreciation code ASSET_HAS_DEPRECIATION');

  // Three-period schedule: 3000, 3000, 3000 reaches salvage 1000 exactly.
  const capP1 = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: DEP_P1, assetIds: [S.aCap] });
  eq(capP1.status, 200, 'depreciate capped asset 2025-02 → 200', capP1.data);
  eq(capP1.data?.processed?.[0]?.amountUsdCents, 3000, 'capped asset 2025-02 amount 3000');
  const capP2 = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: DEP_P2, assetIds: [S.aCap] });
  eq(capP2.status, 200, 'depreciate capped asset 2025-03 → 200', capP2.data);
  eq(capP2.data?.processed?.[0]?.amountUsdCents, 3000, 'capped asset 2025-03 amount 3000');
  const beforeCapP3 = await getAccountBalanceMap();
  const capP3 = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: DEP_P3, assetIds: [S.aCap] });
  eq(capP3.status, 200, 'depreciate capped asset 2025-04 → 200', capP3.data);
  eq(capP3.data?.periodEndDate, '2025-04-30', '2025-04 periodEndDate 2025-04-30');
  eq(capP3.data?.processed?.[0]?.amountUsdCents, 3000, 'capped asset 2025-04 amount 3000 (final scheduled period)');
  expectDelta(beforeCapP3, await getAccountBalanceMap(), { depreciation_expense: 3000, accum_depreciation: -3000 }, 'capped asset 2025-04 balance deltas');
  const capEntry = await api('GET', `/api/accounting/journal/${capP3.data?.processed?.[0]?.journalEntryId}`);
  eq(capEntry.status, 200, 'GET capped asset 2025-04 depreciation entry → 200');
  assertBalanced(capEntry.data, 'capped asset 2025-04 depreciation');
  eq(capEntry.data?.sourceRef, 'V4-FA-CAP/2025-04', 'capped asset 2025-04 entry sourceRef');
  eq(capEntry.data?.description, 'إهلاك 2025-04 — أصل إهلاك', 'capped asset 2025-04 entry description');
  expectLines(capEntry.data, { depreciation_expense: [3000, 0], accum_depreciation: [0, 3000] }, 'capped asset 2025-04');
  const aCapAfter = ((await api('GET', '/api/accounting/fixed-assets')).data ?? []).find((a) => a.id === S.aCap);
  eq(aCapAfter?.accumulatedDepreciationUsdCents, 9000, 'capped asset accumulated 9000');
  eq(aCapAfter?.netBookValueUsdCents, 1000, 'capped asset netBookValue 1000 (= salvage)');
  deepEq(
    (aCapAfter?.depreciations ?? []).map((d) => [d.period, d.amountUsdCents]),
    [['2025-02', 3000], ['2025-03', 3000], ['2025-04', 3000]],
    'capped asset depreciation schedule',
  );
  const capP4 = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: DEP_P4, assetIds: [S.aCap] });
  eq(capP4.status, 200, 'depreciate fully depreciated asset 2025-05 → 200', capP4.data);
  deepEq(capP4.data?.processed, [], 'fully depreciated asset processed []');
  deepEq(capP4.data?.skipped, [{ assetId: S.aCap, reason: 'FULLY_DEPRECIATED' }], 'fully depreciated asset skipped FULLY_DEPRECIATED');

  // Multi-asset skipped reasons: ALREADY_DEPRECIATED / ZERO_AMOUNT / NOT_ACQUIRED_YET.
  const totalBeforeMultiSkip = (await api('GET', '/api/accounting/journal?limit=1')).data?.total;
  const beforeMultiSkip = await getAccountBalanceMap();
  const multiSkip = await api('POST', '/api/accounting/fixed-assets/depreciate', {
    period: DEP_P1,
    assetIds: [S.a1, S.aCap, S.aZero, S.aFuture],
  });
  eq(multiSkip.status, 200, 'multi-asset depreciation all skipped → 200', multiSkip.data);
  deepEq(multiSkip.data?.processed, [], 'multi-asset all skipped processed []');
  const expectedMultiSkip = [
    { assetId: S.a1, reason: 'ALREADY_DEPRECIATED' },
    { assetId: S.aCap, reason: 'ALREADY_DEPRECIATED' },
    { assetId: S.aZero, reason: 'ZERO_AMOUNT' },
    { assetId: S.aFuture, reason: 'NOT_ACQUIRED_YET' },
  ].sort((x, y) => x.assetId - y.assetId);
  deepEq(multiSkip.data?.skipped, expectedMultiSkip, 'multi-asset skipped reasons ALREADY_DEPRECIATED / ZERO_AMOUNT / NOT_ACQUIRED_YET');
  eq((await api('GET', '/api/accounting/journal?limit=1')).data?.total, totalBeforeMultiSkip, 'all-skipped depreciation added no journal entries');
  expectDelta(beforeMultiSkip, await getAccountBalanceMap(), {}, 'all-skipped depreciation leaves balances unchanged');

  // Depreciation validation errors.
  for (const period of ['2025-2', '2025-13', '2025-00', 'abcd', '']) {
    const r = await api('POST', '/api/accounting/fixed-assets/depreciate', { period, assetIds: [S.a1] });
    eq(r.status, 422, `depreciate invalid period "${period}" → 422`);
    eq(errCode(r), 'VALIDATION_ERROR', `depreciate invalid period "${period}" code VALIDATION_ERROR`);
  }
  const depMissingPeriod = await api('POST', '/api/accounting/fixed-assets/depreciate', { assetIds: [S.a1] });
  eq(depMissingPeriod.status, 422, 'depreciate missing period → 422');
  eq(errCode(depMissingPeriod), 'VALIDATION_ERROR', 'depreciate missing period code VALIDATION_ERROR');
  const depFuture = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: '2099-01', assetIds: [S.a1] });
  eq(depFuture.status, 422, 'depreciate future period → 422');
  eq(errCode(depFuture), 'INVALID_PERIOD_FUTURE', 'depreciate future period code INVALID_PERIOD_FUTURE');
  const depMissingAsset = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: DEP_P4, assetIds: [999999] });
  eq(depMissingAsset.status, 404, 'depreciate missing asset id → 404');
  eq(errCode(depMissingAsset), 'ASSET_NOT_FOUND', 'depreciate missing asset code ASSET_NOT_FOUND');
  const depEmptyIds = await api('POST', '/api/accounting/fixed-assets/depreciate', { period: DEP_P4, assetIds: [] });
  eq(depEmptyIds.status, 422, 'depreciate empty assetIds → 422');
  eq(errCode(depEmptyIds), 'VALIDATION_ERROR', 'depreciate empty assetIds code VALIDATION_ERROR');

  // Deletable asset (no depreciation): acquisition reversed on delete.
  const beforeADel = await getAccountBalanceMap();
  const aDelRes = await api('POST', '/api/accounting/fixed-assets', {
    code: 'V4-FA-DEL',
    nameAr: 'أصل للحذف',
    nameEn: 'V4 Deletable Asset',
    purchaseDate: '2025-01-05',
    costUsdCents: 20000,
    salvageUsdCents: 0,
    usefulLifeMonths: 10,
    fundingAccountId: S.acc.cash,
  });
  eq(aDelRes.status, 201, 'create deletable asset → 201', aDelRes.data);
  const aDel = aDelRes.data ?? {};
  S.aDel = aDel.id;
  const afterADelCreate = await getAccountBalanceMap();
  expectDelta(beforeADel, afterADelCreate, { fixed_assets: 20000, cash: -20000 }, 'deletable asset acquisition balance deltas');
  const aDelSrc0 = await sourceEntries('fixed_asset', S.aDel);
  eq(aDelSrc0.active.length, 1, 'deletable asset acquisition active entry');
  const aDelEntry = aDelSrc0.active[0];
  assertBalanced(aDelEntry, 'deletable asset acquisition entry');
  expectLines(aDelEntry, { fixed_assets: [20000, 0], cash: [0, 20000] }, 'deletable asset acquisition');
  const aDelDelete = await api('DELETE', `/api/accounting/fixed-assets/${S.aDel}`);
  eq(aDelDelete.status, 200, 'DELETE asset without depreciation → 200');
  deepEq(aDelDelete.data, { deleted: S.aDel }, 'DELETE asset returns {deleted:id}');
  expectDelta(beforeADel, await getAccountBalanceMap(), {}, 'deletable asset create + delete nets to zero');
  const aDelSrc1 = await sourceEntries('fixed_asset', S.aDel);
  eq(aDelSrc1.active.length, 0, 'deleted asset has no active acquisition entry');
  eq(aDelSrc1.entries.length, 1, 'deleted asset leaves 1 voided acquisition entry');
  eq(aDelSrc1.entries[0]?.voided, true, 'deleted asset acquisition entry voided true');
  const aDelReversal = aDelSrc1.entries[0] ? await findReversalFor(aDelSrc1.entries[0].id) : null;
  check(Boolean(aDelReversal), 'deleted asset acquisition reversal entry exists');
  eq(aDelSrc1.entries[0]?.voidedByEntryId, aDelReversal?.id ?? null, 'deleted asset voidedByEntryId reversal id');
  expectLines(aDelReversal, { fixed_assets: [0, 20000], cash: [20000, 0] }, 'deleted asset acquisition reversal');
  const aDelAgain = await api('DELETE', `/api/accounting/fixed-assets/${S.aDel}`);
  eq(aDelAgain.status, 404, 'DELETE deleted asset again → 404');
  eq(errCode(aDelAgain), 'ASSET_NOT_FOUND', 'DELETE deleted asset code ASSET_NOT_FOUND');
  const aPatchMissing = await api('PATCH', '/api/accounting/fixed-assets/999999', { notes: 'x' });
  eq(aPatchMissing.status, 404, 'PATCH missing asset → 404');
  eq(errCode(aPatchMissing), 'ASSET_NOT_FOUND', 'PATCH missing asset code ASSET_NOT_FOUND');

  // Fixed-asset list filters.
  const remainingAssetIds = [S.a1, S.a2, S.aCap, S.aZero, S.aFuture].sort((a, b) => b - a);
  const assetsAllRes = await api('GET', '/api/accounting/fixed-assets');
  eq(assetsAllRes.status, 200, 'GET fixed-assets list → 200');
  deepEq((assetsAllRes.data ?? []).map((a) => a.id), remainingAssetIds, 'fixed-assets list ordered id DESC and excludes deleted');
  const assetsActiveRes = await api('GET', '/api/accounting/fixed-assets?status=active');
  eq(assetsActiveRes.status, 200, 'GET fixed-assets?status=active → 200');
  deepEq((assetsActiveRes.data ?? []).map((a) => a.id), remainingAssetIds, 'fixed-assets?status=active returns all remaining');
  const assetsDisposedRes = await api('GET', '/api/accounting/fixed-assets?status=disposed');
  eq(assetsDisposedRes.status, 200, 'GET fixed-assets?status=disposed → 200');
  deepEq(assetsDisposedRes.data, [], 'fixed-assets?status=disposed empty');
  const assetsBadStatus = await api('GET', '/api/accounting/fixed-assets?status=bogus');
  eq(assetsBadStatus.status, 422, 'GET fixed-assets?status=bogus → 422');
  eq(errCode(assetsBadStatus), 'VALIDATION_ERROR', 'fixed-assets bad status code VALIDATION_ERROR');
  const assetsQName = await api('GET', '/api/accounting/fixed-assets?q=V4%20Machine%20Renamed');
  deepEq((assetsQName.data ?? []).map((a) => a.id), [S.a1], 'fixed-assets?q matches updated nameEn A1');
  const assetsQCode = await api('GET', '/api/accounting/fixed-assets?q=V4-FA-2');
  deepEq((assetsQCode.data ?? []).map((a) => a.id), [S.a2], 'fixed-assets?q matches code A2');
  const assetsQCat = await api('GET', '/api/accounting/fixed-assets?q=Equipment');
  deepEq((assetsQCat.data ?? []).map((a) => a.id), [S.a1], 'fixed-assets?q matches category A1');
  const assetsQNone = await api('GET', '/api/accounting/fixed-assets?q=zz-no-such-asset-v4');
  eq(assetsQNone.status, 200, 'GET fixed-assets?q unknown → 200');
  deepEq(assetsQNone.data, [], 'fixed-assets?q unknown empty');

  /* ================================================================== */
  section('Reports & summary — trial balance, ledger, statements, cash flow, parties');
  /* ================================================================== */
  const accRes = await api('GET', '/api/accounting/accounts');
  eq(accRes.status, 200, 'GET accounts for reports → 200');
  const accList = accRes.data ?? [];
  eq(accList.length, ACCOUNTS_WITH_V4_ENTRY, 'accounts count 46 (45 seed + V4-ENTRY custom)');
  setAccountIdMap(accList);
  const accById = new Map(accList.map((a) => [a.id, a]));
  const sysByKey = new Map(accList.filter((a) => a.systemKey !== null).map((a) => [a.systemKey, a]));
  const zero = { debit: 0, credit: 0 };

  const allJournal = await fetchAllJournalEntries();
  const totalResNow = await api('GET', '/api/accounting/journal?limit=1');
  eq(totalResNow.status, 200, 'GET journal limit=1 for total → 200');
  const totalEntries = totalResNow.data?.total ?? 0;
  eq(allJournal.entries.length, totalEntries, 'fetched all journal entries across pages equals reported total');
  const journalAll = allJournal.entries;
  const sortDesc = (x, y) => (x.entryDate === y.entryDate ? y.id - x.id : x.entryDate < y.entryDate ? 1 : -1);
  deepEq(
    journalAll.map((e) => e.id),
    [...journalAll].sort(sortDesc).map((e) => e.id),
    'journal pages ordered entry_date DESC, id DESC',
  );
  const activeEntries = journalAll.filter((e) => !e.voided && !e.isReversal);
  const activeSorted = [...activeEntries].sort(sortDesc);

  check(
    journalAll.every(
      (e) =>
        /^JE-\d{8}-\d{6}$/.test(e.entryNo ?? '') &&
        e.entryNo === `JE-${e.entryDate.replace(/-/g, '')}-${String(e.id).padStart(6, '0')}`,
    ),
    'all journal entryNos follow JE-YYYYMMDD-###### from id + entry date',
  );
  eq(new Set(journalAll.map((e) => e.entryNo)).size, journalAll.length, 'journal entryNos unique');
  check(
    journalAll.every((e) => e.totalDebitUsdCents === e.totalCreditUsdCents && e.totalDebitUsdCents > 0),
    'every journal entry (incl voided/reversals) is balanced',
  );
  check(
    journalAll.every((e) =>
      e.lines.every(
        (l) =>
          (l.debitUsdCents > 0 && l.creditUsdCents === 0) ||
          (l.creditUsdCents > 0 && l.debitUsdCents === 0),
      ),
    ),
    'every journal line is single-sided',
  );
  check(
    journalAll.every((e) => {
      const sumD = e.lines.reduce((s, l) => s + l.debitUsdCents, 0);
      const sumC = e.lines.reduce((s, l) => s + l.creditUsdCents, 0);
      return sumD === e.totalDebitUsdCents && sumC === e.totalCreditUsdCents;
    }),
    'every journal entry totalDebit/totalCredit equals sum of its lines',
  );
  const byId = new Map(journalAll.map((e) => [e.id, e]));
  check(
    journalAll.every(
      (e) => e.voided === (e.voidedByEntryId !== null) && e.isReversal === (e.reversesEntryId !== null),
    ),
    'voided/isReversal flags match voidedByEntryId/reversesEntryId presence',
  );
  check(
    journalAll
      .filter((e) => e.voidedByEntryId !== null)
      .every((e) => {
        const rev = byId.get(e.voidedByEntryId);
        return rev && rev.reversesEntryId === e.id && rev.isReversal === true;
      }),
    'voidedByEntryId links to a reversal of the entry',
  );
  check(
    journalAll
      .filter((e) => e.isReversal)
      .every((e) => {
        const orig = byId.get(e.reversesEntryId);
        return orig && orig.voidedByEntryId === e.id;
      }),
    'every reversal points back at the voided original',
  );
  check(
    activeEntries.every((e) => e.entryDate <= bizDate),
    'all active entry dates are on or before store today',
    activeEntries.filter((e) => e.entryDate > bizDate).map((e) => [e.id, e.entryDate]),
  );

  const sums = new Map();
  for (const e of activeEntries) {
    for (const l of e.lines) {
      const cur = sums.get(l.accountId) ?? { debit: 0, credit: 0 };
      cur.debit += l.debitUsdCents;
      cur.credit += l.creditUsdCents;
      sums.set(l.accountId, cur);
    }
  }
  const accBalance = new Map(accList.map((a) => [a.id, (sums.get(a.id) ?? zero).debit - (sums.get(a.id) ?? zero).credit]));
  const mismatchedAccounts = accList.filter((a) => {
    const s = sums.get(a.id) ?? zero;
    return a.debitUsdCents !== s.debit || a.creditUsdCents !== s.credit || a.balanceUsdCents !== s.debit - s.credit;
  });
  check(mismatchedAccounts.length === 0, 'account DTO debit/credit/balance match active journal lines for all accounts', mismatchedAccounts);

  const monthFrom = `${bizDate.slice(0, 7)}-01`;
  const CASH_KEYS = ['cash', 'shamcash', 'bank', 'wallet', 'safe'];
  const CASH_KEY_SET = new Set(CASH_KEYS);

  function buildExpectedSummary(asOf) {
    const inAsOf = activeEntries.filter((e) => e.entryDate <= asOf);
    const sMap = new Map();
    for (const e of inAsOf) {
      for (const l of e.lines) {
        const c = sMap.get(l.accountId) ?? { debit: 0, credit: 0 };
        c.debit += l.debitUsdCents;
        c.credit += l.creditUsdCents;
        sMap.set(l.accountId, c);
      }
    }
    let totalDebit = 0;
    let totalCredit = 0;
    let assets = 0;
    let liabilities = 0;
    let equityAccounts = 0;
    let revenue = 0;
    let expenses = 0;
    const signed = new Map();
    for (const a of accList) {
      const s = sMap.get(a.id) ?? zero;
      const net = s.debit - s.credit;
      signed.set(a.id, net);
      totalDebit += s.debit;
      totalCredit += s.credit;
      if (a.type === 'asset') assets += net;
      else if (a.type === 'liability') liabilities += -net;
      else if (a.type === 'equity') equityAccounts += -net;
      else if (a.type === 'revenue') revenue += -net;
      else if (a.type === 'expense') expenses += net;
    }
    const netIncome = revenue - expenses;
    const totalEquity = equityAccounts + netIncome;
    let mRev = 0;
    let mExp = 0;
    for (const e of activeEntries) {
      if (e.entryDate < monthFrom || e.entryDate > bizDate) continue;
      for (const l of e.lines) {
        const a = accById.get(l.accountId);
        if (!a) continue;
        if (a.type === 'revenue') mRev += l.creditUsdCents - l.debitUsdCents;
        else if (a.type === 'expense') mExp += l.debitUsdCents - l.creditUsdCents;
      }
    }
    const keyBal = (k) => {
      const a = sysByKey.get(k);
      return a ? signed.get(a.id) ?? 0 : 0;
    };
    const cashAndBank = CASH_KEYS.reduce((s, k) => s + keyBal(k), 0);
    const inAsOfSorted = [...inAsOf].sort(sortDesc);
    return {
      asOf,
      currency: 'USD',
      trialBalance: {
        totalDebitUsdCents: totalDebit,
        totalCreditUsdCents: totalCredit,
        balanced: totalDebit === totalCredit,
      },
      assetsUsdCents: assets,
      liabilitiesUsdCents: liabilities,
      equityAccountsUsdCents: equityAccounts,
      currentEarningsUsdCents: netIncome,
      totalEquityUsdCents: totalEquity,
      balanceCheckUsdCents: assets - (liabilities + totalEquity),
      revenueUsdCents: revenue,
      expensesUsdCents: expenses,
      netIncomeUsdCents: netIncome,
      month: {
        from: monthFrom,
        to: bizDate,
        revenueUsdCents: mRev,
        expensesUsdCents: mExp,
        netIncomeUsdCents: mRev - mExp,
      },
      cashAndBankUsdCents: cashAndBank,
      receivablesUsdCents: keyBal('ar'),
      payablesUsdCents: -keyBal('ap'),
      inventoryUsdCents: keyBal('inventory'),
      entriesCount: inAsOf.length,
      accountsCount: accList.length,
      activeAccountsCount: accList.filter((a) => a.active).length,
      recentEntries: inAsOfSorted.slice(0, 5),
      systemBalances: accList
        .filter((a) => a.systemKey !== null)
        .map((a) => ({
          systemKey: a.systemKey,
          accountId: a.id,
          code: a.code,
          nameAr: a.nameAr,
          nameEn: a.nameEn,
          balanceUsdCents: signed.get(a.id) ?? 0,
        })),
    };
  }

  const summaryRes = await api('GET', '/api/accounting/summary');
  eq(summaryRes.status, 200, 'GET /api/accounting/summary → 200');
  const summary = summaryRes.data ?? {};
  const expSummary = buildExpectedSummary(bizDate);
  eq(summary.asOf, bizDate, 'summary asOf store today');
  eq(summary.currency, 'USD', 'summary currency USD');
  eq(summary.trialBalance?.balanced, true, 'summary trialBalance balanced true');
  eq(summary.trialBalance?.totalDebitUsdCents, summary.trialBalance?.totalCreditUsdCents, 'summary trialBalance total debit == total credit');
  eq(summary.balanceCheckUsdCents, 0, 'summary balanceCheckUsdCents 0');
  eq(summary.balanceCheckUsdCents, (summary.assetsUsdCents ?? 0) - ((summary.liabilitiesUsdCents ?? 0) + (summary.totalEquityUsdCents ?? 0)), 'summary balance identity assets - (liabilities + equity)');
  eq(summary.totalEquityUsdCents, (summary.equityAccountsUsdCents ?? 0) + (summary.currentEarningsUsdCents ?? 0), 'summary totalEquity = equity accounts + current earnings');
  eq(summary.netIncomeUsdCents, (summary.revenueUsdCents ?? 0) - (summary.expensesUsdCents ?? 0), 'summary netIncome = revenue - expenses');
  eq(summary.month?.from, monthFrom, 'summary month.from first day of current month');
  eq(summary.month?.to, bizDate, 'summary month.to today');
  eq(summary.month?.netIncomeUsdCents, (summary.month?.revenueUsdCents ?? 0) - (summary.month?.expensesUsdCents ?? 0), 'summary month netIncome identity');
  eq(summary.entriesCount, activeEntries.length, 'summary entriesCount equals active journal entries');
  eq(summary.accountsCount, accList.length, 'summary accountsCount equals accounts list length');
  eq(summary.activeAccountsCount, accList.filter((a) => a.active).length, 'summary activeAccountsCount matches active accounts');
  eq(summary.recentEntries?.length, Math.min(5, activeEntries.length), 'summary recentEntries length min(5, active entries)');
  eq(summary.recentEntries?.length, 5, 'summary recentEntries capped at 5 with full books');
  eq(
    summary.systemBalances?.length,
    SEED_KEYED_ACCOUNT_COUNT,
    'summary systemBalances has 34 keyed system accounts (group headers excluded)',
  );
  check(
    (summary.systemBalances ?? []).every(
      (b, i, arr) => i === 0 || arr[i - 1].code.toLowerCase() <= b.code.toLowerCase(),
    ),
    'summary systemBalances sorted by code',
  );
  check(
    (summary.recentEntries ?? []).every((e) => e.voided === false && e.isReversal === false && Array.isArray(e.lines) && e.lines.length >= 2),
    'summary recentEntries are active DTOs with lines',
  );
  deepEq(summary, expSummary, 'summary DTO fully matches independently computed values from journal + accounts');
  eq(summary.receivablesUsdCents, expSummary.receivablesUsdCents, 'summary receivables matches computed');
  eq(summary.payablesUsdCents, expSummary.payablesUsdCents, 'summary payables matches computed');
  eq(summary.netIncomeUsdCents, expSummary.netIncomeUsdCents, 'summary netIncome matches computed');
  eq(summary.cashAndBankUsdCents, expSummary.cashAndBankUsdCents, 'summary cashAndBank matches computed');
  eq(summary.inventoryUsdCents, expSummary.inventoryUsdCents, 'summary inventory matches computed');

  const summaryEarlyRes = await api('GET', '/api/accounting/summary?asOf=2000-01-01');
  eq(summaryEarlyRes.status, 200, 'GET summary asOf 2000-01-01 → 200');
  deepEq(summaryEarlyRes.data, buildExpectedSummary('2000-01-01'), 'summary asOf 2000-01-01 matches computed (zero balances, month still current)');
  eq(summaryEarlyRes.data?.entriesCount, 0, 'summary early entriesCount 0');
  eq(summaryEarlyRes.data?.assetsUsdCents, 0, 'summary early assets 0');
  eq(summaryEarlyRes.data?.recentEntries?.length, 0, 'summary early recentEntries empty');
  check((summaryEarlyRes.data?.systemBalances ?? []).every((b) => b.balanceUsdCents === 0), 'summary early systemBalances all zero');
  const summaryFutureRes = await api('GET', '/api/accounting/summary?asOf=2999-12-31');
  eq(summaryFutureRes.status, 200, 'GET summary asOf 2999-12-31 → 200');
  deepEq(summaryFutureRes.data, buildExpectedSummary('2999-12-31'), 'summary future asOf matches computed');
  const summaryBadAsOf = await api('GET', '/api/accounting/summary?asOf=not-a-date');
  eq(summaryBadAsOf.status, 422, 'GET summary invalid asOf → 422');
  eq(errCode(summaryBadAsOf), 'VALIDATION_ERROR', 'summary invalid asOf code VALIDATION_ERROR');

  // ---- Trial balance ----
  function buildExpectedTrialBalance(from, to) {
    const per = new Map();
    for (const e of activeEntries) {
      for (const l of e.lines) {
        const p = per.get(l.accountId) ?? { openNet: 0, pd: 0, pc: 0 };
        if (e.entryDate < from) p.openNet += l.debitUsdCents - l.creditUsdCents;
        else if (e.entryDate <= to) {
          p.pd += l.debitUsdCents;
          p.pc += l.creditUsdCents;
        }
        per.set(l.accountId, p);
      }
    }
    const rows = [];
    const totals = {
      openingDebitUsdCents: 0,
      openingCreditUsdCents: 0,
      periodDebitUsdCents: 0,
      periodCreditUsdCents: 0,
      closingDebitUsdCents: 0,
      closingCreditUsdCents: 0,
    };
    for (const a of accList) {
      const p = per.get(a.id) ?? { openNet: 0, pd: 0, pc: 0 };
      const closingNet = p.openNet + p.pd - p.pc;
      if (p.openNet === 0 && p.pd === 0 && p.pc === 0 && closingNet === 0) continue;
      const od = Math.max(p.openNet, 0);
      const oc = Math.max(-p.openNet, 0);
      const cd = Math.max(closingNet, 0);
      const cc = Math.max(-closingNet, 0);
      rows.push({
        accountId: a.id,
        code: a.code,
        nameAr: a.nameAr,
        nameEn: a.nameEn,
        type: a.type,
        openingDebitUsdCents: od,
        openingCreditUsdCents: oc,
        periodDebitUsdCents: p.pd,
        periodCreditUsdCents: p.pc,
        closingDebitUsdCents: cd,
        closingCreditUsdCents: cc,
      });
      totals.openingDebitUsdCents += od;
      totals.openingCreditUsdCents += oc;
      totals.periodDebitUsdCents += p.pd;
      totals.periodCreditUsdCents += p.pc;
      totals.closingDebitUsdCents += cd;
      totals.closingCreditUsdCents += cc;
    }
    const openingBalanced = totals.openingDebitUsdCents === totals.openingCreditUsdCents;
    const periodBalanced = totals.periodDebitUsdCents === totals.periodCreditUsdCents;
    const closingBalanced = totals.closingDebitUsdCents === totals.closingCreditUsdCents;
    return {
      from,
      to,
      rows,
      totals,
      openingBalanced,
      periodBalanced,
      closingBalanced,
      balanced: openingBalanced && periodBalanced && closingBalanced,
    };
  }

  const tbFullRes = await api('GET', `/api/accounting/reports/trial-balance?from=2000-01-01&to=${bizDate}`);
  eq(tbFullRes.status, 200, 'GET trial-balance full range → 200');
  const tbFull = tbFullRes.data ?? {};
  eq(tbFull.from, '2000-01-01', 'trial balance from echo');
  eq(tbFull.to, bizDate, 'trial balance to echo');
  eq(tbFull.balanced, true, 'trial balance balanced true');
  eq(tbFull.openingBalanced, true, 'trial balance openingBalanced true');
  eq(tbFull.periodBalanced, true, 'trial balance periodBalanced true');
  eq(tbFull.closingBalanced, true, 'trial balance closingBalanced true');
  eq(tbFull.totals?.closingDebitUsdCents, tbFull.totals?.closingCreditUsdCents, 'trial balance closing debit == closing credit');
  eq(tbFull.totals?.periodDebitUsdCents, tbFull.totals?.periodCreditUsdCents, 'trial balance period debit == period credit');
  check((tbFull.rows ?? []).every((r, i, arr) => i === 0 || compareCode(arr[i - 1], r) <= 0), 'trial balance rows sorted by code');
  deepEq(tbFull, buildExpectedTrialBalance('2000-01-01', bizDate), 'trial balance full range rows/totals match computed');
  const tbMismatch = (tbFull.rows ?? []).filter((r) => {
    const a = accById.get(r.accountId);
    return !a || r.closingDebitUsdCents - r.closingCreditUsdCents !== a.balanceUsdCents;
  });
  check(tbMismatch.length === 0, 'trial balance closing columns reconcile with account balances', tbMismatch);
  // Closing columns are net positions (per account), so they sum to zero net;
  // summary.trialBalance instead reports all-time gross debit/credit totals.
  eq(
    (tbFull.rows ?? []).reduce((s, r) => s + r.closingDebitUsdCents - r.closingCreditUsdCents, 0),
    0,
    'trial balance closing nets sum to zero',
  );
  eq(
    tbFull.totals?.closingDebitUsdCents,
    (tbFull.rows ?? []).reduce((s, r) => s + r.closingDebitUsdCents, 0),
    'trial balance closing debit total equals sum of row closing debits',
  );
  eq(
    tbFull.totals?.closingCreditUsdCents,
    (tbFull.rows ?? []).reduce((s, r) => s + r.closingCreditUsdCents, 0),
    'trial balance closing credit total equals sum of row closing credits',
  );
  const tbSameDayRes = await api('GET', `/api/accounting/reports/trial-balance?from=${bizDate}&to=${bizDate}`);
  eq(tbSameDayRes.status, 200, 'GET trial-balance single day → 200');
  deepEq(tbSameDayRes.data, buildExpectedTrialBalance(bizDate, bizDate), 'trial balance single-day matches computed');
  eq(tbSameDayRes.data?.balanced, true, 'trial balance single-day balanced');
  const tbDefaultRes = await api('GET', '/api/accounting/reports/trial-balance');
  eq(tbDefaultRes.status, 200, 'GET trial-balance default → 200');
  eq(tbDefaultRes.data?.from, monthFrom, 'trial balance default from month start');
  eq(tbDefaultRes.data?.to, bizDate, 'trial balance default to today');
  eq(tbDefaultRes.data?.balanced, true, 'trial balance default balanced');
  deepEq(tbDefaultRes.data, buildExpectedTrialBalance(monthFrom, bizDate), 'trial balance default range matches computed');
  const tbFromAfter = await api('GET', `/api/accounting/reports/trial-balance?from=${bizDate}&to=2000-01-01`);
  eq(tbFromAfter.status, 422, 'trial-balance from>to → 422');
  eq(errCode(tbFromAfter), 'VALIDATION_ERROR', 'trial-balance from>to code VALIDATION_ERROR');
  const tbBadDate = await api('GET', '/api/accounting/reports/trial-balance?from=2026-02-30');
  eq(tbBadDate.status, 422, 'trial-balance invalid from date → 422');
  eq(errCode(tbBadDate), 'VALIDATION_ERROR', 'trial-balance invalid date code VALIDATION_ERROR');
  const tbBadTo = await api('GET', '/api/accounting/reports/trial-balance?to=bad');
  eq(tbBadTo.status, 422, 'trial-balance invalid to date → 422');
  eq(errCode(tbBadTo), 'VALIDATION_ERROR', 'trial-balance invalid to code VALIDATION_ERROR');

  // ---- Ledger ----
  function buildExpectedLedger(accountId, from, to, partyName) {
    const account = accById.get(accountId);
    const filterParty = typeof partyName === 'string' && partyName.length > 0 ? partyName : null;
    let opening = 0;
    for (const e of activeEntries) {
      if (e.entryDate >= from) continue;
      for (const l of e.lines) {
        if (l.accountId !== accountId) continue;
        if (filterParty !== null && l.partyName !== filterParty) continue;
        opening += l.debitUsdCents - l.creditUsdCents;
      }
    }
    const periodEntries = activeEntries
      .filter((e) => e.entryDate >= from && e.entryDate <= to)
      .sort((a, b) => (a.entryDate === b.entryDate ? a.id - b.id : a.entryDate < b.entryDate ? -1 : 1));
    let running = opening;
    let totalDebit = 0;
    let totalCredit = 0;
    const rows = [];
    for (const e of periodEntries) {
      const entryLines = e.lines
        .filter((l) => l.accountId === accountId && (filterParty === null || l.partyName === filterParty))
        .sort((a, b) => a.id - b.id);
      for (const l of entryLines) {
        running += l.debitUsdCents - l.creditUsdCents;
        totalDebit += l.debitUsdCents;
        totalCredit += l.creditUsdCents;
        rows.push({
          entryId: e.id,
          entryNo: e.entryNo,
          entryDate: e.entryDate,
          description: e.description,
          sourceType: e.sourceType,
          sourceRef: e.sourceRef,
          memo: l.memo,
          partyName: l.partyName,
          debitUsdCents: l.debitUsdCents,
          creditUsdCents: l.creditUsdCents,
          runningBalanceUsdCents: running,
        });
      }
    }
    return {
      account: {
        id: account.id,
        code: account.code,
        nameAr: account.nameAr,
        nameEn: account.nameEn,
        type: account.type,
        systemKey: account.systemKey,
      },
      from,
      to,
      openingBalanceUsdCents: opening,
      rows,
      totals: {
        debitUsdCents: totalDebit,
        creditUsdCents: totalCredit,
        closingBalanceUsdCents: running,
      },
    };
  }

  const ledgerCashRes = await api('GET', `/api/accounting/reports/ledger?accountId=${S.acc.cash}&from=2000-01-01&to=${bizDate}`);
  eq(ledgerCashRes.status, 200, 'GET ledger cash full range → 200');
  const ledgerCash = ledgerCashRes.data ?? {};
  deepEq(
    ledgerCash.account,
    { id: S.acc.cash, code: '1000', nameAr: 'النقدية بالدرج', nameEn: 'Cash on hand', type: 'asset', systemKey: 'cash' },
    'ledger cash account header',
  );
  eq(ledgerCash.openingBalanceUsdCents, 0, 'ledger cash opening 0 for full range');
  eq(ledgerCash.totals?.closingBalanceUsdCents, accById.get(S.acc.cash)?.balanceUsdCents, 'ledger cash closing equals account balance');
  eq(
    ledgerCash.totals?.closingBalanceUsdCents,
    ledgerCash.openingBalanceUsdCents + (ledgerCash.totals?.debitUsdCents ?? 0) - (ledgerCash.totals?.creditUsdCents ?? 0),
    'ledger cash closing = opening + debit - credit',
  );
  check(
    (ledgerCash.rows ?? []).every(
      (r, i, arr) => i === 0 || arr[i - 1].runningBalanceUsdCents + r.debitUsdCents - r.creditUsdCents === r.runningBalanceUsdCents,
    ),
    'ledger cash running balances chain',
  );
  deepEq(ledgerCash, buildExpectedLedger(S.acc.cash, '2000-01-01', bizDate), 'ledger cash full-range rows/totals match computed journal');
  const ledgerCashDayRes = await api('GET', `/api/accounting/reports/ledger?accountId=${S.acc.cash}&from=${bizDate}&to=${bizDate}`);
  eq(ledgerCashDayRes.status, 200, 'GET ledger cash single day → 200');
  deepEq(ledgerCashDayRes.data, buildExpectedLedger(S.acc.cash, bizDate, bizDate), 'ledger cash single-day matches computed');
  eq(ledgerCashDayRes.data?.totals?.closingBalanceUsdCents, accById.get(S.acc.cash)?.balanceUsdCents, 'ledger cash single-day closing equals account balance');
  eq(ledgerCashDayRes.data?.openingBalanceUsdCents, 0, 'ledger cash single-day opening 0 (no cash entries before today)');

  const ledgerArAlphaRes = await api(
    'GET',
    `/api/accounting/reports/ledger?accountId=${S.acc.ar}&from=2000-01-01&to=${bizDate}&partyName=${encodeURIComponent('V4 Customer Alpha')}`,
  );
  eq(ledgerArAlphaRes.status, 200, 'GET ledger AR partyName V4 Customer Alpha → 200', ledgerArAlphaRes.data);
  deepEq(ledgerArAlphaRes.data, buildExpectedLedger(S.acc.ar, '2000-01-01', bizDate, 'V4 Customer Alpha'), 'ledger AR customer-filtered matches computed');
  eq(ledgerArAlphaRes.data?.openingBalanceUsdCents, 0, 'ledger AR customer opening 0');
  eq(ledgerArAlphaRes.data?.rows?.length, 1, 'ledger AR customer has 1 row (M3)');
  eq(ledgerArAlphaRes.data?.rows?.[0]?.debitUsdCents, 2500, 'ledger AR customer row debit 2500');
  eq(ledgerArAlphaRes.data?.rows?.[0]?.runningBalanceUsdCents, 2500, 'ledger AR customer row running 2500');
  eq(ledgerArAlphaRes.data?.totals?.debitUsdCents, 2500, 'ledger AR customer total debit 2500');
  eq(ledgerArAlphaRes.data?.totals?.closingBalanceUsdCents, 2500, 'ledger AR customer closing 2500');

  const ledgerArWalkinRes = await api(
    'GET',
    `/api/accounting/reports/ledger?accountId=${S.acc.ar}&from=2000-01-01&to=${bizDate}&partyName=${encodeURIComponent('V4 Walk-in Customer')}`,
  );
  eq(ledgerArWalkinRes.status, 200, 'GET ledger AR partyName reversed customer → 200');
  deepEq(ledgerArWalkinRes.data, buildExpectedLedger(S.acc.ar, '2000-01-01', bizDate, 'V4 Walk-in Customer'), 'ledger AR reversed-party filtered matches computed (empty)');
  deepEq(ledgerArWalkinRes.data?.rows, [], 'ledger AR excludes reversed manual entry for party');
  eq(ledgerArWalkinRes.data?.totals?.closingBalanceUsdCents, 0, 'ledger reversed party closing 0');

  const ledgerMissingId = await api('GET', '/api/accounting/reports/ledger');
  eq(ledgerMissingId.status, 422, 'ledger missing accountId → 422');
  eq(errCode(ledgerMissingId), 'VALIDATION_ERROR', 'ledger missing accountId code VALIDATION_ERROR');
  const ledgerBadId = await api('GET', '/api/accounting/reports/ledger?accountId=abc');
  eq(ledgerBadId.status, 422, 'ledger invalid accountId → 422');
  eq(errCode(ledgerBadId), 'VALIDATION_ERROR', 'ledger invalid accountId code VALIDATION_ERROR');
  const ledgerUnknown = await api('GET', '/api/accounting/reports/ledger?accountId=999999');
  eq(ledgerUnknown.status, 404, 'ledger unknown account → 404');
  eq(errCode(ledgerUnknown), 'ACCOUNT_NOT_FOUND', 'ledger unknown account code ACCOUNT_NOT_FOUND');
  const ledgerBadRange = await api('GET', `/api/accounting/reports/ledger?accountId=${S.acc.cash}&from=${bizDate}&to=2000-01-01`);
  eq(ledgerBadRange.status, 422, 'ledger from>to → 422');
  eq(errCode(ledgerBadRange), 'VALIDATION_ERROR', 'ledger from>to code VALIDATION_ERROR');

  const ledgerArRes = await api('GET', `/api/accounting/reports/ledger?accountId=${S.acc.ar}&from=2000-01-01&to=${bizDate}`);
  eq(ledgerArRes.status, 200, 'GET ledger AR full → 200');
  deepEq(ledgerArRes.data, buildExpectedLedger(S.acc.ar, '2000-01-01', bizDate), 'ledger AR full matches computed');
  eq(ledgerArRes.data?.totals?.closingBalanceUsdCents, accById.get(S.acc.ar)?.balanceUsdCents, 'ledger AR closing equals AR account balance');
  check(
    !(ledgerArRes.data?.rows ?? []).some((r) => r.partyName === 'V4 Walk-in Customer'),
    'ledger AR excludes reversed manual entry line',
  );

  // ---- Income statement ----
  function buildExpectedIncomeStatement(from, to) {
    const per = new Map();
    for (const e of activeEntries) {
      if (e.entryDate < from || e.entryDate > to) continue;
      for (const l of e.lines) {
        const c = per.get(l.accountId) ?? { debit: 0, credit: 0 };
        c.debit += l.debitUsdCents;
        c.credit += l.creditUsdCents;
        per.set(l.accountId, c);
      }
    }
    const revenue = [];
    const expenses = [];
    let totalRevenue = 0;
    let totalExpenses = 0;
    let cogs = 0;
    for (const a of accList) {
      const p = per.get(a.id);
      if (!p) continue;
      if (a.systemKey === 'cogs') cogs = p.debit - p.credit;
      if (a.type === 'revenue') {
        const amount = p.credit - p.debit;
        if (amount !== 0) {
          revenue.push({ accountId: a.id, code: a.code, nameAr: a.nameAr, nameEn: a.nameEn, amountUsdCents: amount });
          totalRevenue += amount;
        }
      } else if (a.type === 'expense') {
        const amount = p.debit - p.credit;
        if (amount !== 0) {
          expenses.push({ accountId: a.id, code: a.code, nameAr: a.nameAr, nameEn: a.nameEn, amountUsdCents: amount });
          totalExpenses += amount;
        }
      }
    }
    revenue.sort(compareCode);
    expenses.sort(compareCode);
    return {
      from,
      to,
      revenue,
      totalRevenueUsdCents: totalRevenue,
      expenses,
      totalExpensesUsdCents: totalExpenses,
      costOfGoodsUsdCents: cogs,
      grossProfitUsdCents: totalRevenue - cogs,
      netIncomeUsdCents: totalRevenue - totalExpenses,
    };
  }

  const isFullRes = await api('GET', `/api/accounting/reports/income-statement?from=2000-01-01&to=${bizDate}`);
  eq(isFullRes.status, 200, 'GET income-statement full range → 200');
  const isFull = isFullRes.data ?? {};
  deepEq(isFull, buildExpectedIncomeStatement('2000-01-01', bizDate), 'income statement full-range matches computed');
  eq(isFull.grossProfitUsdCents, (isFull.totalRevenueUsdCents ?? 0) - (isFull.costOfGoodsUsdCents ?? 0), 'income statement grossProfit = totalRevenue - cogs');
  eq(isFull.netIncomeUsdCents, (isFull.totalRevenueUsdCents ?? 0) - (isFull.totalExpensesUsdCents ?? 0), 'income statement netIncome = totalRevenue - totalExpenses');
  eq(isFull.totalRevenueUsdCents, summary.revenueUsdCents, 'income statement full totalRevenue equals summary revenue');
  eq(isFull.totalExpensesUsdCents, summary.expensesUsdCents, 'income statement full totalExpenses equals summary expenses');
  eq(isFull.netIncomeUsdCents, summary.netIncomeUsdCents, 'income statement full netIncome equals summary netIncome');
  eq(isFull.costOfGoodsUsdCents, accBalance.get(S.acc.cogs), 'income statement costOfGoods equals COGS account balance');
  check((isFull.revenue ?? []).every((r, i, arr) => i === 0 || compareCode(arr[i - 1], r) <= 0), 'income statement revenue rows sorted by code');
  check((isFull.expenses ?? []).every((r, i, arr) => i === 0 || compareCode(arr[i - 1], r) <= 0), 'income statement expense rows sorted by code');
  check((isFull.revenue ?? []).every((r) => r.amountUsdCents !== 0), 'income statement revenue rows omit zero balances');
  check((isFull.expenses ?? []).every((r) => r.amountUsdCents !== 0), 'income statement expense rows omit zero balances');

  const isDefaultRes = await api('GET', '/api/accounting/reports/income-statement');
  eq(isDefaultRes.status, 200, 'GET income-statement default → 200');
  eq(isDefaultRes.data?.from, monthFrom, 'income statement default from month start');
  eq(isDefaultRes.data?.to, bizDate, 'income statement default to today');
  deepEq(isDefaultRes.data, buildExpectedIncomeStatement(monthFrom, bizDate), 'income statement default range matches computed');
  const isBadRange = await api('GET', `/api/accounting/reports/income-statement?from=${bizDate}&to=2000-01-01`);
  eq(isBadRange.status, 422, 'income-statement from>to → 422');
  eq(errCode(isBadRange), 'VALIDATION_ERROR', 'income-statement from>to code VALIDATION_ERROR');
  const isBadDate = await api('GET', '/api/accounting/reports/income-statement?to=bad');
  eq(isBadDate.status, 422, 'income-statement invalid to date → 422');
  eq(errCode(isBadDate), 'VALIDATION_ERROR', 'income-statement invalid to code VALIDATION_ERROR');

  // ---- Balance sheet ----
  function buildExpectedBalanceSheet(asOf) {
    const per = new Map();
    for (const e of activeEntries) {
      if (e.entryDate > asOf) continue;
      for (const l of e.lines) {
        const c = per.get(l.accountId) ?? { debit: 0, credit: 0 };
        c.debit += l.debitUsdCents;
        c.credit += l.creditUsdCents;
        per.set(l.accountId, c);
      }
    }
    const assets = [];
    const liabilities = [];
    const equity = [];
    let totalAssets = 0;
    let totalLiabilities = 0;
    let equityAccountsTotal = 0;
    let revenueTotal = 0;
    let expenseTotal = 0;
    for (const a of accList) {
      const p = per.get(a.id);
      if (!p) continue;
      const debit = p.debit;
      const credit = p.credit;
      if (a.type === 'asset') {
        const amount = debit - credit;
        if (amount !== 0) {
          assets.push({ accountId: a.id, code: a.code, nameAr: a.nameAr, nameEn: a.nameEn, amountUsdCents: amount });
          totalAssets += amount;
        }
      } else if (a.type === 'liability') {
        const amount = credit - debit;
        if (amount !== 0) {
          liabilities.push({ accountId: a.id, code: a.code, nameAr: a.nameAr, nameEn: a.nameEn, amountUsdCents: amount });
          totalLiabilities += amount;
        }
      } else if (a.type === 'equity') {
        const amount = credit - debit;
        if (amount !== 0) {
          equity.push({ accountId: a.id, code: a.code, nameAr: a.nameAr, nameEn: a.nameEn, amountUsdCents: amount });
          equityAccountsTotal += amount;
        }
      } else if (a.type === 'revenue') revenueTotal += credit - debit;
      else if (a.type === 'expense') expenseTotal += debit - credit;
    }
    assets.sort(compareCode);
    liabilities.sort(compareCode);
    equity.sort(compareCode);
    const currentEarnings = revenueTotal - expenseTotal;
    const totalEquity = equityAccountsTotal + currentEarnings;
    const difference = totalAssets - (totalLiabilities + totalEquity);
    return {
      asOf,
      assets,
      totalAssetsUsdCents: totalAssets,
      liabilities,
      totalLiabilitiesUsdCents: totalLiabilities,
      equity,
      equityAccountsTotalUsdCents: equityAccountsTotal,
      currentEarningsUsdCents: currentEarnings,
      totalEquityUsdCents: totalEquity,
      balanced: difference === 0,
      differenceUsdCents: difference,
    };
  }

  const bsRes = await api('GET', '/api/accounting/reports/balance-sheet');
  eq(bsRes.status, 200, 'GET balance-sheet → 200');
  const bs = bsRes.data ?? {};
  eq(bs.asOf, bizDate, 'balance sheet asOf default today');
  eq(bs.balanced, true, 'balance sheet balanced true');
  eq(bs.differenceUsdCents, 0, 'balance sheet difference 0');
  eq(bs.totalAssetsUsdCents, (bs.totalLiabilitiesUsdCents ?? 0) + (bs.totalEquityUsdCents ?? 0), 'balance sheet assets = liabilities + equity');
  eq(bs.totalEquityUsdCents, (bs.equityAccountsTotalUsdCents ?? 0) + (bs.currentEarningsUsdCents ?? 0), 'balance sheet totalEquity = equity accounts + current earnings');
  eq(bs.totalAssetsUsdCents, summary.assetsUsdCents, 'balance sheet total assets equals summary assets');
  eq(bs.totalLiabilitiesUsdCents, summary.liabilitiesUsdCents, 'balance sheet total liabilities equals summary liabilities');
  eq(bs.totalEquityUsdCents, summary.totalEquityUsdCents, 'balance sheet total equity equals summary total equity');
  eq(bs.currentEarningsUsdCents, summary.netIncomeUsdCents, 'balance sheet current earnings equals summary net income');
  deepEq(bs, buildExpectedBalanceSheet(bizDate), 'balance sheet matches computed from journal + accounts');
  const bsEarlyRes = await api('GET', '/api/accounting/reports/balance-sheet?asOf=2000-01-01');
  eq(bsEarlyRes.status, 200, 'GET balance-sheet asOf 2000-01-01 → 200');
  deepEq(bsEarlyRes.data, buildExpectedBalanceSheet('2000-01-01'), 'balance sheet early asOf matches computed');
  eq(bsEarlyRes.data?.balanced, true, 'balance sheet early balanced true');
  eq(bsEarlyRes.data?.totalAssetsUsdCents, 0, 'balance sheet early total assets 0');
  eq(bsEarlyRes.data?.differenceUsdCents, 0, 'balance sheet early difference 0');
  const bsBadRes = await api('GET', '/api/accounting/reports/balance-sheet?asOf=2026-02-30');
  eq(bsBadRes.status, 422, 'balance-sheet invalid asOf → 422');
  eq(errCode(bsBadRes), 'VALIDATION_ERROR', 'balance-sheet invalid asOf code VALIDATION_ERROR');

  // ---- Cash flow ----
  function buildExpectedCashFlow(from, to) {
    let opening = 0;
    for (const e of activeEntries) {
      if (e.entryDate >= from) continue;
      for (const l of e.lines) {
        const key = accById.get(l.accountId)?.systemKey ?? null;
        if (key && CASH_KEY_SET.has(key)) opening += l.debitUsdCents - l.creditUsdCents;
      }
    }
    const periodEntries = activeEntries.filter((e) => e.entryDate >= from && e.entryDate <= to);
    let operating = 0;
    let investing = 0;
    let financing = 0;
    for (const e of periodEntries) {
      const hasCash = e.lines.some((l) => {
        const key = accById.get(l.accountId)?.systemKey ?? null;
        return key !== null && CASH_KEY_SET.has(key);
      });
      if (!hasCash) continue;
      let delta = 0;
      let hasInvesting = false;
      let hasFinancing = false;
      for (const l of e.lines) {
        const a = accById.get(l.accountId);
        const key = a?.systemKey ?? null;
        if (key && CASH_KEY_SET.has(key)) delta += l.debitUsdCents - l.creditUsdCents;
        if (key === 'fixed_assets' || key === 'accum_depreciation') hasInvesting = true;
        if (a?.type === 'equity') hasFinancing = true;
      }
      if (delta === 0) continue;
      if (hasInvesting) investing += delta;
      else if (hasFinancing) financing += delta;
      else operating += delta;
    }
    const netChange = operating + investing + financing;
    const closing = opening + netChange;
    const cashAccounts = accList
      .filter((a) => a.systemKey !== null && CASH_KEY_SET.has(a.systemKey))
      .map((a) => {
        let balance = 0;
        for (const e of activeEntries) {
          if (e.entryDate > to) continue;
          for (const l of e.lines) {
            if (l.accountId === a.id) balance += l.debitUsdCents - l.creditUsdCents;
          }
        }
        return {
          accountId: a.id,
          systemKey: a.systemKey,
          code: a.code,
          nameAr: a.nameAr,
          nameEn: a.nameEn,
          balanceUsdCents: balance,
        };
      });
    return {
      from,
      to,
      openingCashUsdCents: opening,
      operatingUsdCents: operating,
      investingUsdCents: investing,
      financingUsdCents: financing,
      netChangeUsdCents: netChange,
      closingCashUsdCents: closing,
      cashAccounts,
    };
  }

  const cfRes = await api('GET', `/api/accounting/reports/cash-flow?from=2000-01-01&to=${bizDate}`);
  eq(cfRes.status, 200, 'GET cash-flow full range → 200');
  const cf = cfRes.data ?? {};
  eq(cf.netChangeUsdCents, (cf.operatingUsdCents ?? 0) + (cf.investingUsdCents ?? 0) + (cf.financingUsdCents ?? 0), 'cash flow netChange = operating + investing + financing');
  eq(cf.closingCashUsdCents, (cf.openingCashUsdCents ?? 0) + (cf.netChangeUsdCents ?? 0), 'cash flow closing = opening + netChange');
  eq(cf.closingCashUsdCents, (cf.cashAccounts ?? []).reduce((s, a) => s + a.balanceUsdCents, 0), 'cash flow closing equals sum of cashAccounts balances');
  eq(cf.closingCashUsdCents, summary.cashAndBankUsdCents, 'cash flow closing equals summary cashAndBank');
  eq(cf.openingCashUsdCents, 0, 'cash flow full-range opening 0');
  eq(cf.cashAccounts?.length, 5, 'cash flow lists 5 cash accounts');
  check(cf.investingUsdCents < 0, 'cash flow investing negative (fixed asset purchases funded from bank)', cf.investingUsdCents);
  check(cf.financingUsdCents > 0, 'cash flow financing positive (opening float + owner movements)', cf.financingUsdCents);
  deepEq(cf, buildExpectedCashFlow('2000-01-01', bizDate), 'cash flow full-range matches computed classification');
  const cfDayRes = await api('GET', `/api/accounting/reports/cash-flow?from=${bizDate}&to=${bizDate}`);
  eq(cfDayRes.status, 200, 'GET cash-flow single day → 200');
  deepEq(cfDayRes.data, buildExpectedCashFlow(bizDate, bizDate), 'cash flow single-day matches computed');
  eq(cfDayRes.data?.closingCashUsdCents, summary.cashAndBankUsdCents, 'cash flow single-day closing equals summary cashAndBank');
  const cfDefaultRes = await api('GET', '/api/accounting/reports/cash-flow');
  eq(cfDefaultRes.status, 200, 'GET cash-flow default → 200');
  eq(cfDefaultRes.data?.from, monthFrom, 'cash flow default from month start');
  eq(cfDefaultRes.data?.to, bizDate, 'cash flow default to today');
  deepEq(cfDefaultRes.data, buildExpectedCashFlow(monthFrom, bizDate), 'cash flow default range matches computed');
  const cfBadRes = await api('GET', `/api/accounting/reports/cash-flow?from=${bizDate}&to=2000-01-01`);
  eq(cfBadRes.status, 422, 'cash-flow from>to → 422');
  eq(errCode(cfBadRes), 'VALIDATION_ERROR', 'cash-flow from>to code VALIDATION_ERROR');

  // ---- Parties ----
  function buildExpectedParties(typeFilter) {
    const custMap = new Map();
    const suppMap = new Map();
    for (const e of activeEntries) {
      for (const l of e.lines) {
        const key = accById.get(l.accountId)?.systemKey;
        if (key !== 'ar' && key !== 'ap') continue;
        const name = typeof l.partyName === 'string' ? l.partyName.trim() : '';
        const map = key === 'ar' ? custMap : suppMap;
        const cur = map.get(name) ?? { debit: 0, credit: 0 };
        cur.debit += l.debitUsdCents;
        cur.credit += l.creditUsdCents;
        map.set(name, cur);
      }
    }
    const sortParty = (a, b) => {
      if (b.balanceUsdCents !== a.balanceUsdCents) return b.balanceUsdCents - a.balanceUsdCents;
      const left = a.partyName ?? '';
      const right = b.partyName ?? '';
      return left < right ? -1 : left > right ? 1 : 0;
    };
    const allCustomers = Array.from(custMap.entries())
      .map(([name, v]) => ({
        partyName: name.length > 0 ? name : null,
        debitUsdCents: v.debit,
        creditUsdCents: v.credit,
        balanceUsdCents: v.debit - v.credit,
      }))
      .sort(sortParty);
    const allSuppliers = Array.from(suppMap.entries())
      .map(([name, v]) => ({
        partyName: name.length > 0 ? name : null,
        debitUsdCents: v.debit,
        creditUsdCents: v.credit,
        balanceUsdCents: v.credit - v.debit,
      }))
      .sort(sortParty);
    const customers = typeFilter === 'supplier' ? [] : allCustomers;
    const suppliers = typeFilter === 'customer' ? [] : allSuppliers;
    return {
      asOf: bizDate,
      customers,
      suppliers,
      totalReceivableUsdCents: customers.reduce((s, r) => s + r.balanceUsdCents, 0),
      totalPayableUsdCents: suppliers.reduce((s, r) => s + r.balanceUsdCents, 0),
    };
  }

  const partiesRes = await api('GET', '/api/accounting/reports/parties');
  eq(partiesRes.status, 200, 'GET parties → 200');
  const parties = partiesRes.data ?? {};
  eq(parties.asOf, bizDate, 'parties asOf today');
  deepEq(parties, buildExpectedParties('all'), 'parties report matches computed AR/AP journal grouping');
  const alphaRow = (parties.customers ?? []).find((c) => c.partyName === 'V4 Customer Alpha');
  eq(alphaRow?.debitUsdCents, 2500, 'parties customer V4 Customer Alpha debit 2500');
  eq(alphaRow?.creditUsdCents, 0, 'parties customer V4 Customer Alpha credit 0');
  eq(alphaRow?.balanceUsdCents, 2500, 'parties customer V4 Customer Alpha balance 2500');
  check(!(parties.customers ?? []).some((c) => c.partyName === 'V4 Walk-in Customer'), 'parties customers exclude reversed manual AR party');
  const chequeCustRow = (parties.customers ?? []).find((c) => c.partyName === 'V4 Cheque Customer');
  eq(chequeCustRow?.balanceUsdCents, -5000, 'parties customer V4 Cheque Customer balance -5000 (cleared incoming cheque)');
  const supplierRow = (parties.suppliers ?? []).find((s) => s.partyName === 'V4 Supplier One');
  check(Boolean(supplierRow), 'parties suppliers include V4 Supplier One');
  eq(supplierRow?.creditUsdCents, 11000, 'parties supplier V4 Supplier One credit 11000');
  eq(supplierRow?.debitUsdCents, 3500, 'parties supplier V4 Supplier One debit 3500');
  eq(supplierRow?.balanceUsdCents, 7500, 'parties supplier V4 Supplier One balance payable 7500');
  eq(supplierRow?.balanceUsdCents, (supplierRow?.creditUsdCents ?? 0) - (supplierRow?.debitUsdCents ?? 0), 'parties supplier balance = credit - debit');
  eq(parties.totalReceivableUsdCents, summary.receivablesUsdCents, 'parties totalReceivable equals summary receivables');
  eq(parties.totalPayableUsdCents, summary.payablesUsdCents, 'parties totalPayable equals summary payables');
  eq(parties.totalReceivableUsdCents, (parties.customers ?? []).reduce((s, c) => s + c.balanceUsdCents, 0), 'parties totalReceivable = sum customer balances');
  eq(parties.totalPayableUsdCents, (parties.suppliers ?? []).reduce((s, c) => s + c.balanceUsdCents, 0), 'parties totalPayable = sum supplier balances');
  const partiesCustRes = await api('GET', '/api/accounting/reports/parties?type=customer');
  eq(partiesCustRes.status, 200, 'GET parties?type=customer → 200');
  deepEq(partiesCustRes.data, buildExpectedParties('customer'), 'parties type=customer matches computed');
  eq(partiesCustRes.data?.totalPayableUsdCents, 0, 'parties type=customer totalPayable 0');
  deepEq(partiesCustRes.data?.suppliers, [], 'parties type=customer suppliers []');
  const partiesSuppRes = await api('GET', '/api/accounting/reports/parties?type=supplier');
  eq(partiesSuppRes.status, 200, 'GET parties?type=supplier → 200');
  deepEq(partiesSuppRes.data, buildExpectedParties('supplier'), 'parties type=supplier matches computed');
  eq(partiesSuppRes.data?.totalReceivableUsdCents, 0, 'parties type=supplier totalReceivable 0');
  deepEq(partiesSuppRes.data?.customers, [], 'parties type=supplier customers []');
  const partiesBadRes = await api('GET', '/api/accounting/reports/parties?type=bogus');
  eq(partiesBadRes.status, 422, 'parties?type=bogus → 422');
  eq(errCode(partiesBadRes), 'VALIDATION_ERROR', 'parties bad type code VALIDATION_ERROR');

  // ---- Unknown reports, sync idempotency ----
  const unknownReport = await api('GET', '/api/accounting/reports/does-not-exist');
  eq(unknownReport.status, 404, 'GET unknown report → 404');
  eq(errCode(unknownReport), 'NOT_FOUND', 'unknown report code NOT_FOUND');
  const nestedReport = await api('GET', '/api/accounting/reports/foo/bar');
  eq(nestedReport.status, 404, 'GET nested report path → 404');
  eq(errCode(nestedReport), 'NOT_FOUND', 'nested report path code NOT_FOUND');
  const emptyReport = await api('GET', '/api/accounting/reports/');
  eq(emptyReport.status, 404, 'GET /api/accounting/reports/ empty path → 404');
  const unknownAccRoute = await api('GET', '/api/accounting/does-not-exist');
  eq(unknownAccRoute.status, 404, 'GET unknown /api/accounting route → 404');
  eq(errCode(unknownAccRoute), 'NOT_FOUND', 'unknown /api/accounting route code NOT_FOUND');

  const syncAfterAll = await api('POST', '/api/accounting/sync');
  eq(syncAfterAll.status, 200, 'POST sync after all flows → 200');
  eq(syncAfterAll.data?.ok, true, 'sync after all flows ok true');
  eq(syncAfterAll.data?.posted, 0, 'sync after all flows posted 0 (hooks posted immediately)');
  eq(syncAfterAll.data?.skipped, 0, 'sync after all flows skipped 0');
  eq(syncAfterAll.data?.entriesCount, totalEntries, 'sync after all flows entriesCount equals journal total');
  const syncAfterAll2 = await api('POST', '/api/accounting/sync');
  eq(syncAfterAll2.status, 200, 'second sync after all flows → 200');
  eq(syncAfterAll2.data?.posted, 0, 'second sync posted 0');
  eq(syncAfterAll2.data?.entriesCount, syncAfterAll.data?.entriesCount, 'second sync entriesCount unchanged');
  eq(
    (await api('GET', '/api/accounting/journal?limit=1')).data?.total,
    totalEntries,
    'sync calls added no journal entries (idempotent)',
  );

  /* ================================================================== */
  section('Manager mutations — accounts, journal, cheques, assets, sync');
  /* ================================================================== */
  const beforeMgr = await getAccountBalanceMap();
  const mgrAccRes = await api(
    'POST',
    '/api/accounting/accounts',
    { code: 'V4-MGR', nameAr: 'حساب مدير', nameEn: 'V4 Manager Account', type: 'expense' },
    { cookie: cookies.manager },
  );
  eq(mgrAccRes.status, 201, 'manager POST account → 201', mgrAccRes.data);
  const mgrAccId = mgrAccRes.data?.id;
  const mgrAccPatch = await api(
    'PATCH',
    `/api/accounting/accounts/${mgrAccId}`,
    { nameEn: 'V4 Manager Account Edited' },
    { cookie: cookies.manager },
  );
  eq(mgrAccPatch.status, 200, 'manager PATCH account → 200');
  eq(mgrAccPatch.data?.nameEn, 'V4 Manager Account Edited', 'manager PATCH account nameEn updated');
  const mgrAccDel = await api('DELETE', `/api/accounting/accounts/${mgrAccId}`, undefined, { cookie: cookies.manager });
  eq(mgrAccDel.status, 200, 'manager DELETE account → 200');
  deepEq(mgrAccDel.data, { deleted: mgrAccId }, 'manager DELETE account returns {deleted:id}');
  expectDelta(beforeMgr, await getAccountBalanceMap(), {}, 'manager account CRUD leaves balances unchanged');

  const mgrJournalRes = await api(
    'POST',
    '/api/accounting/journal',
    {
      entryDate: bizDate,
      description: 'V4 manager manual entry',
      lines: [
        { accountId: S.acc.cash, debitUsdCents: 100 },
        { accountId: S.acc.capital, creditUsdCents: 100 },
      ],
    },
    { cookie: cookies.manager },
  );
  eq(mgrJournalRes.status, 201, 'manager POST manual journal → 201', mgrJournalRes.data);
  const mgrEntryId = mgrJournalRes.data?.id;
  eq(mgrJournalRes.data?.createdBy, 'v4mgr', 'manager manual journal createdBy v4mgr');
  eq(mgrJournalRes.data?.totalDebitUsdCents, 100, 'manager manual journal totalDebit 100');
  assertBalanced(mgrJournalRes.data, 'manager manual journal');
  const mgrJournalRevRes = await api(
    'POST',
    `/api/accounting/journal/${mgrEntryId}/reverse`,
    { entryDate: bizDate, reason: 'manager flip' },
    { cookie: cookies.manager },
  );
  eq(mgrJournalRevRes.status, 201, 'manager reverse manual journal → 201', mgrJournalRevRes.data);
  eq(mgrJournalRevRes.data?.reversesEntryId, mgrEntryId, 'manager reversal reversesEntryId manager entry');
  eq(mgrJournalRevRes.data?.createdBy, 'v4mgr', 'manager reversal createdBy v4mgr');
  assertBalanced(mgrJournalRevRes.data, 'manager journal reversal');
  expectDelta(beforeMgr, await getAccountBalanceMap(), {}, 'manager journal create + reverse nets to zero');

  const mgrChequeRes = await api(
    'POST',
    '/api/accounting/cheques',
    {
      chequeNo: 'V4-MGR-CHQ',
      direction: 'incoming',
      partyName: 'V4 Manager Party',
      currency: 'USD',
      amountMinor: 100,
      amountUsdCents: 100,
      dueDate: bizDate,
    },
    { cookie: cookies.manager },
  );
  eq(mgrChequeRes.status, 201, 'manager POST cheque → 201', mgrChequeRes.data);
  eq(mgrChequeRes.data?.createdBy, 'v4mgr', 'manager cheque createdBy v4mgr');
  const mgrChequeDel = await api(
    'DELETE',
    `/api/accounting/cheques/${mgrChequeRes.data?.id}`,
    undefined,
    { cookie: cookies.manager },
  );
  eq(mgrChequeDel.status, 200, 'manager DELETE pending cheque → 200');
  deepEq(mgrChequeDel.data, { deleted: mgrChequeRes.data?.id }, 'manager DELETE cheque returns {deleted:id}');

  const mgrAssetRes = await api(
    'POST',
    '/api/accounting/fixed-assets',
    {
      code: 'V4-MGR-FA',
      nameAr: 'أصل مدير',
      nameEn: 'V4 Manager Asset',
      purchaseDate: '2025-01-10',
      costUsdCents: 1000,
      salvageUsdCents: 0,
      usefulLifeMonths: 10,
      fundingAccountId: S.acc.bank,
    },
    { cookie: cookies.manager },
  );
  eq(mgrAssetRes.status, 201, 'manager POST fixed asset → 201', mgrAssetRes.data);
  eq(mgrAssetRes.data?.createdBy, 'v4mgr', 'manager asset createdBy v4mgr');
  const mgrAssetSrc = await sourceEntries('fixed_asset', mgrAssetRes.data?.id);
  eq(mgrAssetSrc.active.length, 1, 'manager asset acquisition entry active');
  const mgrAssetDel = await api(
    'DELETE',
    `/api/accounting/fixed-assets/${mgrAssetRes.data?.id}`,
    undefined,
    { cookie: cookies.manager },
  );
  eq(mgrAssetDel.status, 200, 'manager DELETE fixed asset → 200');
  deepEq(mgrAssetDel.data, { deleted: mgrAssetRes.data?.id }, 'manager DELETE asset returns {deleted:id}');
  eq(
    (await sourceEntries('fixed_asset', mgrAssetRes.data?.id)).active.length,
    0,
    'manager deleted asset has no active acquisition entry',
  );
  expectDelta(beforeMgr, await getAccountBalanceMap(), {}, 'manager mutations across modules net to zero balances');

  const mgrSync = await api('POST', '/api/accounting/sync', undefined, { cookie: cookies.manager });
  eq(mgrSync.status, 200, 'manager POST sync → 200');
  eq(mgrSync.data?.ok, true, 'manager sync ok true');
  eq(mgrSync.data?.posted, 0, 'manager sync posted 0');
  check(typeof mgrSync.data?.entriesCount === 'number', 'manager sync entriesCount number');

  /* ================================================================== */
  section('Audit — rows for accounting mutations & sync');
  /* ================================================================== */
  const auditActions = [
    'account.create',
    'account.update',
    'account.delete',
    'journal.create',
    'journal.reverse',
    'cheque.create',
    'cheque.update',
    'cheque.status',
    'cheque.delete',
    'fixed_asset.create',
    'fixed_asset.update',
    'fixed_asset.depreciate',
    'fixed_asset.delete',
    'accounting.sync',
  ];
  const auditByAction = new Map();
  for (const action of auditActions) {
    const r = await api('GET', `/api/audit?action=${encodeURIComponent(action)}&limit=200`);
    eq(r.status, 200, `GET /api/audit?action=${action} → 200`);
    const rows = Array.isArray(r.data) ? r.data : [];
    check(rows.length >= 1, `audit rows exist for ${action}`, { count: rows.length });
    check(rows.every((row) => row.action === action), `audit action filter only returns ${action}`);
    auditByAction.set(action, rows);
  }
  const accCreateOwner = (auditByAction.get('account.create') ?? []).find((r) => r.after?.code === 'V4-ENTRY');
  check(Boolean(accCreateOwner), 'audit account.create row for V4-ENTRY');
  eq(accCreateOwner?.entityType, 'account', 'account.create entityType account');
  eq(accCreateOwner?.username, OWNER_USER, 'account.create username owner');
  eq(accCreateOwner?.after?.nameEn, 'V4 Entry Account', 'account.create after.nameEn');
  const accCreateMgr = (auditByAction.get('account.create') ?? []).find((r) => r.after?.code === 'V4-MGR');
  check(Boolean(accCreateMgr), 'audit account.create row for manager-created V4-MGR');
  eq(accCreateMgr?.username, 'v4mgr', 'manager account.create username v4mgr');
  const accUpdateE1 = (auditByAction.get('account.update') ?? []).find((r) => String(r.entityId) === String(S.e1Id));
  check(Boolean(accUpdateE1), 'audit account.update row for V4-ENTRY');
  eq(accUpdateE1?.before?.nameEn, 'V4 Entry Account', 'account.update before.nameEn');
  eq(accUpdateE1?.after?.nameEn, 'V4 Entry Renamed', 'account.update after.nameEn');
  const accDeleteRow = (auditByAction.get('account.delete') ?? []).find((r) => r.before?.code === 'V4-EXP-2');
  check(Boolean(accDeleteRow), 'audit account.delete row for custom account A');
  eq(accDeleteRow?.username, OWNER_USER, 'account.delete username owner');

  const journalCreateM1 = (auditByAction.get('journal.create') ?? []).find((r) => r.entityId === String(S.m1));
  check(Boolean(journalCreateM1), 'audit journal.create row for manual M1');
  eq(journalCreateM1?.entityType, 'journal_entry', 'journal.create entityType journal_entry');
  eq(journalCreateM1?.username, OWNER_USER, 'journal.create username owner');
  eq(journalCreateM1?.after?.entryNo, m1.entryNo, 'journal.create after.entryNo');
  const journalCreateMgr = (auditByAction.get('journal.create') ?? []).find((r) => r.entityId === String(mgrEntryId));
  check(Boolean(journalCreateMgr), 'audit journal.create row for manager manual entry');
  eq(journalCreateMgr?.username, 'v4mgr', 'manager journal.create username v4mgr');
  const journalRevM1 = (auditByAction.get('journal.reverse') ?? []).find((r) => r.metadata?.reversedEntryId === S.m1);
  check(Boolean(journalRevM1), 'audit journal.reverse row for M1');
  eq(journalRevM1?.username, OWNER_USER, 'journal.reverse username owner');
  eq(journalRevM1?.metadata?.reason, 'duplicate entry', 'journal.reverse metadata.reason');

  const chequeUpdateC1 = (auditByAction.get('cheque.update') ?? []).filter((r) => String(r.entityId) === String(S.c1));
  check(chequeUpdateC1.length >= 1, 'audit cheque.update rows for C1', chequeUpdateC1.length);
  const c1BankPatchAudit = chequeUpdateC1.find((r) => r.after?.bankName === 'Bank B');
  check(Boolean(c1BankPatchAudit), 'audit cheque.update row records bank change');
  eq(c1BankPatchAudit?.before?.bankName, 'Bank A', 'cheque.update before.bankName Bank A');
  eq(c1BankPatchAudit?.after?.bankName, 'Bank B', 'cheque.update after.bankName Bank B');
  eq(c1BankPatchAudit?.username, OWNER_USER, 'cheque.update username owner');
  const chequeStatusRows = (auditByAction.get('cheque.status') ?? []).filter((r) => String(r.entityId) === String(S.c1));
  check(chequeStatusRows.length >= 4, 'audit cheque.status rows for C1 lifecycle', chequeStatusRows.length);
  const bounceAudit = chequeStatusRows.find((r) => r.metadata?.from === 'cleared' && r.metadata?.to === 'bounced');
  check(Boolean(bounceAudit), 'audit cheque.status row cleared→bounced');
  eq(bounceAudit?.before?.status, 'cleared', 'cheque.status bounce before.status cleared');
  eq(bounceAudit?.after?.status, 'bounced', 'cheque.status bounce after.status bounced');
  check(typeof bounceAudit?.metadata?.journalEntryId === 'number', 'cheque.status bounce metadata.journalEntryId number');
  const chequeDeleteRow = (auditByAction.get('cheque.delete') ?? []).find((r) => String(r.entityId) === String(S.c2));
  check(Boolean(chequeDeleteRow), 'audit cheque.delete row for C2');
  eq(chequeDeleteRow?.before?.chequeNo, 'V4-CHQ-IN-2', 'cheque.delete before.chequeNo');

  const assetCreateA1Audit = (auditByAction.get('fixed_asset.create') ?? []).find((r) => r.after?.code === 'V4-FA-1');
  check(Boolean(assetCreateA1Audit), 'audit fixed_asset.create row for A1');
  eq(assetCreateA1Audit?.after?.costUsdCents, 120000, 'fixed_asset.create after.costUsdCents 120000');
  eq(assetCreateA1Audit?.username, OWNER_USER, 'fixed_asset.create username owner');
  const assetUpdateA2 = (auditByAction.get('fixed_asset.update') ?? []).filter((r) => String(r.entityId) === String(S.a2));
  const a2FinAudit = assetUpdateA2.find((r) => r.metadata?.financialChanged === true);
  check(Boolean(a2FinAudit), 'audit fixed_asset.update financialChanged true for A2');
  eq(a2FinAudit?.before?.costUsdCents, 60000, 'fixed_asset.update before.costUsdCents 60000');
  eq(a2FinAudit?.after?.costUsdCents, 80000, 'fixed_asset.update after.costUsdCents 80000');
  const depAuditRows = auditByAction.get('fixed_asset.depreciate') ?? [];
  const depAuditA1 = depAuditRows.find(
    (r) =>
      r.metadata?.period === '2025-02' &&
      Array.isArray(r.metadata?.processed) &&
      r.metadata.processed.some((p) => p.assetId === S.a1),
  );
  check(Boolean(depAuditA1), 'audit fixed_asset.depreciate row for A1 2025-02');
  eq(depAuditA1?.metadata?.processedCount, 1, 'fixed_asset.depreciate processedCount 1');
  eq(depAuditA1?.metadata?.skippedCount, 0, 'fixed_asset.depreciate skippedCount 0');
  eq(depAuditA1?.metadata?.totalAmountUsdCents, 9000, 'fixed_asset.depreciate totalAmountUsdCents 9000');
  const assetDeleteRow = (auditByAction.get('fixed_asset.delete') ?? []).find((r) => String(r.entityId) === String(S.aDel));
  check(Boolean(assetDeleteRow), 'audit fixed_asset.delete row for deleted asset');
  eq(assetDeleteRow?.before?.code, 'V4-FA-DEL', 'fixed_asset.delete before.code V4-FA-DEL');
  const syncAuditRows = auditByAction.get('accounting.sync') ?? [];
  check(
    syncAuditRows.some((r) => r.metadata?.posted === 0 && r.metadata?.skipped === 0),
    'audit accounting.sync row with posted 0 skipped 0',
  );
  check(
    syncAuditRows.every((r) => r.entityType === 'accounting' && r.entityId === 'sync' && typeof r.metadata?.entriesCount === 'number'),
    'accounting.sync rows carry entity accounting/sync + entriesCount',
  );

  /* ================================================================== */
  section('Final invariants — sync, DB integrity, legacy smoke');
  /* ================================================================== */
  const finalSync = await api('POST', '/api/accounting/sync');
  eq(finalSync.status, 200, 'final sync → 200');
  eq(finalSync.data?.ok, true, 'final sync ok true');
  eq(finalSync.data?.posted, 0, 'final sync posted 0');
  eq(finalSync.data?.skipped, 0, 'final sync skipped 0');
  const allJournalFinal = await fetchAllJournalEntries();
  const finalTotalRes = await api('GET', '/api/accounting/journal?limit=1');
  eq(finalTotalRes.status, 200, 'final journal limit=1 → 200');
  eq(allJournalFinal.entries.length, finalTotalRes.data?.total, 'final fetched journal total matches');
  eq(allJournalFinal.entries.length, finalSync.data?.entriesCount, 'final sync entriesCount matches journal total');
  const dupSource = new Map();
  for (const e of allJournalFinal.entries) {
    if (e.sourceType === null || e.isReversal || e.voided) continue;
    const key = `${e.sourceType}:${e.sourceId}`;
    dupSource.set(key, (dupSource.get(key) ?? 0) + 1);
  }
  const dups = [...dupSource.entries()].filter(([, n]) => n > 1);
  check(dups.length === 0, 'no duplicate active source entries', dups);
  const finalSummaryRes = await api('GET', '/api/accounting/summary');
  eq(finalSummaryRes.status, 200, 'final summary → 200');
  eq(finalSummaryRes.data?.trialBalance?.balanced, true, 'final summary trial balance balanced');
  eq(finalSummaryRes.data?.balanceCheckUsdCents, 0, 'final summary balance check 0');
  eq(
    finalSummaryRes.data?.trialBalance?.totalDebitUsdCents,
    finalSummaryRes.data?.trialBalance?.totalCreditUsdCents,
    'final summary trial debit == credit',
  );
  const finalBsRes = await api('GET', '/api/accounting/reports/balance-sheet');
  eq(finalBsRes.status, 200, 'final balance sheet → 200');
  eq(finalBsRes.data?.balanced, true, 'final balance sheet balanced');
  eq(finalBsRes.data?.differenceUsdCents, 0, 'final balance sheet difference 0');
  const finalTbRes = await api('GET', '/api/accounting/reports/trial-balance?from=2000-01-01&to=2999-12-31');
  eq(finalTbRes.status, 200, 'final trial balance → 200');
  eq(finalTbRes.data?.balanced, true, 'final trial balance balanced');
  eq(finalTbRes.data?.totals?.closingDebitUsdCents, finalTbRes.data?.totals?.closingCreditUsdCents, 'final trial balance closing debit == credit');

  // Read-only DB assertions (temp DB only).
  {
    const db = new DatabaseSync(started.dbPath, { readOnly: true });
    try {
      const fk = db.prepare('PRAGMA foreign_key_check').all();
      check(fk.length === 0, 'PRAGMA foreign_key_check clean', fk);
      const integrity = db.prepare('PRAGMA integrity_check').all();
      eq(integrity[0]?.integrity_check, 'ok', 'PRAGMA integrity_check ok');
      const migNames = db.prepare('SELECT name FROM _migrations ORDER BY name').all().map((r) => r.name);
      check(migNames.includes('0018_accounting.sql'), 'migration 0018_accounting.sql recorded once');
      check(migNames.includes('0019_cheques_fixed_assets.sql'), 'migration 0019_cheques_fixed_assets.sql recorded once');
      const accCountRow = db.prepare('SELECT COUNT(*) AS n FROM accounts').get();
      const sysCountRow = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE is_system = 1').get();
      const groupCountRow = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE is_group = 1').get();
      eq(Number(accCountRow?.n), ACCOUNTS_WITH_V4_ENTRY, 'DB accounts count 46 (45 seed + V4-ENTRY)');
      eq(Number(sysCountRow?.n), SEED_ACCOUNT_COUNT, 'DB system accounts count 45 (incl. 11 group headers)');
      eq(Number(groupCountRow?.n), SEED_GROUP_ACCOUNT_COUNT, 'DB group header accounts count 11');
      eq(
        Number(db.prepare('SELECT COUNT(DISTINCT system_key) AS n FROM accounts WHERE system_key IS NOT NULL').get()?.n),
        SEED_KEYED_ACCOUNT_COUNT,
        'DB distinct system keys 34',
      );
      eq(
        Number(db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE system_key IS NOT NULL').get()?.n),
        SEED_KEYED_ACCOUNT_COUNT,
        'DB keyed accounts count 34',
      );
      const dbEntries = db
        .prepare(
          `SELECT e.id, e.entry_no, e.entry_date, e.source_type, e.source_id,
                  e.reverses_entry_id, e.voided_by_entry_id,
                  COALESCE(SUM(l.debit_usd_cents), 0) AS d,
                  COALESCE(SUM(l.credit_usd_cents), 0) AS c,
                  COUNT(l.id) AS line_count
             FROM journal_entries e
             LEFT JOIN journal_lines l ON l.entry_id = e.id
            GROUP BY e.id
            ORDER BY e.id`,
        )
        .all();
      eq(dbEntries.length, allJournalFinal.entries.length, 'DB journal_entries count equals API journal total');
      const badEntries = dbEntries.filter((r) => !(r.line_count >= 2 && r.d === r.c && r.d > 0));
      check(badEntries.length === 0, 'every DB entry has >=2 lines and debit == credit > 0', badEntries);
      const badNo = dbEntries.filter(
        (r) => r.entry_no !== `JE-${String(r.entry_date).replace(/-/g, '')}-${String(r.id).padStart(6, '0')}`,
      );
      check(badNo.length === 0, 'DB entry_no matches JE-entry_date-id for every entry', badNo);
      const globalSums = db
        .prepare('SELECT COALESCE(SUM(debit_usd_cents), 0) AS d, COALESCE(SUM(credit_usd_cents), 0) AS c FROM journal_lines')
        .get();
      eq(Number(globalSums?.d), Number(globalSums?.c), 'DB global journal_lines SUM(debit) == SUM(credit)');
      const activeDupes = db
        .prepare(
          `SELECT source_type, source_id, COUNT(*) AS n
             FROM journal_entries
            WHERE source_type IS NOT NULL AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL
            GROUP BY source_type, source_id
           HAVING COUNT(*) > 1`,
        )
        .all();
      eq(activeDupes.length, 0, 'DB no duplicate active source entries');
      const voidedRows = db
        .prepare(
          `SELECT e.id, e.voided_by_entry_id, r.reverses_entry_id, r.voided_by_entry_id AS r_voided
             FROM journal_entries e
             LEFT JOIN journal_entries r ON r.id = e.voided_by_entry_id
            WHERE e.voided_by_entry_id IS NOT NULL`,
        )
        .all();
      check(voidedRows.length > 0, 'DB has voided entries linked to reversals', voidedRows.length);
      const badVoided = voidedRows.filter((r) => r.reverses_entry_id !== r.id || r.r_voided !== null);
      check(badVoided.length === 0, 'DB every voided entry points at a valid reversal of itself', badVoided);
      const reversalRows = db
        .prepare(
          `SELECT r.id, r.reverses_entry_id, o.voided_by_entry_id
             FROM journal_entries r
             JOIN journal_entries o ON o.id = r.reverses_entry_id
            WHERE r.reverses_entry_id IS NOT NULL`,
        )
        .all();
      eq(reversalRows.length, voidedRows.length, 'DB reversal count equals voided entry count');
      const badReversals = reversalRows.filter((r) => r.voided_by_entry_id !== r.id);
      check(badReversals.length === 0, 'DB every reversal is linked back from the voided original', badReversals);
      eq(
        Number(
          db
            .prepare(
              'SELECT COUNT(*) AS n FROM journal_lines WHERE NOT ((debit_usd_cents > 0 AND credit_usd_cents = 0) OR (credit_usd_cents > 0 AND debit_usd_cents = 0))',
            )
            .get()?.n,
        ),
        0,
        'DB no line has both/neither debit and credit',
      );
      eq(Number(db.prepare('SELECT COUNT(*) AS n FROM cheques').get()?.n), 2, 'DB cheques count 2 (C1 + C3 cleared remain)');
      eq(Number(db.prepare('SELECT COUNT(*) AS n FROM fixed_assets').get()?.n), 5, 'DB fixed_assets count 5');
      eq(Number(db.prepare('SELECT COUNT(*) AS n FROM fixed_asset_depreciations').get()?.n), 5, 'DB fixed_asset_depreciations count 5');
      const assetDepTotal = db
        .prepare('SELECT COALESCE(SUM(accumulated_depreciation_usd_cents), 0) AS n FROM fixed_assets')
        .get();
      eq(Number(assetDepTotal?.n), 18000 + 9000, 'DB accumulated depreciation matches A1 + three-period asset totals');
    } finally {
      db.close();
    }
  }

  // Legacy smoke checks.
  eq((await api('GET', '/api/health')).data?.ok, true, 'legacy health still ok');
  eq((await api('GET', '/api/auth/me')).data?.username, OWNER_USER, 'legacy auth/me still owner');
  const prodFinal = await api('GET', '/api/products?active=all');
  eq(prodFinal.status, 200, 'legacy GET products → 200');
  check(Array.isArray(prodFinal.data) && prodFinal.data.some((p) => p.id === S.pSale), 'legacy products list includes v4 products');
  const salesFinal = await api('GET', '/api/sales');
  eq(salesFinal.status, 200, 'legacy GET sales → 200');
  check(Array.isArray(salesFinal.data) && salesFinal.data.length >= 3, 'legacy sales list includes v4 sales', salesFinal.data?.length);
  const purchFinal = await api('GET', '/api/purchases');
  eq(purchFinal.status, 200, 'legacy GET purchases → 200');
  check(Array.isArray(purchFinal.data) && purchFinal.data.some((p) => p.id === S.purchase2), 'legacy purchases list includes v4 purchases');
  const setFinal = await api('GET', '/api/settings');
  eq(setFinal.data?.shop_name_en, 'V4 Test Shop', 'legacy settings shop name intact');
  const ratesFinal = await api('GET', '/api/rates');
  eq(ratesFinal.data?.rates?.TL, null, 'retired TL rate stays null in the legacy rates shape');
  check(
    Object.prototype.hasOwnProperty.call(ratesFinal.data?.rates ?? {}, 'TL'),
    'final GET rates still carries the legacy TL key',
  );
  eq(ratesFinal.data?.rates?.SYP?.unitsPerUsd, '14500', 'legacy SYP rate intact');
  eq((await api('GET', '/api/products', undefined, { cookie: cookies.cashier })).status, 200, 'legacy cashier GET products still 200');
  eq((await api('GET', '/api/sales', undefined, { cookie: cookies.cashier })).status, 200, 'legacy cashier GET sales still 200');
  eq((await api('GET', '/api/purchases', undefined, { cookie: cookies.stock })).status, 200, 'legacy stockkeeper GET purchases still 200');
  eq((await api('GET', '/api/accounting/accounts', undefined, { cookie: cookies.cashier })).status, 403, 'cashier still forbidden from accounting accounts');
  eq((await api('GET', '/api/accounting/summary', undefined, { cookie: cookies.stock })).status, 403, 'stockkeeper still forbidden from accounting summary');
  const kpisFinal = await api('GET', '/api/inventory/kpis');
  eq(kpisFinal.status, 200, 'legacy inventory kpis → 200');
  check(typeof kpisFinal.data?.stockValueUsdCents === 'number', 'legacy kpis stockValueUsdCents number');

  await sleep(10);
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

const runtimeSec = ((Date.now() - startedAt) / 1000).toFixed(2);
console.log(`\nRuntime: ${runtimeSec}s`);
console.log(`\n================ RESULT: ${passed} passed, ${failures.length} failed ================`);
if (failures.length > 0) {
  for (const f of failures) console.log(`- ${f.label} ${f.extra !== undefined ? truncJson(f.extra, 600) : ''}`);
  process.exit(1);
}
process.exit(0);

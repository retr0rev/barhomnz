// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

const MIGRATIONS_DIR = join(process.cwd(), 'migrations');
const MIGRATION_0020_FILE = '0020_accounting_completeness.sql';
const ALL_FILES = readdirSync(MIGRATIONS_DIR)
  .filter((file) => file.endsWith('.sql'))
  .sort();
const BEFORE_0020 = ALL_FILES.filter((file) => file < MIGRATION_0020_FILE);
const MIGRATION_0020_SQL = readFileSync(join(MIGRATIONS_DIR, MIGRATION_0020_FILE), 'utf8');

const GROUP_ACCOUNTS: Array<{ code: string; nameAr: string; nameEn: string; type: string; parent: string | null }> = [
  { code: '1', nameAr: 'الأصول', nameEn: 'Assets', type: 'asset', parent: null },
  { code: '11', nameAr: 'الأصول المتداولة', nameEn: 'Current assets', type: 'asset', parent: '1' },
  { code: '13', nameAr: 'الأصول الثابتة', nameEn: 'Fixed assets', type: 'asset', parent: '1' },
  { code: '2', nameAr: 'الخصوم', nameEn: 'Liabilities', type: 'liability', parent: null },
  { code: '21', nameAr: 'الخصوم المتداولة', nameEn: 'Current liabilities', type: 'liability', parent: '2' },
  { code: '3', nameAr: 'حقوق الملكية', nameEn: 'Equity', type: 'equity', parent: null },
  { code: '4', nameAr: 'الإيرادات', nameEn: 'Revenue', type: 'revenue', parent: null },
  { code: '5', nameAr: 'المصروفات', nameEn: 'Expenses', type: 'expense', parent: null },
  { code: '50', nameAr: 'تكلفة المبيعات', nameEn: 'Cost of sales', type: 'expense', parent: '5' },
  { code: '51', nameAr: 'مصروفات تشغيلية', nameEn: 'Operating expenses', type: 'expense', parent: '5' },
  { code: '52', nameAr: 'تسويات وإهلاك', nameEn: 'Adjustments & depreciation', type: 'expense', parent: '5' },
];

const LEAF_PARENTS: Record<string, string> = {
  '1000': '11',
  '1010': '11',
  '1020': '11',
  '1030': '11',
  '1040': '11',
  '1100': '11',
  '1200': '11',
  '1300': '13',
  '1390': '13',
  '2100': '21',
  '2200': '21',
  '2300': '21',
  '2400': '21',
  '3100': '3',
  '3200': '3',
  '3300': '3',
  '3900': '3',
  '4000': '4',
  '4010': '4',
  '4020': '4',
  '4900': '4',
  '5000': '50',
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
  '5200': '52',
};

const VOUCHER_COLUMNS = [
  'id',
  'voucher_no',
  'kind',
  'voucher_date',
  'party_type',
  'party_id',
  'party_name',
  'contra_account_id',
  'method',
  'currency',
  'amount_minor',
  'rate_id',
  'rate_units_per_usd',
  'amount_usd_cents',
  'shift_id',
  'reference',
  'description',
  'note',
  'status',
  'reversal_entry_id',
  'reversed_by',
  'reversed_at',
  'client_request_id',
  'created_by',
  'created_at',
];

const CLOSING_COLUMNS = [
  'id',
  'fiscal_year',
  'from_date',
  'to_date',
  'entry_id',
  'net_income_usd_cents',
  'revenue_total_usd_cents',
  'expense_total_usd_cents',
  'status',
  'reversal_entry_id',
  'reversed_by',
  'reversed_at',
  'created_by',
  'created_at',
  'client_request_id',
];

const NEW_INDEXES = [
  'idx_categories_parent',
  'idx_vouchers_shift',
  'idx_vouchers_kind_date',
  'idx_vouchers_party',
  'idx_fiscal_closings_active_year',
  'idx_fiscal_closings_year',
  'idx_supplier_payments_shift',
];

type SqlValue = string | number | null;
type Row = Record<string, SqlValue>;

const tempDirs: string[] = [];
const openHandles: Array<{ close(): void }> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const handle of openHandles.splice(0).reverse()) {
    try {
      handle.close();
    } catch {
      // Already closed.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildPre0020Db(prefix: string): DatabaseSyncType {
  const dir = tempDir(prefix);
  const db = new DatabaseSync(join(dir, 'test.db'));
  openHandles.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of BEFORE_0020) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return db;
}

function apply0020(db: DatabaseSyncType): void {
  db.exec(MIGRATION_0020_SQL);
}

function insert(db: DatabaseSyncType, table: string, row: Row): void {
  const columns = Object.keys(row);
  const placeholders = columns.map(() => '?').join(', ');
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`).run(
    ...columns.map((column) => row[column]),
  );
}

function columnNames(db: DatabaseSyncType, table: string): string[] {
  return (
    db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
  ).map((column) => column.name);
}

function rowsOf(db: DatabaseSyncType, sql: string, ...binds: SqlValue[]): Array<Record<string, unknown>> {
  return db.prepare(sql).all(...binds) as Array<Record<string, unknown>>;
}

function tableSet(db: DatabaseSyncType): Set<string> {
  return new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((row) => row.name),
  );
}

function indexSet(db: DatabaseSyncType): Set<string> {
  return new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
    ).map((row) => row.name),
  );
}

function accountId(db: DatabaseSyncType, sql: string, value: string): number {
  const row = db.prepare(`SELECT id FROM accounts WHERE ${sql} = ?`).get(value) as { id: number } | undefined;
  if (!row) throw new Error(`missing account ${sql}=${value}`);
  return Number(row.id);
}

function assertHealthy(db: DatabaseSyncType): void {
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const integrity = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>;
  expect(Object.values(integrity)[0]).toBe('ok');
}

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

describe('migration 0020 on a 0019 database with existing rows', () => {
  it('is additive for existing rows, seeds group accounts, links parents and creates new tables', () => {
    const db = buildPre0020Db('barhomnz-mig20-legacy-');

    // Seed rows before applying 0020 (custom account + category + supplier payment).
    insert(db, 'accounts', {
      code: '9000',
      name_ar: 'حساب مخصص',
      name_en: 'Custom account',
      type: 'asset',
      is_system: 0,
      active: 1,
    });
    insert(db, 'categories', {
      id: 1,
      name_en: 'Beverages',
      name_ar: 'مشروبات',
      active: 1,
    });
    insert(db, 'suppliers', { id: 1, name: 'Legacy Supplier', active: 1 });
    insert(db, 'purchases', {
      id: 1,
      supplier_id: 1,
      invoice_ref: 'INV-1',
      received_at: '2026-12-01T09:00:00Z',
      total_cost_usd_cents: 1000,
      client_request_id: 'purchase-legacy-1',
      created_at: '2026-12-01T09:00:00Z',
    });
    insert(db, 'supplier_payments', {
      id: 1,
      supplier_id: 1,
      purchase_id: 1,
      amount_usd_cents: 500,
      method: 'cash',
      reference: 'RCP-1',
      paid_at: '2026-12-01T10:00:00Z',
      actor: 'Ahmad',
      client_request_id: 'sp-legacy-1',
    });

    // Snapshot every table's columns/rows before applying 0020.
    const beforeTables = [...tableSet(db)];
    const before: Record<string, { columns: string[]; rows: Array<Record<string, unknown>> }> = {};
    for (const table of beforeTables) {
      const columns = columnNames(db, table);
      const select = columns.map((column) => `"${column}"`).join(', ');
      before[table] = {
        columns,
        rows: rowsOf(db, `SELECT ${select} FROM "${table}" ORDER BY rowid`),
      };
    }
    const maxAccountId = Math.max(...before.accounts.rows.map((row) => Number(row.id)));

    apply0020(db);

    // Existing tables still exist and keep their data.
    const afterTables = tableSet(db);
    for (const table of beforeTables) {
      expect(afterTables.has(table), `table ${table} still exists`).toBe(true);
      if (table === 'sqlite_sequence') continue; // AUTOINCREMENT counters advance with seeded rows.
      if (table === 'accounts') {
        // Only parent_id may be updated for system leaf accounts; all other
        // pre-existing column values (and ids) are preserved. New group rows
        // have ids greater than maxAccountId.
        const columns = before[table].columns.filter((column) => column !== 'parent_id');
        const select = columns.map((column) => `"${column}"`).join(', ');
        expect(
          rowsOf(db, `SELECT ${select} FROM "accounts" WHERE id <= ? ORDER BY rowid`, maxAccountId),
        ).toEqual(
          before[table].rows.map((row) => {
            const copy: Record<string, unknown> = { ...row };
            delete copy.parent_id;
            return copy;
          }),
        );
      } else {
        // categories and supplier_payments gain a nullable column; all old
        // columns/rows are untouched.
        const oldColumns = before[table].columns;
        const select = oldColumns.map((column) => `"${column}"`).join(', ');
        expect(rowsOf(db, `SELECT ${select} FROM "${table}" ORDER BY rowid`), table).toEqual(
          before[table].rows,
        );
      }
    }

    // New columns exist.
    expect(columnNames(db, 'categories')).toContain('parent_id');
    expect(columnNames(db, 'accounts')).toContain('is_group');
    expect(columnNames(db, 'supplier_payments')).toContain('shift_id');
    expect(columnNames(db, 'vouchers')).toEqual(VOUCHER_COLUMNS);
    expect(columnNames(db, 'fiscal_closings')).toEqual(CLOSING_COLUMNS);
    expect(afterTables.has('vouchers')).toBe(true);
    expect(afterTables.has('fiscal_closings')).toBe(true);

    const indexes = indexSet(db);
    for (const index of NEW_INDEXES) {
      expect(indexes.has(index), `index ${index}`).toBe(true);
    }

    // Existing rows default to NULL/0 on the new columns; custom account untouched.
    const category = db.prepare('SELECT parent_id FROM categories WHERE id = 1').get() as {
      parent_id: number | null;
    };
    expect(category.parent_id).toBeNull();
    const payment = db.prepare('SELECT shift_id FROM supplier_payments WHERE id = 1').get() as {
      shift_id: number | null;
    };
    expect(payment.shift_id).toBeNull();
    const custom = db.prepare("SELECT parent_id, is_group FROM accounts WHERE code = '9000'").get() as {
      parent_id: number | null;
      is_group: number;
    };
    expect(custom).toEqual({ parent_id: null, is_group: 0 });

    // Group accounts were seeded and leaf parents are linked.
    const groups = db
      .prepare('SELECT id, code, parent_id FROM accounts WHERE is_group = 1 ORDER BY code')
      .all() as Array<{ id: number; code: string; parent_id: number | null }>;
    expect(groups).toHaveLength(GROUP_ACCOUNTS.length);
    const groupIdByCode = new Map(groups.map((row) => [row.code, Number(row.id)]));
    for (const group of GROUP_ACCOUNTS) {
      const row = db
        .prepare(
          'SELECT name_ar, name_en, type, parent_id, is_system, is_group, active, system_key FROM accounts WHERE code = ?',
        )
        .get(group.code) as {
        name_ar: string;
        name_en: string;
        type: string;
        parent_id: number | null;
        is_system: number;
        is_group: number;
        active: number;
        system_key: string | null;
      };
      expect(row, group.code).toMatchObject({
        name_ar: group.nameAr,
        name_en: group.nameEn,
        type: group.type,
        is_system: 1,
        is_group: 1,
        active: 1,
        system_key: null,
      });
      expect(row.parent_id).toBe(group.parent === null ? null : groupIdByCode.get(group.parent));
    }
    for (const [leafCode, parentCode] of Object.entries(LEAF_PARENTS)) {
      const row = db.prepare('SELECT parent_id FROM accounts WHERE code = ?').get(leafCode) as {
        parent_id: number | null;
      };
      expect(row.parent_id, leafCode).toBe(groupIdByCode.get(parentCode));
    }

    assertHealthy(db);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  });
});

describe('migration 0020 on a fresh 0019 database', () => {
  it('seeds 44 system accounts (33 leaves + 11 groups) and the group seed is idempotent', () => {
    const db = buildPre0020Db('barhomnz-mig20-fresh-');
    apply0020(db);

    const counts = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN is_system = 1 THEN 1 ELSE 0 END) AS system_count,
                SUM(CASE WHEN is_group = 1 THEN 1 ELSE 0 END) AS group_count
           FROM accounts`,
      )
      .get() as { total: number; system_count: number; group_count: number };
    expect(counts).toEqual({ total: 44, system_count: 44, group_count: 11 });

    const leaves = db
      .prepare('SELECT code FROM accounts WHERE is_group = 0 ORDER BY code')
      .all() as Array<{ code: string }>;
    expect(leaves.map((row) => row.code).sort()).toEqual(Object.keys(LEAF_PARENTS).sort());
    for (const leaf of leaves) {
      const row = db
        .prepare('SELECT is_system, active FROM accounts WHERE code = ?')
        .get(leaf.code) as { is_system: number; active: number };
      expect(row, leaf.code).toEqual({ is_system: 1, active: 1 });
    }

    // Re-running the INSERT OR IGNORE group seed (and parent updates) is safe.
    const insertSeed = MIGRATION_0020_SQL.match(
      /INSERT OR IGNORE INTO accounts[\s\S]*?;/,
    );
    expect(insertSeed).not.toBeNull();
    db.exec(insertSeed?.[0] as string);
    const afterReseed = db.prepare('SELECT COUNT(*) AS n FROM accounts').get() as { n: number };
    expect(afterReseed.n).toBe(44);

    const groups = rowsOf(
      db,
      "SELECT code, is_group FROM accounts WHERE is_group = 1 ORDER BY code",
    );
    expect(groups).toHaveLength(11);

    assertHealthy(db);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  });

  it('migration SQL is additive (no DROP/DELETE/RENAME; only additive ALTER TABLE ADD COLUMN)', () => {
    expect(MIGRATION_0020_SQL).toContain('BEGIN IMMEDIATE;');
    expect(MIGRATION_0020_SQL).toContain('COMMIT;');
    expect(MIGRATION_0020_SQL).toContain('PRAGMA foreign_keys = OFF;');
    expect(MIGRATION_0020_SQL).toContain('PRAGMA foreign_keys = ON;');

    const code = MIGRATION_0020_SQL.split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .replace(/'(?:[^']|'')*'/g, "''");
    expect(code).not.toMatch(/\bDROP\b/i);
    expect(code).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(code).not.toMatch(/\bRENAME\b/i);
    expect(code).not.toMatch(/\bTRUNCATE\b/i);

    const alters = code.match(/\bALTER\s+TABLE\b[^;]*;/gi) ?? [];
    expect(alters).toHaveLength(3);
    for (const statement of alters) {
      expect(statement).toMatch(/^\s*ALTER\s+TABLE\s+\w+\s+ADD\s+COLUMN\b/i);
    }
  });

  it('enforces voucher, fiscal closing and supplier payment shift constraints', () => {
    const db = buildPre0020Db('barhomnz-mig20-constraints-');
    apply0020(db);

    const arId = accountId(db, 'system_key', 'ar');
    db.prepare(
      `INSERT INTO exchange_rates (currency, effective_date, units_per_usd, actor)
       VALUES ('SYP', '2026-12-01', '15000', 'Ahmad')`,
    ).run();
    const rateId = Number(
      (db.prepare("SELECT id FROM exchange_rates WHERE currency = 'SYP'").get() as { id: number }).id,
    );

    // Valid USD receipt voucher.
    insert(db, 'vouchers', {
      voucher_no: 'RV-20261201-000001',
      kind: 'receipt',
      voucher_date: '2026-12-01',
      contra_account_id: arId,
      method: 'card',
      currency: 'USD',
      amount_minor: 100,
      amount_usd_cents: 100,
      description: 'valid usd',
    });
    expect(
      (db.prepare('SELECT status, shift_id, rate_id, rate_units_per_usd FROM vouchers').get() as {
        status: string;
        shift_id: number | null;
        rate_id: number | null;
        rate_units_per_usd: string | null;
      }),
    ).toEqual({ status: 'active', shift_id: null, rate_id: null, rate_units_per_usd: null });

    const baseVoucher: Row = {
      voucher_no: 'RV-20261201-000001',
      kind: 'receipt',
      voucher_date: '2026-12-01',
      contra_account_id: arId,
      method: 'card',
      currency: 'USD',
      amount_minor: 100,
      amount_usd_cents: 100,
      description: 'test',
    };

    expect(() => insert(db, 'vouchers', baseVoucher)).toThrow(); // duplicate voucher_no
    expect(() => insert(db, 'vouchers', { ...baseVoucher, voucher_no: 'RV-X', kind: 'transfer' })).toThrow();
    expect(() => insert(db, 'vouchers', { ...baseVoucher, voucher_no: 'RV-X', currency: 'TL' })).toThrow();
    expect(() => insert(db, 'vouchers', { ...baseVoucher, voucher_no: 'RV-X', method: 'cheque' })).toThrow();
    expect(() => insert(db, 'vouchers', { ...baseVoucher, voucher_no: 'RV-X', amount_minor: 0 })).toThrow();
    expect(() => insert(db, 'vouchers', { ...baseVoucher, voucher_no: 'RV-X', amount_usd_cents: 0 })).toThrow();
    expect(() => insert(db, 'vouchers', { ...baseVoucher, voucher_no: 'RV-X', status: 'void' })).toThrow();
    expect(() => insert(db, 'vouchers', { ...baseVoucher, voucher_no: 'RV-X', description: '   ' })).toThrow();
    expect(() =>
      insert(db, 'vouchers', { ...baseVoucher, voucher_no: 'RV-X', rate_id: rateId }),
    ).toThrow(); // USD requires null rate fields
    expect(() =>
      insert(db, 'vouchers', { ...baseVoucher, voucher_no: 'RV-X', currency: 'SYP', amount_minor: 15000 }),
    ).toThrow(); // SYP requires pinned rate
    expect(() =>
      insert(db, 'vouchers', {
        ...baseVoucher,
        voucher_no: 'RV-X',
        currency: 'SYP',
        amount_minor: 15000,
        rate_id: rateId,
      }),
    ).toThrow(); // SYP requires rate_units_per_usd too

    insert(db, 'vouchers', {
      ...baseVoucher,
      voucher_no: 'RV-SYP-1',
      currency: 'SYP',
      amount_minor: 15000,
      amount_usd_cents: 100,
      rate_id: rateId,
      rate_units_per_usd: '15000',
    });

    // Fiscal closings: one active row per fiscal_year, unique entry_id.
    const entryId = (entryNo: string): number => {
      db.prepare(
        `INSERT INTO journal_entries (entry_no, entry_date, description)
         VALUES (?, '2026-12-31', 'closing')`,
      ).run(entryNo);
      return Number(
        (db.prepare('SELECT id FROM journal_entries WHERE entry_no = ?').get(entryNo) as { id: number })
          .id,
      );
    };
    const e1 = entryId('JE-20261231-000001');
    const e2 = entryId('JE-20261231-000002');
    const e3 = entryId('JE-20261231-000003');
    insert(db, 'fiscal_closings', {
      fiscal_year: 2026,
      from_date: '2026-01-01',
      to_date: '2026-12-31',
      entry_id: e1,
      net_income_usd_cents: 100,
      revenue_total_usd_cents: 100,
      expense_total_usd_cents: 0,
      status: 'active',
    });
    expect(() =>
      insert(db, 'fiscal_closings', {
        fiscal_year: 2026,
        from_date: '2026-01-01',
        to_date: '2026-12-31',
        entry_id: e2,
        net_income_usd_cents: 100,
        revenue_total_usd_cents: 100,
        expense_total_usd_cents: 0,
        status: 'active',
      }),
    ).toThrow(); // partial unique active year
    insert(db, 'fiscal_closings', {
      fiscal_year: 2027,
      from_date: '2027-01-01',
      to_date: '2027-12-31',
      entry_id: e2,
      net_income_usd_cents: 50,
      revenue_total_usd_cents: 50,
      expense_total_usd_cents: 0,
      status: 'active',
    });
    db.prepare("UPDATE fiscal_closings SET status = 'reversed' WHERE fiscal_year = 2026").run();
    insert(db, 'fiscal_closings', {
      fiscal_year: 2026,
      from_date: '2026-01-01',
      to_date: '2026-12-31',
      entry_id: e3,
      net_income_usd_cents: 100,
      revenue_total_usd_cents: 100,
      expense_total_usd_cents: 0,
      status: 'active',
    });
    expect(() =>
      insert(db, 'fiscal_closings', {
        fiscal_year: 2028,
        from_date: '2028-01-01',
        to_date: '2028-12-31',
        entry_id: e1,
        net_income_usd_cents: 0,
        revenue_total_usd_cents: 0,
        expense_total_usd_cents: 0,
        status: 'active',
      }),
    ).toThrow(); // duplicate entry_id
    expect(() =>
      insert(db, 'fiscal_closings', {
        fiscal_year: 1800,
        from_date: '1800-01-01',
        to_date: '1800-12-31',
        entry_id: e1,
        net_income_usd_cents: 0,
        revenue_total_usd_cents: 0,
        expense_total_usd_cents: 0,
      }),
    ).toThrow(); // invalid year

    // supplier_payments.shift_id references shifts(id).
    const shiftFk = (
      db.prepare("PRAGMA foreign_key_list('supplier_payments')").all() as Array<{
        from: string;
        table: string;
      }>
    ).filter((fk) => fk.from === 'shift_id');
    expect(shiftFk).toHaveLength(1);
    expect(shiftFk[0].table).toBe('shifts');

    insert(db, 'suppliers', { id: 1, name: 'Legacy Supplier', active: 1 });
    insert(db, 'purchases', {
      id: 1,
      supplier_id: 1,
      invoice_ref: 'INV-1',
      received_at: '2026-12-01T09:00:00Z',
      total_cost_usd_cents: 1000,
      client_request_id: 'purchase-fk-1',
      created_at: '2026-12-01T09:00:00Z',
    });
    insert(db, 'supplier_payments', {
      id: 1,
      supplier_id: 1,
      purchase_id: 1,
      amount_usd_cents: 500,
      method: 'cash',
      paid_at: '2026-12-01T10:00:00Z',
      client_request_id: 'sp-fk-1',
    });
    expect(() =>
      db.prepare('UPDATE supplier_payments SET shift_id = 999999 WHERE id = 1').run(),
    ).toThrow(); // FK to shifts(id)
    insert(db, 'shifts', {
      id: 1,
      business_date: '2026-12-01',
      status: 'closed',
      opened_at: '2026-12-01T08:00:00Z',
      closed_at: '2026-12-01T18:00:00Z',
    });
    db.prepare('UPDATE supplier_payments SET shift_id = 1 WHERE id = 1').run();
    expect(
      db.prepare('SELECT shift_id FROM supplier_payments WHERE id = 1').get(),
    ).toEqual({ shift_id: 1 });

    assertHealthy(db);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  });
});

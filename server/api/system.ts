/**
 * System endpoints (v2, API.md System).
 *
 * - `GET  /api/system/db-info` → `{ path, sizeBytes, productCount,
 *   salesCount, customerCount }`. Filesystem facts come from the server's
 *   injected `env.BACKUP` surface (`dbPath`, `dbSizeBytes()`); a host
 *   without it reports an empty path and zero bytes.
 * - `POST /api/system/reset` `{ mode: 'clear' | 'demo', password }`:
 *   re-verifies the signed-in owner's password, takes a safety backup via
 *   `env.BACKUP.create()` when available (returned as `backupFile`), then in
 *   one transaction deletes every business table while keeping
 *   `users`, `sessions`, `settings`, `exchange_rates` and `app_security`.
 *   `demo` additionally seeds a deterministic sample catalog (5 categories,
 *   10 products with opening stock, 2 suppliers).
 */
import type { Actor } from './_lib/auth';
import { findUserByUsername, verifyPassword } from './_lib/auth';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import {
  DEFAULT_UNIT_FACTORS,
  SECONDARY_UNIT_KEYS,
} from './_lib/units';
import { parseBody } from '../../shared/validation';
import { systemResetBody } from '../../shared/v2-system';
import type { DbInfoDto } from '../../shared/types';

interface BackupLike {
  dbPath?: string;
  create?: () => { file?: string } | Promise<{ file?: string }>;
  dbSizeBytes?: () => number;
}

interface SystemSurface {
  dbPath?: string;
  dataDir?: string;
  sizeBytes?: number;
}

interface SystemEnv {
  DB: DatabaseHandle;
  BACKUP?: BackupLike;
  SYSTEM?: SystemSurface;
  [key: string]: unknown;
}

interface SystemContext {
  request: Request;
  env: SystemEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

/** Delete order: children before parents so foreign keys stay satisfied. */
const BUSINESS_TABLES_DELETE_ORDER = [
  'refund_items',
  'refunds',
  'sale_payments',
  'sale_items',
  'sales',
  'debt_payments',
  'held_carts',
  'payroll_items',
  'payroll_runs',
  'bank_reconciliation_lines',
  'bank_reconciliations',
  'fiscal_closings',
  'vouchers',
  'fixed_asset_depreciations',
  'fixed_assets',
  'cheques',
  'journal_lines',
  'journal_entries',
  'accounts',
  'warehouse_transfer_items',
  'warehouse_transfers',
  'warehouse_stock',
  'warehouses',
  'budget_lines',
  'budgets',
  'cost_centers',
  'employees',
  'supplier_payments',
  'purchase_return_items',
  'purchase_returns',
  'purchase_edits',
  'purchase_items',
  'purchases',
  'purchase_order_items',
  'purchase_orders',
  'expenses',
  'cash_movements',
  'stocktake_items',
  'stocktake_sessions',
  'promotions',
  'inventory_movements',
  'product_images',
  'product_units',
  'products',
  'customers',
  'suppliers',
  'categories',
  'shift_currency_totals',
  'shifts',
  'audit_log',
] as const;

/**
 * Self-referencing foreign keys (`parent_id`, reversal links) would reject a
 * bulk delete when a child row still points at a sibling, so clear those
 * pointers before removing the rows.
 */
const PRE_DELETE_UPDATE_SQL = [
  'UPDATE journal_entries SET reverses_entry_id = NULL, voided_by_entry_id = NULL',
  'UPDATE accounts SET parent_id = NULL',
  'UPDATE categories SET parent_id = NULL',
] as const;

interface DefaultAccountSeed {
  code: string;
  nameAr: string;
  nameEn: string;
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  systemKey: string | null;
  isGroup: 0 | 1;
}

/** Default chart of accounts (migrations 0018 + 0020); reseeded after a reset. */
const DEFAULT_ACCOUNTS: readonly DefaultAccountSeed[] = [
  { code: '1', nameAr: 'الأصول', nameEn: 'Assets', type: 'asset', systemKey: null, isGroup: 1 },
  { code: '11', nameAr: 'الأصول المتداولة', nameEn: 'Current assets', type: 'asset', systemKey: null, isGroup: 1 },
  { code: '13', nameAr: 'الأصول الثابتة', nameEn: 'Fixed assets', type: 'asset', systemKey: null, isGroup: 1 },
  { code: '2', nameAr: 'الخصوم', nameEn: 'Liabilities', type: 'liability', systemKey: null, isGroup: 1 },
  { code: '21', nameAr: 'الخصوم المتداولة', nameEn: 'Current liabilities', type: 'liability', systemKey: null, isGroup: 1 },
  { code: '3', nameAr: 'حقوق الملكية', nameEn: 'Equity', type: 'equity', systemKey: null, isGroup: 1 },
  { code: '4', nameAr: 'الإيرادات', nameEn: 'Revenue', type: 'revenue', systemKey: null, isGroup: 1 },
  { code: '5', nameAr: 'المصروفات', nameEn: 'Expenses', type: 'expense', systemKey: null, isGroup: 1 },
  { code: '50', nameAr: 'تكلفة المبيعات', nameEn: 'Cost of sales', type: 'expense', systemKey: null, isGroup: 1 },
  { code: '51', nameAr: 'مصروفات تشغيلية', nameEn: 'Operating expenses', type: 'expense', systemKey: null, isGroup: 1 },
  { code: '52', nameAr: 'تسويات وإهلاك', nameEn: 'Adjustments & depreciation', type: 'expense', systemKey: null, isGroup: 1 },
  { code: '1000', nameAr: 'النقدية بالدرج', nameEn: 'Cash on hand', type: 'asset', systemKey: 'cash', isGroup: 0 },
  { code: '1010', nameAr: 'شام كاش', nameEn: 'ShamCash wallet', type: 'asset', systemKey: 'shamcash', isGroup: 0 },
  { code: '1020', nameAr: 'البنك والبطاقات', nameEn: 'Bank & cards', type: 'asset', systemKey: 'bank', isGroup: 0 },
  { code: '1030', nameAr: 'المحافظ الإلكترونية', nameEn: 'E-wallets', type: 'asset', systemKey: 'wallet', isGroup: 0 },
  { code: '1040', nameAr: 'الخزنة', nameEn: 'Safe', type: 'asset', systemKey: 'safe', isGroup: 0 },
  { code: '1100', nameAr: 'الذمم المدينة (العملاء)', nameEn: 'Accounts receivable', type: 'asset', systemKey: 'ar', isGroup: 0 },
  { code: '1150', nameAr: 'ضريبة القيمة المضافة - مشتريات', nameEn: 'Input VAT receivable', type: 'asset', systemKey: 'tax_receivable', isGroup: 0 },
  { code: '1200', nameAr: 'المخزون', nameEn: 'Inventory', type: 'asset', systemKey: 'inventory', isGroup: 0 },
  { code: '1300', nameAr: 'الأصول الثابتة', nameEn: 'Fixed assets', type: 'asset', systemKey: 'fixed_assets', isGroup: 0 },
  { code: '1390', nameAr: 'مجمع إهلاك الأصول الثابتة', nameEn: 'Accumulated depreciation', type: 'asset', systemKey: 'accum_depreciation', isGroup: 0 },
  { code: '2100', nameAr: 'الذمم الدائنة (الموردون)', nameEn: 'Accounts payable', type: 'liability', systemKey: 'ap', isGroup: 0 },
  { code: '2200', nameAr: 'ضريبة المبيعات المستحقة', nameEn: 'Sales tax payable', type: 'liability', systemKey: 'tax_payable', isGroup: 0 },
  { code: '2300', nameAr: 'تكاليف ومستحقات أخرى', nameEn: 'Accrued liabilities', type: 'liability', systemKey: 'accrued_liabilities', isGroup: 0 },
  { code: '2400', nameAr: 'أرصدة العملاء', nameEn: 'Store credit', type: 'liability', systemKey: 'store_credit', isGroup: 0 },
  { code: '3100', nameAr: 'رأس المال', nameEn: 'Capital', type: 'equity', systemKey: 'capital', isGroup: 0 },
  { code: '3200', nameAr: 'الأرباح المحتجزة', nameEn: 'Retained earnings', type: 'equity', systemKey: 'retained_earnings', isGroup: 0 },
  { code: '3300', nameAr: 'جاري المالك', nameEn: 'Owner current account', type: 'equity', systemKey: 'owner_current', isGroup: 0 },
  { code: '3900', nameAr: 'الأرصدة الافتتاحية', nameEn: 'Opening balance equity', type: 'equity', systemKey: 'opening_equity', isGroup: 0 },
  { code: '4000', nameAr: 'إيرادات المبيعات', nameEn: 'Sales revenue', type: 'revenue', systemKey: 'sales_revenue', isGroup: 0 },
  { code: '4010', nameAr: 'مرتجعات المبيعات', nameEn: 'Sales returns', type: 'revenue', systemKey: 'sales_returns', isGroup: 0 },
  { code: '4020', nameAr: 'خصومات المبيعات', nameEn: 'Sales discounts', type: 'revenue', systemKey: 'sales_discounts', isGroup: 0 },
  { code: '4900', nameAr: 'إيرادات أخرى', nameEn: 'Other income', type: 'revenue', systemKey: 'other_income', isGroup: 0 },
  { code: '5000', nameAr: 'تكلفة المبيعات', nameEn: 'Cost of goods sold', type: 'expense', systemKey: 'cogs', isGroup: 0 },
  { code: '5100', nameAr: 'إيجار', nameEn: 'Rent expense', type: 'expense', systemKey: 'exp_rent', isGroup: 0 },
  { code: '5110', nameAr: 'رواتب وأجور', nameEn: 'Salaries & wages', type: 'expense', systemKey: 'exp_salaries', isGroup: 0 },
  { code: '5120', nameAr: 'كهرباء وماء', nameEn: 'Utilities', type: 'expense', systemKey: 'exp_utilities', isGroup: 0 },
  { code: '5130', nameAr: 'نقل وشحن', nameEn: 'Transport & delivery', type: 'expense', systemKey: 'exp_transport', isGroup: 0 },
  { code: '5140', nameAr: 'صيانة وإصلاحات', nameEn: 'Maintenance & repairs', type: 'expense', systemKey: 'exp_maintenance', isGroup: 0 },
  { code: '5150', nameAr: 'مستلزمات ونظافة', nameEn: 'Supplies & cleaning', type: 'expense', systemKey: 'exp_supplies', isGroup: 0 },
  { code: '5160', nameAr: 'تسويق وإعلان', nameEn: 'Marketing & advertising', type: 'expense', systemKey: 'exp_marketing', isGroup: 0 },
  { code: '5170', nameAr: 'مصروفات متنوعة', nameEn: 'Other expenses', type: 'expense', systemKey: 'exp_other', isGroup: 0 },
  { code: '5180', nameAr: 'فروقات وتسويات المخزون', nameEn: 'Inventory adjustments', type: 'expense', systemKey: 'inventory_adjustments', isGroup: 0 },
  { code: '5190', nameAr: 'إهلاك الأصول الثابتة', nameEn: 'Depreciation expense', type: 'expense', systemKey: 'depreciation_expense', isGroup: 0 },
  { code: '5200', nameAr: 'عجز وزيادة الصندوق', nameEn: 'Cash over & short', type: 'expense', systemKey: 'cash_over_short', isGroup: 0 },
];

const ACCOUNT_PARENT_SQL = [
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '1') WHERE code IN ('11', '13')",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '2') WHERE code = '21'",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '5') WHERE code IN ('50', '51', '52')",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '11') WHERE is_system = 1 AND is_group = 0 AND code GLOB '[0-9][0-9][0-9][0-9]' AND CAST(code AS INTEGER) BETWEEN 1000 AND 1290",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '13') WHERE is_system = 1 AND is_group = 0 AND code IN ('1300', '1390')",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '21') WHERE is_system = 1 AND is_group = 0 AND code GLOB '[0-9][0-9][0-9][0-9]' AND CAST(code AS INTEGER) BETWEEN 2100 AND 2490",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '3') WHERE is_system = 1 AND is_group = 0 AND code GLOB '[0-9][0-9][0-9][0-9]' AND CAST(code AS INTEGER) BETWEEN 3100 AND 3990",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '4') WHERE is_system = 1 AND is_group = 0 AND code GLOB '[0-9][0-9][0-9][0-9]' AND CAST(code AS INTEGER) BETWEEN 4000 AND 4990",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '50') WHERE is_system = 1 AND is_group = 0 AND code = '5000'",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '51') WHERE is_system = 1 AND is_group = 0 AND code GLOB '[0-9][0-9][0-9][0-9]' AND CAST(code AS INTEGER) BETWEEN 5100 AND 5170",
  "UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '52') WHERE is_system = 1 AND is_group = 0 AND code GLOB '[0-9][0-9][0-9][0-9]' AND CAST(code AS INTEGER) BETWEEN 5180 AND 5200",
] as const;

const DEMO_CATEGORIES = [
  { nameEn: 'Beverages', nameAr: 'مشروبات', color: '#2B7A9B', icon: 'cup-soda' },
  { nameEn: 'Bakery', nameAr: 'مخبوزات', color: '#C98A3D', icon: 'croissant' },
  { nameEn: 'Dairy', nameAr: 'ألبان وأجبان', color: '#4B7CA8', icon: 'milk' },
  { nameEn: 'Grocery', nameAr: 'بقالة', color: '#5B8A5A', icon: 'shopping-basket' },
  { nameEn: 'Snacks', nameAr: 'وجبات خفيفة', color: '#B36C9A', icon: 'cookie' },
] as const;

interface DemoProduct {
  sku: string;
  nameEn: string;
  nameAr: string;
  categoryEn: string;
  unit: 'piece' | 'kg';
  costUsdCents: number;
  salePriceUsdCents: number;
  onHand: number;
  reorderPoint: number;
  favorite?: boolean;
}

const DEMO_PRODUCTS: readonly DemoProduct[] = [
  { sku: 'DEMO-001', nameEn: 'Turkish Coffee', nameAr: 'قهوة تركية', categoryEn: 'Beverages', unit: 'piece', costUsdCents: 45, salePriceUsdCents: 150, onHand: 80, reorderPoint: 10, favorite: true },
  { sku: 'DEMO-002', nameEn: 'Espresso', nameAr: 'إسبريسو', categoryEn: 'Beverages', unit: 'piece', costUsdCents: 40, salePriceUsdCents: 125, onHand: 70, reorderPoint: 10 },
  { sku: 'DEMO-003', nameEn: 'Fresh Orange Juice', nameAr: 'عصير برتقال طازج', categoryEn: 'Beverages', unit: 'piece', costUsdCents: 90, salePriceUsdCents: 300, onHand: 35, reorderPoint: 8 },
  { sku: 'DEMO-004', nameEn: 'Butter Croissant', nameAr: 'كرواسون بالزبدة', categoryEn: 'Bakery', unit: 'piece', costUsdCents: 60, salePriceUsdCents: 175, onHand: 30, reorderPoint: 6, favorite: true },
  { sku: 'DEMO-005', nameEn: 'Chocolate Cake', nameAr: 'كعكة الشوكولاتة', categoryEn: 'Bakery', unit: 'piece', costUsdCents: 70, salePriceUsdCents: 200, onHand: 24, reorderPoint: 5 },
  { sku: 'DEMO-006', nameEn: 'Full Milk 1L', nameAr: 'حليب كامل الدسم 1ل', categoryEn: 'Dairy', unit: 'piece', costUsdCents: 110, salePriceUsdCents: 175, onHand: 48, reorderPoint: 10 },
  { sku: 'DEMO-007', nameEn: 'White Cheese 500g', nameAr: 'جبنة بيضاء 500غ', categoryEn: 'Dairy', unit: 'piece', costUsdCents: 220, salePriceUsdCents: 350, onHand: 22, reorderPoint: 5 },
  { sku: 'DEMO-008', nameEn: 'Basmati Rice 1kg', nameAr: 'أرز بسمتي 1كغ', categoryEn: 'Grocery', unit: 'kg', costUsdCents: 220, salePriceUsdCents: 375, onHand: 60, reorderPoint: 10 },
  { sku: 'DEMO-009', nameEn: 'Olive Oil 500ml', nameAr: 'زيت زيتون 500مل', categoryEn: 'Grocery', unit: 'piece', costUsdCents: 450, salePriceUsdCents: 750, onHand: 28, reorderPoint: 5 },
  { sku: 'DEMO-010', nameEn: 'Chocolate Bar', nameAr: 'لوح شوكولاتة', categoryEn: 'Snacks', unit: 'piece', costUsdCents: 50, salePriceUsdCents: 100, onHand: 4, reorderPoint: 5 },
];

const DEMO_SUPPLIERS = [
  { name: 'مؤسسة الأصيل للتوريدات', phone: '0212556677', email: 'info@alaseel.example', address: 'إسطنبول — الفاتح', notes: 'توريد أسبوعي للمشروبات والألبان' },
  { name: 'شركة البركة للأغذية', phone: '0212667788', email: 'sales@albaraka.example', address: 'إسطنبول — باشاك شهير', notes: null },
] as const;

/** `GET /api/system/db-info` */
export async function onRequestDbInfo(context: SystemContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const backup = context.env.BACKUP;
  const system = context.env.SYSTEM;

  const path = system?.dbPath ?? backup?.dbPath ?? '';
  let sizeBytes = typeof system?.sizeBytes === 'number' ? system.sizeBytes : 0;
  if (system?.sizeBytes === undefined && backup && typeof backup.dbSizeBytes === 'function') {
    try {
      sizeBytes = Number(backup.dbSizeBytes()) || 0;
    } catch {
      sizeBytes = 0;
    }
  }

  const count = async (table: string): Promise<number> => {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
    return Number(row?.n ?? 0);
  };

  const [productCount, salesCount, customerCount] = await Promise.all([
    count('products'),
    count('sales'),
    count('customers'),
  ]);

  const info: DbInfoDto = { path, sizeBytes, productCount, salesCount, customerCount };
  return json(info);
}

/** `POST /api/system/reset` — password-checked clear / demo reseed. */
export async function onRequestReset(context: SystemContext): Promise<Response> {
  const parsed = await parseBody(systemResetBody, context.request);
  if (!parsed.ok) return parsed.response;

  const actorEmail = context.data?.actor?.email;
  if (typeof actorEmail !== 'string' || actorEmail.trim() === '') {
    return fail('UNAUTHORIZED', 401, 'Not signed in');
  }

  const db = dbFromEnv(context.env);
  const user = await findUserByUsername(db, actorEmail);
  if (!user) {
    return fail('INVALID_CREDENTIALS', 401, 'Invalid username or password');
  }
  const passwordOk = await verifyPassword(parsed.data.password, user.password_hash);
  if (!passwordOk) {
    return fail('INVALID_CREDENTIALS', 401, 'Invalid password');
  }

  // Safety backup first (desktop server injects env.BACKUP.create).
  let backupFile: string | null = null;
  const backup = context.env.BACKUP;
  if (backup && typeof backup.create === 'function') {
    try {
      const created = await backup.create();
      backupFile = typeof created?.file === 'string' ? created.file : null;
    } catch (error) {
      console.error(error);
      return fail('BACKUP_FAILED', 500, 'Could not create a safety backup before reset');
    }
  }

  const statements: PreparedStatement[] = [
    ...PRE_DELETE_UPDATE_SQL.map((sql) => db.prepare(sql).bind()),
    ...BUSINESS_TABLES_DELETE_ORDER.map((table) => db.prepare(`DELETE FROM ${table}`).bind()),
    ...buildDefaultAccountSeedStatements(db),
    ...buildDefaultWarehouseSeedStatements(db),
  ];

  if (parsed.data.mode === 'demo') {
    appendDemoSeedStatements(db, statements);
  }

  try {
    await db.batch(statements);
  } catch (error) {
    console.error(error);
    return fail('INTERNAL_ERROR', 500, 'Failed to reset the database');
  }

  return json({ ok: true, backupFile });
}

/** Re-insert the seeded system chart of accounts after the tables are cleared. */
function buildDefaultAccountSeedStatements(db: DatabaseHandle): PreparedStatement[] {
  const statements: PreparedStatement[] = DEFAULT_ACCOUNTS.map((account) =>
    db
      .prepare(
        `INSERT INTO accounts
           (code, name_ar, name_en, type, is_group, system_key, is_system, active)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
      )
      .bind(
        account.code,
        account.nameAr,
        account.nameEn,
        account.type,
        account.isGroup,
        account.systemKey,
      ),
  );
  for (const sql of ACCOUNT_PARENT_SQL) {
    statements.push(db.prepare(sql).bind());
  }
  return statements;
}

/** Re-insert the default warehouse after the tables are cleared. */
function buildDefaultWarehouseSeedStatements(db: DatabaseHandle): PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO warehouses (code, name_ar, name_en, is_default, active)
         VALUES ('MAIN', 'المستودع الرئيسي', 'Main warehouse', 1, 1)`,
      )
      .bind(),
  ];
}

/** Append the deterministic demo catalog inserts to the reset batch. */
function appendDemoSeedStatements(db: DatabaseHandle, statements: PreparedStatement[]): void {
  DEMO_CATEGORIES.forEach((category, index) => {
    statements.push(
      db
        .prepare(
          `INSERT INTO categories (name_en, name_ar, active, color, icon, sort_order)
           VALUES (?, ?, 1, ?, ?, ?)`,
        )
        .bind(category.nameEn, category.nameAr, category.color, category.icon, index + 1),
    );
  });

  for (const product of DEMO_PRODUCTS) {
    const baseUnit = product.unit === 'kg' ? 'kg' : 'piece';
    statements.push(
      db
        .prepare(
          `INSERT INTO products
             (sku, name_en, name_ar, category_id, cost_usd_cents, on_hand,
              bin_label, reorder_point, unit, base_unit, weight_grams, active,
              sale_price_usd_cents, barcode, description, tax_rate_bp,
              is_favorite, low_stock_threshold)
           VALUES (?, ?, ?, (SELECT id FROM categories WHERE name_en = ?),
                   ?, ?, NULL, ?, ?, ?, NULL, 1, ?, NULL, NULL, NULL, ?, NULL)`,
        )
        .bind(
          product.sku,
          product.nameEn,
          product.nameAr,
          product.categoryEn,
          product.costUsdCents,
          product.onHand,
          product.reorderPoint,
          product.unit,
          baseUnit,
          product.salePriceUsdCents,
          product.favorite ? 1 : 0,
        ),
    );

    if (baseUnit === 'piece') {
      for (const unit of SECONDARY_UNIT_KEYS) {
        statements.push(
          db
            .prepare(
              `INSERT INTO product_units (product_id, unit, factor)
               VALUES ((SELECT id FROM products WHERE sku = ?), ?, ?)`,
            )
            .bind(product.sku, unit, DEFAULT_UNIT_FACTORS[unit]),
        );
      }
    }

    if (product.onHand > 0) {
      statements.push(
        db
          .prepare(
            `INSERT INTO inventory_movements
               (product_id, qty_delta, type, reason, note, actor)
             VALUES ((SELECT id FROM products WHERE sku = ?),
                     ?, 'adjustment', 'opening', 'opening stock (demo)', NULL)`,
          )
          .bind(product.sku, product.onHand),
      );
    }
  }

  for (const supplier of DEMO_SUPPLIERS) {
    statements.push(
      db
        .prepare(
          `INSERT INTO suppliers (name, phone, email, address, notes, active)
           VALUES (?, ?, ?, ?, ?, 1)`,
        )
        .bind(supplier.name, supplier.phone, supplier.email, supplier.address, supplier.notes),
    );
  }
}

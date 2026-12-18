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
 *   10 products with opening stock, 4 customers, 2 suppliers).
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
  'supplier_payments',
  'purchase_edits',
  'purchase_items',
  'purchases',
  'purchase_order_items',
  'purchase_orders',
  'expenses',
  'inventory_movements',
  'product_units',
  'products',
  'customers',
  'suppliers',
  'categories',
  'shift_currency_totals',
  'shifts',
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

const DEMO_CUSTOMERS = [
  { name: 'أبو أحمد الحلبي', phone: '0900123456', email: 'ahmad@example.com', address: 'حي الشيخ طه', notes: 'عميل دائم' },
  { name: 'سارة العبد الله', phone: '0911223344', email: 'sara@example.com', address: null, notes: null },
  { name: 'محمد خير الدين', phone: '0933445566', email: null, address: 'شارع بغداد', notes: null },
  { name: 'ليلى الحسن', phone: '0944556677', email: 'layla@example.com', address: null, notes: 'تسوّق أسبوعيًا للبيت' },
] as const;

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

  const statements: PreparedStatement[] = BUSINESS_TABLES_DELETE_ORDER.map((table) =>
    db.prepare(`DELETE FROM ${table}`).bind(),
  );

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

  for (const customer of DEMO_CUSTOMERS) {
    statements.push(
      db
        .prepare(
          `INSERT INTO customers
             (name, phone, email, address, notes, loyalty_points,
              credit_balance_usd_cents, total_spent_usd_cents, visits)
           VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0)`,
        )
        .bind(customer.name, customer.phone, customer.email, customer.address, customer.notes),
    );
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

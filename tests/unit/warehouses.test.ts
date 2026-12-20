// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as warehousesApi from '../../server/api/warehouses';
import { businessDateInTz, storeTimezone } from '../../server/api/_lib/shiftMath';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];
const actor = { email: 'tester', source: 'password' as const };

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

interface Ctx {
  request: Request;
  env: { DB: DatabaseHandle };
  params?: Record<string, string>;
  data: { actor: typeof actor };
}

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}): Ctx {
  return { request, env: { DB: db }, params, data: { actor } };
}

function getRequest(url: string): Request {
  return new Request(url, { method: 'GET' });
}

async function readJson<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function errorCode(response: Response): Promise<string> {
  const body = await readJson<{ error?: { code?: string } }>(response.clone());
  return body.error?.code ?? '';
}

async function errorDetails(response: Response): Promise<Record<string, unknown>> {
  const body = await readJson<{ error?: { details?: Record<string, unknown> } }>(
    response.clone(),
  );
  return body.error?.details ?? {};
}

function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

async function openDb(): Promise<TestDatabase> {
  const testDb = await createMigratedDb();
  open.push(testDb);
  return testDb;
}

interface WarehouseDto {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string;
  address: string | null;
  active: boolean;
  isDefault: boolean;
}

interface StockRow {
  productId: number;
  sku: string;
  nameAr: string | null;
  nameEn: string | null;
  unit: string;
  baseUnit: string;
  costUsdCents: number;
  onHand: number;
  mainQty: number;
  byWarehouse: Record<string, number>;
  selectedQty?: number;
}

interface StockResponse {
  warehouses: WarehouseDto[];
  rows: StockRow[];
}

interface TransferDto {
  id: number;
  transferNo: string;
  transferDate: string;
  fromWarehouseId: number;
  fromWarehouseCode: string;
  fromWarehouseNameAr: string;
  fromWarehouseNameEn: string;
  toWarehouseId: number;
  toWarehouseCode: string;
  toWarehouseNameAr: string;
  toWarehouseNameEn: string;
  note: string | null;
  actor: string | null;
  createdAt: string;
  items: Array<{
    id: number;
    productId: number;
    sku: string;
    nameAr: string | null;
    nameEn: string | null;
    qty: number;
  }>;
}

interface TransferList {
  transfers: TransferDto[];
  total: number;
  limit: number;
  offset: number;
}

async function defaultWarehouseId(db: DatabaseHandle): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM warehouses WHERE is_default = 1')
    .bind()
    .first<{ id: number }>();
  if (!row) throw new Error('seeded default warehouse missing');
  return Number(row.id);
}

async function createBranch(
  db: DatabaseHandle,
  code: string,
  nameEn = `Branch ${code}`,
): Promise<WarehouseDto> {
  const response = await warehousesApi.onRequestCreate(
    ctx(
      db,
      jsonRequest('http://localhost/api/warehouses', 'POST', {
        code,
        nameAr: `فرع ${code}`,
        nameEn,
        address: 'Aleppo',
      }),
    ),
  );
  expect(response.status).toBe(201);
  return readJson<WarehouseDto>(response);
}

async function createTransfer(
  db: DatabaseHandle,
  body: Record<string, unknown>,
  params: Record<string, string> = {},
): Promise<Response> {
  return warehousesApi.onRequestPost(
    ctx(
      db,
      jsonRequest('http://localhost/api/warehouses/transfers', 'POST', body),
      params,
    ),
  );
}

async function seedProducts(db: DatabaseHandle) {
  const categoryId = await insertRow(db, 'categories', {
    name_en: 'Drinks',
    name_ar: 'مشروبات',
    active: 1,
  });
  const coffee = await insertRow(db, 'products', {
    sku: 'W-1',
    name_en: 'Coffee',
    name_ar: 'قهوة',
    category_id: categoryId,
    cost_usd_cents: 500,
    on_hand: 100,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  const tea = await insertRow(db, 'products', {
    sku: 'W-2',
    name_en: 'Tea',
    name_ar: 'شاي',
    category_id: categoryId,
    cost_usd_cents: 200,
    on_hand: 10,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  const archived = await insertRow(db, 'products', {
    sku: 'W-OLD',
    name_en: 'Archived',
    name_ar: 'قديم',
    cost_usd_cents: 100,
    on_hand: 5,
    unit: 'piece',
    base_unit: 'piece',
    active: 0,
  });
  return { categoryId, coffee, tea, archived };
}

async function stock(
  db: DatabaseHandle,
  query = '',
): Promise<{ status: number; body: StockResponse }> {
  const response = await warehousesApi.onRequestGet(
    ctx(db, getRequest(`http://localhost/api/warehouses/stock${query}`)),
  );
  return { status: response.status, body: await readJson<StockResponse>(response) };
}

describe('warehouses CRUD', () => {
  it('lists the seeded default warehouse first and filters inactive by default', async () => {
    const { db } = await openDb();
    const mainId = await defaultWarehouseId(db);
    const listResponse = await warehousesApi.onRequestList(
      ctx(db, getRequest('http://localhost/api/warehouses')),
    );
    expect(listResponse.status).toBe(200);
    const initial = await readJson<WarehouseDto[]>(listResponse);
    expect(initial).toHaveLength(1);
    expect(initial[0]).toMatchObject({
      id: mainId,
      code: 'MAIN',
      isDefault: true,
      active: true,
    });

    const hidden = await createBranch(db, 'BR-H');
    const patch = await warehousesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${hidden.id}`, 'PATCH', { active: false }),
        { id: String(hidden.id) },
      ),
    );
    expect(patch.status).toBe(200);
    expect((await readJson<WarehouseDto>(patch)).active).toBe(false);

    const activeOnly = await readJson<WarehouseDto[]>(
      await warehousesApi.onRequestList(ctx(db, getRequest('http://localhost/api/warehouses'))),
    );
    expect(activeOnly.map((w) => w.code)).toEqual(['MAIN']);

    const withInactive = await readJson<WarehouseDto[]>(
      await warehousesApi.onRequestList(
        ctx(db, getRequest('http://localhost/api/warehouses?includeInactive=1')),
      ),
    );
    expect(withInactive.map((w) => w.code)).toEqual(['MAIN', 'BR-H']);
    expect(withInactive[0].isDefault).toBe(true);
  });

  it('creates a warehouse with validation, uniqueness and default protection', async () => {
    const { db } = await openDb();

    const created = await createBranch(db, 'BR1', 'Branch One');
    expect(created).toMatchObject({
      code: 'BR1',
      nameEn: 'Branch One',
      nameAr: 'فرع BR1',
      address: 'Aleppo',
      active: true,
      isDefault: false,
    });

    const duplicate = await warehousesApi.onRequestCreate(
      ctx(
        db,
        jsonRequest('http://localhost/api/warehouses', 'POST', {
          code: 'br1',
          nameAr: 'فرع',
          nameEn: 'Branch',
        }),
      ),
    );
    expect(duplicate.status).toBe(409);
    expect(await errorCode(duplicate)).toBe('WAREHOUSE_CODE_TAKEN');

    const tooLong = await warehousesApi.onRequestCreate(
      ctx(
        db,
        jsonRequest('http://localhost/api/warehouses', 'POST', {
          code: 'BR2',
          nameAr: 'x'.repeat(121),
          nameEn: 'Branch',
        }),
      ),
    );
    expect(tooLong.status).toBe(422);
    expect(await errorCode(tooLong)).toBe('VALIDATION_ERROR');

    const blankCode = await warehousesApi.onRequestCreate(
      ctx(
        db,
        jsonRequest('http://localhost/api/warehouses', 'POST', {
          code: '   ',
          nameAr: 'فرع',
          nameEn: 'Branch',
        }),
      ),
    );
    expect(blankCode.status).toBe(422);

    const createDefault = await warehousesApi.onRequestCreate(
      ctx(
        db,
        jsonRequest('http://localhost/api/warehouses', 'POST', {
          code: 'BR3',
          nameAr: 'فرع',
          nameEn: 'Branch',
          isDefault: true,
        }),
      ),
    );
    expect(createDefault.status).toBe(422);
    expect(await errorCode(createDefault)).toBe('VALIDATION_ERROR');
  });

  it('patches names/address/active but protects the default warehouse and isDefault', async () => {
    const { db } = await openDb();
    const mainId = await defaultWarehouseId(db);
    const branch = await createBranch(db, 'BR1');

    const renamed = await warehousesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${branch.id}`, 'PATCH', {
          nameEn: 'New Name',
          nameAr: 'اسم جديد',
          address: 'Damascus',
          active: false,
        }),
        { id: String(branch.id) },
      ),
    );
    expect(renamed.status).toBe(200);
    expect(await readJson<WarehouseDto>(renamed)).toMatchObject({
      nameEn: 'New Name',
      nameAr: 'اسم جديد',
      address: 'Damascus',
      active: false,
      isDefault: false,
    });

    const deactivateDefault = await warehousesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${mainId}`, 'PATCH', { active: false }),
        { id: String(mainId) },
      ),
    );
    expect(deactivateDefault.status).toBe(422);
    expect(await errorCode(deactivateDefault)).toBe('DEFAULT_WAREHOUSE_PROTECTED');

    const flipDefault = await warehousesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${branch.id}`, 'PATCH', { isDefault: true }),
        { id: String(branch.id) },
      ),
    );
    expect(flipDefault.status).toBe(422);
    expect(await errorCode(flipDefault)).toBe('VALIDATION_ERROR');

    const second = await createBranch(db, 'BR2');
    const codeConflict = await warehousesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${second.id}`, 'PATCH', { code: 'br1' }),
        { id: String(second.id) },
      ),
    );
    expect(codeConflict.status).toBe(409);
    expect(await errorCode(codeConflict)).toBe('WAREHOUSE_CODE_TAKEN');

    const missing = await warehousesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest('http://localhost/api/warehouses/999', 'PATCH', { nameEn: 'X' }),
        { id: '999' },
      ),
    );
    expect(missing.status).toBe(404);
    expect(await errorCode(missing)).toBe('WAREHOUSE_NOT_FOUND');
  });

  it('deletes only unused non-default warehouses', async () => {
    const { db } = await openDb();
    const mainId = await defaultWarehouseId(db);
    const { coffee } = await seedProducts(db);
    const branch = await createBranch(db, 'BR1');
    const unused = await createBranch(db, 'BR-UNUSED');
    const today = businessDateInTz(new Date(), await storeTimezone(db));

    const deleteDefault = await warehousesApi.onRequestDelete(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${mainId}`, 'DELETE', {}),
        { id: String(mainId) },
      ),
    );
    expect(deleteDefault.status).toBe(422);
    expect(await errorCode(deleteDefault)).toBe('DEFAULT_WAREHOUSE_PROTECTED');

    // Move stock so the branch is in use.
    const transfer = await createTransfer(db, {
      clientRequestId: 'wh-del-transfer-1',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: branch.id,
      items: [{ productId: coffee, qty: 5 }],
    });
    expect(transfer.status).toBe(201);

    const inUse = await warehousesApi.onRequestDelete(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${branch.id}`, 'DELETE', {}),
        { id: String(branch.id) },
      ),
    );
    expect(inUse.status).toBe(409);
    expect(await errorCode(inUse)).toBe('WAREHOUSE_IN_USE');
    const details = await errorDetails(inUse);
    expect(details.stockQty).toBe(5);
    expect(details.transferCount).toBe(1);

    // Second branch with a transfer history but no remaining stock is still in use.
    const returned = await createTransfer(db, {
      clientRequestId: 'wh-del-transfer-2',
      transferDate: today,
      fromWarehouseId: branch.id,
      toWarehouseId: unused.id,
      items: [{ productId: coffee, qty: 5 }],
    });
    expect(returned.status).toBe(201);
    const branchNowEmpty = await warehousesApi.onRequestDelete(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${branch.id}`, 'DELETE', {}),
        { id: String(branch.id) },
      ),
    );
    expect(branchNowEmpty.status).toBe(409);
    expect(await errorCode(branchNowEmpty)).toBe('WAREHOUSE_IN_USE');

    const deleted = await warehousesApi.onRequestDelete(
      ctx(db, jsonRequest('http://localhost/api/warehouses/999', 'DELETE', {}), { id: '999' }),
    );
    expect(deleted.status).toBe(404);

    const emptyBranch = await createBranch(db, 'BR-EMPTY');
    const removed = await warehousesApi.onRequestDelete(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${emptyBranch.id}`, 'DELETE', {}),
        { id: String(emptyBranch.id) },
      ),
    );
    expect(removed.status).toBe(200);
    expect(await readJson<{ deleted: number }>(removed)).toEqual({ deleted: emptyBranch.id });
    const gone = await db
      .prepare('SELECT id FROM warehouses WHERE id = ?')
      .bind(emptyBranch.id)
      .first<{ id: number }>();
    expect(gone).toBeNull();
  });
});

describe('warehouse stock + transfers', () => {
  it('tracks default residual and non-default allocations across transfers', async () => {
    const { db } = await openDb();
    const mainId = await defaultWarehouseId(db);
    const { coffee, tea } = await seedProducts(db);
    const branch1 = await createBranch(db, 'BR1', 'Branch One');
    const branch2 = await createBranch(db, 'BR2', 'Branch Two');
    const today = businessDateInTz(new Date(), await storeTimezone(db));

    // Initial stock: everything sits in the default warehouse.
    const initial = await stock(db, `?warehouseId=${branch1.id}`);
    expect(initial.status).toBe(200);
    expect(initial.body.warehouses.map((w) => w.id)).toEqual([mainId, branch1.id, branch2.id]);
    expect(initial.body.rows.map((r) => r.sku)).toEqual(['W-1', 'W-2']);
    const coffeeInitial = initial.body.rows.find((r) => r.productId === coffee)!;
    expect(coffeeInitial.onHand).toBe(100);
    expect(coffeeInitial.mainQty).toBe(100);
    expect(coffeeInitial.byWarehouse).toEqual({
      [String(branch1.id)]: 0,
      [String(branch2.id)]: 0,
    });
    expect(coffeeInitial.selectedQty).toBe(0);

    // MAIN → BR1: 30 units.
    const first = await createTransfer(db, {
      clientRequestId: 'wh-tr-1',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: branch1.id,
      note: '  opening branch  ',
      items: [{ productId: coffee, qty: 30 }],
    });
    expect(first.status).toBe(201);
    const firstDto = await readJson<TransferDto>(first);
    expect(firstDto.transferNo).toBe(`WT-${today.replace(/-/g, '')}-000001`);
    expect(firstDto.fromWarehouseCode).toBe('MAIN');
    expect(firstDto.toWarehouseCode).toBe('BR1');
    expect(firstDto.toWarehouseNameEn).toBe('Branch One');
    expect(firstDto.note).toBe('opening branch');
    expect(firstDto.actor).toBe('tester');
    expect(firstDto.transferDate).toBe(today);
    expect(firstDto.items).toHaveLength(1);
    expect(firstDto.items[0]).toMatchObject({
      productId: coffee,
      sku: 'W-1',
      qty: 30,
    });

    // products.on_hand is untouched by internal transfers.
    const productRow = await db
      .prepare('SELECT on_hand FROM products WHERE id = ?')
      .bind(coffee)
      .first<{ on_hand: number }>();
    expect(productRow?.on_hand).toBe(100);

    const afterFirst = await stock(db, `?warehouseId=${branch1.id}`);
    const coffeeAfter = afterFirst.body.rows.find((r) => r.productId === coffee)!;
    expect(coffeeAfter.onHand).toBe(100);
    expect(coffeeAfter.mainQty).toBe(70);
    expect(coffeeAfter.byWarehouse[String(branch1.id)]).toBe(30);
    expect(coffeeAfter.byWarehouse[String(branch2.id)]).toBe(0);
    expect(coffeeAfter.selectedQty).toBe(30);

    const mainSelected = await stock(db, `?warehouseId=${mainId}`);
    expect(mainSelected.body.rows.find((r) => r.productId === coffee)!.selectedQty).toBe(70);

    // BR1 → BR2: 10 units (branch to branch).
    const second = await createTransfer(db, {
      clientRequestId: 'wh-tr-2',
      transferDate: today,
      fromWarehouseId: branch1.id,
      toWarehouseId: branch2.id,
      items: [{ productId: coffee, qty: 10 }],
    });
    expect(second.status).toBe(201);
    const secondDto = await readJson<TransferDto>(second);
    expect(secondDto.transferNo).toBe(`WT-${today.replace(/-/g, '')}-000002`);

    const afterSecond = await stock(db);
    const coffeeSecond = afterSecond.body.rows.find((r) => r.productId === coffee)!;
    expect(coffeeSecond.onHand).toBe(100);
    expect(coffeeSecond.mainQty).toBe(70);
    expect(coffeeSecond.byWarehouse[String(branch1.id)]).toBe(20);
    expect(coffeeSecond.byWarehouse[String(branch2.id)]).toBe(10);

    // BR2 → MAIN: moves back to the implicit default stock.
    const third = await createTransfer(db, {
      clientRequestId: 'wh-tr-3',
      transferDate: today,
      fromWarehouseId: branch2.id,
      toWarehouseId: mainId,
      items: [{ productId: coffee, qty: 4 }],
    });
    expect(third.status).toBe(201);
    const afterThird = await stock(db);
    const coffeeThird = afterThird.body.rows.find((r) => r.productId === coffee)!;
    expect(coffeeThird.mainQty).toBe(74);
    expect(coffeeThird.byWarehouse[String(branch2.id)]).toBe(6);
    expect(coffeeThird.byWarehouse[String(branch1.id)]).toBe(20);
    expect(coffeeThird.onHand).toBe(100);

    // Zero quantity rows can be hidden (includeZero=0) while keeping all active by default.
    const teaRow = afterThird.body.rows.find((r) => r.productId === tea)!;
    expect(teaRow.onHand).toBe(10);
    expect(teaRow.mainQty).toBe(10);
    const nonZero = await stock(db, '?includeZero=0');
    expect(nonZero.body.rows.map((r) => r.sku)).toEqual(['W-1', 'W-2']);
    // Search filter matches sku/name.
    const searched = await stock(db, '?q=tea');
    expect(searched.body.rows.map((r) => r.sku)).toEqual(['W-2']);
  });

  it('validates availability for default and branch sources', async () => {
    const { db } = await openDb();
    const mainId = await defaultWarehouseId(db);
    const { coffee, tea } = await seedProducts(db);
    const branch1 = await createBranch(db, 'BR1');
    const branch2 = await createBranch(db, 'BR2');
    const today = businessDateInTz(new Date(), await storeTimezone(db));

    // Allocate 30 coffee and 6 tea to BR1.
    const seedTransfer = await createTransfer(db, {
      clientRequestId: 'wh-avail-seed',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: branch1.id,
      items: [
        { productId: coffee, qty: 30 },
        { productId: tea, qty: 6 },
      ],
    });
    expect(seedTransfer.status).toBe(201);

    // Branch has 30 coffee; asking for 31 fails with details.
    const branchShort = await createTransfer(db, {
      clientRequestId: 'wh-avail-1',
      transferDate: today,
      fromWarehouseId: branch1.id,
      toWarehouseId: branch2.id,
      items: [{ productId: coffee, qty: 31 }],
    });
    expect(branchShort.status).toBe(422);
    expect(await errorCode(branchShort)).toBe('INSUFFICIENT_WAREHOUSE_STOCK');
    expect(await errorDetails(branchShort)).toMatchObject({
      productId: coffee,
      availableQty: 30,
      requestedQty: 31,
    });

    // MAIN residual for tea = 10 - 6 = 4; asking for 5 fails.
    const mainShort = await createTransfer(db, {
      clientRequestId: 'wh-avail-2',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: branch2.id,
      items: [{ productId: tea, qty: 5 }],
    });
    expect(mainShort.status).toBe(422);
    expect(await errorCode(mainShort)).toBe('INSUFFICIENT_WAREHOUSE_STOCK');
    expect(await errorDetails(mainShort)).toMatchObject({
      productId: tea,
      availableQty: 4,
      requestedQty: 5,
    });

    // Nothing was written by the failed attempts.
    const transferCount = await db
      .prepare('SELECT COUNT(*) AS n FROM warehouse_transfers')
      .bind()
      .first<{ n: number }>();
    expect(Number(transferCount?.n)).toBe(1);
    const stockRows = await db
      .prepare('SELECT product_id, warehouse_id, qty FROM warehouse_stock ORDER BY product_id')
      .bind()
      .all<{ product_id: number; warehouse_id: number; qty: number }>();
    const stockByProduct = new Map(stockRows.results.map((row) => [row.product_id, row]));
    expect(stockRows.results).toHaveLength(2);
    expect(stockByProduct.get(coffee)).toEqual({
      product_id: coffee,
      warehouse_id: branch1.id,
      qty: 30,
    });
    expect(stockByProduct.get(tea)).toEqual({
      product_id: tea,
      warehouse_id: branch1.id,
      qty: 6,
    });
  });

  it('is idempotent on clientRequestId and replays the existing transfer', async () => {
    const { db } = await openDb();
    const mainId = await defaultWarehouseId(db);
    const { coffee } = await seedProducts(db);
    const branch = await createBranch(db, 'BR1');
    const today = businessDateInTz(new Date(), await storeTimezone(db));
    const body = {
      clientRequestId: 'wh-idem-1',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: branch.id,
      items: [{ productId: coffee, qty: 12 }],
    };

    const first = await createTransfer(db, body);
    expect(first.status).toBe(201);
    const firstDto = await readJson<TransferDto>(first);

    const replay = await createTransfer(db, body);
    expect(replay.status).toBe(200);
    const replayDto = await readJson<TransferDto>(replay);
    expect(replayDto.id).toBe(firstDto.id);
    expect(replayDto.transferNo).toBe(firstDto.transferNo);

    const count = await db
      .prepare('SELECT COUNT(*) AS n FROM warehouse_transfers')
      .bind()
      .first<{ n: number }>();
    expect(Number(count?.n)).toBe(1);
    const stockRow = await db
      .prepare('SELECT qty FROM warehouse_stock WHERE product_id = ? AND warehouse_id = ?')
      .bind(coffee, branch.id)
      .first<{ qty: number }>();
    expect(stockRow?.qty).toBe(12);
  });

  it('numbers transfers per date and lists newest first with filters and detail', async () => {
    const { db } = await openDb();
    const mainId = await defaultWarehouseId(db);
    const { coffee, tea } = await seedProducts(db);
    const branch = await createBranch(db, 'BR1');
    const today = businessDateInTz(new Date(), await storeTimezone(db));
    const yesterday = shiftDate(today, -1);
    const compactToday = today.replace(/-/g, '');
    const compactYesterday = yesterday.replace(/-/g, '');

    const t1 = await readJson<TransferDto>(
      await createTransfer(db, {
        clientRequestId: 'wh-list-1',
        transferDate: yesterday,
        fromWarehouseId: mainId,
        toWarehouseId: branch.id,
        items: [{ productId: coffee, qty: 5 }],
      }),
    );
    expect(t1.transferNo).toBe(`WT-${compactYesterday}-000001`);

    const t2 = await readJson<TransferDto>(
      await createTransfer(db, {
        clientRequestId: 'wh-list-2',
        transferDate: today,
        fromWarehouseId: mainId,
        toWarehouseId: branch.id,
        items: [
          { productId: coffee, qty: 3 },
          { productId: tea, qty: 2 },
        ],
      }),
    );
    expect(t2.transferNo).toBe(`WT-${compactToday}-000001`);

    const t3 = await readJson<TransferDto>(
      await createTransfer(db, {
        clientRequestId: 'wh-list-3',
        transferDate: today,
        fromWarehouseId: branch.id,
        toWarehouseId: mainId,
        items: [{ productId: tea, qty: 1 }],
      }),
    );
    expect(t3.transferNo).toBe(`WT-${compactToday}-000002`);

    const all = await readJson<TransferList>(
      await warehousesApi.onRequestTransfers(
        ctx(db, getRequest('http://localhost/api/warehouses/transfers')),
      ),
    );
    expect(all.total).toBe(3);
    expect(all.transfers.map((t) => t.id)).toEqual([t3.id, t2.id, t1.id]);
    expect(all.transfers[1].items).toHaveLength(2);
    expect(all.transfers[1].items.map((i) => i.sku).sort()).toEqual(['W-1', 'W-2']);

    const ranged = await readJson<TransferList>(
      await warehousesApi.onRequestTransfers(
        ctx(
          db,
          getRequest(
            `http://localhost/api/warehouses/transfers?from=${today}&to=${today}&limit=1&offset=1`,
          ),
        ),
      ),
    );
    expect(ranged.total).toBe(2);
    expect(ranged.transfers.map((t) => t.id)).toEqual([t2.id]);
    expect(ranged.limit).toBe(1);
    expect(ranged.offset).toBe(1);

    const byWarehouse = await readJson<TransferList>(
      await warehousesApi.onRequestTransfers(
        ctx(
          db,
          getRequest(`http://localhost/api/warehouses/transfers?warehouseId=${branch.id}`),
        ),
      ),
    );
    expect(byWarehouse.total).toBe(3);

    const invalidRange = await warehousesApi.onRequestTransfers(
      ctx(
        db,
        getRequest('http://localhost/api/warehouses/transfers?from=2026-12-10&to=2026-12-01'),
      ),
    );
    expect(invalidRange.status).toBe(422);

    const detail = await warehousesApi.onRequestGet(
      ctx(db, getRequest(`http://localhost/api/warehouses/transfers/${t2.id}`)),
    );
    expect(detail.status).toBe(200);
    expect((await readJson<TransferDto>(detail)).transferNo).toBe(t2.transferNo);

    const missing = await warehousesApi.onRequestGetTransfer(
      ctx(
        db,
        getRequest('http://localhost/api/warehouses/transfers/99999'),
        { id: '99999' },
      ),
    );
    expect(missing.status).toBe(404);
    expect(await errorCode(missing)).toBe('TRANSFER_NOT_FOUND');
  });

  it('rejects invalid transfer payloads and protects the default warehouse stock view', async () => {
    const { db } = await openDb();
    const mainId = await defaultWarehouseId(db);
    const { coffee } = await seedProducts(db);
    const branch = await createBranch(db, 'BR1');
    const inactive = await createBranch(db, 'BR-OLD');
    await warehousesApi.onRequestPatch(
      ctx(
        db,
        jsonRequest(`http://localhost/api/warehouses/${inactive.id}`, 'PATCH', { active: false }),
        { id: String(inactive.id) },
      ),
    );
    const today = businessDateInTz(new Date(), await storeTimezone(db));

    const sameWarehouse = await createTransfer(db, {
      clientRequestId: 'wh-bad-1',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: mainId,
      items: [{ productId: coffee, qty: 1 }],
    });
    expect(sameWarehouse.status).toBe(422);
    expect(await errorCode(sameWarehouse)).toBe('VALIDATION_ERROR');

    const future = await createTransfer(db, {
      clientRequestId: 'wh-bad-2',
      transferDate: shiftDate(today, 1),
      fromWarehouseId: mainId,
      toWarehouseId: branch.id,
      items: [{ productId: coffee, qty: 1 }],
    });
    expect(future.status).toBe(422);
    expect(await errorCode(future)).toBe('VALIDATION_ERROR');

    const fakeDate = await createTransfer(db, {
      clientRequestId: 'wh-bad-3',
      transferDate: '2026-02-30',
      fromWarehouseId: mainId,
      toWarehouseId: branch.id,
      items: [{ productId: coffee, qty: 1 }],
    });
    expect(fakeDate.status).toBe(422);

    const duplicateProduct = await createTransfer(db, {
      clientRequestId: 'wh-bad-4',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: branch.id,
      items: [
        { productId: coffee, qty: 1 },
        { productId: coffee, qty: 2 },
      ],
    });
    expect(duplicateProduct.status).toBe(422);
    expect(await errorCode(duplicateProduct)).toBe('VALIDATION_ERROR');

    const zeroQty = await createTransfer(db, {
      clientRequestId: 'wh-bad-5',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: branch.id,
      items: [{ productId: coffee, qty: 0 }],
    });
    expect(zeroQty.status).toBe(422);

    const emptyItems = await createTransfer(db, {
      clientRequestId: 'wh-bad-6',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: branch.id,
      items: [],
    });
    expect(emptyItems.status).toBe(400);

    const missingWarehouse = await createTransfer(db, {
      clientRequestId: 'wh-bad-7',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: 99999,
      items: [{ productId: coffee, qty: 1 }],
    });
    expect(missingWarehouse.status).toBe(404);
    expect(await errorCode(missingWarehouse)).toBe('WAREHOUSE_NOT_FOUND');

    const inactiveDest = await createTransfer(db, {
      clientRequestId: 'wh-bad-8',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: inactive.id,
      items: [{ productId: coffee, qty: 1 }],
    });
    expect(inactiveDest.status).toBe(422);

    const missingProduct = await createTransfer(db, {
      clientRequestId: 'wh-bad-9',
      transferDate: today,
      fromWarehouseId: mainId,
      toWarehouseId: branch.id,
      items: [{ productId: 99999, qty: 1 }],
    });
    expect(missingProduct.status).toBe(422);

    const none = await db
      .prepare('SELECT COUNT(*) AS n FROM warehouse_transfers')
      .bind()
      .first<{ n: number }>();
    expect(Number(none?.n)).toBe(0);

    const badStockWarehouse = await stock(db, '?warehouseId=abc');
    expect(badStockWarehouse.status).toBe(422);
    const unknownStockWarehouse = await stock(db, '?warehouseId=99999');
    expect(unknownStockWarehouse.status).toBe(404);
    const inactiveStockWarehouse = await stock(db, `?warehouseId=${inactive.id}`);
    expect(inactiveStockWarehouse.status).toBe(422);
  });

  it('keeps mainQty as a residual that may go negative on inconsistent data', async () => {
    const { db } = await openDb();
    const { coffee } = await seedProducts(db);
    const branch = await createBranch(db, 'BR1');
    // Simulate a legacy inconsistency: more allocated than on_hand.
    await insertRow(db, 'warehouse_stock', {
      product_id: coffee,
      warehouse_id: branch.id,
      qty: 130,
    });
    const result = await stock(db);
    const row = result.body.rows.find((r) => r.productId === coffee)!;
    expect(row.onHand).toBe(100);
    expect(row.mainQty).toBe(-30);
    expect(row.byWarehouse[String(branch.id)]).toBe(130);
  });
});

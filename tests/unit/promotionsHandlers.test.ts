// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import {
  onRequestDelete,
  onRequestGet,
  onRequestPatch,
  onRequestPost,
} from '../../server/api/promotions';
import {
  createMigratedDb,
  insertRow,
  jsonRequest,
  type TestDatabase,
} from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const db of open.splice(0).reverse()) db.cleanup();
});

interface CtxOptions {
  params?: Record<string, string>;
  actor?: Record<string, unknown> | null;
}

function ctx(
  method: string,
  path: string,
  db: DatabaseHandle,
  body?: unknown,
  options: CtxOptions = {},
): any {
  const request =
    body === undefined
      ? new Request(`http://127.0.0.1${path}`, { method })
      : jsonRequest(`http://127.0.0.1${path}`, method, body);
  const actor =
    options.actor === undefined
      ? {
          email: 'owner',
          source: 'password',
          role: 'owner',
          permissions: ['*'],
          maxDiscountPercent: 100,
        }
      : options.actor;
  return {
    request,
    env: { DB: db },
    params: options.params ?? {},
    data: actor === null ? {} : { actor },
  };
}

async function readJson<T = any>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface Fixture {
  db: DatabaseHandle;
  productId: number;
  categoryId: number;
}

async function setup(): Promise<Fixture> {
  const testDb = await createMigratedDb();
  open.push(testDb);
  const db = testDb.db;
  const categoryId = await insertRow(db, 'categories', {
    name_en: 'Drinks',
    active: 1,
  });
  const productId = await insertRow(db, 'products', {
    sku: 'P-1',
    name_en: 'Cola',
    cost_usd_cents: 1000,
    on_hand: 20,
    unit: 'piece',
    base_unit: 'piece',
    active: 1,
  });
  return { db, productId, categoryId };
}

async function auditRows(db: DatabaseHandle): Promise<any[]> {
  const { results } = await db
    .prepare('SELECT * FROM audit_log ORDER BY id ASC')
    .bind()
    .all<Record<string, unknown>>();
  return results;
}

async function createPromotion(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<any> {
  const res = await onRequestPost(ctx('POST', '/api/promotions', db, body));
  expect(res.status).toBe(201);
  return readJson(res);
}

describe('promotions handlers — create / validation', () => {
  it('creates percent_off, amount_off and buy_x_get_y promotions with defaults and audit', async () => {
    const { db, productId, categoryId } = await setup();

    const percentRes = await onRequestPost(
      ctx('POST', '/api/promotions', db, {
        name: '  Ten percent  ',
        type: 'percent_off',
        percentBp: 1000,
      }),
    );
    expect(percentRes.status).toBe(201);
    const percent = await readJson(percentRes);
    expect(percent).toMatchObject({
      name: 'Ten percent',
      type: 'percent_off',
      targetType: 'all',
      productId: null,
      categoryId: null,
      percentBp: 1000,
      amountUsdCents: 0,
      minQty: 1,
      buyQty: 1,
      getQty: 1,
      active: true,
      startsAt: null,
      endsAt: null,
    });
    expect(Object.keys(percent).sort()).toEqual(
      [
        'active',
        'amountUsdCents',
        'buyQty',
        'categoryId',
        'createdAt',
        'endsAt',
        'getQty',
        'id',
        'minQty',
        'name',
        'percentBp',
        'productId',
        'startsAt',
        'targetType',
        'type',
        'updatedAt',
      ].sort(),
    );
    expect(typeof percent.id).toBe('number');
    expect(typeof percent.createdAt).toBe('string');
    expect(typeof percent.updatedAt).toBe('string');

    const amountRes = await onRequestPost(
      ctx('POST', '/api/promotions', db, {
        name: '$2 off Cola',
        type: 'amount_off',
        amountUsdCents: 200,
        targetType: 'product',
        productId,
        minQty: 2,
        startsAt: 1_700_000_000_000,
        endsAt: 1_800_000_000_000,
        active: false,
      }),
    );
    expect(amountRes.status).toBe(201);
    const amount = await readJson(amountRes);
    expect(amount).toMatchObject({
      name: '$2 off Cola',
      type: 'amount_off',
      targetType: 'product',
      productId,
      categoryId: null,
      amountUsdCents: 200,
      percentBp: 0,
      minQty: 2,
      active: false,
      startsAt: 1_700_000_000_000,
      endsAt: 1_800_000_000_000,
    });

    const bxgyRes = await onRequestPost(
      ctx('POST', '/api/promotions', db, {
        name: '2+1 drinks',
        type: 'buy_x_get_y',
        buyQty: 2,
        getQty: 1,
        targetType: 'category',
        categoryId,
        active: true,
      }),
    );
    expect(bxgyRes.status).toBe(201);
    const bxgy = await readJson(bxgyRes);
    expect(bxgy).toMatchObject({
      name: '2+1 drinks',
      type: 'buy_x_get_y',
      targetType: 'category',
      productId: null,
      categoryId,
      buyQty: 2,
      getQty: 1,
      minQty: 1,
      active: true,
      startsAt: null,
      endsAt: null,
    });

    const audits = await auditRows(db);
    expect(audits.map((row) => row.action)).toEqual([
      'promotion.create',
      'promotion.create',
      'promotion.create',
    ]);
    expect(audits[0]).toMatchObject({
      entity_type: 'promotion',
      entity_id: String(percent.id),
      username: 'owner',
      role: 'owner',
    });
    expect(JSON.parse(audits[1].after_json)).toMatchObject({
      id: amount.id,
      name: '$2 off Cola',
      targetType: 'product',
      productId,
    });
  });

  it('rejects invalid payloads with 400 VALIDATION_ERROR and writes nothing', async () => {
    const { db, productId, categoryId } = await setup();
    const base = { name: 'Promo', type: 'percent_off', percentBp: 1000 };
    const invalidBodies: Array<Record<string, unknown>> = [
      { ...base, name: '' },
      { ...base, name: '   ' },
      { ...base, name: 'x'.repeat(121) },
      { ...base, type: 'bogus' },
      { ...base, targetType: 'bogus' },
      { name: 'No percent', type: 'percent_off' },
      { ...base, percentBp: 0 },
      { ...base, percentBp: -1 },
      { ...base, percentBp: 10001 },
      { ...base, percentBp: 10.5 },
      { name: 'No amount', type: 'amount_off' },
      { name: 'Zero amount', type: 'amount_off', amountUsdCents: 0 },
      { ...base, minQty: 0 },
      { name: 'Bad bxgy', type: 'buy_x_get_y', buyQty: 0, getQty: 1 },
      { name: 'Bad bxgy', type: 'buy_x_get_y', buyQty: 2, getQty: 0 },
      { ...base, targetType: 'product' },
      { ...base, targetType: 'product', productId: 99999 },
      { ...base, targetType: 'category' },
      { ...base, targetType: 'category', categoryId: 99999 },
      { ...base, startsAt: 5000, endsAt: 4000 },
      { ...base, startsAt: 1.5 },
      { ...base, endsAt: 'soon' },
      { ...base, active: 'yes' },
    ];
    for (const body of invalidBodies) {
      const res = await onRequestPost(ctx('POST', '/api/promotions', db, body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      const error = await readJson(res);
      expect(error.error.code).toBe('VALIDATION_ERROR');
    }
    // Also a valid product/category target exists to prove the ids are
    // checked against real rows, not just shape.
    expect(productId).toBeGreaterThan(0);
    expect(categoryId).toBeGreaterThan(0);
    const count = await db
      .prepare('SELECT COUNT(*) AS n FROM promotions')
      .bind()
      .first<{ n: number }>();
    expect(Number(count?.n)).toBe(0);
    expect(await auditRows(db)).toEqual([]);
  });
});

describe('promotions handlers — list / active window', () => {
  it('returns all promotions by default and filters activeNow by flag + time window', async () => {
    const { db } = await setup();
    const now = Date.now();
    const activeNow = await createPromotion(db, {
      name: 'Live',
      type: 'percent_off',
      percentBp: 1000,
      startsAt: now - 60_000,
      endsAt: now + 60_000,
    });
    const openWindow = await createPromotion(db, {
      name: 'Always',
      type: 'amount_off',
      amountUsdCents: 100,
    });
    const future = await createPromotion(db, {
      name: 'Future',
      type: 'percent_off',
      percentBp: 1500,
      startsAt: now + 60_000,
    });
    const past = await createPromotion(db, {
      name: 'Past',
      type: 'percent_off',
      percentBp: 1500,
      endsAt: now - 60_000,
    });
    const inactive = await createPromotion(db, {
      name: 'Inactive',
      type: 'percent_off',
      percentBp: 2000,
      active: false,
    });

    const allRes = await onRequestGet(ctx('GET', '/api/promotions', db));
    expect(allRes.status).toBe(200);
    const all = await readJson(allRes);
    expect(all.map((p: any) => p.id)).toEqual([
      activeNow.id,
      openWindow.id,
      future.id,
      past.id,
      inactive.id,
    ]);
    expect(all.find((p: any) => p.id === inactive.id).active).toBe(false);

    const activeRes = await onRequestGet(ctx('GET', '/api/promotions?activeNow=1', db));
    expect(activeRes.status).toBe(200);
    const active = await readJson(activeRes);
    expect(active.map((p: any) => p.id)).toEqual([activeNow.id, openWindow.id]);
  });
});

describe('promotions handlers — patch / delete', () => {
  it('updates partially, validates merged values, audits before/after, and supports 404s', async () => {
    const { db, productId } = await setup();
    const promo = await createPromotion(db, {
      name: 'Ten',
      type: 'percent_off',
      percentBp: 1000,
      startsAt: 1000,
      endsAt: 2000,
    });

    const patchRes = await onRequestPatch(
      ctx(
        'PATCH',
        `/api/promotions/${promo.id}`,
        db,
        { percentBp: 2500, name: '  Twenty five  ' },
        { params: { id: String(promo.id) } },
      ),
    );
    expect(patchRes.status).toBe(200);
    const patched = await readJson(patchRes);
    expect(patched).toMatchObject({
      id: promo.id,
      name: 'Twenty five',
      type: 'percent_off',
      percentBp: 2500,
      targetType: 'all',
      minQty: 1,
      active: true,
      startsAt: 1000,
      endsAt: 2000,
    });

    // Path fallback (no route params) for PATCH + type/target switches.
    const switchRes = await onRequestPatch(
      ctx('PATCH', `/api/promotions/${promo.id}`, db, {
        type: 'amount_off',
        amountUsdCents: 150,
        targetType: 'product',
        productId,
        startsAt: null,
        endsAt: null,
      }),
    );
    expect(switchRes.status).toBe(200);
    expect(await readJson(switchRes)).toMatchObject({
      id: promo.id,
      type: 'amount_off',
      amountUsdCents: 150,
      targetType: 'product',
      productId,
      categoryId: null,
      startsAt: null,
      endsAt: null,
    });

    const clearTargetRes = await onRequestPatch(
      ctx('PATCH', `/api/promotions/${promo.id}`, db, { targetType: 'all' }),
    );
    expect(clearTargetRes.status).toBe(200);
    expect(await readJson(clearTargetRes)).toMatchObject({
      targetType: 'all',
      productId: null,
      categoryId: null,
    });

    const invalidPatches: Array<Record<string, unknown>> = [
      { name: '' },
      { type: 'nope' },
      { targetType: 'product' },
      { targetType: 'category', categoryId: 99999 },
      { targetType: 'product', productId: 99999 },
      { type: 'percent_off', percentBp: 0 },
      { startsAt: 5000, endsAt: 4000 },
      { minQty: 0 },
    ];
    for (const body of invalidPatches) {
      const res = await onRequestPatch(
        ctx('PATCH', `/api/promotions/${promo.id}`, db, body),
      );
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await readJson(res)).error.code).toBe('VALIDATION_ERROR');
    }

    const missingPatch = await onRequestPatch(
      ctx('PATCH', '/api/promotions/99999', db, { name: 'Ghost' }, { params: { id: '99999' } }),
    );
    expect(missingPatch.status).toBe(404);
    expect((await readJson(missingPatch)).error.code).toBe('PROMOTION_NOT_FOUND');
    const invalidIdPatch = await onRequestPatch(
      ctx('PATCH', '/api/promotions/not-a-number', db, { name: 'Ghost' }),
    );
    expect(invalidIdPatch.status).toBe(404);
    expect((await readJson(invalidIdPatch)).error.code).toBe('PROMOTION_NOT_FOUND');

    const audits = await auditRows(db);
    const updates = audits.filter((row) => row.action === 'promotion.update');
    expect(updates).toHaveLength(3);
    expect(JSON.parse(updates[0].before_json)).toMatchObject({ percentBp: 1000, name: 'Ten' });
    expect(JSON.parse(updates[0].after_json)).toMatchObject({ percentBp: 2500, name: 'Twenty five' });
    expect(updates[0]).toMatchObject({
      entity_type: 'promotion',
      entity_id: String(promo.id),
    });

    const deleteRes = await onRequestDelete(
      ctx('DELETE', `/api/promotions/${promo.id}`, db, undefined, {
        params: { id: String(promo.id) },
      }),
    );
    expect(deleteRes.status).toBe(200);
    expect(await readJson(deleteRes)).toEqual({ deleted: promo.id });
    const remaining = await db
      .prepare('SELECT COUNT(*) AS n FROM promotions WHERE id = ?')
      .bind(promo.id)
      .first<{ n: number }>();
    expect(Number(remaining?.n)).toBe(0);

    const deleteAudit = (await auditRows(db)).find(
      (row) => row.action === 'promotion.delete',
    );
    expect(deleteAudit).toMatchObject({
      entity_type: 'promotion',
      entity_id: String(promo.id),
    });
    expect(JSON.parse(deleteAudit!.before_json)).toMatchObject({
      id: promo.id,
      targetType: 'all',
    });

    const secondDelete = await onRequestDelete(
      ctx('DELETE', `/api/promotions/${promo.id}`, db),
    );
    expect(secondDelete.status).toBe(404);
    expect((await readJson(secondDelete)).error.code).toBe('PROMOTION_NOT_FOUND');

    const invalidDelete = await onRequestDelete(
      ctx('DELETE', '/api/promotions/abc', db),
    );
    expect(invalidDelete.status).toBe(404);
    expect((await readJson(invalidDelete)).error.code).toBe('PROMOTION_NOT_FOUND');
  });
});

/**
 * Stocktakes API (v3, Feature 3 backend).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET    /api/stocktakes`                     → Summary[]
 * - `POST   /api/stocktakes`                     → 201 Detail (idempotent by clientRequestId → 200)
 * - `GET    /api/stocktakes/:id`                 → Detail
 * - `POST   /api/stocktakes/:id/scan`            → Detail + `scanned`
 * - `PATCH  /api/stocktakes/:id/items/:itemId`   → Detail
 * - `POST   /api/stocktakes/:id/complete`        → Detail + `variances`
 * - `POST   /api/stocktakes/:id/cancel`          → Detail
 *
 * One module serves every stocktake route, so each exported handler also
 * disambiguates by HTTP method + pathname (with `context.params` preferred
 * when the route table supplies it).
 *
 * DTO semantics:
 * - Summary `{id,name,status,categoryId,categoryName,categoryNameEn,blindCount,
 *   note,itemCount,countedCount,createdBy,createdAt,completedAt}`.
 * - Detail `{session,items:[{id,productId,sku,nameEn,nameAr,categoryId,
 *   categoryColor,categoryIcon,unit,baseUnit,expectedQty,countedQty,variance,
 *   unitCostUsdCents,varianceValueUsdCents,note}]}`.
 * - `expectedQty` is live `products.on_hand` while the session is counting;
 *   once completed it is the `stocktake_items.expected_qty` snapshot taken
 *   right before stock adjustments (falling back to current on_hand when
 *   the snapshot is NULL), so completed variances survive.
 * - `variance = countedQty !== null ? countedQty - expectedQty : null`;
 *   `varianceValueUsdCents = variance * products.cost_usd_cents`.
 */
import { z } from 'zod';
import { parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { writeAudit, type AuditEntry } from './_lib/audit';
import { periodLockGuard } from './_lib/accountingExtras';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { businessDateInTz, storeTimezone } from './_lib/shiftMath';

export interface StocktakesEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface StocktakesContext {
  request: Request;
  env: StocktakesEnv;
  params?: Record<string, string>;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export type StocktakeStatus = 'counting' | 'completed' | 'cancelled';

export interface StocktakeSummaryDto {
  id: number;
  name: string;
  status: StocktakeStatus;
  categoryId: number | null;
  categoryName: string | null;
  categoryNameEn: string | null;
  blindCount: boolean;
  note: string | null;
  itemCount: number;
  countedCount: number;
  createdBy: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface StocktakeItemDto {
  id: number;
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  categoryId: number | null;
  categoryColor: string | null;
  categoryIcon: string | null;
  unit: string;
  baseUnit: string;
  expectedQty: number;
  countedQty: number | null;
  variance: number | null;
  unitCostUsdCents: number;
  varianceValueUsdCents: number | null;
  note: string | null;
}

export interface StocktakeDetailDto {
  session: StocktakeSummaryDto;
  items: StocktakeItemDto[];
}

export interface StocktakeVarianceDto {
  productId: number;
  sku: string;
  nameEn: string | null;
  nameAr: string | null;
  expectedQty: number;
  countedQty: number;
  variance: number;
  unitCostUsdCents: number;
  varianceValueUsdCents: number;
}

/* ------------------------------------------------------------------ */
/* Row shapes + DTO mapping                                           */
/* ------------------------------------------------------------------ */

interface SessionRow {
  id: number;
  name: string;
  status: string;
  category_id: number | null;
  blind_count: number;
  note: string | null;
  created_by: string | null;
  completed_by: string | null;
  client_request_id: string | null;
  created_at: string;
  completed_at: string | null;
  category_name_ar: string | null;
  category_name_en: string | null;
  item_count: number;
  counted_count: number;
}

interface ItemRow {
  id: number;
  product_id: number;
  counted_qty: number | null;
  stored_expected_qty: number | null;
  note: string | null;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
  category_id: number | null;
  unit: string;
  base_unit: string;
  on_hand: number;
  cost_usd_cents: number;
  category_color: string | null;
  category_icon: string | null;
}

interface SessionBasicRow {
  id: number;
  name: string;
  status: string;
}

interface ScanProductRow {
  id: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
}

interface CompleteItemRow {
  item_id: number;
  product_id: number;
  counted_qty: number | null;
  on_hand: number;
  cost_usd_cents: number;
  sku: string;
  name_en: string | null;
  name_ar: string | null;
}

function normalizeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

const SESSION_SELECT = `
  SELECT s.id, s.name, s.status, s.category_id, s.blind_count, s.note,
         s.created_by, s.completed_by, s.client_request_id, s.created_at,
         s.completed_at,
         c.name_ar AS category_name_ar, c.name_en AS category_name_en,
         (SELECT COUNT(*) FROM stocktake_items si WHERE si.session_id = s.id) AS item_count,
         (SELECT COUNT(*) FROM stocktake_items si
           WHERE si.session_id = s.id AND si.counted_qty IS NOT NULL) AS counted_count
    FROM stocktake_sessions s
    LEFT JOIN categories c ON c.id = s.category_id`;

const ITEM_SELECT = `
  SELECT si.id, si.product_id, si.counted_qty,
         si.expected_qty AS stored_expected_qty, si.note,
         p.sku, p.name_en, p.name_ar, p.category_id, p.unit, p.base_unit,
         p.on_hand, p.cost_usd_cents,
         c.color AS category_color, c.icon AS category_icon
    FROM stocktake_items si
    JOIN products p ON p.id = si.product_id
    LEFT JOIN categories c ON c.id = p.category_id
   WHERE si.session_id = ?
   ORDER BY si.id ASC`;

function toSummary(row: SessionRow): StocktakeSummaryDto {
  const categoryAr = normalizeText(row.category_name_ar);
  const categoryEn = normalizeText(row.category_name_en);
  return {
    id: row.id,
    name: row.name,
    status: row.status as StocktakeStatus,
    categoryId: row.category_id,
    categoryName: categoryAr ?? categoryEn,
    categoryNameEn: categoryEn ?? categoryAr,
    blindCount: row.blind_count === 1,
    note: normalizeText(row.note),
    itemCount: Number(row.item_count ?? 0),
    countedCount: Number(row.counted_count ?? 0),
    createdBy: normalizeText(row.created_by),
    createdAt: row.created_at,
    completedAt: row.completed_at ?? null,
  };
}

async function fetchSummary(
  db: DatabaseHandle,
  id: number,
): Promise<StocktakeSummaryDto | null> {
  const row = await db
    .prepare(`${SESSION_SELECT} WHERE s.id = ?`)
    .bind(id)
    .first<SessionRow>();
  return row ? toSummary(row) : null;
}

async function loadSessionBasic(
  db: DatabaseHandle,
  id: number,
): Promise<SessionBasicRow | null> {
  return db
    .prepare('SELECT id, name, status FROM stocktake_sessions WHERE id = ?')
    .bind(id)
    .first<SessionBasicRow>();
}

async function fetchDetail(
  db: DatabaseHandle,
  id: number,
): Promise<StocktakeDetailDto | null> {
  const session = await fetchSummary(db, id);
  if (!session) return null;
  const { results } = await db.prepare(ITEM_SELECT).bind(id).all<ItemRow>();
  const counting = session.status === 'counting';
  const items = results.map<StocktakeItemDto>((row) => {
    const expectedQty =
      !counting && row.stored_expected_qty !== null ? row.stored_expected_qty : row.on_hand;
    const countedQty = row.counted_qty;
    const variance = countedQty !== null ? countedQty - expectedQty : null;
    const unitCostUsdCents = row.cost_usd_cents;
    return {
      id: row.id,
      productId: row.product_id,
      sku: row.sku,
      nameEn: normalizeText(row.name_en),
      nameAr: normalizeText(row.name_ar),
      categoryId: row.category_id,
      categoryColor: normalizeText(row.category_color),
      categoryIcon: normalizeText(row.category_icon),
      unit: row.unit,
      baseUnit: row.base_unit,
      expectedQty,
      countedQty,
      variance,
      unitCostUsdCents,
      varianceValueUsdCents: variance !== null ? variance * unitCostUsdCents : null,
      note: normalizeText(row.note),
    };
  });
  return { session, items };
}

/* ------------------------------------------------------------------ */
/* Path + params parsing                                              */
/* ------------------------------------------------------------------ */

function parsePositiveInt(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

interface ParsedStocktakePath {
  sessionId: number | null;
  itemId: number | null;
  suffix: string | null;
  hasSessionSegment: boolean;
}

function parseStocktakePath(context: StocktakesContext): ParsedStocktakePath {
  const pathname = new URL(context.request.url).pathname;
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const index = segments.indexOf('stocktakes');
  const rest = index >= 0 ? segments.slice(index + 1) : [];
  const params = context.params ?? {};

  const hasSessionSegment = rest.length > 0 || params.id !== undefined;
  let sessionId = parsePositiveInt(params.id);
  if (sessionId === null) sessionId = parsePositiveInt(rest[0]);

  let suffix: string | null = null;
  let itemId = parsePositiveInt(params.itemId ?? params.item);
  if (rest.length >= 2) {
    if (rest[1] === 'items') {
      suffix = 'items';
      if (itemId === null) itemId = parsePositiveInt(rest[2]);
    } else {
      suffix = rest[1];
    }
  }

  return { sessionId, itemId, suffix, hasSessionSegment };
}

/* ------------------------------------------------------------------ */
/* Request bodies                                                     */
/* ------------------------------------------------------------------ */

const createSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(120),
  categoryId: z.number().int().positive().nullable().optional(),
  blindCount: z.boolean().optional(),
  note: z.string().max(500).nullable().optional(),
});

const scanSchema = z.object({
  code: z.string().trim().min(1).max(200),
});

const itemPatchSchema = z.object({
  countedQty: z.number().int().min(0).nullable(),
  note: z.string().max(500).nullable().optional(),
});

const completeSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(120).optional(),
});

type CompleteBody = z.infer<typeof completeSchema>;

async function parseCompleteBody(
  request: Request,
): Promise<{ ok: true; data: CompleteBody } | { ok: false; response: Response }> {
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return { ok: false, response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON') };
  }
  if (rawBody.trim() === '') return { ok: true, data: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(rawBody) as unknown;
  } catch {
    return { ok: false, response: fail('VALIDATION_ERROR', 400, 'Request body must be valid JSON') };
  }
  const parsed = completeSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 400, 'Validation failed', parsed.error.issues),
    };
  }
  return { ok: true, data: parsed.data };
}

/* ------------------------------------------------------------------ */
/* Audit helper (best-effort: never fails the stocktake operation)    */
/* ------------------------------------------------------------------ */

function actorEmail(actor: Actor | null | undefined): string | null {
  return normalizeText(actor?.email);
}

async function audit(
  db: DatabaseHandle,
  actor: Actor | null,
  entry: AuditEntry,
): Promise<void> {
  try {
    await writeAudit(db, actor, entry);
  } catch (err) {
    console.error('stocktake audit failed', err);
  }
}

/* ------------------------------------------------------------------ */
/* Handlers                                                           */
/* ------------------------------------------------------------------ */

async function handleList(db: DatabaseHandle): Promise<Response> {
  const { results } = await db
    .prepare(`${SESSION_SELECT} ORDER BY s.created_at DESC, s.id DESC`)
    .bind()
    .all<SessionRow>();
  return json(results.map(toSummary));
}

async function handleDetail(context: StocktakesContext, sessionId: number): Promise<Response> {
  const db = dbFromEnv(context.env);
  const detail = await fetchDetail(db, sessionId);
  if (!detail) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found', { stocktakeId: sessionId });
  }
  return json(detail);
}

async function handleCreate(context: StocktakesContext): Promise<Response> {
  const parsed = await parseBody(createSchema, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;
  const db = dbFromEnv(context.env);

  // Idempotent replay by creation key → existing Detail (200), no duplicate.
  const replay = await db
    .prepare(`${SESSION_SELECT} WHERE s.client_request_id = ?`)
    .bind(data.clientRequestId)
    .first<SessionRow>();
  if (replay) {
    const detail = await fetchDetail(db, replay.id);
    if (detail) return json(detail, 200);
  }

  const categoryId = data.categoryId ?? null;
  if (categoryId !== null) {
    const category = await db
      .prepare('SELECT id FROM categories WHERE id = ?')
      .bind(categoryId)
      .first<{ id: number }>();
    if (!category) {
      return fail('CATEGORY_NOT_FOUND', 422, 'Category not found', { categoryId });
    }
  }

  const actor = context.data?.actor ?? null;
  const actorName = actorEmail(actor);
  const blind = data.blindCount === undefined ? 1 : data.blindCount ? 1 : 0;
  const note = normalizeText(data.note);

  try {
    if (categoryId === null) {
      await db.batch([
        db
          .prepare(
            `INSERT INTO stocktake_sessions
               (name, status, category_id, blind_count, note, created_by, client_request_id)
             VALUES (?, 'counting', NULL, ?, ?, ?, ?)`,
          )
          .bind(data.name, blind, note, actorName, data.clientRequestId),
        db
          .prepare(
            `INSERT INTO stocktake_items (session_id, product_id)
             SELECT (SELECT id FROM stocktake_sessions WHERE client_request_id = ?), id
               FROM products
              WHERE active = 1`,
          )
          .bind(data.clientRequestId),
      ]);
    } else {
      await db.batch([
        db
          .prepare(
            `INSERT INTO stocktake_sessions
               (name, status, category_id, blind_count, note, created_by, client_request_id)
             VALUES (?, 'counting', ?, ?, ?, ?, ?)`,
          )
          .bind(data.name, categoryId, blind, note, actorName, data.clientRequestId),
        db
          .prepare(
            `INSERT INTO stocktake_items (session_id, product_id)
             SELECT (SELECT id FROM stocktake_sessions WHERE client_request_id = ?), id
               FROM products
              WHERE active = 1 AND category_id = ?`,
          )
          .bind(data.clientRequestId, categoryId),
      ]);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unique/i.test(message)) {
      const existing = await db
        .prepare(`${SESSION_SELECT} WHERE s.client_request_id = ?`)
        .bind(data.clientRequestId)
        .first<SessionRow>();
      if (existing) {
        const detail = await fetchDetail(db, existing.id);
        if (detail) return json(detail, 200);
      }
    }
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to create stocktake');
  }

  const created = await db
    .prepare('SELECT id FROM stocktake_sessions WHERE client_request_id = ?')
    .bind(data.clientRequestId)
    .first<{ id: number }>();
  if (!created) return fail('INTERNAL_ERROR', 500, 'Failed to create stocktake');
  const detail = await fetchDetail(db, created.id);
  if (!detail) return fail('INTERNAL_ERROR', 500, 'Failed to create stocktake');

  await audit(db, actor, {
    action: 'stocktake.create',
    entityType: 'stocktake',
    entityId: created.id,
    summary: `جرد جديد: ${data.name}`,
    metadata: {
      name: data.name,
      categoryId,
      blindCount: blind === 1,
      itemCount: detail.session.itemCount,
    },
  });

  return json(detail, 201);
}

function findProductForScan(
  db: DatabaseHandle,
  code: string,
): Promise<ScanProductRow | null> {
  const idCandidate = /^\d+$/.test(code) ? Number(code) : null;
  const idValue = idCandidate !== null && Number.isSafeInteger(idCandidate) ? idCandidate : -1;
  return db
    .prepare(
      `SELECT id, sku, name_en, name_ar
         FROM products
        WHERE (barcode IS NOT NULL AND barcode <> '' AND barcode = ? COLLATE NOCASE)
           OR sku = ? COLLATE NOCASE
           OR id = ?
        ORDER BY CASE
                   WHEN barcode IS NOT NULL AND barcode <> ''
                        AND barcode = ? COLLATE NOCASE THEN 0
                   WHEN sku = ? COLLATE NOCASE THEN 1
                   ELSE 2
                 END,
                 id ASC
        LIMIT 1`,
    )
    .bind(code, code, idValue, code, code)
    .first<ScanProductRow>();
}

async function handleScan(context: StocktakesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const path = parseStocktakePath(context);
  if (path.sessionId === null) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found');
  }
  const session = await loadSessionBasic(db, path.sessionId);
  if (!session) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found', { stocktakeId: path.sessionId });
  }
  if (session.status !== 'counting') {
    return fail('STOCKTAKE_NOT_OPEN', 409, 'Stocktake is not open for counting', {
      stocktakeId: session.id,
      status: session.status,
    });
  }

  const parsed = await parseBody(scanSchema, context.request);
  if (!parsed.ok) return parsed.response;
  const code = parsed.data.code;

  const product = await findProductForScan(db, code);
  if (!product) {
    return fail('PRODUCT_NOT_FOUND', 404, 'Product not found', { code });
  }

  await db.batch([
    db
      .prepare('INSERT OR IGNORE INTO stocktake_items (session_id, product_id) VALUES (?, ?)')
      .bind(session.id, product.id),
    db
      .prepare(
        `UPDATE stocktake_items
            SET counted_qty = CASE WHEN counted_qty IS NULL THEN 1 ELSE counted_qty + 1 END,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE session_id = ? AND product_id = ?`,
      )
      .bind(session.id, product.id),
  ]);

  const item = await db
    .prepare('SELECT counted_qty FROM stocktake_items WHERE session_id = ? AND product_id = ?')
    .bind(session.id, product.id)
    .first<{ counted_qty: number | null }>();
  const detail = await fetchDetail(db, session.id);
  if (!detail) return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found');

  return json({
    ...detail,
    scanned: {
      productId: product.id,
      nameAr: normalizeText(product.name_ar),
      nameEn: normalizeText(product.name_en),
      sku: product.sku,
      countedQty: item?.counted_qty ?? 1,
    },
  });
}

async function handlePatchItem(context: StocktakesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const path = parseStocktakePath(context);
  if (path.sessionId === null) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found');
  }
  const session = await loadSessionBasic(db, path.sessionId);
  if (!session) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found', { stocktakeId: path.sessionId });
  }
  if (session.status !== 'counting') {
    return fail('STOCKTAKE_NOT_OPEN', 409, 'Stocktake is not open for counting', {
      stocktakeId: session.id,
      status: session.status,
    });
  }

  const parsed = await parseBody(itemPatchSchema, context.request);
  if (!parsed.ok) return parsed.response;

  const itemId = path.itemId;
  if (itemId === null) {
    return fail('ITEM_NOT_FOUND', 404, 'Stocktake item not found');
  }
  const existing = await db
    .prepare('SELECT id, note FROM stocktake_items WHERE id = ? AND session_id = ?')
    .bind(itemId, session.id)
    .first<{ id: number; note: string | null }>();
  if (!existing) {
    return fail('ITEM_NOT_FOUND', 404, 'Stocktake item not found', { itemId });
  }

  const finalNote =
    parsed.data.note === undefined ? existing.note : normalizeText(parsed.data.note);
  await db
    .prepare(
      `UPDATE stocktake_items
          SET counted_qty = ?, note = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        WHERE id = ? AND session_id = ?`,
    )
    .bind(parsed.data.countedQty, finalNote, itemId, session.id)
    .run();

  const detail = await fetchDetail(db, session.id);
  if (!detail) return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found');
  return json(detail);
}

async function handleComplete(context: StocktakesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const path = parseStocktakePath(context);
  if (path.sessionId === null) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found');
  }
  const session = await loadSessionBasic(db, path.sessionId);
  if (!session) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found', { stocktakeId: path.sessionId });
  }
  if (session.status !== 'counting') {
    return fail('STOCKTAKE_NOT_OPEN', 409, 'Stocktake is not open for counting', {
      stocktakeId: session.id,
      status: session.status,
    });
  }

  const body = await parseCompleteBody(context.request);
  if (!body.ok) return body.response;

  // Completing creates inventory adjustments dated today.
  const now = new Date();
  for (const date of new Set([
    now.toISOString().slice(0, 10),
    businessDateInTz(now, await storeTimezone(db)),
  ])) {
    const locked = await periodLockGuard(db, date);
    if (locked) return locked;
  }

  const { results: itemRows } = await db
    .prepare(
      `SELECT si.id AS item_id, si.product_id, si.counted_qty,
              p.on_hand, p.cost_usd_cents, p.sku, p.name_en, p.name_ar
         FROM stocktake_items si
         JOIN products p ON p.id = si.product_id
        WHERE si.session_id = ?
        ORDER BY si.id ASC`,
    )
    .bind(session.id)
    .all<CompleteItemRow>();

  const actor = context.data?.actor ?? null;
  const actorName = actorEmail(actor);
  const statements: PreparedStatement[] = [];
  const variances: StocktakeVarianceDto[] = [];
  let adjustedCount = 0;

  for (const item of itemRows) {
    // Snapshot the on-hand BEFORE any product adjustment, for every item.
    statements.push(
      db
        .prepare('UPDATE stocktake_items SET expected_qty = ? WHERE id = ?')
        .bind(item.on_hand, item.item_id),
    );
    if (item.counted_qty === null) continue;
    const variance = item.counted_qty - item.on_hand;
    variances.push({
      productId: item.product_id,
      sku: item.sku,
      nameEn: normalizeText(item.name_en),
      nameAr: normalizeText(item.name_ar),
      expectedQty: item.on_hand,
      countedQty: item.counted_qty,
      variance,
      unitCostUsdCents: item.cost_usd_cents,
      varianceValueUsdCents: variance * item.cost_usd_cents,
    });
    if (variance === 0) continue;
    adjustedCount += 1;
    statements.push(
      db
        .prepare(
          `UPDATE products
              SET on_hand = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(item.counted_qty, item.product_id),
      db
        .prepare(
          `INSERT INTO inventory_movements
             (product_id, qty_delta, type, reason, note, reference_type,
              reference_id, actor)
           VALUES (?, ?, 'adjustment', 'count_correction', ?, 'stocktake', ?, ?)`,
        )
        .bind(
          item.product_id,
          variance,
          `جرد: ${session.name}`,
          session.id,
          actorName,
        ),
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE stocktake_sessions
            SET status = 'completed',
                completed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
                completed_by = ?
          WHERE id = ? AND status = 'counting'`,
      )
      .bind(actorName, session.id),
  );

  try {
    await db.batch(statements);
  } catch (err) {
    console.error(err);
    return fail('INTERNAL_ERROR', 500, 'Failed to complete stocktake');
  }

  const detail = await fetchDetail(db, session.id);
  if (!detail) return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found');

  await audit(db, actor, {
    action: 'stocktake.complete',
    entityType: 'stocktake',
    entityId: session.id,
    summary: `اعتماد الجرد: ${session.name}`,
    metadata: {
      name: session.name,
      itemCount: detail.session.itemCount,
      countedCount: detail.session.countedCount,
      adjustedCount,
      varianceCount: variances.length,
    },
  });

  return json({ ...detail, variances });
}

async function handleCancel(context: StocktakesContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const path = parseStocktakePath(context);
  if (path.sessionId === null) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found');
  }
  const session = await loadSessionBasic(db, path.sessionId);
  if (!session) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found', { stocktakeId: path.sessionId });
  }
  if (session.status !== 'counting') {
    return fail('STOCKTAKE_NOT_OPEN', 409, 'Stocktake is not open for counting', {
      stocktakeId: session.id,
      status: session.status,
    });
  }

  await db
    .prepare(
      `UPDATE stocktake_sessions
          SET status = 'cancelled'
        WHERE id = ? AND status = 'counting'`,
    )
    .bind(session.id)
    .run();

  const detail = await fetchDetail(db, session.id);
  if (!detail) return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found');

  await audit(db, context.data?.actor ?? null, {
    action: 'stocktake.cancel',
    entityType: 'stocktake',
    entityId: session.id,
    summary: `إلغاء الجرد: ${session.name}`,
    metadata: { name: session.name },
  });

  return json(detail);
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                            */
/* ------------------------------------------------------------------ */

/** `GET /api/stocktakes` (list) or `GET /api/stocktakes/:id` (detail). */
export async function onRequestGet(context: StocktakesContext): Promise<Response> {
  const path = parseStocktakePath(context);
  if (!path.hasSessionSegment) {
    return handleList(dbFromEnv(context.env));
  }
  if (path.suffix !== null || path.sessionId === null) {
    return fail('STOCKTAKE_NOT_FOUND', 404, 'Stocktake not found');
  }
  return handleDetail(context, path.sessionId);
}

/**
 * `POST /api/stocktakes` (create) and, when the same handler is wired to
 * catch-all stocktake POST routes, `/:id/scan`, `/:id/complete`,
 * `/:id/cancel` by path suffix.
 */
export async function onRequestPost(context: StocktakesContext): Promise<Response> {
  const path = parseStocktakePath(context);
  if (path.suffix === 'scan') return handleScan(context);
  if (path.suffix === 'complete') return handleComplete(context);
  if (path.suffix === 'cancel') return handleCancel(context);
  if (!path.hasSessionSegment) return handleCreate(context);
  return fail('NOT_FOUND', 404, 'Not found');
}

/** `PATCH /api/stocktakes/:id/items/:itemId`. */
export async function onRequestPatch(context: StocktakesContext): Promise<Response> {
  return handlePatchItem(context);
}

/** `POST /api/stocktakes/:id/scan`. */
export async function onRequestScan(context: StocktakesContext): Promise<Response> {
  return handleScan(context);
}

/** `POST /api/stocktakes/:id/complete`. */
export async function onRequestComplete(context: StocktakesContext): Promise<Response> {
  return handleComplete(context);
}

/** `POST /api/stocktakes/:id/cancel`. */
export async function onRequestCancel(context: StocktakesContext): Promise<Response> {
  return handleCancel(context);
}

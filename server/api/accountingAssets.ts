/**
 * Accounting · Fixed Assets API (v4, Part B).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET    /api/accounting/fixed-assets`            → FixedAssetDto[] (filter: status, q)
 * - `POST   /api/accounting/fixed-assets`            → 201 FixedAssetDto (+ Dr fixed_assets / Cr funding)
 * - `PATCH  /api/accounting/fixed-assets/:id`        → FixedAssetDto (reposts purchase entry if financial fields change)
 * - `DELETE /api/accounting/fixed-assets/:id`        → `{deleted:id}` (reverses active purchase entry)
 * - `POST   /api/accounting/fixed-assets/depreciate` → `{period, periodEndDate, processed, skipped}`
 *
 * GL integration (via A1's posting engine):
 * - acquisition: source `fixed_asset` / asset id, entry date = purchaseDate.
 * - depreciation: one `fixed_asset_depreciation` entry per depreciation row
 *   (source id = depreciation row id), entry date = last day of the period.
 * - patch (financial change) / delete: reverse the active purchase entry
 *   with today's store date, then (on patch) post the updated acquisition.
 */
import { z } from 'zod';
import {
  createJournalEntry,
  reverseEntry,
  systemAccountId,
  todayStoreDate,
  withTransaction,
} from '../accounting/posting';
import {
  accountingErrorResponse,
  actorUsername,
  auditSafe,
  escapeLike,
  findActiveJournalEntry,
  internalErrorResponse,
  isValidDateString,
  isValidPeriod,
  lastDayOfPeriod,
  normalizeNullableText,
  parseIdFromContext,
  periodLockGuard,
  readJsonObject,
  validationFail,
  type AccountingContext,
} from './_lib/accountingExtras';
import { fail, json } from './_lib/errors';

export type FixedAssetStatus = 'active' | 'disposed';

export interface FixedAssetDepreciationDto {
  id: number;
  period: string;
  amountUsdCents: number;
  journalEntryId: number | null;
  createdAt: string;
}

export interface FixedAssetDto {
  id: number;
  code: string | null;
  nameAr: string;
  nameEn: string;
  category: string | null;
  purchaseDate: string;
  costUsdCents: number;
  salvageUsdCents: number;
  usefulLifeMonths: number;
  monthlyDepreciationUsdCents: number;
  accumulatedDepreciationUsdCents: number;
  netBookValueUsdCents: number;
  fundingAccountId: number;
  fundingAccountCode: string | null;
  fundingAccountNameAr: string | null;
  fundingAccountNameEn: string | null;
  status: FixedAssetStatus;
  notes: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  depreciations: FixedAssetDepreciationDto[];
}

export type DepreciationSkipReason =
  | 'ALREADY_DEPRECIATED'
  | 'NOT_ACQUIRED_YET'
  | 'FULLY_DEPRECIATED'
  | 'ZERO_AMOUNT';

export interface DepreciationProcessedDto {
  assetId: number;
  amountUsdCents: number;
  depreciationId: number;
  journalEntryId: number;
  entryNo: string;
}

export interface DepreciationSkippedDto {
  assetId: number;
  reason: DepreciationSkipReason;
}

export interface DepreciationResultDto {
  period: string;
  periodEndDate: string;
  processed: DepreciationProcessedDto[];
  skipped: DepreciationSkippedDto[];
}

interface FixedAssetRow {
  id: number;
  code: string | null;
  name_ar: string;
  name_en: string;
  category: string | null;
  purchase_date: string;
  cost_usd_cents: number;
  salvage_usd_cents: number;
  useful_life_months: number;
  accumulated_depreciation_usd_cents: number;
  funding_account_id: number;
  status: string;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  funding_account_code: string | null;
  funding_account_name_ar: string | null;
  funding_account_name_en: string | null;
}

interface DepreciationRow {
  id: number;
  asset_id: number;
  period: string;
  amount_usd_cents: number;
  journal_entry_id: number | null;
  created_by: string | null;
  created_at: string;
}

interface FundingAccountRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  type: string;
  active: number;
}

const ASSET_SELECT = `
  SELECT a.*,
         fa.code AS funding_account_code,
         fa.name_ar AS funding_account_name_ar,
         fa.name_en AS funding_account_name_en
    FROM fixed_assets a
    LEFT JOIN accounts fa ON fa.id = a.funding_account_id
`;

const FUNDING_ACCOUNT_TYPES = new Set(['asset', 'liability', 'equity']);

const EDITABLE_KEYS = [
  'code',
  'nameAr',
  'nameEn',
  'category',
  'purchaseDate',
  'costUsdCents',
  'salvageUsdCents',
  'usefulLifeMonths',
  'fundingAccountId',
  'notes',
] as const;

/* ------------------------------------------------------------------ */
/* Validation                                                         */
/* ------------------------------------------------------------------ */

const safeInt = z.number().int().refine(Number.isSafeInteger, 'Must be a safe integer');
const positiveSafeInt = safeInt.refine((value) => value > 0, 'Must be greater than zero');
const nonNegativeSafeInt = safeInt.refine((value) => value >= 0, 'Must be zero or greater');
const dateSchema = z.string().refine(isValidDateString, 'Invalid date, expected YYYY-MM-DD');

const assetInputSchema = z
  .object({
    code: z.string().trim().max(40).nullable().optional(),
    nameAr: z.string().trim().min(1).max(120),
    nameEn: z.string().trim().min(1).max(120),
    category: z.string().trim().max(80).nullable().optional(),
    purchaseDate: dateSchema,
    costUsdCents: positiveSafeInt,
    salvageUsdCents: nonNegativeSafeInt.optional(),
    usefulLifeMonths: z
      .number()
      .int()
      .min(1)
      .max(1200)
      .refine(Number.isSafeInteger, 'Must be a safe integer'),
    fundingAccountId: positiveSafeInt,
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const salvage = value.salvageUsdCents ?? 0;
    if (salvage > value.costUsdCents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['salvageUsdCents'],
        message: 'Salvage value cannot exceed cost',
      });
    }
  });

type AssetInput = z.infer<typeof assetInputSchema>;

function validateAssetInput(
  raw: unknown,
): { ok: true; value: AssetInput } | { ok: false; response: Response } {
  const parsed = assetInputSchema.safeParse(raw);
  if (!parsed.success) {
    if (parsed.error.issues.some((issue) => issue.path[0] === 'purchaseDate')) {
      return {
        ok: false,
        response: fail(
          'INVALID_DATE',
          422,
          'Purchase date must be a real date in YYYY-MM-DD form',
          { field: 'purchaseDate', issues: parsed.error.issues },
        ),
      };
    }
    return { ok: false, response: validationFail('Validation failed', parsed.error.issues) };
  }
  return { ok: true, value: parsed.data };
}

const depreciateSchema = z.object({
  period: z.string().refine(isValidPeriod, 'Invalid period, expected YYYY-MM'),
  assetIds: z.array(positiveSafeInt).min(1, 'assetIds must contain at least one id').optional(),
});

async function validateFundingAccount(
  db: DatabaseHandle,
  fundingAccountId: number,
): Promise<{ ok: true; row: FundingAccountRow } | { ok: false; response: Response }> {
  const row = await db
    .prepare('SELECT id, code, name_ar, name_en, type, active FROM accounts WHERE id = ?')
    .bind(fundingAccountId)
    .first<FundingAccountRow>();
  if (!row || row.active !== 1 || !FUNDING_ACCOUNT_TYPES.has(row.type)) {
    return {
      ok: false,
      response: fail(
        'INVALID_FUNDING_ACCOUNT',
        422,
        'Funding account must be an active asset, liability, or equity account',
        { fundingAccountId },
      ),
    };
  }
  return { ok: true, row };
}

/* ------------------------------------------------------------------ */
/* Row + DTO helpers                                                  */
/* ------------------------------------------------------------------ */

function toAssetDto(row: FixedAssetRow, depreciations: DepreciationRow[]): FixedAssetDto {
  const monthlyDepreciationUsdCents = Math.floor(
    (row.cost_usd_cents - row.salvage_usd_cents) / row.useful_life_months,
  );
  return {
    id: row.id,
    code: row.code,
    nameAr: row.name_ar,
    nameEn: row.name_en,
    category: row.category,
    purchaseDate: row.purchase_date,
    costUsdCents: row.cost_usd_cents,
    salvageUsdCents: row.salvage_usd_cents,
    usefulLifeMonths: row.useful_life_months,
    monthlyDepreciationUsdCents,
    accumulatedDepreciationUsdCents: row.accumulated_depreciation_usd_cents,
    netBookValueUsdCents: row.cost_usd_cents - row.accumulated_depreciation_usd_cents,
    fundingAccountId: row.funding_account_id,
    fundingAccountCode: row.funding_account_code,
    fundingAccountNameAr: row.funding_account_name_ar,
    fundingAccountNameEn: row.funding_account_name_en,
    status: row.status as FixedAssetStatus,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    depreciations: depreciations.map((dep) => ({
      id: dep.id,
      period: dep.period,
      amountUsdCents: dep.amount_usd_cents,
      journalEntryId: dep.journal_entry_id,
      createdAt: dep.created_at,
    })),
  };
}

async function getAssetRow(db: DatabaseHandle, id: number): Promise<FixedAssetRow | null> {
  const row = await db
    .prepare(`${ASSET_SELECT} WHERE a.id = ?`)
    .bind(id)
    .first<FixedAssetRow>();
  return row ?? null;
}

async function loadAssetDto(db: DatabaseHandle, id: number): Promise<FixedAssetDto | null> {
  const row = await getAssetRow(db, id);
  if (!row) return null;
  const { results } = await db
    .prepare('SELECT * FROM fixed_asset_depreciations WHERE asset_id = ? ORDER BY period ASC, id ASC')
    .bind(id)
    .all<DepreciationRow>();
  return toAssetDto(row, results);
}

async function loadAssetDtos(db: DatabaseHandle, rows: FixedAssetRow[]): Promise<FixedAssetDto[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const placeholders = ids.map(() => '?').join(', ');
  const { results } = await db
    .prepare(
      `SELECT * FROM fixed_asset_depreciations
        WHERE asset_id IN (${placeholders})
        ORDER BY period ASC, id ASC`,
    )
    .bind(...ids)
    .all<DepreciationRow>();
  const byAsset = new Map<number, DepreciationRow[]>();
  for (const dep of results) {
    const list = byAsset.get(dep.asset_id);
    if (list) list.push(dep);
    else byAsset.set(dep.asset_id, [dep]);
  }
  return rows.map((row) => toAssetDto(row, byAsset.get(row.id) ?? []));
}

/* ------------------------------------------------------------------ */
/* GL posting                                                         */
/* ------------------------------------------------------------------ */

async function createAssetAcquisitionEntry(
  db: DatabaseHandle,
  params: {
    assetId: number;
    nameAr: string;
    code: string | null;
    costUsdCents: number;
    fundingAccountId: number;
    purchaseDate: string;
    createdBy: string | null;
  },
): Promise<{ id: number; entryNo: string }> {
  const existing = await findActiveJournalEntry(db, 'fixed_asset', params.assetId);
  if (existing) return { id: existing.id, entryNo: existing.entryNo };

  const fixedAssetsAccountId = await systemAccountId(db, 'fixed_assets');
  const sourceRef =
    params.code && params.code.trim().length > 0 ? params.code.trim() : String(params.assetId);
  return createJournalEntry(db, {
    entryDate: params.purchaseDate,
    description: `شراء أصل ثابت — ${params.nameAr}`,
    sourceType: 'fixed_asset',
    sourceId: params.assetId,
    sourceRef,
    createdBy: params.createdBy,
    lines: [
      {
        accountId: fixedAssetsAccountId,
        debitUsdCents: params.costUsdCents,
        memo: `شراء أصل ثابت: ${params.nameAr}`,
      },
      {
        accountId: params.fundingAccountId,
        creditUsdCents: params.costUsdCents,
        memo: `تمويل شراء أصل ثابت: ${params.nameAr}`,
      },
    ],
  });
}

/* ------------------------------------------------------------------ */
/* Handlers                                                           */
/* ------------------------------------------------------------------ */

async function handleList(context: AccountingContext): Promise<Response> {
  const db = context.env.DB;
  const params = new URL(context.request.url).searchParams;

  const statusRaw = params.get('status');
  let status: FixedAssetStatus | null = null;
  if (statusRaw !== null && statusRaw !== '') {
    if (statusRaw !== 'active' && statusRaw !== 'disposed') {
      return validationFail('Invalid status filter', [
        { path: ['status'], message: 'Expected active or disposed' },
      ]);
    }
    status = statusRaw;
  }

  try {
    const where: string[] = [];
    const binds: unknown[] = [];
    if (status !== null) {
      where.push('a.status = ?');
      binds.push(status);
    }
    const q = (params.get('q') ?? '').trim();
    if (q.length > 0) {
      const like = `%${escapeLike(q)}%`;
      where.push(
        `(a.name_ar LIKE ? ESCAPE '\\' OR a.name_en LIKE ? ESCAPE '\\'` +
          ` OR COALESCE(a.code, '') LIKE ? ESCAPE '\\'` +
          ` OR COALESCE(a.category, '') LIKE ? ESCAPE '\\')`,
      );
      binds.push(like, like, like, like);
    }
    const sql =
      `${ASSET_SELECT}` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY a.id DESC`;
    const { results } = await db.prepare(sql).bind(...binds).all<FixedAssetRow>();
    return json(await loadAssetDtos(db, results));
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'fixed_asset.list');
  }
}

async function handleCreate(context: AccountingContext): Promise<Response> {
  const bodyResult = await readJsonObject(context.request);
  if (!bodyResult.ok) return bodyResult.response;
  const validated = validateAssetInput(bodyResult.data);
  if (!validated.ok) return validated.response;
  const input = validated.value;

  const db = context.env.DB;
  const actorName = actorUsername(context);

  try {
    const today = await todayStoreDate(db);
    if (input.purchaseDate > today) {
      return fail('INVALID_DATE', 422, 'Purchase date cannot be in the future', {
        purchaseDate: input.purchaseDate,
        today,
      });
    }
    const locked = await periodLockGuard(db, input.purchaseDate);
    if (locked) return locked;
    const funding = await validateFundingAccount(db, input.fundingAccountId);
    if (!funding.ok) return funding.response;

    const code = normalizeNullableText(input.code);
    const category = normalizeNullableText(input.category);
    const notes = normalizeNullableText(input.notes);
    const salvage = input.salvageUsdCents ?? 0;

    const id = await withTransaction(db, async () => {
      const result = await db
        .prepare(
          `INSERT INTO fixed_assets
             (code, name_ar, name_en, category, purchase_date, cost_usd_cents,
              salvage_usd_cents, useful_life_months, accumulated_depreciation_usd_cents,
              funding_account_id, status, notes, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'active', ?, ?)`,
        )
        .bind(
          code,
          input.nameAr,
          input.nameEn,
          category,
          input.purchaseDate,
          input.costUsdCents,
          salvage,
          input.usefulLifeMonths,
          input.fundingAccountId,
          notes,
          actorName,
        )
        .run();
      const assetId = Number(result.meta.last_row_id);
      await createAssetAcquisitionEntry(db, {
        assetId,
        nameAr: input.nameAr,
        code,
        costUsdCents: input.costUsdCents,
        fundingAccountId: input.fundingAccountId,
        purchaseDate: input.purchaseDate,
        createdBy: actorName,
      });
      return assetId;
    });

    const dto = await loadAssetDto(db, id);
    if (!dto) throw new Error(`Fixed asset ${id} missing after insert`);

    await auditSafe(db, context, {
      action: 'fixed_asset.create',
      entityType: 'fixed_asset',
      entityId: id,
      summary: `إنشاء أصل ثابت: ${dto.nameAr}`,
      after: {
        code: dto.code,
        nameAr: dto.nameAr,
        nameEn: dto.nameEn,
        category: dto.category,
        purchaseDate: dto.purchaseDate,
        costUsdCents: dto.costUsdCents,
        salvageUsdCents: dto.salvageUsdCents,
        usefulLifeMonths: dto.usefulLifeMonths,
        fundingAccountId: dto.fundingAccountId,
        status: dto.status,
      },
    });

    return json(dto, 201);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'fixed_asset.create');
  }
}

async function handlePatch(context: AccountingContext): Promise<Response> {
  const id = parseIdFromContext(context, 'fixed-assets');
  if (id === null) return fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found');

  const bodyResult = await readJsonObject(context.request, { allowEmpty: true });
  if (!bodyResult.ok) return bodyResult.response;
  const raw = bodyResult.data;

  const db = context.env.DB;
  const actorName = actorUsername(context);

  try {
    const existing = await getAssetRow(db, id);
    if (!existing) return fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found', { id });

    const merged: Record<string, unknown> = {
      code: existing.code,
      nameAr: existing.name_ar,
      nameEn: existing.name_en,
      category: existing.category,
      purchaseDate: existing.purchase_date,
      costUsdCents: existing.cost_usd_cents,
      salvageUsdCents: existing.salvage_usd_cents,
      usefulLifeMonths: existing.useful_life_months,
      fundingAccountId: existing.funding_account_id,
      notes: existing.notes,
    };
    for (const key of EDITABLE_KEYS) {
      if (key in raw) merged[key] = raw[key];
    }
    const validated = validateAssetInput(merged);
    if (!validated.ok) return validated.response;
    const v = validated.value;

    const today = await todayStoreDate(db);
    if (v.purchaseDate > today) {
      return fail('INVALID_DATE', 422, 'Purchase date cannot be in the future', {
        purchaseDate: v.purchaseDate,
        today,
      });
    }
    const salvage = v.salvageUsdCents ?? 0;

    const financialChanged =
      v.purchaseDate !== existing.purchase_date ||
      v.costUsdCents !== existing.cost_usd_cents ||
      salvage !== existing.salvage_usd_cents ||
      v.usefulLifeMonths !== existing.useful_life_months ||
      v.fundingAccountId !== existing.funding_account_id;

    // A financial edit reverses the original acquisition (today) and reposts
    // at the new purchase date; all three dates must be open.
    if (financialChanged) {
      for (const date of new Set([existing.purchase_date, v.purchaseDate, today])) {
        const locked = await periodLockGuard(db, date);
        if (locked) return locked;
      }
    }

    const depCountRow = await db
      .prepare('SELECT COUNT(*) AS count FROM fixed_asset_depreciations WHERE asset_id = ?')
      .bind(id)
      .first<{ count: number }>();
    const depreciationCount = depCountRow?.count ?? 0;
    if (depreciationCount > 0 && financialChanged) {
      return fail(
        'ASSET_HAS_DEPRECIATION',
        409,
        'Fixed asset has depreciation entries; financial fields cannot be changed',
        { id, depreciations: depreciationCount },
      );
    }

    if (financialChanged) {
      const funding = await validateFundingAccount(db, v.fundingAccountId);
      if (!funding.ok) return funding.response;
    }

    const code = normalizeNullableText(v.code);
    const category = normalizeNullableText(v.category);
    const notes = normalizeNullableText(v.notes);

    await withTransaction(db, async () => {
      await db
        .prepare(
          `UPDATE fixed_assets
              SET code = ?, name_ar = ?, name_en = ?, category = ?, purchase_date = ?,
                  cost_usd_cents = ?, salvage_usd_cents = ?, useful_life_months = ?,
                  funding_account_id = ?, notes = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(
          code,
          v.nameAr,
          v.nameEn,
          category,
          v.purchaseDate,
          v.costUsdCents,
          salvage,
          v.usefulLifeMonths,
          v.fundingAccountId,
          notes,
          id,
        )
        .run();

      if (financialChanged) {
        const active = await findActiveJournalEntry(db, 'fixed_asset', id);
        if (active) {
          await reverseEntry(db, active.id, {
            date: today,
            reason: 'تعديل أصل ثابت',
            createdBy: actorName,
          });
        }
        await createAssetAcquisitionEntry(db, {
          assetId: id,
          nameAr: v.nameAr,
          code,
          costUsdCents: v.costUsdCents,
          fundingAccountId: v.fundingAccountId,
          purchaseDate: v.purchaseDate,
          createdBy: actorName,
        });
      }
    });

    const dto = await loadAssetDto(db, id);
    if (!dto) throw new Error(`Fixed asset ${id} missing after update`);

    await auditSafe(db, context, {
      action: 'fixed_asset.update',
      entityType: 'fixed_asset',
      entityId: id,
      summary: `تعديل أصل ثابت: ${dto.nameAr}`,
      before: {
        code: existing.code,
        nameAr: existing.name_ar,
        nameEn: existing.name_en,
        category: existing.category,
        purchaseDate: existing.purchase_date,
        costUsdCents: existing.cost_usd_cents,
        salvageUsdCents: existing.salvage_usd_cents,
        usefulLifeMonths: existing.useful_life_months,
        fundingAccountId: existing.funding_account_id,
        notes: existing.notes,
      },
      after: {
        code: dto.code,
        nameAr: dto.nameAr,
        nameEn: dto.nameEn,
        category: dto.category,
        purchaseDate: dto.purchaseDate,
        costUsdCents: dto.costUsdCents,
        salvageUsdCents: dto.salvageUsdCents,
        usefulLifeMonths: dto.usefulLifeMonths,
        fundingAccountId: dto.fundingAccountId,
        notes: dto.notes,
      },
      metadata: { financialChanged },
    });

    return json(dto);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'fixed_asset.update');
  }
}

async function handleDelete(context: AccountingContext): Promise<Response> {
  const id = parseIdFromContext(context, 'fixed-assets');
  if (id === null) return fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found');

  const db = context.env.DB;
  const actorName = actorUsername(context);

  try {
    const existing = await getAssetRow(db, id);
    if (!existing) return fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found', { id });

    // Deleting reverses the acquisition (dated today); the original purchase
    // date and today must both be open.
    const today = await todayStoreDate(db);
    for (const date of new Set([existing.purchase_date, today])) {
      const locked = await periodLockGuard(db, date);
      if (locked) return locked;
    }

    const depCountRow = await db
      .prepare('SELECT COUNT(*) AS count FROM fixed_asset_depreciations WHERE asset_id = ?')
      .bind(id)
      .first<{ count: number }>();
    const depreciationCount = depCountRow?.count ?? 0;
    if (depreciationCount > 0) {
      return fail(
        'ASSET_HAS_DEPRECIATION',
        409,
        'Fixed asset has depreciation entries and cannot be deleted',
        { id, depreciations: depreciationCount },
      );
    }

    await withTransaction(db, async () => {
      const active = await findActiveJournalEntry(db, 'fixed_asset', id);
      if (active) {
        await reverseEntry(db, active.id, {
          date: today,
          reason: `حذف أصل ثابت — ${existing.name_ar}`,
          createdBy: actorName,
        });
      }
      await db.prepare('DELETE FROM fixed_assets WHERE id = ?').bind(id).run();
    });

    await auditSafe(db, context, {
      action: 'fixed_asset.delete',
      entityType: 'fixed_asset',
      entityId: id,
      summary: `حذف أصل ثابت: ${existing.name_ar}`,
      before: {
        code: existing.code,
        nameAr: existing.name_ar,
        nameEn: existing.name_en,
        category: existing.category,
        purchaseDate: existing.purchase_date,
        costUsdCents: existing.cost_usd_cents,
        salvageUsdCents: existing.salvage_usd_cents,
        usefulLifeMonths: existing.useful_life_months,
        fundingAccountId: existing.funding_account_id,
        status: existing.status,
      },
    });

    return json({ deleted: id });
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'fixed_asset.delete');
  }
}

async function handleDepreciate(context: AccountingContext): Promise<Response> {
  const bodyResult = await readJsonObject(context.request);
  if (!bodyResult.ok) return bodyResult.response;
  const parsed = depreciateSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return validationFail('Validation failed', parsed.error.issues);
  }
  const { period } = parsed.data;

  const db = context.env.DB;
  const actorName = actorUsername(context);

  try {
    const today = await todayStoreDate(db);
    const periodEndDate = lastDayOfPeriod(period);
    if (periodEndDate > today) {
      return fail('INVALID_PERIOD_FUTURE', 422, 'Cannot depreciate a future period', {
        period,
        periodEndDate,
        today,
      });
    }
    const locked = await periodLockGuard(db, periodEndDate);
    if (locked) return locked;

    let assets: FixedAssetRow[] = [];
    if (parsed.data.assetIds) {
      const ids = Array.from(new Set(parsed.data.assetIds));
      const placeholders = ids.map(() => '?').join(', ');
      const { results } = await db
        .prepare(`${ASSET_SELECT} WHERE a.id IN (${placeholders})`)
        .bind(...ids)
        .all<FixedAssetRow>();
      const found = new Map(results.map((row) => [row.id, row]));
      const missing = ids.filter((id) => !found.has(id));
      if (missing.length > 0) {
        return fail('ASSET_NOT_FOUND', 404, 'Fixed asset not found', {
          assetId: missing[0],
          missingAssetIds: missing,
        });
      }
      assets = ids
        .map((id) => found.get(id) as FixedAssetRow)
        .sort((a, b) => a.id - b.id);
    } else {
      const { results } = await db
        .prepare(`${ASSET_SELECT} WHERE a.status = 'active' ORDER BY a.id ASC`)
        .bind()
        .all<FixedAssetRow>();
      assets = results;
    }

    const processed: DepreciationProcessedDto[] = [];
    const skipped: DepreciationSkippedDto[] = [];
    let expenseAccountId: number | null = null;
    let accumAccountId: number | null = null;

    await withTransaction(db, async () => {
    for (const asset of assets) {
      const existingDep = await db
        .prepare('SELECT id FROM fixed_asset_depreciations WHERE asset_id = ? AND period = ?')
        .bind(asset.id, period)
        .first<{ id: number }>();
      if (existingDep) {
        skipped.push({ assetId: asset.id, reason: 'ALREADY_DEPRECIATED' });
        continue;
      }
      if (asset.purchase_date.slice(0, 7) > period) {
        skipped.push({ assetId: asset.id, reason: 'NOT_ACQUIRED_YET' });
        continue;
      }
      const remaining =
        asset.cost_usd_cents -
        asset.salvage_usd_cents -
        asset.accumulated_depreciation_usd_cents;
      if (remaining <= 0) {
        skipped.push({ assetId: asset.id, reason: 'FULLY_DEPRECIATED' });
        continue;
      }
      const monthly = Math.floor(
        (asset.cost_usd_cents - asset.salvage_usd_cents) / asset.useful_life_months,
      );
      const amount = Math.min(monthly, remaining);
      if (monthly <= 0 || amount <= 0) {
        skipped.push({ assetId: asset.id, reason: 'ZERO_AMOUNT' });
        continue;
      }

      if (expenseAccountId === null) {
        expenseAccountId = await systemAccountId(db, 'depreciation_expense');
      }
      if (accumAccountId === null) {
        accumAccountId = await systemAccountId(db, 'accum_depreciation');
      }

      const insertResult = await db
        .prepare(
          `INSERT INTO fixed_asset_depreciations
             (asset_id, period, amount_usd_cents, journal_entry_id, created_by)
           VALUES (?, ?, ?, NULL, ?)`,
        )
        .bind(asset.id, period, amount, actorName)
        .run();
      const depreciationId = Number(insertResult.meta.last_row_id);

      const sourceRef = `${
        asset.code && asset.code.trim().length > 0 ? asset.code.trim() : String(asset.id)
      }/${period}`;

      let entry: { id: number; entryNo: string };
      try {
        entry = await createJournalEntry(db, {
          entryDate: periodEndDate,
          description: `إهلاك ${period} — ${asset.name_ar}`,
          sourceType: 'fixed_asset_depreciation',
          sourceId: depreciationId,
          sourceRef,
          createdBy: actorName,
          lines: [
            {
              accountId: expenseAccountId,
              debitUsdCents: amount,
              memo: `إهلاك ${period}: ${asset.name_ar}`,
            },
            {
              accountId: accumAccountId,
              creditUsdCents: amount,
              memo: `مجمع إهلاك ${period}: ${asset.name_ar}`,
            },
          ],
        });
      } catch (err) {
        try {
          await db
            .prepare('DELETE FROM fixed_asset_depreciations WHERE id = ?')
            .bind(depreciationId)
            .run();
        } catch (cleanupErr) {
          console.error('[accounting] failed to remove depreciation after posting failure', cleanupErr);
        }
        throw err;
      }

      await db
        .prepare('UPDATE fixed_asset_depreciations SET journal_entry_id = ? WHERE id = ?')
        .bind(entry.id, depreciationId)
        .run();
      await db
        .prepare(
          `UPDATE fixed_assets
              SET accumulated_depreciation_usd_cents = accumulated_depreciation_usd_cents + ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
        )
        .bind(amount, asset.id)
        .run();

      processed.push({
        assetId: asset.id,
        amountUsdCents: amount,
        depreciationId,
        journalEntryId: entry.id,
        entryNo: entry.entryNo,
      });
    }
    });

    const totalAmountUsdCents = processed.reduce((sum, item) => sum + item.amountUsdCents, 0);

    await auditSafe(db, context, {
      action: 'fixed_asset.depreciate',
      entityType: 'fixed_asset',
      entityId: period,
      summary: `إهلاك الأصول الثابتة — ${period}`,
      metadata: {
        period,
        periodEndDate,
        processedCount: processed.length,
        skippedCount: skipped.length,
        totalAmountUsdCents,
        processed: processed.map((item) => ({
          assetId: item.assetId,
          amountUsdCents: item.amountUsdCents,
          depreciationId: item.depreciationId,
          journalEntryId: item.journalEntryId,
        })),
        skipped,
      },
    });

    const result: DepreciationResultDto = { period, periodEndDate, processed, skipped };
    return json(result);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'fixed_asset.depreciate');
  }
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                            */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/fixed-assets` — list (optional status/q filters, id DESC). */
export async function onRequestGet(context: AccountingContext): Promise<Response> {
  return handleList(context);
}

/**
 * `POST /api/accounting/fixed-assets` — create + post acquisition entry.
 * Also tolerates a catch-all `/depreciate` path as a fallback; the routes
 * table should wire `onRequestDepreciate` to that path explicitly.
 */
export async function onRequestPost(context: AccountingContext): Promise<Response> {
  const pathname = new URL(context.request.url).pathname;
  if (/\/depreciate\/?$/.test(pathname)) return handleDepreciate(context);
  return handleCreate(context);
}

/** `PATCH /api/accounting/fixed-assets/:id` — edit (financial edits repost GL). */
export async function onRequestPatch(context: AccountingContext): Promise<Response> {
  return handlePatch(context);
}

/** `DELETE /api/accounting/fixed-assets/:id` — delete + reverse acquisition entry. */
export async function onRequestDelete(context: AccountingContext): Promise<Response> {
  return handleDelete(context);
}

/** `POST /api/accounting/fixed-assets/depreciate` — run monthly depreciation. */
export async function onRequestDepreciate(context: AccountingContext): Promise<Response> {
  return handleDepreciate(context);
}

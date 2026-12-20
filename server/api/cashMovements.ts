/**
 * Cash movements API (v3, Feature 4): pay-in, pay-out, safe drop and
 * no-sale drawer opens recorded against the currently open shift.
 *
 * Routes:
 *
 * - `GET /api/cash-movements?shiftId=&limit=` → `CashMovementDto[]`
 *   newest first (order `created_at DESC, id DESC`); `limit` defaults to
 *   200 and is capped at 1000.
 * - `POST /api/cash-movements` body
 *   `{ clientRequestId?, kind, currency, amountMinor, reason, note? }`:
 *   - idempotent replay by `clientRequestId` returns the original row
 *     with 200 and inserts nothing;
 *   - requires an open shift (`422 NO_OPEN_SHIFT`);
 *   - `no_sale` must carry `amountMinor = 0`, other kinds must be > 0
 *     (`422 VALIDATION_ERROR`);
 *   - `pay_out`/`drop` may not exceed the current expected cash for the
 *     currency from {@link computeShiftTotals} (`422
 *     INSUFFICIENT_DRAWER_CASH`) — ShamCash is never spendable here;
 *   - `business_date` is today in the store timezone;
 *   - inserts the actor, writes an audit row, returns `201`.
 */
import { z } from 'zod';
import type { CurrencyCode } from '../../shared/types';
import { ACTIVE_CURRENCY_CODES, parseBody } from '../../shared/validation';
import type { Actor } from './_lib/auth';
import { writeAudit } from './_lib/audit';
import { dbFromEnv } from './_lib/db';
import { fail, json } from './_lib/errors';
import { periodLockGuard } from './_lib/accountingExtras';
import {
  businessDateInTz,
  computeShiftTotals,
  storeTimezone,
} from './_lib/shiftMath';
import { postSource } from '../accounting/posting';

export interface CashMovementsEnv {
  DB: DatabaseHandle;
  [key: string]: unknown;
}

export interface CashMovementsContext {
  request: Request;
  env: CashMovementsEnv;
  data?: { actor?: Actor } & Record<string, unknown>;
}

export type CashMovementKind = 'pay_in' | 'pay_out' | 'drop' | 'no_sale';

export interface CashMovementDto {
  id: number;
  shiftId: number;
  businessDate: string;
  kind: CashMovementKind;
  currency: CurrencyCode;
  amountMinor: number;
  reason: string;
  note: string | null;
  actor: string | null;
  clientRequestId: string | null;
  createdAt: string;
}

interface CashMovementRow {
  id: number;
  shift_id: number;
  business_date: string;
  kind: CashMovementKind;
  currency: CurrencyCode;
  amount_minor: number;
  reason: string;
  note: string | null;
  actor: string | null;
  client_request_id: string | null;
  created_at: string;
}

const CASH_MOVEMENT_SELECT = `
  SELECT id, shift_id, business_date, kind, currency, amount_minor,
         reason, note, actor, client_request_id, created_at
    FROM cash_movements`;

const cashMovementCreate = z.object({
  clientRequestId: z.string().max(120).optional().nullable(),
  kind: z.enum(['pay_in', 'pay_out', 'drop', 'no_sale']),
  currency: z.enum(ACTIVE_CURRENCY_CODES),
  amountMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  reason: z.string().trim().min(1).max(200),
  note: z.string().max(500).optional().nullable(),
});

const KIND_LABELS: Record<CashMovementKind, string> = {
  pay_in: 'إيداع',
  pay_out: 'سحب',
  drop: 'توريد للخزنة',
  no_sale: 'فتح درج بدون بيع',
};

function utcTimestamp(instant: Date): string {
  return instant.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toDto(row: CashMovementRow): CashMovementDto {
  return {
    id: row.id,
    shiftId: row.shift_id,
    businessDate: row.business_date,
    kind: row.kind,
    currency: row.currency,
    amountMinor: row.amount_minor,
    reason: row.reason,
    note: row.note,
    actor: row.actor,
    clientRequestId: row.client_request_id,
    createdAt: row.created_at,
  };
}

async function fetchById(db: DatabaseHandle, id: number): Promise<CashMovementRow | null> {
  return db
    .prepare(`${CASH_MOVEMENT_SELECT} WHERE id = ?`)
    .bind(id)
    .first<CashMovementRow>();
}

async function fetchByClientRequestId(
  db: DatabaseHandle,
  clientRequestId: string,
): Promise<CashMovementRow | null> {
  return db
    .prepare(`${CASH_MOVEMENT_SELECT} WHERE client_request_id = ?`)
    .bind(clientRequestId)
    .first<CashMovementRow>();
}

function actorName(context: CashMovementsContext): string {
  const actor = context.data?.actor as
    | (Actor & { username?: string | null })
    | undefined;
  const name = actor?.email ?? actor?.username ?? '';
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : 'system';
}

/** `GET /api/cash-movements?shiftId=&limit=` — newest first. */
export async function onRequestGet(context: CashMovementsContext): Promise<Response> {
  const db = dbFromEnv(context.env);
  const url = new URL(context.request.url);

  const shiftIdRaw = url.searchParams.get('shiftId');
  const conditions: string[] = [];
  const binds: unknown[] = [];
  if (shiftIdRaw !== null && shiftIdRaw.trim() !== '') {
    const trimmed = shiftIdRaw.trim();
    const shiftId = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(shiftId) || shiftId <= 0) {
      return fail('VALIDATION_ERROR', 400, 'shiftId must be a positive integer', {
        shiftId: shiftIdRaw,
      });
    }
    conditions.push('shift_id = ?');
    binds.push(shiftId);
  }

  const limitRaw = url.searchParams.get('limit');
  let limit = 200;
  if (limitRaw !== null && limitRaw.trim() !== '') {
    const trimmed = limitRaw.trim();
    const parsed = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed <= 0) {
      return fail('VALIDATION_ERROR', 400, 'limit must be a positive integer', {
        limit: limitRaw,
      });
    }
    limit = Math.min(parsed, 1000);
  }

  const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`${CASH_MOVEMENT_SELECT}${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .bind(...binds, limit)
    .all<CashMovementRow>();
  return json(results.map(toDto));
}

/** `POST /api/cash-movements` — record a drawer cash movement. */
export async function onRequestPost(context: CashMovementsContext): Promise<Response> {
  const parsed = await parseBody(cashMovementCreate, context.request);
  if (!parsed.ok) return parsed.response;
  const data = parsed.data;
  const db = dbFromEnv(context.env);

  const clientRequestId = normalizeOptionalText(data.clientRequestId);

  // Idempotency first: a replayed request returns the stored row (200)
  // even if the shift has since been closed.
  if (clientRequestId !== null) {
    const replay = await fetchByClientRequestId(db, clientRequestId);
    if (replay) return json(toDto(replay), 200);
  }

  // Cash movement business date (store today) must be in an open period.
  const now = new Date();
  const businessDate = businessDateInTz(now, await storeTimezone(db));
  const locked = await periodLockGuard(db, businessDate);
  if (locked) return locked;

  if (data.kind === 'no_sale') {
    if (data.amountMinor !== 0) {
      return fail('VALIDATION_ERROR', 422, 'no_sale movements must have amountMinor 0', {
        kind: data.kind,
        amountMinor: data.amountMinor,
      });
    }
  } else if (data.amountMinor <= 0) {
    return fail('VALIDATION_ERROR', 422, 'amountMinor must be greater than 0', {
      kind: data.kind,
      amountMinor: data.amountMinor,
    });
  }

  const openShift = await db
    .prepare("SELECT id FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1")
    .bind()
    .first<{ id: number }>();
  if (!openShift) {
    return fail('NO_OPEN_SHIFT', 422, 'No shift is open');
  }

  if (data.kind === 'pay_out' || data.kind === 'drop') {
    const buckets = await computeShiftTotals(db, openShift.id);
    const expectedCash = buckets[data.currency].expectedCash;
    if (data.amountMinor > expectedCash) {
      return fail(
        'INSUFFICIENT_DRAWER_CASH',
        422,
        'Amount exceeds expected cash in the drawer for this currency',
        {
          currency: data.currency,
          amountMinor: data.amountMinor,
          expectedCashMinor: expectedCash,
        },
      );
    }
  }

  const createdAt = utcTimestamp(now);
  const actor = actorName(context);
  const note = normalizeOptionalText(data.note);

  let insertedId: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO cash_movements
           (shift_id, business_date, kind, currency, amount_minor, reason,
            note, actor, client_request_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        openShift.id,
        businessDate,
        data.kind,
        data.currency,
        data.amountMinor,
        data.reason,
        note,
        actor,
        clientRequestId,
        createdAt,
      )
      .run();
    insertedId = Number(result.meta.last_row_id);
  } catch (error) {
    if (isUniqueConstraintError(error) && clientRequestId !== null) {
      const replay = await fetchByClientRequestId(db, clientRequestId);
      if (replay) return json(toDto(replay), 200);
    }
    throw error;
  }

  const row = await fetchById(db, insertedId);
  if (!row) {
    return fail('INTERNAL_ERROR', 500, 'Failed to record cash movement');
  }
  const dto = toDto(row);

  // Accounting hook: post the cash movement journal entry; never fail the movement.
  try {
    await postSource(db, 'cash_movement', dto.id);
  } catch (err) {
    console.error('accounting post failed (cash_movement)', dto.id, err);
  }

  await writeAudit(db, context.data?.actor ?? { username: actor }, {
    action: 'cash_movement.create',
    entityType: 'cash_movement',
    entityId: dto.id,
    summary: `${KIND_LABELS[dto.kind]} ${dto.currency} ${dto.amountMinor}: ${dto.reason}`,
    after: dto,
    metadata: {
      shiftId: dto.shiftId,
      kind: dto.kind,
      currency: dto.currency,
      amountMinor: dto.amountMinor,
    },
  });

  return json(dto, 201);
}

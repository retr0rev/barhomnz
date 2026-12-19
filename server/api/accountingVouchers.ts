/**
 * Accounting — Receipt / payment vouchers API (v4.1, design Part 4).
 *
 * Routes (wired in server/routes.mjs):
 * - `GET  /api/accounting/vouchers?kind=&from=&to=&partyType=&query=&limit=&offset=&`
 *     → `{ rows: VoucherDto[], total: number }` (newest first)
 * - `POST /api/accounting/vouchers` → 201 VoucherDto (200 on idempotent replay)
 * - `GET  /api/accounting/vouchers/:id` → VoucherDto
 * - `POST /api/accounting/vouchers/:id/reverse` → 200 updated VoucherDto
 *
 * Validation and posting live in `server/accounting/vouchers.ts`; this module
 * only parses HTTP input, maps `AccountingError` to the shared error envelope
 * and writes the audit rows.
 */
import type { z } from 'zod';
import {
  VOUCHER_KINDS,
  VOUCHER_PARTY_TYPES,
  voucherCreate,
  voucherReverse,
  type VoucherKind,
  type VoucherPartyType,
} from '../../shared/v4-vouchers';
import {
  createVoucher,
  getVoucher,
  listVouchers,
  reverseVoucher,
} from '../accounting/vouchers';
import {
  accountingErrorResponse,
  actorUsername,
  auditSafe,
  internalErrorResponse,
  isValidDateString,
  parsePositiveInt,
  readJsonObject,
  type AccountingContext,
} from './_lib/accountingExtras';
import { fail, json } from './_lib/errors';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

interface ResourcePath {
  id: number | null;
  hasId: boolean;
  suffix: string | null;
}

function parseVoucherPath(context: AccountingContext): ResourcePath {
  const params = context.params ?? {};
  let pathname = '';
  try {
    pathname = new URL(context.request.url).pathname;
  } catch {
    pathname = '';
  }
  const segments = pathname.split('/').filter((part) => part.length > 0);
  const anchor = segments.indexOf('vouchers');
  let rest = anchor >= 0 ? segments.slice(anchor + 1) : [];
  if (rest.length === 0 && typeof params.rest === 'string' && params.rest.trim() !== '') {
    rest = params.rest.split('/').filter((part) => part.length > 0);
  }
  if (rest.length > 0) {
    return {
      id: parsePositiveInt(rest[0]),
      hasId: true,
      suffix: rest.length >= 2 ? rest[1] : null,
    };
  }
  if (params.id !== undefined) {
    return { id: parsePositiveInt(params.id), hasId: true, suffix: null };
  }
  return { id: null, hasId: false, suffix: null };
}

async function parsePayload<Schema extends z.ZodTypeAny>(
  request: Request,
  schema: Schema,
  opts?: { allowEmpty?: boolean },
): Promise<{ ok: true; data: z.infer<Schema> } | { ok: false; response: Response }> {
  const raw = await readJsonObject(request, opts);
  if (!raw.ok) return raw;
  const parsed = schema.safeParse(raw.data);
  if (!parsed.success) {
    const dateIssue = parsed.error.issues.some(
      (issue) => issue.path[0] === 'voucherDate' || issue.path[0] === 'entryDate',
    );
    if (dateIssue) {
      return {
        ok: false,
        response: fail('INVALID_DATE', 422, 'Invalid date', { issues: parsed.error.issues }),
      };
    }
    return {
      ok: false,
      response: fail('VALIDATION_ERROR', 422, 'Validation failed', {
        issues: parsed.error.issues,
      }),
    };
  }
  return { ok: true, data: parsed.data };
}

function validationError(field: string, reason: string): Response {
  return fail('VALIDATION_ERROR', 422, 'Validation failed', { field, reason });
}

/* ------------------------------------------------------------------ */
/* GET list                                                           */
/* ------------------------------------------------------------------ */

async function handleList(context: AccountingContext): Promise<Response> {
  const db = context.env.DB;
  const url = new URL(context.request.url);
  const params = url.searchParams;

  let kind: VoucherKind | null = null;
  const rawKind = (params.get('kind') ?? '').trim();
  if (rawKind !== '') {
    if (!(VOUCHER_KINDS as readonly string[]).includes(rawKind)) {
      return validationError('kind', 'kind must be receipt or payment');
    }
    kind = rawKind as VoucherKind;
  }

  let partyType: VoucherPartyType | null = null;
  const rawPartyType = (params.get('partyType') ?? '').trim();
  if (rawPartyType !== '') {
    if (!(VOUCHER_PARTY_TYPES as readonly string[]).includes(rawPartyType)) {
      return validationError('partyType', 'partyType must be customer, supplier or other');
    }
    partyType = rawPartyType as VoucherPartyType;
  }

  let from: string | null = null;
  const rawFrom = (params.get('from') ?? '').trim();
  if (rawFrom !== '') {
    if (!DATE_PATTERN.test(rawFrom) || !isValidDateString(rawFrom)) {
      return validationError('from', 'from must be a YYYY-MM-DD calendar date');
    }
    from = rawFrom;
  }

  let to: string | null = null;
  const rawTo = (params.get('to') ?? '').trim();
  if (rawTo !== '') {
    if (!DATE_PATTERN.test(rawTo) || !isValidDateString(rawTo)) {
      return validationError('to', 'to must be a YYYY-MM-DD calendar date');
    }
    to = rawTo;
  }
  if (from !== null && to !== null && from > to) {
    return validationError('from', 'from must not be after to');
  }

  const query = (params.get('query') ?? params.get('q') ?? '').trim();

  let limit = DEFAULT_LIMIT;
  const rawLimit = (params.get('limit') ?? '').trim();
  if (rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit)) return validationError('limit', 'limit must be a positive integer');
    const parsed = Number(rawLimit);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      return validationError('limit', 'limit must be a positive integer');
    }
    limit = Math.min(MAX_LIMIT, parsed);
  }

  let offset = 0;
  const rawOffset = (params.get('offset') ?? '').trim();
  if (rawOffset !== '') {
    if (!/^\d+$/.test(rawOffset)) {
      return validationError('offset', 'offset must be a non-negative integer');
    }
    const parsed = Number(rawOffset);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return validationError('offset', 'offset must be a non-negative integer');
    }
    offset = parsed;
  }

  try {
    const result = await listVouchers(db, {
      kind,
      from,
      to,
      partyType,
      query: query.length > 0 ? query : null,
      limit,
      offset,
    });
    return json(result);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'voucher.list');
  }
}

/* ------------------------------------------------------------------ */
/* GET detail                                                         */
/* ------------------------------------------------------------------ */

async function handleGet(context: AccountingContext): Promise<Response> {
  const path = parseVoucherPath(context);
  if (path.hasId && path.suffix !== null) return fail('NOT_FOUND', 404, 'Not found');
  if (path.id === null) return fail('VOUCHER_NOT_FOUND', 404, 'Voucher not found');
  try {
    const dto = await getVoucher(context.env.DB, path.id);
    if (!dto) return fail('VOUCHER_NOT_FOUND', 404, 'Voucher not found', { voucherId: path.id });
    return json(dto);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'voucher.get');
  }
}

/* ------------------------------------------------------------------ */
/* POST create                                                        */
/* ------------------------------------------------------------------ */

async function handleCreate(context: AccountingContext): Promise<Response> {
  const parsed = await parsePayload(context.request, voucherCreate);
  if (!parsed.ok) return parsed.response;

  const db = context.env.DB;
  const createdBy = actorUsername(context);
  try {
    const result = await createVoucher(db, parsed.data, { createdBy });
    if (!result.replayed) {
      const voucher = result.voucher;
      await auditSafe(db, context, {
        action: 'voucher.create',
        entityType: 'voucher',
        entityId: voucher.id,
        summary: `إنشاء ${voucher.kind === 'receipt' ? 'سند قبض' : 'سند دفع'} ${voucher.voucherNo}`,
        after: voucher,
      });
      return json(voucher, 201);
    }
    return json(result.voucher, 200);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'voucher.create');
  }
}

/* ------------------------------------------------------------------ */
/* POST reverse                                                       */
/* ------------------------------------------------------------------ */

async function handleReverse(context: AccountingContext, path: ResourcePath): Promise<Response> {
  if (path.suffix !== null && path.suffix !== 'reverse') return fail('NOT_FOUND', 404, 'Not found');
  if (path.id === null) return fail('VOUCHER_NOT_FOUND', 404, 'Voucher not found');

  const parsed = await parsePayload(context.request, voucherReverse, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;

  const db = context.env.DB;
  try {
    const voucher = await reverseVoucher(db, path.id, parsed.data, {
      createdBy: actorUsername(context),
    });
    await auditSafe(db, context, {
      action: 'voucher.reverse',
      entityType: 'voucher',
      entityId: voucher.id,
      summary: `عكس ${voucher.kind === 'receipt' ? 'سند قبض' : 'سند دفع'} ${voucher.voucherNo}`,
      after: voucher,
      metadata: { reversalEntryId: voucher.reversalEntryId },
    });
    return json(voucher);
  } catch (err) {
    return accountingErrorResponse(err) ?? internalErrorResponse(err, 'voucher.reverse');
  }
}

/* ------------------------------------------------------------------ */
/* Exported route handlers                                            */
/* ------------------------------------------------------------------ */

/** `GET /api/accounting/vouchers` — list with filters. */
export async function onRequestList(context: AccountingContext): Promise<Response> {
  const path = parseVoucherPath(context);
  if (path.hasId) return handleGet(context);
  return handleList(context);
}

/** `GET /api/accounting/vouchers/:id` — voucher detail. */
export async function onRequestGet(context: AccountingContext): Promise<Response> {
  return handleGet(context);
}

/** `POST /api/accounting/vouchers` — create (also tolerates `/:id/reverse`). */
export async function onRequestCreate(context: AccountingContext): Promise<Response> {
  const path = parseVoucherPath(context);
  if (path.suffix === 'reverse') return handleReverse(context, path);
  if (path.hasId) return fail('NOT_FOUND', 404, 'Not found');
  return handleCreate(context);
}

/** `POST /api/accounting/vouchers/:id/reverse` — reverse an active voucher. */
export async function onRequestReverse(context: AccountingContext): Promise<Response> {
  return handleReverse(context, parseVoucherPath(context));
}

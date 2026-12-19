// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as settingsApi from '../../server/api/settings';
import { createMigratedDb, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

const V3_DEFAULTS: Record<string, string> = {
  printer_enabled: '0',
  printer_connection: 'network',
  printer_host: '',
  printer_port: '9100',
  printer_name: '',
  printer_encoding: 'cp1256',
  printer_codepage: '22',
  printer_cols: '42',
  auto_print_receipt: '0',
  auto_open_drawer: '0',
  print_copies: '1',
  receipt_show_qr: '1',
  label_width_mm: '40',
  label_height_mm: '30',
  blind_shift_close: '0',
  cash_denom_usd: '10000,5000,2000,1000,500,100,50,25,10,5,1',
  cash_denom_tl: '20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1',
  cash_denom_syp: '500000,100000,50000,20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1',
  reorder_lead_days: '7',
  reorder_cover_days: '14',
  dead_stock_days: '60',
  rounding_step_tl: '0',
  rounding_step_syp: '0',
  label_show_cost: '0',
};

function ctx(db: DatabaseHandle, request: Request) {
  return {
    request,
    env: { DB: db },
    data: { actor: { email: 'tester', source: 'password' as const } },
  };
}

async function getSettings(db: DatabaseHandle): Promise<Record<string, string>> {
  const response = await settingsApi.onRequestGet(
    ctx(db, new Request('http://127.0.0.1/api/settings')),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, string>;
}

async function putValues(
  db: DatabaseHandle,
  values: Record<string, string>,
): Promise<Response> {
  return settingsApi.onRequestPut(
    ctx(db, jsonRequest('http://127.0.0.1/api/settings', 'PUT', { values })),
  );
}

const list31 = Array.from({ length: 31 }, (_, index) => String(index + 1)).join(',');

describe('settings v3 whitelist and validation', () => {
  it('GET exposes every v3 default and existing settings keys', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    const settings = await getSettings(testDb.db);
    for (const [key, value] of Object.entries(V3_DEFAULTS)) {
      expect(settings[key], `default for ${key}`).toBe(value);
    }
    expect(settings.timezone).toBe('Asia/Damascus');
    expect(settings.default_currency).toBe('USD');
    expect(settings.tax_rate_bp).toBe('0');
  });

  it('saves every valid v3 key, normalizes cash denomination lists and persists them', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    const values: Record<string, string> = {
      printer_enabled: '1',
      printer_connection: 'usb',
      printer_host: '192.168.1.50',
      printer_port: ' 9101 ',
      printer_name: 'EPSON TM-T88VI',
      printer_encoding: 'utf8',
      printer_codepage: '17',
      printer_cols: '48',
      auto_print_receipt: '1',
      auto_open_drawer: '1',
      print_copies: '3',
      receipt_show_qr: '0',
      label_width_mm: '50',
      label_height_mm: '40',
      blind_shift_close: '1',
      cash_denom_usd: ' 100, 50 ,25,5 ',
      cash_denom_syp: '1000, 500',
      reorder_lead_days: '3',
      reorder_cover_days: '10',
      dead_stock_days: '90',
      rounding_step_syp: '1000',
      label_show_cost: '1',
    };
    const response = await putValues(testDb.db, values);
    expect(response.status).toBe(200);
    const saved = (await response.json()) as Record<string, string>;

    const expected = {
      ...values,
      printer_port: '9101',
      cash_denom_usd: '100,50,25,5',
      cash_denom_syp: '1000,500',
    };
    for (const [key, value] of Object.entries(expected)) {
      expect(saved[key], `saved ${key}`).toBe(value);
    }

    const reread = await getSettings(testDb.db);
    for (const [key, value] of Object.entries(expected)) {
      expect(reread[key], `persisted ${key}`).toBe(value);
    }
  });

  it('accepts boundary values for the new keys (incl. 30-item denom lists)', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    const validCases: Array<Record<string, string>> = [
      { printer_enabled: '0' },
      { printer_enabled: '1' },
      { auto_print_receipt: '1' },
      { auto_open_drawer: '1' },
      { receipt_show_qr: '0' },
      { blind_shift_close: '1' },
      { label_show_cost: '1' },
      { printer_connection: 'network' },
      { printer_connection: 'usb' },
      { printer_encoding: 'cp1256' },
      { printer_encoding: 'utf8' },
      { printer_host: '' },
      { printer_host: 'h'.repeat(120) },
      { printer_name: '' },
      { printer_name: 'n'.repeat(200) },
      { printer_port: '1' },
      { printer_port: '65535' },
      { printer_codepage: '0' },
      { printer_codepage: '255' },
      { printer_cols: '32' },
      { printer_cols: '64' },
      { print_copies: '1' },
      { print_copies: '5' },
      { label_width_mm: '20' },
      { label_width_mm: '120' },
      { label_height_mm: '15' },
      { label_height_mm: '120' },
      { reorder_lead_days: '0' },
      { reorder_lead_days: '365' },
      { reorder_cover_days: '0' },
      { reorder_cover_days: '365' },
      { dead_stock_days: '1' },
      { dead_stock_days: '3650' },
      { rounding_step_syp: '0' },
      { rounding_step_syp: '1000000' },
      { cash_denom_usd: '1' },
      { cash_denom_syp: '1' },
    ];
    for (const values of validCases) {
      const response = await putValues(testDb.db, values);
      expect(response.status, JSON.stringify(values)).toBe(200);
    }

    const thirty = Array.from({ length: 30 }, (_, index) => String(30 - index));
    const listResponse = await putValues(testDb.db, {
      cash_denom_usd: ` ${thirty.join(' , ')} `,
      cash_denom_syp: thirty.join(','),
    });
    expect(listResponse.status).toBe(200);
    const saved = (await listResponse.json()) as Record<string, string>;
    expect(saved.cash_denom_usd).toBe(thirty.join(','));
    expect(saved.cash_denom_syp).toBe(thirty.join(','));

    // An empty batch stays a no-op success.
    expect((await putValues(testDb.db, {})).status).toBe(200);
  });

  it('keeps legacy settings validation and error codes intact', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    const valid = await putValues(testDb.db, {
      tax_rate_bp: '1500',
      tax_inclusive: '1',
      default_currency: 'SYP',
      receipt_footer: 'Thanks',
      low_stock_threshold: '5',
      loyalty_earn_rate: '2',
      loyalty_point_value_usd_cents: '3',
      cashier_name: 'Ali',
      tax_number: '123456',
      return_window_days: '30',
      unit_factor_dozen: '12',
      timezone: 'UTC',
      printer_port: '9100',
    });
    expect(valid.status).toBe(200);
    const saved = (await valid.json()) as Record<string, string>;
    expect(saved).toMatchObject({
      tax_rate_bp: '1500',
      tax_inclusive: '1',
      default_currency: 'SYP',
      return_window_days: '30',
      unit_factor_dozen: '12',
      timezone: 'UTC',
      printer_port: '9100',
    });

    const legacyErrors: Array<{ values: Record<string, string>; status: number; code: string }> = [
      { values: { tax_rate_bp: '99999' }, status: 422, code: 'VALIDATION_ERROR' },
      { values: { tax_inclusive: '2' }, status: 422, code: 'VALIDATION_ERROR' },
      { values: { default_currency: 'EUR' }, status: 422, code: 'VALIDATION_ERROR' },
      // Turkish Lira retired: rejected explicitly, never saved.
      { values: { default_currency: 'TL' }, status: 422, code: 'UNSUPPORTED_CURRENCY' },
      { values: { rounding_step_tl: '0' }, status: 422, code: 'UNSUPPORTED_CURRENCY' },
      { values: { cash_denom_tl: '200,100' }, status: 422, code: 'UNSUPPORTED_CURRENCY' },
      { values: { tax_number: 'x'.repeat(65) }, status: 422, code: 'VALIDATION_ERROR' },
      { values: { return_window_days: '9999' }, status: 422, code: 'INVALID_RETURN_WINDOW' },
      { values: { unit_factor_dozen: '0' }, status: 422, code: 'INVALID_UNIT_FACTOR' },
      { values: { timezone: 'Not/AZone' }, status: 422, code: 'INVALID_TIMEZONE' },
    ];
    for (const { values, status, code } of legacyErrors) {
      const response = await putValues(testDb.db, values);
      expect(response.status, JSON.stringify(values)).toBe(status);
      const body = (await response.json()) as ErrorBody;
      expect(body.error.code, JSON.stringify(values)).toBe(code);
    }
  });

  it('rejects each invalid new value with 422 VALIDATION_ERROR and writes nothing', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    expect(
      (await putValues(testDb.db, { printer_port: '9200', printer_cols: '42', cash_denom_usd: '100,50' }))
        .status,
    ).toBe(200);

    const invalid: Array<{ key: string; value: string }> = [
      // '0' / '1' switches
      { key: 'printer_enabled', value: '2' },
      { key: 'printer_enabled', value: 'true' },
      { key: 'auto_print_receipt', value: 'yes' },
      { key: 'auto_open_drawer', value: '' },
      { key: 'receipt_show_qr', value: ' 1 ' },
      { key: 'blind_shift_close', value: '-1' },
      { key: 'label_show_cost', value: 'on' },
      // enums
      { key: 'printer_connection', value: 'wifi' },
      { key: 'printer_encoding', value: 'cp1252' },
      // text limits
      { key: 'printer_host', value: 'h'.repeat(121) },
      { key: 'printer_name', value: 'n'.repeat(201) },
      // bounded integers
      { key: 'printer_port', value: '0' },
      { key: 'printer_port', value: '65536' },
      { key: 'printer_port', value: '-1' },
      { key: 'printer_port', value: '9100.5' },
      { key: 'printer_port', value: 'abc' },
      { key: 'printer_port', value: ' ' },
      { key: 'printer_codepage', value: '-1' },
      { key: 'printer_codepage', value: '256' },
      { key: 'printer_codepage', value: '1.5' },
      { key: 'printer_cols', value: '31' },
      { key: 'printer_cols', value: '65' },
      { key: 'printer_cols', value: 'cols' },
      { key: 'print_copies', value: '0' },
      { key: 'print_copies', value: '6' },
      { key: 'label_width_mm', value: '19' },
      { key: 'label_width_mm', value: '121' },
      { key: 'label_height_mm', value: '14' },
      { key: 'label_height_mm', value: '121' },
      { key: 'reorder_lead_days', value: '-1' },
      { key: 'reorder_lead_days', value: '366' },
      { key: 'reorder_cover_days', value: '-1' },
      { key: 'reorder_cover_days', value: '366' },
      { key: 'dead_stock_days', value: '0' },
      { key: 'dead_stock_days', value: '3651' },
      { key: 'rounding_step_syp', value: '-1' },
      { key: 'rounding_step_syp', value: 'abc' },
      // cash denomination lists
      { key: 'cash_denom_usd', value: '' },
      { key: 'cash_denom_usd', value: '   ' },
      { key: 'cash_denom_usd', value: '0,100' },
      { key: 'cash_denom_usd', value: '-5,100' },
      { key: 'cash_denom_usd', value: '100,,50' },
      { key: 'cash_denom_usd', value: '100, 50,' },
      { key: 'cash_denom_usd', value: '100,abc' },
      { key: 'cash_denom_usd', value: '10.5,5' },
      { key: 'cash_denom_usd', value: list31 },
      { key: 'cash_denom_syp', value: '1000, 500, ' },
      { key: 'cash_denom_syp', value: list31 },
    ];
    for (const { key, value } of invalid) {
      const response = await putValues(testDb.db, { [key]: value });
      expect(response.status, `${key}=${JSON.stringify(value)}`).toBe(422);
      const body = (await response.json()) as ErrorBody;
      expect(body.error.code, `${key}=${JSON.stringify(value)}`).toBe('VALIDATION_ERROR');
      expect(body.error.message).toEqual(expect.any(String));
      expect(body.error.details, `${key}=${JSON.stringify(value)}`).toMatchObject({ key });
    }

    // A valid key in the same rejected request must not be written either.
    const mixed = await putValues(testDb.db, {
      printer_port: '1234',
      printer_cols: '99',
      label_width_mm: '60',
    });
    expect(mixed.status).toBe(422);
    const mixedBody = (await mixed.json()) as ErrorBody;
    expect(mixedBody.error.code).toBe('VALIDATION_ERROR');

    const settings = await getSettings(testDb.db);
    expect(settings.printer_port).toBe('9200');
    expect(settings.printer_cols).toBe('42');
    expect(settings.cash_denom_usd).toBe('100,50');
    // Legacy TL keys were never written by the rejected requests.
    expect(settings.rounding_step_tl).toBe('0');
    expect(settings.cash_denom_tl).toBe('20000,10000,5000,2000,1000,500,200,100,50,25,10,5,1');
  });

  it('rejects unknown keys atomically and oversized values with 400 VALIDATION_ERROR', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);

    expect((await putValues(testDb.db, { printer_port: '9200' })).status).toBe(200);

    const unknown = await putValues(testDb.db, {
      not_a_real_key: '1',
      printer_port: '1234',
    });
    expect(unknown.status).toBe(400);
    const unknownBody = (await unknown.json()) as ErrorBody;
    expect(unknownBody.error.code).toBe('VALIDATION_ERROR');
    expect(unknownBody.error.details?.unknownKeys).toEqual(['not_a_real_key']);

    // Oversized value is caught by the existing body schema (400, not 500).
    const oversized = await putValues(testDb.db, { printer_host: 'h'.repeat(2001) });
    expect(oversized.status).toBe(400);
    const oversizedBody = (await oversized.json()) as ErrorBody;
    expect(oversizedBody.error.code).toBe('VALIDATION_ERROR');

    const settings = await getSettings(testDb.db);
    expect(settings.printer_port).toBe('9200');
    expect(settings.not_a_real_key).toBeUndefined();
  });
});

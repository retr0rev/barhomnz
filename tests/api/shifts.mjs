/**
 * Integration assertions for Task 9 (rates + shifts) against a local
 * `wrangler pages dev dist --port 8788` with the local D1 database.
 *
 * Re-runnable: it first closes any shift left open by an earlier run, then
 * posts fresh (append-only) rate revisions for today, opens a shift, and
 * closes it. Closing a shift is immutable, so every run creates new rows —
 * that is expected.
 *
 * Run: node tests/api/shifts.mjs
 * Override the host with API_BASE (default http://127.0.0.1:8788).
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8788';

const ZERO_COUNTS = { USD: 0, TL: 0, SYP: 0 };

function assert(condition, message, details) {
  if (condition) {
    console.log(`  ok - ${message}`);
    return;
  }
  const suffix = details === undefined ? '' : `\n  details: ${JSON.stringify(details)}`;
  throw new Error(`FAIL - ${message}${suffix}`);
}

function expectStatus(response, expected, label) {
  if (response.status === expected) {
    console.log(`  ok - ${label} -> ${expected}`);
    return;
  }
  throw new Error(
    `FAIL - ${label}: expected ${expected}, got ${response.status}\n  body: ${response.text}`,
  );
}

async function api(method, path, body) {
  const hasBody = body !== undefined;
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: hasBody ? { 'content-type': 'application/json' } : undefined,
    body: hasBody ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, text };
}

function totalsByCurrency(shift) {
  assert(Array.isArray(shift.currencyTotals), 'shift has currencyTotals[]', shift);
  assert(
    shift.currencyTotals.length === 3,
    'shift has exactly three currency buckets (USD/TL/SYP)',
    shift.currencyTotals,
  );
  return Object.fromEntries(shift.currencyTotals.map((total) => [total.currency, total]));
}

async function closeStaleShift() {
  console.log('0. clean slate: close any shift left open');
  const current = await api('GET', '/api/shifts/current');
  expectStatus(current, 200, 'GET /api/shifts/current');
  assert(current.body !== null && 'open' in current.body, 'response is { open: ... }', current.body);

  if (current.body.open === null) {
    console.log('  ok - no open shift to clean up');
    return;
  }

  const closed = await api('POST', `/api/shifts/${current.body.open.id}/close`, {
    countedCash: ZERO_COUNTS,
    countedShamCash: ZERO_COUNTS,
    notes: 'closed by tests/api/shifts.mjs pre-run cleanup',
  });
  expectStatus(closed, 200, 'close stale open shift');
  assert(closed.body.status === 'closed', 'stale shift is now closed', closed.body);
}

async function postTodaysRates() {
  console.log('1. post today\'s TL and SYP rate revisions');
  const today = await api('GET', '/api/rates');
  expectStatus(today, 200, 'GET /api/rates (default date)');
  assert(
    typeof today.body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today.body.date),
    'default date is YYYY-MM-DD in the store timezone',
    today.body,
  );
  const date = today.body.date;

  // Unique-ish decimal strings so the assertions prove we read the revision
  // posted by this run, not an older row.
  const stamp = String(Date.now()).slice(-6);
  const tlUnits = `38.${stamp.slice(-4)}`;
  const sypUnits = `145${stamp.slice(-3)}`;

  const tl = await api('POST', '/api/rates', {
    currency: 'TL',
    effectiveDate: date,
    unitsPerUsd: tlUnits,
  });
  expectStatus(tl, 201, 'POST /api/rates (TL)');
  assert(
    tl.body.currency === 'TL' &&
      tl.body.effectiveDate === date &&
      tl.body.unitsPerUsd === tlUnits &&
      Number.isInteger(tl.body.id),
    'TL rate DTO echoes the append-only revision',
    tl.body,
  );

  const syp = await api('POST', '/api/rates', {
    currency: 'SYP',
    effectiveDate: date,
    unitsPerUsd: sypUnits,
  });
  expectStatus(syp, 201, 'POST /api/rates (SYP)');
  assert(Number.isInteger(syp.body.id) && syp.body.unitsPerUsd === sypUnits, 'SYP rate DTO', syp.body);

  const lookup = await api('GET', `/api/rates?date=${date}`);
  expectStatus(lookup, 200, 'GET /api/rates?date=today');
  assert(lookup.body.date === date, 'lookup echoes the requested date', lookup.body);
  assert(
    lookup.body.rates.TL?.unitsPerUsd === tlUnits,
    'dated lookup returns the revision just posted for TL',
    lookup.body.rates,
  );
  assert(
    lookup.body.rates.SYP?.unitsPerUsd === sypUnits,
    'dated lookup returns the revision just posted for SYP',
    lookup.body.rates,
  );

  return date;
}

async function openShift() {
  console.log('2. open a shift with floats { USD: 10000, TL: 0, SYP: 5000 }');
  const floats = { USD: 10000, TL: 0, SYP: 5000 };
  const opened = await api('POST', '/api/shifts/open', { floats });
  expectStatus(opened, 201, 'POST /api/shifts/open');

  const shift = opened.body;
  assert(shift.status === 'open', 'new shift is open', shift);
  assert(typeof shift.id === 'number', 'new shift has an id', shift);
  assert(shift.closedAt === null, 'open shift has no closedAt', shift);
  assert(typeof shift.openedAt === 'string' && shift.openedAt.endsWith('Z'), 'openedAt is UTC ISO', shift);
  assert(shift.businessDate === undefined || /^\d{4}-\d{2}-\d{2}$/.test(shift.businessDate), 'businessDate is YYYY-MM-DD', shift);

  const totals = totalsByCurrency(shift);
  assert(totals.USD.openingFloatMinor === 10000, 'USD float stored', totals.USD);
  assert(totals.TL.openingFloatMinor === 0, 'TL float 0 stored (explicit zero is valid)', totals.TL);
  assert(totals.SYP.openingFloatMinor === 5000, 'SYP float stored', totals.SYP);
  assert(
    totals.USD.expectedCashMinor === null && totals.USD.countedCashMinor === null,
    'expected/counted stay null until close',
    totals.USD,
  );

  const duplicate = await api('POST', '/api/shifts/open', { floats });
  expectStatus(duplicate, 409, 'second open while one is open');
  assert(
    duplicate.body?.error?.code === 'SHIFT_ALREADY_OPEN',
    'second open fails with SHIFT_ALREADY_OPEN',
    duplicate.body,
  );

  const current = await api('GET', '/api/shifts/current');
  expectStatus(current, 200, 'GET /api/shifts/current while open');
  assert(current.body.open?.id === shift.id, 'current reports the shift just opened', current.body);

  return shift;
}

async function closeShift(shift) {
  console.log('3. close the shift with counted totals');
  const countedCash = { USD: 12000, TL: 500, SYP: 6000 };
  const countedShamCash = { USD: 0, TL: 0, SYP: 0 };

  const closed = await api('POST', `/api/shifts/${shift.id}/close`, {
    countedCash,
    countedShamCash,
    notes: 'api test close',
  });
  expectStatus(closed, 200, 'POST /api/shifts/:id/close');

  const dto = closed.body;
  assert(dto.id === shift.id && dto.status === 'closed', 'closed DTO is the closed shift', dto);
  assert(typeof dto.closedAt === 'string' && dto.closedAt.endsWith('Z'), 'closedAt is set (UTC ISO)', dto);
  assert(dto.notes === 'api test close', 'close notes stored', dto);

  const totals = totalsByCurrency(dto);
  // No sales/refunds were posted into this shift, so expected == float.
  assert(totals.USD.expectedCashMinor === 10000, 'USD expected cash = float', totals.USD);
  assert(totals.TL.expectedCashMinor === 0, 'TL expected cash = float', totals.TL);
  assert(totals.SYP.expectedCashMinor === 5000, 'SYP expected cash = float', totals.SYP);
  assert(
    totals.USD.expectedShamCashMinor === 0 &&
      totals.TL.expectedShamCashMinor === 0 &&
      totals.SYP.expectedShamCashMinor === 0,
    'expected ShamCash is 0 with no ShamCash sales',
    totals,
  );

  assert(
    totals.USD.countedCashMinor === 12000 && totals.USD.varianceCashMinor === 2000,
    'USD counted 12000 vs expected 10000 -> variance +2000',
    totals.USD,
  );
  assert(
    totals.TL.countedCashMinor === 500 && totals.TL.varianceCashMinor === 500,
    'TL counted 500 vs expected 0 -> variance +500',
    totals.TL,
  );
  assert(
    totals.SYP.countedCashMinor === 6000 && totals.SYP.varianceCashMinor === 1000,
    'SYP counted 6000 vs expected 5000 -> variance +1000',
    totals.SYP,
  );
  assert(
    totals.USD.varianceShamCashMinor === 0 &&
      totals.TL.varianceShamCashMinor === 0 &&
      totals.SYP.varianceShamCashMinor === 0,
    'ShamCash variances are 0',
    totals,
  );

  console.log('4. closing is immutable / one open shift at a time');
  const again = await api('POST', `/api/shifts/${shift.id}/close`, {
    countedCash: ZERO_COUNTS,
    countedShamCash: ZERO_COUNTS,
  });
  expectStatus(again, 409, 're-close the same shift');
  assert(again.body?.error?.code === 'SHIFT_NOT_OPEN', 're-close fails with SHIFT_NOT_OPEN', again.body);

  const current = await api('GET', '/api/shifts/current');
  expectStatus(current, 200, 'GET /api/shifts/current after close');
  assert(current.body.open === null, 'no shift is open after closing', current.body);

  const missing = await api('POST', '/api/shifts/999999999/close', {
    countedCash: ZERO_COUNTS,
    countedShamCash: ZERO_COUNTS,
  });
  expectStatus(missing, 404, 'close a missing shift');
  assert(missing.body?.error?.code === 'SHIFT_NOT_FOUND', 'missing shift -> SHIFT_NOT_FOUND', missing.body);
}

async function main() {
  console.log(`Barhomnz Task 9 API tests against ${BASE}`);
  await closeStaleShift();
  await postTodaysRates();

  const badDate = await api('GET', '/api/rates?date=2026-02-31');
  expectStatus(badDate, 400, 'GET /api/rates with an impossible date');
  assert(badDate.body?.error?.code === 'VALIDATION_ERROR', 'impossible date -> VALIDATION_ERROR', badDate.body);

  const shift = await openShift();
  await closeShift(shift);
  console.log('\nALL SHIFTS/RATES API ASSERTIONS PASSED');
}

main().catch((error) => {
  console.error(`\n${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});

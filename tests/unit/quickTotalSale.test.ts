// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { priceSaleWithFinalTotal, PricingError } from '../../server/api/_lib/pricing';
import * as sales from '../../server/api/sales';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

describe('priceSaleWithFinalTotal', () => {
  it('allocates a direct final total across multiple lines with exact integer reconciliation', () => {
    const priced = priceSaleWithFinalTotal({
      lines: [
        {
          productId: 1,
          sku: 'P1',
          nameEn: 'Item 1',
          nameAr: 'صنف 1',
          qty: 3,
          unit: 'piece',
          unitFactor: 1,
          unitCostUsdCents: 300,
          onHand: 10,
        },
        {
          productId: 2,
          sku: 'P2',
          nameEn: 'Item 2',
          nameAr: 'صنف 2',
          qty: 2,
          unit: 'piece',
          unitFactor: 1,
          unitCostUsdCents: 400,
          onHand: 10,
        },
      ],
      finalTotalMinor: 2500, // Total cost = 3*300 + 2*400 = 1700; final price = $25.00
      paymentCurrency: 'USD',
      rate: null,
    });

    expect(priced.totalDueMinor).toBe(2500);
    expect(priced.netUsdCents).toBe(2500);
    expect(priced.convertedSubtotalMinor - priced.discountPaymentMinor).toBe(2500);
    const totalProfit = priced.lines.reduce((s, l) => s + l.profitUsdCents, 0);
    expect(totalProfit).toBe(2500 - 1700);
  });

  it('rejects a final total at or below total cost', () => {
    expect(() =>
      priceSaleWithFinalTotal({
        lines: [
          {
            productId: 1,
            sku: 'P1',
            nameEn: 'Item 1',
            nameAr: null,
            qty: 2,
            unitCostUsdCents: 300,
            onHand: 5,
          },
        ],
        finalTotalMinor: 600,
        paymentCurrency: 'USD',
        rate: null,
      }),
    ).toThrow(PricingError);
  });

  it('reconciles exact final total with exclusive tax enabled', () => {
    const priced = priceSaleWithFinalTotal({
      lines: [
        {
          productId: 1,
          sku: 'P1',
          nameEn: 'Item 1',
          nameAr: null,
          qty: 2,
          unitCostUsdCents: 300,
          onHand: 10,
        },
      ],
      finalTotalMinor: 1150,
      paymentCurrency: 'USD',
      rate: null,
      taxRateBp: 1500,
      taxInclusive: false,
    });
    expect(priced.totalDueMinor).toBe(1150);
  });
});

describe('POST /api/sales with finalTotalMinor', () => {
  it('posts a quick final-total sale without individual line prices and decrements stock', async () => {
    const handle = await createMigratedDb();
    open.push(handle);
    const { db } = handle;

    await insertRow(db, 'shifts', {
      business_date: '2026-12-28',
      status: 'open',
      opened_at: '2026-12-28T08:00:00.000Z',
    });

    const p1 = await insertRow(db, 'products', {
      sku: 'NB-1',
      name_ar: 'شاي أخضر',
      cost_usd_cents: 300,
      on_hand: 10,
      unit: 'piece',
      base_unit: 'piece',
      active: 1,
    });
    const p2 = await insertRow(db, 'products', {
      sku: 'NB-2',
      name_ar: 'قهوة عربية',
      cost_usd_cents: 450,
      on_hand: 8,
      unit: 'piece',
      base_unit: 'piece',
      active: 1,
    });

    // Customer 1 buys 1x NB-1 ($3 cost) + 2x NB-2 ($9 cost) for a flat $17.50
    const res1 = await sales.onRequestPost({
      request: jsonRequest('http://127.0.0.1/api/sales', 'POST', {
        clientRequestId: 'quick-total-sale-1',
        lines: [
          { productId: p1, qty: 1 },
          { productId: p2, qty: 2 },
        ],
        finalTotalMinor: 1750,
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        note: 'من الدفتر - زبون 1',
      }),
      env: { DB: db },
      data: { actor: { email: 'owner', role: 'owner', source: 'password' } },
    });

    expect(res1.status).toBe(201);
    const sale1 = (await res1.json()) as {
      id: number;
      totalDueMinor: number;
      netUsdCents: number;
      lines: Array<{ productId: number; qty: number }>;
    };
    expect(sale1.totalDueMinor).toBe(1750);
    expect(sale1.netUsdCents).toBe(1750);
    expect(sale1.lines).toHaveLength(2);

    // Customer 2 buys 1x NB-1 ($3 cost) for $5.00
    const res2 = await sales.onRequestPost({
      request: jsonRequest('http://127.0.0.1/api/sales', 'POST', {
        clientRequestId: 'quick-total-sale-2',
        lines: [{ productId: p1, qty: 1 }],
        finalTotalMinor: 500,
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
      }),
      env: { DB: db },
      data: { actor: { email: 'owner', role: 'owner', source: 'password' } },
    });
    expect(res2.status).toBe(201);
    const sale2 = (await res2.json()) as { totalDueMinor: number };
    expect(sale2.totalDueMinor).toBe(500);

    const stock1 = await db
      .prepare('SELECT on_hand FROM products WHERE id = ?')
      .bind(p1)
      .first<{ on_hand: number }>();
    const stock2 = await db
      .prepare('SELECT on_hand FROM products WHERE id = ?')
      .bind(p2)
      .first<{ on_hand: number }>();
    expect(stock1?.on_hand).toBe(8);
    expect(stock2?.on_hand).toBe(6);

    // Verify accounting journal entry for sale 1 is balanced
    const journal = await db
      .prepare(
        `SELECT SUM(jl.debit_usd_cents) AS dr, SUM(jl.credit_usd_cents) AS cr
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id
          WHERE je.source_type = 'sale' AND je.source_id = ?`,
      )
      .bind(sale1.id)
      .first<{ dr: number; cr: number }>();
    expect(journal?.dr).toBeGreaterThan(0);
    expect(journal?.dr).toBe(journal?.cr);
  });
});

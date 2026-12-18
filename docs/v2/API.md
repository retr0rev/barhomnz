# Barhomnz 2.0 — API Contract (backend ⇄ frontend)

All endpoints are under `/api`, authenticated + CSRF-guarded exactly like today. Responses keep the existing error envelope `{error:{code,message,details?}}`. Money is integer minor units; product/report values are USD cents; sale amounts are in the sale payment currency unless named `*UsdCents`. Currency codes stay `USD | TL | SYP` (never TRY). Timestamps: existing UTC ISO text, business dates `YYYY-MM-DD`.

**Golden rules**
- Every existing route, request shape and response field remains valid. New fields/endpoints are additive. Old clients/tests must keep working.
- `PaymentMethod` stays `'cash' | 'shamcash'` for legacy invoice-level fields, supplier payments and expenses. New **sale/refund** methods use `SalePaymentMethod = 'cash'|'shamcash'|'card'|'wallet'|'credit'|'points'` and `RefundMethod = 'cash'|'shamcash'|'card'|'wallet'|'credit'`.
- New settings keys are validated and whitelisted in `PUT /api/settings`.

## Shared DTO additions (`shared/types.ts`)

- `SalePaymentMethod`, `RefundMethod`, `SaleState = 'completed'|'partially_refunded'|'refunded'`.
- `SaleLineDto` (optional new fields so legacy fixtures typecheck): `taxRateBp?: number`, `taxUsdCents?: number`, `taxPaymentMinor?: number`.
- `SaleDto` additions: `customerId?: number|null`, `customerName?: string|null`, `note?: string|null`, `taxUsdCents?: number`, `taxPaymentMinor?: number`, `taxInclusive?: boolean`, `pointsEarned?: number`, `pointsRedeemed?: number`, `pointsPaidUsdCents?: number`, `refundState?: SaleState`, `cashier?: string|null`, `payments?: SalePaymentDto[]`.
- `SalePaymentDto { id:number; saleId:number; method:SalePaymentMethod; amountMinor:number; tenderedMinor:number|null; changeMinor:number|null; usdCents:number; points:number; reference:string|null; shamcashReceiptNo:string|null }`. For legacy rows without `sale_payments`, synthesize one row: `id: 0`, method = legacy `payment_method`, `amountMinor = total_due_minor`, `tenderedMinor = tendered_minor`, `changeMinor = change_minor`, `usdCents = net_usd_cents`, `points: 0`, `shamcashReceiptNo`.
- `RefundDto` additions: `refundMethod?: RefundMethod`, `reasonText?: string|null`, `taxUsdCents?: number`, `taxPaymentMinor?: number`, `pointsReversed?: number`, `creditUsdCents?: number`; `RefundItemDto` additions `taxUsdCents?: number`, `taxPaymentMinor?: number`. Legacy rows: `refundMethod = paymentMethod` (effective), `reasonText` null, zeros.
- `ProductSummary/ProductDto` additions: `salePriceUsdCents`, `barcode: string|null`, `description: string|null`, `taxRateBp: number|null`, `isFavorite: boolean`, `lowStockThreshold: number|null`, `categoryNameEn?: string|null`, `categoryNameAr?: string|null`, `categoryColor?: string|null`, `categoryIcon?: string|null`.
- `CategorySummary` additions: `color`, `icon`, `sortOrder`.
- `SupplierDto` additions: `email: string|null`, `address: string|null`.
- `Settings` map remains `Record<string,string>`; add typed helper `parseSettingsV2(map)` in frontend lib.
- New shared DTOs: `CustomerDto`, `DebtPaymentDto`, `HeldCartDto`, `PurchaseOrderDto`, `PurchaseOrderItemDto`, `PurchaseOrderDetailDto`, `PeriodStatsDto`, `DayPointDto`, `TopProductDto`, `CategorySliceDto`, `PaymentSliceDto`, `HourPointDto`, `ReportOverviewDto`, `DashboardDto`, `StockMovementDto`, `DbInfoDto`, `ShiftSummaryDto` (shapes below).

## Auth / PIN (`server/api/auth.ts` + new `server/api/pin.ts`)

Keep login/logout/me/change-password unchanged. New routes (behind normal auth middleware):
- `GET /api/auth/pin` → `{ enabled: boolean }`.
- `POST /api/auth/pin/verify` `{ pin: string }` → `200 { ok: boolean }` (never throws for wrong pin).
- `POST /api/auth/pin/set` `{ currentPin?: string|null, newPin: string }` → `{ enabled: true }`. `newPin` must match `/^\d{4,8}$/` else `400 INVALID_PIN`. If a PIN already exists, verify `currentPin` else `401 INVALID_CURRENT_PIN`.
- `POST /api/auth/pin/remove` `{ currentPin: string }` → `{ enabled: false }` (401 `INVALID_CURRENT_PIN`).
Hash with existing `hashPassword`/`verifyPassword` (PBKDF2-SHA256) from `_lib/password.ts`; store `pin_hash` in `app_security` table.

## Settings (`server/api/settings.ts`)

`PUT /api/settings` whitelist grows with: `tax_rate_bp` int 0..10000, `tax_inclusive` `'0'|'1'`, `low_stock_threshold` int >= 0, `receipt_footer` string <= 1000, `loyalty_earn_rate` int >= 0 <= 1000, `loyalty_point_value_usd_cents` int 0..100000, `cashier_name` string <= 120, `default_currency` in USD/TL/SYP, `tax_number` string <= 64. Existing validation/error codes preserved.

## Rates (`server/api/rates.ts`)

Keep `GET /api/rates?date=` shape `{date, rates:{TL: FxRate|null, SYP: FxRate|null}}` but include `createdAt` (ISO from `exchange_rates.created_at`) in each FxRate. `POST /api/rates` unchanged.

## Products / Categories / Inventory

### Products (`server/api/products.ts`)
- DTO includes joined `categoryNameEn/categoryNameAr/categoryColor/categoryIcon` and all new columns.
- `productCreate` / PATCH accept optional: `salePriceUsdCents` (>=0 int, default 0), `barcode` (trim; empty→null; max 64), `description` (<=1000), `taxRateBp` (int 0..10000 | null), `isFavorite` (bool), `lowStockThreshold` (int >=0 | null). Barcode conflict → `409 BARCODE_CONFLICT`.
- New `POST /api/products/generate-barcode` → `{ barcode }`: valid EAN-13 starting with `200`, check digit computed, unique against existing products (retry). Route must be registered before `:id` patterns.
- Existing create/patch/delete/adjust behavior and errors unchanged. `ADJUSTMENT_REASONS` gains `'opening'` and `'other'` (validation enum; DB has no enum check).
- `GET /api/products` stays `active` semantics (`1` default, `0`, `all`).

### Categories (`server/api/categories.ts`)
- Create/patch accept `color` (hex `#RRGGBB`, default `#4F46E5`), `icon` (string <= 40, default `package`), `sortOrder` (int, default 0). DTO includes them. Existing rules unchanged.

### Inventory (`server/api/inventory.ts`)
- `GET /api/inventory/kpis`: existing fields (`totalSkus, lowStockCount, binsInUse, totalUnits, stockValueUsdCents`) + new `outOfStockCount`, `activeProducts`, `retailStockValueUsdCents` (= Σ on_hand × sale_price_usd_cents). Low stock uses effective threshold (SCHEMA.md).
- New `GET /api/inventory/movements?productId=&kind=&q=&limit=` → `StockMovementDto[]` newest first (`created_at DESC, id DESC`), default limit 300 (max 1000). Kinds: `sale|return|purchase|adjustment|damage|opening|other`; mapping from row: type sale→sale, refund→return, purchase→purchase; adjustment with reason `damage`→damage, `opening`→opening, `count_correction`→adjustment, `loss`→damage, `return_to_supplier`→other, default adjustment; purchase rows with reason containing `edit` stay `purchase`. Join product names/sku/category color+icon. Compute `qtyBefore/qtyAfter` per product using cumulative `qty_delta` ordered by `created_at, id` (window function or JS); `qtyAfter = running sum`, `qtyBefore = qtyAfter - qty_delta`. `q` filters product name_en/name_ar/sku (LIKE, escaped).
  ```
  StockMovementDto { id, productId, productNameEn, productNameAr, sku, categoryColor, categoryIcon,
    kind, rawType, qtyChange, qtyBefore, qtyAfter, unitCostUsdCents, referenceType, referenceId,
    note, reason, actor, createdAt }
  ```

## Suppliers (`server/api/suppliers.ts`)
- DTO/create/patch gain `email` (<=160), `address` (<=240). Add `DELETE /api/suppliers/:id`: if referenced by any `purchases` or `purchase_orders` → `409 SUPPLIER_IN_USE`; else hard delete → `{ deleted: id }` (also delete unreferenced supplier_payments? none possible without purchase). Existing list/create/patch unchanged.

## Customers (`server/api/customers.ts`, new)

- `GET /api/customers?query=` → `CustomerDto[]` (`id, name, phone, email, address, notes, loyaltyPoints, creditBalanceUsdCents, totalSpentUsdCents, visits, createdAt, updatedAt`) ordered by name NOCASE.
- `POST /api/customers` `{name (1..120 required), phone?, email?, address?, notes?}` → 201 CustomerDto.
- `PATCH /api/customers/:id` partial same fields → CustomerDto.
- `DELETE /api/customers/:id` → `409 CUSTOMER_HAS_DEBT` if `credit_balance_usd_cents > 0`, else delete (FKs set sales/held_carts customer_id NULL) → `{deleted:id}`.
- `POST /api/customers/:id/collect-debt` `{clientRequestId?, amountUsdCents>0, method:'cash'|'shamcash'|'card'|'wallet', note?}` → CustomerDto. Errors: 404 CUSTOMER_NOT_FOUND, 422 NO_DEBT (balance<=0), 422 DEBT_EXCEEDS_BALANCE, 400 VALIDATION_ERROR. Replay same clientRequestId returns current customer without double posting. Inserts `debt_payments`, decrements `credit_balance_usd_cents`. Does **not** touch shift drawer (Raseed behavior).

## Held carts (`server/api/heldCarts.ts`, new)

- `GET /api/held-carts` → `HeldCartDto[]` newest first (`id, label, customerId, customerName, payload, totalMinor, currency, itemCount, createdAt`).
- `POST /api/held-carts` `{label (1..120), customerId?, payload (string <= 20000), totalMinor >= 0, currency:'USD'|'TL'|'SYP', itemCount >= 0}` → 201 HeldCartDto (snapshot customer_name; 422 CUSTOMER_NOT_FOUND if id invalid).
- `DELETE /api/held-carts/:id` → `{deleted:id}` (idempotent; 404 if missing optional → return 200 `{deleted:id}`).

## Sales pricing + checkout (`server/api/_lib/pricing.ts`, `server/api/sales.ts`, `shared/validation.ts`, `shared/money.ts`)

### Request schema (`saleCreate`, backward compatible)
```
{
  clientRequestId, lines:[{productId, qty>=1 int, unit?, unitPriceMinor?, unitPriceUsdCents?}] (min 1),
  paymentMethod?: 'cash'|'shamcash',          // required unless payments given
  paymentCurrency, tenderedMinor?, shamcashReceiptNo?, acknowledgeDuplicateShamcash?,
  payments?: [{ method: 'cash'|'shamcash'|'card'|'wallet'|'credit'|'points',
                amountMinor?: int>=0,       // required >0 for cash/shamcash/card/wallet/credit; omitted/ignored for points
                points?: int>0,             // required for points
                reference?: string|null, shamcashReceiptNo?: string|null }] (min 1),
  discountTotalMinor?: int>=0,               // invoice-level discount in payment currency
  customerId?: int|null, note?: string|null, cashier?: string|null
}
```
`paymentMethod` + legacy fields keep exact old behavior when `payments` is absent and no discount/customer/tax. Optional `discountTotalMinor` is clamped to `[0, grossTotalMinor]`.

### Pricing rules (mirror in frontend `src/lib/saleCalc.ts`)
- Per line: `grossMinor = qty × unitPriceMinor`; price floor unchanged (entered unit price must be **strictly greater** than converted unit cost of one selected unit → `PRICE_NOT_ABOVE_COST`); stock/unit checks unchanged; baseQty = qty × unitFactor.
- Tax rate per line: `product.tax_rate_bp ?? settings.tax_rate_bp` (bp). `taxInclusive = settings.tax_inclusive === '1'`.
- Discount allocation across lines: `d = clamp(discountTotalMinor, 0, sum(grossMinor))`; for each line except the last `alloc_i = roundDiv(d × gross_i, sumGross)` (half-up BigInt), last line = remaining; clamp each to its gross and pass leftovers to the last line (implement helper `allocateDiscountByLine(gross[], d)` in `shared/money.ts`).
- `lineNetMinor = gross - allocDiscount`. Tax: inclusive → `taxMinor = roundDiv(lineNetMinor × bp, 10000 + bp)`, `chargedMinor = lineNetMinor`; exclusive → `taxMinor = roundDiv(lineNetMinor × bp, 10000)`, `chargedMinor = lineNetMinor + taxMinor`.
- `convertedSubtotalMinor = sum(grossMinor) + (taxInclusive ? 0 : sum(taxMinor))`, `discountPaymentMinor = d`, `totalDueMinor = sum(chargedMinor)`. (Satisfies DB CHECK `total_due = converted_subtotal - discount`.)
- USD: `unitPriceUsdCents = netUsd(unitPriceMinor)`, `grossUsd = qty × unitPriceUsdCents`, `allocatedDiscountUsdCents = allocateByLargestRemainder(lineGrossUsd[], netUsd(discountPaymentMinor))`, `netLineTotalUsdCents = grossUsd - allocDiscountUsd`, `taxUsdCents = netUsd(taxMinor)`, `net_ex_tax_usd_cents = taxInclusive ? max(0, netLineTotalUsdCents - taxUsdCents) : netLineTotalUsdCents`, `profitUsdCents = netLineTotalUsdCents - baseQty × unitCostUsdCents` (legacy CHECK).
- Sale level: `subtotalUsdCents = netUsd(convertedSubtotalMinor)`, `discountUsdCents = netUsd(discountPaymentMinor)`, `netUsdCents = subtotalUsdCents - discountUsdCents`, `taxUsdCents = sum(line.taxUsdCents)`, `taxPaymentMinor = sum(taxMinor)`.
- `sale_items.net_line_total_minor = chargedMinor` (sums to totalDueMinor; refunds use it). `line_total_minor = qty × unitPriceMinor` (gross pre-discount, existing CHECK). `sale_items.net_line_total_usd_cents = gross_line_total_usd_cents - allocated_discount_usd_cents` (existing CHECK).

### Payments rules
- **Legacy (no `payments`)**: single row from `paymentMethod` exactly as today (cash tendered default total, change = tendered − total, insufficient → 422 INSUFFICIENT_TENDER; ShamCash exact + receipt required, zero total → ZERO_TOTAL_SHAMCASH). Legacy DB columns set exactly as before.
- **New `payments`**:
  - `cash` row `amountMinor` = cash **tendered** (may exceed applied). All other non-points rows `amountMinor` = applied amount. `points` row: requires customer, `points>0`, `points <= customer.loyalty_points`; applied USD = `points × loyalty_point_value_usd_cents`; applied minor = `convertUsdCentsToPaymentMinor(appliedUsd, rate, currency)`; ignore/validate optional amountMinor.
  - `credit`: requires customer, `amountMinor>0`; adds `netUsdCentsFromPaymentMinor(amountMinor, rate, currency)` to customer `credit_balance_usd_cents`.
  - `shamcash`: requires non-empty `shamcashReceiptNo` else 400 SHAMCASH_NO_REQUIRED; duplicate check against existing `sales.shamcash_receipt_no` (same 409 DUPLICATE_SHAMCASH details `{earlier:{saleId,receiptNo,businessDate,paymentCurrency,totalDueMinor}}` unless `acknowledgeDuplicateShamcash`). Zero total with shamcash → 422 ZERO_TOTAL_SHAMCASH.
  - `nonChangeApplied = Σ card+wallet+credit+points applied + Σ shamcash applied`. Must be `<= totalDueMinor` else 422 INVALID_PAYMENT "غير النقدي يتجاوز إجمالي الفاتورة" (`NON_CASH_EXCEEDS_TOTAL`). `cashTendered = Σ cash amountMinor`. `paidTotal = nonChangeApplied + cashTendered`; if `paidTotal < totalDueMinor` → 422 INSUFFICIENT_PAYMENT with `{remainingMinor}`. `changeDue = paidTotal - totalDueMinor` (≤ cashTendered automatically). `cashApplied = totalDueMinor - nonChangeApplied`; distribute `cashApplied` across cash rows in order (each row applied = min(remainingCashApplied, rowTendered), change per row = rowTendered - applied; last row absorbs). If no cash rows, paid must equal total exactly.
  - Allowed customer-less: cash/shamcash/card/wallet. Credit/points without customer → 422 `CUSTOMER_REQUIRED`.
  - `sale_payments` rows: store method, applied `amount_payment_minor`, `tendered_payment_minor` (cash rows: tendered; null otherwise), `change_payment_minor` (cash rows: change; null otherwise), `usd_cents` = applied `netUsdCentsFromPaymentMinor` (points: points × point value), `points`, `reference`, `shamcash_receipt_no`.
  - Legacy `sales` columns for new payments: single row & method cash/shamcash → identical legacy values; otherwise `payment_method='cash'`, `tendered_minor=totalDueMinor`, `change_minor=0`, `shamcash_receipt_no = first shamcash receipt or null`. (CHECKs stay satisfied; all readers use `sale_payments` when present.)
- **Loyalty** (customer required for any effect): `baseTotal = netUsdCents`, `pointsPaidBase = Σ points × pointValueCents`, `pointsEarned = max(0, floor((baseTotal - pointsPaidBase) / 100 × loyalty_earn_rate))`; `pointsRedeemed = Σ points rows`; customer: `loyalty_points += earned - redeemed`, `total_spent_usd_cents += baseTotal`, `visits += 1`, `credit_balance_usd_cents += creditAppliedUsd`; store `customer_name` snapshot, `points_earned`, `points_redeemed`, `points_paid_usd_cents`. If no customer: `points_earned = 0`.
- Receipt snapshot gains optional `taxUsdCents, taxPaymentMinor, taxInclusive, customerName, note, pointsEarned, pointsRedeemed, payments[], taxNumber, receiptFooter, cashier`; line `lineTotalMinor` = chargedMinor. Keep old fields/shape/marker replacement.

### Reads (`GET /api/sales`, `GET /api/sales/:id`)
- New filters: `customerId` (int), `query` (LIKE receipt_no/customer_name/cashier actor), `status` (`completed|partially_refunded|refunded`), `days` (1/7/30/0; computed on business_date in store tz), `limit` (default 500, max 2000). Existing `from/to/shiftId` unchanged.
- `refundState` computed: DB status `'refunded'` OR total refunded base qty ≥ total sold base qty → `'refunded'`; else any refunded qty > 0 → `'partially_refunded'`; else `'completed'`. Legacy `status` field stays DB value.
- `payments` loaded from `sale_payments`; legacy fallback synthesized. New fields defaulted for legacy rows.
- `limit`/filters must not break legacy calls without params.

## Refunds (`server/api/refunds.ts`, `server/api/_lib/returns.ts`)

Request additions (all optional → legacy behavior unchanged): `refundMethod?: 'cash'|'shamcash'|'card'|'wallet'|'credit'`, `reasonText?: string <= 200`, `restock?: boolean` (default true for lines without explicit restock), `cashier?: string`.
- Effective method = `refundMethod ?? sale.payment_method`. `credit` requires sale customer else 422 `CUSTOMER_REQUIRED`. If effective method is `shamcash` and `shamcashSentConfirmed !== true` → 422 SHAMCASH_REFUND_NOT_CONFIRMED. If `refundMethod` omitted and sale legacy method is shamcash, same as today.
- Reason: store `reason_text = normalizeText(reasonText)`; `refunds.reason` = enum `reason ?? null` (if only free text given, enum stays null). Legacy `note` unchanged.
- Compute return lines in **base qty** exactly as today (cumulative proportional allocation). Extend per line with tax: remaining tax USD/minor = sale item tax minus prior refunded tax; allocate proportionally with same `allocate(remainingValue, takeQty, remainingQty)` rule; expose `taxUsdCents`, `taxPaymentMinor` on `ComputedReturnLine` (optional inputs default 0 so legacy unit tests pass). Refund totals: existing fields from `refund_usd_cents` (tax-inclusive net) + `tax_usd_cents`, `tax_payment_minor`.
- `refunds` row: keep existing columns; for explicit/new methods: `payment_method` = effective method if in cash/shamcash else legacy sale.payment_method; `refund_method` = effective method; new tax/points/credit columns.
- **Points reversal**: if sale.points_earned > 0, customer exists, sale.net_usd_cents > 0: `cumRefundUsd = priorRefundsNetUsd + computed.refundUsdCents`; `targetCum = roundDiv(points_earned × cumRefundUsd, net_usd_cents)`; `pointsReversed = max(0, targetCum - priorPointsReversed)` (prior = SUM(refunds.points_reversed) for sale). Deduct from customer loyalty_points clamped ≥ 0. Store `points_reversed`.
- **Credit refund**: `credit_usd_cents = computed.refundUsdCents`; add to customer `credit_balance_usd_cents`.
- ShamCash confirmation flag stored as today (`shamcashSentConfirmed`). `refund_items` gains tax columns. `refund_items.qty` remains base qty.
- Receipt snapshot: keep shape; add `taxUsdCents`, `refundMethod`; `paymentMethod` stays legacy column value. Set `subtotalUsdCents = computed.refundUsdCents`, `convertedSubtotalMinor/totalDueMinor = computed.refundPaymentMinor` as today.
- Sale status: `UPDATE sales SET status='refunded'` only when fully returned (unchanged); `refundState` computed on read.
- DTO additions on create/list: `refundMethod` (legacy rows = paymentMethod), `reasonText`, `taxUsdCents`, `taxPaymentMinor`, `pointsReversed`, `creditUsdCents`; item tax fields.
- Keep all existing error codes/order/idempotency/return-window/open-shift/shamcash/sale-status checks.

## Shift math (`server/api/_lib/shiftMath.ts`, `server/api/shifts.ts`)

- Update expected buckets to use **effective payments**:
  - Sales: if `sale_payments` rows exist for the sale, add each row's drawer-affecting methods: `cash` → expectedCash `amount_payment_minor` (applied; **not** tendered), `shamcash` → expectedShamCash `amount_payment_minor`; ignore card/wallet/credit/points. Legacy sales with no payment rows: use `payment_method` + `total_due_minor` exactly as today.
  - Refunds: effective method = `COALESCE(refund_method, payment_method)`; deduct only if `cash` (expectedCash) or `shamcash` (expectedShamCash) using `total_due_minor`; ignore card/wallet/credit. Legacy behavior identical.
  - Expenses unchanged.
- `computeExpectedFromRows` pure function input stays compatible for existing unit tests; add optional rows for sale payments or extend in `computeShiftTotals` implementation (keep existing exported types/functions working).
- New live summary endpoint: `GET /api/shifts/history` → `ShiftSummaryDto[]` newest first:
  ```
  ShiftSummaryDto {
    shift: ShiftDto,
    salesCount, salesTotalUsdCents, refundsCount, refundsTotalUsdCents, expensesTotalUsdCents,
    expectedByCurrency: { USD:{cash,shamcash}, TL:{...}, SYP:{...} },   // live computed for open, stored for closed
    countedByCurrency?: { USD:{cash,shamcash}, TL:{...}, SYP:{...} }    // only closed
  }
  ```
- Extend `GET /api/shifts/current` response to `{ open: ShiftDto|null, summary: ShiftSummaryDto|null }` (old key `open` unchanged; extra `summary` additive). `POST open`/`close` response stays ShiftDto. Keep handler parsing `history` in the catch-all `/api/shifts/:rest` route or explicit route.

## Reports (`server/api/reports.ts`)

Add new endpoints + extend CSV; keep all existing endpoints working.

### `GET /api/reports/overview?days=`
`days` default 7; `0` = all time (earliest of sales/refunds/expenses or 365 days before today), `1` = today, else last N days ending today (store tz business dates). All stats USD cents.
```
PeriodStatsDto { revenue, grossSales, refunds, orders, avgOrder, profit, cogs, tax, expenses, discounts, itemsSold, marginBp, subtotal }
DayPointDto { date:'YYYY-MM-DD', revenue, profit, orders }
TopProductDto { productId:number|null, nameEn, nameAr, sku, qty, revenue }
CategorySliceDto { categoryId:number|null, nameEn, nameAr, color, revenue, share }
PaymentSliceDto { method:string, amount, count }
HourPointDto { hour:0..23, orders, revenue }
ReportOverviewDto { rangeDays, from, to, summary, salesSeries, topProducts, categoryBreakdown, paymentBreakdown, hourly, expenses:ExpenseDto[] }
```
Rules:
- `grossSales = Σ sales.net_usd_cents` in period; `refunds = Σ refunds.net_usd_cents`; `revenue = grossSales - refunds`; `tax = Σ sales.tax_usd_cents - Σ refunds.tax_usd_cents`; `discounts = Σ sales.discount_usd_cents`; `orders = count(sales)`; `avgOrder = roundDiv(revenue, max(orders,1))`; `cogs = Σ(sale_items base_qty × unit_cost_usd_cents) - Σ(refund_items.cost_usd_cents)` (cost column already 0 for non-restock per returns logic) for sales/refunds in period; `expenses = Σ non-voided expenses.amount_usd_cents` (business_date in period); `subtotal = revenue - tax` (excl tax); `profit = subtotal - cogs - expenses`; `marginBp = subtotal > 0 ? roundDiv(profit × 10000, subtotal) : 0`; `itemsSold = Σ sale_items.base_qty - Σ refund_items.qty` in period. **Legacy rows** have tax 0 / refund tax 0 → formulas match existing data.
- `salesSeries`: one DayPoint per calendar day from `from..to` (for all-time start = earliest activity, cap 365 days ending today): revenue = Σ sales.net − Σ refunds.net that business_date; profit = (Σ sales (net − tax) − Σ sales cogs) − (Σ refunds (net − tax) − Σ refunds cogs) − expenses that day; orders = sales count.
- `topProducts`: top 8 by net revenue: for each product_id (fallback name), `revenue = Σ sale_items.net_ex_tax_usd_cents − Σ (refund_items.refund_usd_cents − refund_items.tax_usd_cents)`; `qty = Σ sale_items.base_qty − Σ refund_items.qty`; name snapshots from lines; sorted revenue desc.
- `categoryBreakdown`: same net revenue grouped by product's current category_id (LEFT JOIN products/categories snapshot via sale_items.product_id); fallback nameEn «غير مصنف»/nameAr «غير مصنف», color `#94A3B8`; share 0..1 of total positive net; sorted desc.
- `paymentBreakdown`: per method: sales payments — for sales with `sale_payments`, sum `usd_cents` per method (count = number of rows); legacy sales without rows: `net_usd_cents` under legacy `payment_method`, count 1. Subtract refunds: effective refund method (`COALESCE(refund_method, payment_method)`) gets `− refunds.net_usd_cents` (count unchanged). Include methods with nonzero amount or count>0.
- `hourly`: 24 buckets by local hour of `sales.created_at` (store tz via Intl parts); orders count + revenue base (sales net − refunds net in same hour bucket using created_at local hour).
- `expenses`: non-voided expenses in period, date desc, mapped to existing ExpenseDto.
- Date range filtering uses `business_date` strings for sales/refunds/expenses (consistent with Barhomnz).

### `GET /api/reports/dashboard`
```
DashboardDto { today:PeriodStatsDto, month:PeriodStatsDto, salesSeries:DayPointDto[] /* last 14 days incl today */,
  lowStock: ProductDto[] (effective threshold, stock asc, limit 8; include out? low stock list: stock <= threshold incl 0? use low only >0? follow Raseed: stock <= threshold and stock > 0 limit 8),
  topProducts: TopProductDto[] (top 5 net revenue current month),
  recentSales: SaleDto[] (latest 6 full DTOs),
  paymentBreakdown: PaymentSliceDto[] (today),
  inventoryCostValueUsdCents, inventoryRetailValueUsdCents (active products Σ on_hand×cost / ×sale_price),
  totalProducts (active count), totalCustomers, lowStockCount (>0 & <= threshold), outOfStockCount (<=0) }
```
`today` = today's business date; `month` = first day of current month..today.

### CSV export (`GET /api/reports/export.csv?type=`)
Keep existing 7 types (`daily, profit, top-sellers, stock, low-stock, reconciliation, purchases`). Add: `products` (id, sku, barcode, nameEn, nameAr, category, unit, baseUnit, onHand, costUsd, salePriceUsd, reorderPoint, lowStockThreshold, active), `customers` (id, name, phone, email, address, notes, visits, totalSpentUsd, loyaltyPoints, creditBalanceUsd), `sales` (id, receiptNo, businessDate, createdAt, status/refundState, customerName, cashier/actor, paymentMethods, currency, netUsd, totalDueMinor, paid/tendered/change), `inventory` alias of stock, `returns` (id, saleId, receiptNo, businessDate, refundMethod, netUsd, totalDueMinor, reasonText, restockLines), `expenses` (id, businessDate, category, note, currency, amountMinor, amountUsdCents, paymentMethod, voided). Keep `buildCsv` formula-injection escaping and headers.

### Existing detailed reports
Keep daily/profit/top-sellers/stock/low-stock/reconciliation/purchases working. Update low-stock/stock effective threshold query. Update `fetchDaily` payment buckets to use effective `sale_payments` rows when present (method + currency + gross/net per payment row) so card/wallet/credit/points sales aren't misreported; legacy fallback unchanged. `fetchProfit` totals already use USD fields (tax 0 legacy); keep formulas (new tax shown in overview; profit detailed remains net-based as before).

## System (`server/api/system.ts`, new + Rust `reveal_path`)

- `GET /api/system/db-info` → `{ path, sizeBytes, productCount, salesCount, customerCount }` (`env.DB`/dataDir: inject `env.SYSTEM = { dbPath, dataDir }` from main.mjs; similar to BACKUP env).
- `POST /api/system/reset` `{ mode: 'clear'|'demo', password: string }`:
  - Verify password against current user (`findUserByUsername(db, actor.email)` + `verifyPassword`) → 401 `INVALID_CREDENTIALS` on failure.
  - Create a safety backup first via `env.BACKUP.create()` (if available) and return its file name in `{ ok:true, backupFile }`.
  - `clear`: one transaction deleting all business data: refund_items, refunds, sale_payments, sale_items, sales, debt_payments, held_carts, supplier_payments, purchase_edits, purchase_items, purchases, purchase_order_items, purchase_orders, expenses, inventory_movements, product_units, products, customers, suppliers, categories, shift_currency_totals, shifts. Keep users/sessions/settings/app_security.
  - `demo`: clear then seed deterministic sample catalog: 5 categories, 10 products (with names ar/en, sale prices, cost, stock via purchases or opening adjustments), 4 customers, 2 suppliers. (Simple, constraints-valid; no sales/shifts required.)
- `POST /api/system/reveal` `{ path: string }` → opens Explorer at path (server cannot open GUI reliably from Node in bundled app; prefer frontend calling Tauri `reveal_path` command instead — skip HTTP reveal; add Rust command `reveal_path(path: String) -> bool` in `src-tauri/src/lib.rs` and invoke handler).
- Rust: add `reveal_path` command in `lib.rs` (spawn `explorer /select,<path>`), keep save_file/app_ping/quit_app. Frontend helper `revealPath(path)` in `src/lib/download.ts` (invoke only in desktop, else false).

## Error codes summary (new)
`CUSTOMER_REQUIRED` 422, `CUSTOMER_NOT_FOUND` 422/404, `INSUFFICIENT_PAYMENT` 422, `NON_CASH_EXCEEDS_TOTAL` 422, `INVALID_PAYMENT` 400/422, `DEBT_EXCEEDS_BALANCE` 422, `NO_DEBT` 422, `CUSTOMER_HAS_DEBT` 409, `BARCODE_CONFLICT` 409, `INVALID_PIN` 400, `INVALID_CURRENT_PIN` 401, `SUPPLIER_IN_USE` 409, `PO_NOT_FOUND` 404, `PO_ALREADY_CANCELLED` 409, `PO_NOTHING_RECEIVED` 422, `PO_RECEIVE_EXCEEDS` 422, `PO_HAS_RECEIPTS` 409, `INVALID_PURCHASE_ORDER` 400.

## Purchase Orders (`server/api/purchaseOrders.ts`, new)

- `GET /api/purchase-orders?status=&query=` → list of `PurchaseOrderDto` newest first:
  `{ id, poNo, supplierId, supplierName, status, expectedAt, notes, subtotalUsdCents, totalUsdCents, itemCount, createdAt, receivedAt }`
- `GET /api/purchase-orders/:id` → `PurchaseOrderDetailDto { purchaseOrder: PurchaseOrderDto, items: PurchaseOrderItemDto[], purchases: [{id, invoiceRef, totalCostUsdCents, receivedAt}] }`; item: `{ id, purchaseOrderId, productId, sku, nameEn, nameAr, unit, unitFactor, qty, qtyReceived, unitCostUsdCents, totalUsdCents }`; 404 PO_NOT_FOUND.
- `POST /api/purchase-orders` `{clientRequestId, supplierId, expectedAt?: string|null (ISO or YYYY-MM-DD, stored as given trimmed), notes?, items:[{productId, qty>0 int, unit?, unitCostUsdCents>=0}] min 1}` → 201 detail. `po_no = PO-<YYYYMMDD>-<zero-padded id>` (same pending-insert-update pattern as sales/receipts). Resolve unit factor via product units; snapshot sku/names/unit/unit_factor; no stock/cost effect while ordered. supplier must exist (422 SUPPLIER_NOT_FOUND), products exist (422 PRODUCT_NOT_FOUND), unit allowed (422 INVALID_UNIT). Idempotent via `client_request_id`.
- `POST /api/purchase-orders/:id/receive` `{clientRequestId, items:[{purchaseOrderItemId, qty>0 int}], note?}` → 200 detail. Validate PO ordered/partial (else 409 PO_ALREADY_CANCELLED or PO_FULLY_RECEIVED), each qty <= `qty - qty_received` (else 422 PO_RECEIVE_EXCEEDS), at least one >0. In one transaction: update `qty_received`; create a standard **purchase invoice** row + items + stock increments + `purchase` movements + product cost update using the SAME logic/rules as `POST /api/purchases` (latest cost = ceil(line total / base qty), purchases.purchase_order_id = po.id, invoice_ref = po_no, supplier, received_at = now in store tz, actor, client_request_id = `<clientRequestId>:<purchaseOrderItemId>` or derived unique). Update PO status `partial`/`received` (+ `received_at` when fully received). Replay same key returns current detail without double-posting (idempotency key stored on PO? use derived purchase client_request_id + check; simplest: if a purchase with client_request_id `<clientRequestId>:po-<id>` exists, return detail 200). Response detail.
- `POST /api/purchase-orders/:id/cancel` `{}` → 200 detail; only if status `ordered` and no qty received (else 409 PO_HAS_RECEIPTS / PO_ALREADY_CANCELLED); sets status cancelled. No stock effect.
- Note: purchases currently use "latest cost = ceil(lineTotal / baseQty)" (Barhomnz rule) — keep this rule when receiving POs.

## Existing purchases bug fix

`PATCH /api/purchases/:id` in `server/api/purchases.ts` references undefined `lineTotals[index]` in `afterSnapshot` — fix so purchase editing works; add a regression test.

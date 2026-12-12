# Barhomnz برهومنز — POS + Storage Management Design

- **Date:** 2026-12-09
- **Status:** Draft — awaiting owner approval (no code before approval)
- **Stack:** Cloudflare Pages + D1 (local Wrangler dev first, deploy later)
- **User:** single owner-cashier, desktop-first (tablet-responsive)

## 1. Intent

Barhomnz is a point-of-sale and storage/inventory system for a household-goods
store (أدوات منزلية). The owner is also the cashier: one account, everything
accessible. Sales, stock, suppliers/purchases, daily shifts, and reports live
in one fast, low-clutter web app.

## 2. Goals / Non-goals / Anti-goals

**Goals (v1)**

- Fast checkout: product grid + sticky ticket, Cash or ShamCash payment.
- USD-based pricing with TL/SYP payment at owner-set daily rates.
- Accurate stock: purchases in, sales out, reason-logged adjustments, voids/refunds restock.
- Daily open/close shift with per-currency drawer + ShamCash reconciliation.
- Thermal receipt print + downloadable PDF receipt.
- Sales, profit, and stock reports with CSV/PDF export.
- Bilingual EN/AR UI with correct RTL.

**Non-goals (v1)** — see §12 "Later".

**Anti-goals**

- No silent money drift: every conversion/rounding rule is explicit and tested.
- No destructive edits: sales, purchases, refunds, shifts, and stock movements are immutable once posted.
- No trusting client prices: the server recalculates every sale.

## 3. Constraints (owner-decided)

| # | Decision |
|---|---|
| C1 | Bilingual toggle EN/AR, persisted per browser; Arabic = full RTL mirror. Default EN *(builder call — correct me)*. |
| C2 | Single owner-cashier account with full access. No roles in v1. |
| C3 | One location + bin labels (e.g. `Shelf A1`). No multi-warehouse transfers in v1. |
| C4 | No tax/VAT anywhere. Discount = one fixed amount off the whole ticket, **entered in the payment currency** (owner example: 60 → 55 = −5). |
| C5 | Currencies: USD base; TL and SYP supported. Daily manual rates (USD→TL, USD→SYP) set by owner. Prices/costs stored in USD. |
| C6 | Payments: Cash or ShamCash only. Single payment per ticket — no split, no card/QR, no customer credit/debt. |
| C7 | ShamCash requires the ShamCash receipt number. Duplicate number = **warning** with details of the earlier sale + explicit retry-acknowledge (not a hard block, no unique constraint). |
| C8 | Start empty: no seed products. Categories are free-form (owner-created); an optional one-click "suggested categories" button inserts common household-goods categories only on request. |
| C9 | Receipts: 80mm thermal print **and** downloadable PDF. |
| C10 | Shifts: open with cash float per currency; close by counting the drawer. Expected vs counted reconciled per currency. |
| C11 | Void/refund of a completed sale restocks automatically. **Full-sale reversal only** in v1 *(builder call)*. |
| C12 | Suppliers + purchase receiving (supplier, items, qty, USD cost → stock in, history kept). Sidebar "Orders" = Purchases in v1. |
| C13 | Product fields: name EN/AR, SKU, category, cost USD, price USD, qty, bin, reorder point, unit (piece/box/set). No variants/photos in v1. |
| C14 | Low stock = per-product reorder point (`on_hand > 0 && on_hand <= reorder_point`); out = `on_hand = 0`. |
| C15 | Reports v1: daily sales, profit, top sellers, current stock, low-stock/reorder, shift reconciliation, purchase history. CSV (+ PDF summaries). |
| C16 | Manual stock adjustments require a reason (count correction / damage-breakage / loss / return-to-supplier) and are logged. Negative resulting stock is rejected. |
| C17 | Barcode/scanner support is **later (v2)**. v1 = manual entry + search. Top-bar scan button is a disabled placeholder. |
| C18 | Build/dev locally with Wrangler; deploy to Cloudflare Pages + D1 later, after owner approval. |
| C19 | Online-first: sales/refunds/receiving/adjustments require D1 confirmation. No offline queue in v1 *(stated assumption — object if a deal-breaker)*. |

## 4. Approaches considered

| # | Approach | Verdict |
|---|---|---|
| 1 | **React + Vite SPA + plain Pages Functions `/api/*`** | ✅ **Chosen.** Best fit for a stateful POS screen; no SSR needed behind login; minimal Cloudflare coupling; clean `wrangler pages dev` parity; easy future Workers migration. Cost: explicit API code, shared client/server validation. |
| 2 | Astro static shell + React/Svelte islands + Functions | Rejected: content/SSR strengths useless here; island boundaries complicate cart/shift/locale state. |
| 3 | SvelteKit full-stack on Pages | Rejected: Cloudflare steers SvelteKit to Workers now; Pages path is legacy-pinned adapter = upgrade risk against the fixed Pages requirement. |

## 5. UI structure

Design tokens: canvas `#F8FAFC`, cards `#FFFFFF`, borders `#E2E8F0` (1px),
text `#0F172A`, primary indigo `#4F46E5` (indigo chosen over teal so green stays
exclusive to stock-success states). Semantic badges: green In Stock, amber Low
Stock, red Out of Stock. Tabular numbers everywhere money/qty appears.

- **Shell:** collapsible left sidebar (mirrored right in AR): POS Checkout,
  Inventory & Storage, Purchases, Suppliers, Reports. Top bar: global
  product/SKU search, disabled "Barcode v2" button, shift status + open/close
  action, store location, language toggle, owner profile.
- **POS (65/35 split, mirrored in AR):** left = category tabs, product
  grid/list with stock pills + quick-add, search; right = sticky ticket with
  qty steppers, ticket discount, subtotal/total breakdown, payment method
  (Cash / ShamCash) + currency (USD/TL/SYP), tendered/change (cash) or
  ShamCash receipt # (required), big checkout CTA. Narrow tablet → ticket
  becomes full-screen drawer. Cart persists in `localStorage` across reloads
  (not an offline queue). Sales history/reprint/refund lives in the POS area.
- **Inventory:** KPI cards — Total SKUs, Low Stock Items, **Bins in Use**,
  **Total Units in Stock**, Stock Value (`Σ on_hand × current cost`).
  *(Owner replaced "Storage Capacity Used" %: a bin label has no capacity and
  piece/box/set are not a common unit, so % is not computable in v1.)*
  Filterable table (SKU, bin, qty, unit, cost, price, reorder status),
  quick-adjust drawer, low-stock reorder list.
- **Purchases/Suppliers:** supplier CRUD; receiving flow (supplier → lines
  with qty + unit cost USD → post atomically increases stock, updates product
  current cost to latest received cost, writes movements).
- **Shifts/Reports:** rate settings + history; open/close screens; reports
  per §8 with CSV/PDF export.

i18n: typed EN/AR message catalogs, no hard-coded strings; `<html lang/dir>`
set before paint; CSS logical properties; mirrored layouts. Product/category
names stored EN+AR independently with fallback to whichever exists.
Latest received cost updates current product cost (no weighted-average in v1);
historical profit always uses the cost **snapshot** taken at sale time.

## 6. Data model (D1)

Timestamps UTC ISO; business date/time in store timezone (setting,
default `Asia/Damascus`). Referenced products are archived, never deleted.

| Table | Key fields / rules |
|---|---|
| `settings` | key/value: shop name EN/AR, phone, address (receipt header), timezone, currency minor digits (USD 2, TL 2, SYP 0) |
| `categories` | id, name_en, name_ar (≥1 required), active |
| `products` | id, name_en, name_ar, **unique case-insensitive SKU**, category_id, `cost_usd_cents`, `price_usd_cents`, `on_hand` (`CHECK >= 0`), bin_label, reorder_point, unit (`piece/box/set`), active |
| `inventory_movements` | id, product_id, qty_delta, type (`sale/refund/purchase/adjustment`), reason, note, reference_type/id, actor, ts. Immutable ledger; `on_hand` is the cached balance. |
| `suppliers` | id, name, phone/contact, notes, active |
| `purchases` | id, supplier_id, supplier invoice ref (optional), received_at, total cost USD cents, note, actor, **unique client request id** (idempotency) |
| `purchase_items` | purchase_id, product_id, qty, unit_cost_usd_cents, line_total |
| `exchange_rates` | id, currency (TL/SYP), effective_date, `units_per_usd` canonical decimal **TEXT**, actor, ts. Append-only revisions. |
| `shifts` | id, business_date, status open/closed, opened/closed ts, actor, notes. DB invariant: at most one open shift. |
| `shift_currency_totals` | shift_id × currency (USD/TL/SYP): opening float, expected/counted cash, expected/counted ShamCash, variances. Closing values nullable until close. |
| `sales` | id, receipt_no, shift_id, business_date, status, subtotal/discount/total **USD cents**, payment_method (`cash/shamcash`), payment_currency, rate_id + rate snapshot (TEXT), payment_minor, tendered/change minor, shamcash_receipt_no, duplicate_acknowledged flag, discount_payment_minor + discount_currency, receipt snapshot JSON, **unique client request id**, ts |
| `sale_items` | sale_id, product_id, SKU + EN/AR name snapshots, qty, unit price/cost USD snapshots, gross line total, allocated discount, net line total, profit snapshot |
| `refunds` | id, sale_id (**unique** — one reversal per sale), current shift_id, reversal totals, original method/currency/amount, optional external ref, receipt snapshot, actor, ts |

Every financial/stock POST carries an idempotency key; retries return the
original result. Multi-writes use D1 `batch()` + constraints/guarded updates —
a failed stock check rolls back the whole operation.

## 7. Money, rates, rounding

- USD prices/costs/discounts-derived values: **integer cents**. No float money math anywhere.
- Minor units: USD 2, TL 2, SYP 0 (whole pounds).
- Rates stored as exact decimal strings, effective per business day.
  Non-USD sales require a rate effective **today** (no silent stale-rate reuse).
  A sale pins the exact rate revision used; later edits never rewrite history.
- Convert the **ticket subtotal once** from USD (half-up):
  `payment_minor = roundHalfUp(usd_cents × units_per_usd × 10^(minor_digits − 2))`
- **Discount (owner call C4):** entered as integer minor units in the payment
  currency, `0 <= discount <= converted_subtotal`;
  `total_due_payment = converted_subtotal − discount_payment`.
  Canonical USD net for reports/profit is derived back at the same rate:
  `net_usd_cents = roundHalfUp(total_due_payment × 10^(2 − minor_digits) / units_per_usd)`
  (identity when paying USD). `discount_usd_cents = subtotal_usd_cents − net_usd_cents`,
  allocated to lines by largest remainder for profit reporting.
- Refunds always use the original sale's currency, amount, and rate.
- ShamCash: exact amount due, no tendered/change. Cash: tendered/change in the
  sale currency; drawer expectation uses amount **due** (tendered−change nets out).

## 8. Flows

### 8.1 POS sale
1. Shift must be open. 2. Add items (qty ≤ stock). 3. Ticket discount in
payment currency. 4. Cash or ShamCash + currency; cash → tendered/change,
ShamCash → receipt # required (trimmed, leading zeros preserved).
5. Client sends product IDs/qty + payment inputs only — **server reloads
products/rates and recalculates everything**. 6. Duplicate ShamCash # →
warning response with earlier-sale details; deliberate retry with
acknowledgement proceeds. 7. Atomic: insert sale+items, decrement stock,
append movements. Negative stock = hard reject; below-cost net = non-blocking
warning. Zero-total ticket allowed only as cash/zero-tender.

### 8.2 Shifts
- **Open:** float per currency (0 explicit-valid). Float is not revenue.
- **Close:** count full physical drawer per currency (incl. float); enter net
  ShamCash received per currency (reconciled separately, never merged into cash):

```
expected_cash     = opening_float + cash_sales_due(shift) − cash_refunds_paid(shift)
expected_shamcash = shamcash_sales(shift) − shamcash_refunds_sent(shift)
variance          = counted − expected        (per currency, never summed across currencies)
```

Refunds hit the **currently open** shift even if the sale was earlier. Purchases
don't touch the drawer in v1. Closed totals are immutable snapshots.

### 8.3 Inventory / purchases / adjustments
Receiving posts atomically (history + stock + movements). Adjustments: signed
delta + mandatory reason; damage/loss/return-to-supplier normally negative;
result < 0 rejected. "Return to supplier" is stock-only (no supplier credit).

### 8.4 Void / refund
Full-sale reversal only. One refund per sale. Requires open shift + owner
confirm. Atomic restock + movements; payment leaves the *current* shift's
bucket in the original method/currency. Cash refund = original amount;
ShamCash refund = external transfer, UI requires "sent" confirmation +
optional external ref. Original sale stays in gross history; refund appears as
a negative transaction on its own date (past reports don't silently change).
Labels: "Void" (same-day) / "Refund" (earlier) over one mechanism.

### 8.5 Reports
Daily sales (gross, discounts, refunds, net, count — by method × native
currency + canonical USD); profit (net revenue after discount − cost snapshots,
margin, refund reversal); top sellers; current stock; low-stock/reorder;
shift reconciliation; purchase history. CSV with escaping + spreadsheet
formula-injection protection; PDF for summaries, CSV-first for detail.

### 8.6 Receipts
Immutable receipt snapshot (names, prices, costs, discount, rate, payment,
numbering) survives later catalog edits. Thermal: dedicated 80mm printable
HTML + print CSS via OS driver (`window.print()`), no ESC/POS in v1. PDF:
client-side jsPDF + embedded Arabic-capable font (e.g. Noto Sans Arabic) with
BiDi handling, generated on demand from the receipt DTO — **early Arabic PDF
proof-of-concept is a Phase-1 deliverable** (validate rendered output, not
just file generation).

## 9. Auth

Production: hostname(s) behind **Cloudflare Access**, owner email allowlist
only; Pages Functions validate `Cf-Access-Jwt-Assertion` + exact owner email,
fail closed if Access is missing (protect `pages.dev`/preview hosts too).
Same-origin JSON mutations only. Local dev: explicit local-only fixed owner
identity. Validated email recorded as actor on transactions. No password DB.

## 10. Local dev & deployment

Local: `wrangler d1 migrations apply barhomnz --local`; Vite inner loop;
`wrangler pages dev dist` for integration. DB starts empty.
Deploy (after owner approval + `wrangler login`): create remote D1 + Pages
project, `DB` binding + real database id, Access policy, remote migrations,
`npm run build`, `wrangler pages deploy dist --project-name barhomnz`,
production/preview protection, smoke tests (unauth denial, rates, atomicity,
Arabic PDF, thermal, refunds, reconciliation). Remote creation/deploy always
needs explicit owner go-ahead.

## 11. Risks & builder calls

| Item | Note |
|---|---|
| Internet outage stops checkout | Accepted in v1 (C19); offline sync is a v2 architecture, not a service worker. |
| Double-click / multi-tab races | Idempotency keys + one-open-shift invariant + guarded stock updates + concurrency tests are mandatory. |
| Arabic PDF/print | Proof early (Phase 1); test mixed AR/EN, wrapping, refunds, multi-currency. |
| ShamCash refunds unverifiable | App records owner confirmation only. |
| Discount in pay currency (C4) | USD-equivalent derived at sale rate; line allocation via largest remainder. |
| Full reversals only (C11) | Partial returns deferred. |
| SYP minor digits = 0 | Changing later needs a deliberate migration. |
| Latest-cost updates product cost | Stock value is operational, not weighted-average accounting. Historical profit stays correct via snapshots. |
| Default UI language EN (C1) | One-word correction if owner wants AR default. |
| Receipt shop phone/address | From `settings`; owner fills in UI after first deploy. |
| Shift/business-day semantics (owner-decided 2026-12-09) | `business_date` is per transaction (store tz at transaction moment); TL/SYP rate required is that date's rate. One open shift at a time — a shift must be closed before the next opens; multiple shifts per day allowed sequentially. Sales after local midnight belong to the new date even inside a still-open shift. |
| Opening stock (builder call, builder-check Q2) | Product creation accepts an optional initial quantity; recorded as an `adjustment` movement (reason `count_correction`, note `opening stock`). No fake purchases for day-one stock. Correctable. |
| Receiving semantics (owner-decided 2026-12-09) | Product must already exist in Inventory before receiving. Quantities/costs are in the product's selling/stocking unit. No pack-size conversion in v1. |
| ShamCash duplicate scope (builder call, builder-check Q5) | Global across all sales (not per day/shift/currency), compared as trimmed exact string. Acknowledged retry reuses the **same** `clientRequestId` plus the acknowledgement flag. |
| Incorrect purchases (already decided) | Posted purchases stay immutable in v1 (builder-check Q4): quantity fixed via noted adjustment; cost/supplier/history stay as posted. Reversal workflow is a later candidate. |

## 12. Scope boundary

**v1:** manual entry, EN/AR RTL, single owner, single location + bins,
products/categories, stock ledger + reasoned adjustments, suppliers +
immediate receiving, daily USD→TL/SYP rates, Cash/ShamCash single payments,
ticket discount (pay currency), full refunds, 80mm + PDF receipts,
shifts/reconciliation, sales/profit/stock reports + exports, local Wrangler
dev, then Pages/D1 deploy.

**Later:** barcode scanners/camera, card/QR payments, split tenders, customer
credit/debt, partial returns, variants/photos, multi-user roles,
multi-warehouse/transfers, offline sync, purchase-order drafts, supplier
payments/credit, weighted-average costing, bin-capacity modelling, direct
ESC/POS printing.

## 13. Implementation phases (swarm workstreams, after approval)

- **Phase 0 — Design freeze:** this doc approved; lock API DTOs, invariants,
  money test vectors, report definitions, file-ownership boundaries.
- **Phase 1 — Foundation (1 implementer):** scaffold React/Vite/Functions,
  Wrangler local D1, initial migration (all schema lands here — no competing
  migrations), auth middleware, shared validation/money helpers + tests,
  Arabic PDF proof-of-concept.
- **Phase 2 — Parallel:** WS-UI (shell, design system, i18n/RTL) ∥
  WS-CATALOG (categories/products/inventory/adjustments) ∥ WS-PURCHASING
  (suppliers/receiving/history) ∥ WS-SHIFTS (rates, open/close, reconciliation).
- **Phase 3 — Sales path (1 implementer):** cart, server-authoritative totals,
  stock deduction, ShamCash rules, idempotent checkout, history/reprint.
- **Phase 4 — Parallel:** WS-RECEIPTS ∥ WS-REFUNDS ∥ WS-REPORTS ∥ WS-HARDENING
  (a11y, RTL visual, tablet, concurrency/failure tests).
- **Phase 5 — Verify & deploy:** E2E critical flows, fresh-D1 migration
  rehearsal, built-app Wrangler test, security checks, owner-approved deploy,
  production smoke tests.

Executor rule (owner instruction 2026-12-09, amended same day): Muse Ember 1.1
and DeepSeek V4.1 Flash 1017 code side by side as a mixed swarm — Muse leads
judgment-heavy streams (foundation, sales/money path, receipts), DeepSeek leads
high-throughput streams (catalog, purchasing, reports); disjoint file ownership
per workstream. No other models after the planning pass that produced §4.

# Barhomnz POS + Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Barhomnz — a bilingual (EN/AR RTL) POS + storage/inventory web app for a household-goods store, running locally via Wrangler first, deployable to Cloudflare Pages + D1.

**Architecture:** React + Vite + TypeScript SPA (all screens behind owner auth, no SSR) talking to plain file-based Pages Functions under `/api/*` backed by D1. Shared pure modules (money, types, validation) live in `shared/` and are imported by both the SPA and Functions so client/server math can never drift. Server is authoritative for every sale total and stock change; immutable snapshots (price/cost/rate) freeze each receipt at sale time.

**Tech Stack:** React 18+, Vite 5+, TypeScript (strict), Tailwind CSS (logical properties for RTL), Zod (shared validation), Vitest (unit), Wrangler (local D1 + `pages dev`), jsPDF (lazy-loaded, Arabic font) for receipt PDFs. No router library (5-view state routing), no ORM.

**Spec:** `docs/superpowers/specs/2026-12-09-barhomnz-pos-design.md`

## Global Constraints

- USD amounts are integer cents; TL minor digits = 2, SYP = 0, USD = 2. No float money math anywhere (rates are canonical decimal TEXT; use BigInt/rational arithmetic internally).
- Convert the ticket subtotal **once** per sale, half-up: `payment_minor = roundHalfUp(usd_cents × units_per_usd × 10^(minor_digits − 2))`.
- Discount: ticket-level, fixed amount **entered in the payment currency** (integer minor units); USD-equivalent derived back at the sale rate for reports/profit; allocated to lines by largest remainder. No tax field anywhere.
- Non-USD sale requires a rate effective the current business day — never silently reuse a stale rate.
- Payments: Cash or ShamCash only, single payment per ticket. ShamCash receipt number required; duplicate = warning + explicit acknowledgement retry (never a hard block, no unique DB constraint).
- Server recalculates all prices/totals from DB state; client-sent totals are ignored. Every financial/stock POST carries an idempotency key (`clientRequestId`, unique); retries return the original result.
- Stock `on_hand >= 0` always (DB CHECK + guarded updates); below-cost selling warns, never blocks.
- One open shift at a time (DB invariant). Shift reconciliation is per currency; cash and ShamCash buckets never merge; refunds count in the **current** shift at original currency/amount/rate.
- Sales/purchases/refunds/shifts-closed/stock-movements are immutable; referenced products are archived, never deleted. Refunds are full-sale reversals only.
- Bilingual EN/AR: typed message catalogs, no hard-coded UI strings; `<html lang/dir>` set pre-paint; CSS logical properties; product/category names EN+AR with fallback.
- Online-first (no offline queue v1). Local dev via Wrangler; remote D1/Pages creation and deploy require explicit owner approval.
- Executors: **Muse Ember 1.1 + DeepSeek V4.1 Flash 1017 mixed swarm only** (owner instruction). Disjoint file ownership per workstream; shared/`migrations/` single-owner in Phase 1.
- Receipt snapshot (names/prices/costs/discount/rate/payment) must render identically after later catalog edits.

## Review Focus

1. **Double-submit / retry on checkout** (double-click, multi-tab) → exactly one sale, one stock deduction (idempotency test in Task 11).
2. **Missing or stale daily rate** for a TL/SYP sale → sale blocked with a clear "set today's rate" error, stock untouched (Task 11 test).
3. **Discount ≥ converted subtotal, or zero-total ShamCash ticket** → rejected; zero-total allowed only for cash/zero-tender (Task 11 tests; money vectors in Task 2).
4. **Quantity > on_hand, including a two-tab race** → atomic rollback, `on_hand` unchanged, no partial sale row (Task 11 test).
5. **Arabic receipt PDF with mixed AR/EN names, long product names, multi-currency totals** → readable output, no tofu/clipping; verify visually, not just file-exists (Task 4 proof + Task 13 test).

## File Structure

| Path | Responsibility |
|---|---|
| `package.json`, `vite.config.ts`, `tsconfig.json`, `wrangler.toml`, `tailwind.config.*` | Tooling; D1 binding `DB`; local-first config |
| `migrations/0001_init.sql` | All tables/indexes/invariants from spec §6 (single owner: Task 2) |
| `shared/types.ts` | DTOs + domain types shared SPA↔Functions (`CurrencyCode`, `FxRate`, `SaleRequest`, `SaleDto`, `ShiftDto`, …) |
| `shared/money.ts` | Pure money/FX/rounding/allocation functions (Task 2) |
| `shared/validation.ts` | Zod schemas for every API payload (Task 3) |
| `functions/api/_lib/auth.ts`, `errors.ts`, `db.ts` | Access JWT/local identity, error envelope, D1 helpers |
| `functions/api/_middleware.ts` | Auth gate on all `/api/*` (fail-closed in prod) |
| `functions/api/health.ts`, `categories.ts`, `products.ts`, `suppliers.ts`, `purchases.ts`, `rates.ts`, `shifts.ts`, `sales.ts`, `refunds.ts`, `reports.ts`, `inventory.ts` (KPIs) | Endpoint handlers (file-based routing) |
| `src/main.tsx`, `src/App.tsx` | Entry, pre-paint lang/dir, view-state routing |
| `src/i18n/en.ts`, `src/i18n/ar.ts`, `src/i18n/index.tsx` | Typed catalogs + provider/hook |
| `src/lib/api.ts`, `src/lib/cart.ts`, `src/lib/format.ts` | Fetch client (idempotency keys), cart reducer, number/currency/date formatting |
| `src/lib/receipt.ts`, `src/lib/pdf.ts` | 80mm thermal HTML/print; lazy jsPDF generation |
| `src/components/Sidebar.tsx`, `TopBar.tsx`, `ui.tsx` (Badge/Modal/Drawer/…) | Shell + primitives |
| `src/pages/Pos.tsx`, `Inventory.tsx`, `Purchases.tsx`, `Suppliers.tsx`, `Reports.tsx`, `Settings.tsx` | The five sidebar views + settings (rates/shifts live in Reports+Settings per spec) |
| `tests/unit/money.test.ts`, `tests/unit/cart.test.ts` | Vitest unit tests |
| `tests/api/*.mjs` | Integration asserts against local `wrangler pages dev` + local D1 |
| `public/fonts/NotoSansArabic-Regular.ttf` (+ subset notes) | Arabic PDF font (Task 4) |

---

### Task 1: Scaffold + tooling + health endpoint *(Muse lead)*

**Files:**
- Create: `package.json`, `vite.config.ts`, `tsconfig.json`, `wrangler.toml`, `index.html`, `src/main.tsx`, `functions/api/health.ts`, `tests/unit/smoke.test.ts`
- Modify: none

**Interfaces:**
- Produces: `npm run dev` (Vite), `npm run build` → `dist/`, `npm test` (Vitest), `wrangler pages dev dist` serving SPA + `GET /api/health → 200 {ok:true}`; D1 binding named `DB` in `wrangler.toml` (local DB name `barhomnz`).

- [ ] **Step 1: Init repo + scaffold** — `git init`, Vite React-TS app in place (no subdir), Tailwind, Vitest + jsdom, Zod, jsPDF deps; strict TS. Commit.
- [ ] **Step 2: Write failing smoke test** — `tests/unit/smoke.test.ts` asserts `healthPayload()`-style constant exported from a tiny `src/lib/health.ts` equals `{ok:true}` (placeholder replaced by real fetch in Task 17).
- [ ] **Step 3: Run test, verify FAIL** — Run: `npm test` → FAIL (module missing).
- [ ] **Step 4: Minimal implementation** — health module + `functions/api/health.ts` returning JSON; `wrangler.toml` with `pages_build_output_dir="dist"`, D1 `binding="DB"`, `database_name="barhomnz"` (placeholder id `local`).
- [ ] **Step 5: Verify** — `npm test` PASS; `npm run build && npx wrangler pages dev dist --port 8788` then `curl localhost:8788/api/health` → `{"ok":true}`. Commit.

### Task 2: Schema migration + shared money module *(Muse lead)*

**Files:**
- Create: `migrations/0001_init.sql`, `shared/types.ts`, `shared/money.ts`, `tests/unit/money.test.ts`
- Modify: `package.json` (migration script)

**Interfaces:**
- Produces: `migrations apply` creates spec §6 tables with: unique case-insensitive product SKU (`COLLATE NOCASE` unique index), `CHECK(on_hand>=0)`, partial unique index for one-open-shift, `refunds.sale_id UNIQUE`, `sales/purchases.client_request_id UNIQUE`, FKs, indexes on `inventory_movements(product_id)`, `sales(business_date)`, `sale_items(sale_id)`.
- Produces types: `CurrencyCode='USD'|'TL'|'SYP'`; `FxRate{id,currency:'TL'|'SYP',effectiveDate,unitsPerUsd:string}`; `MINOR_DIGITS: Record<CurrencyCode,number>`.
- Produces money fns (pure, BigInt/rational internally, no float):
  - `convertUsdCentsToPaymentMinor(usdCents:number, rate:FxRate|null, currency:CurrencyCode): number` (null rate iff USD)
  - `netUsdCentsFromPaymentMinor(paymentMinor:number, rate:FxRate|null, currency:CurrencyCode): number`
  - `allocateByLargestRemainder(lineTotals:number[], total:number): number[]`

- [ ] **Step 1: Write failing money tests** with exact vectors:
  - TL rate `{unitsPerUsd:"38.50"}`: `6000c` → `231000` minor (1,231.00 TL); payment `211750` minor → net `5500c` ($55.00).
  - SYP rate `{unitsPerUsd:"14500"}`: `1000c` → `145000` (145,000 SYP); payment `137750` → net `950c`.
  - Half-up edge: construct a `.5` case (e.g. rate `"2.5"`, `1c` USD→TL = `roundHalfUp(2.5)=3` minor) and assert up.
  - Allocation: `[1000,1000,1000]` total `100` → `[34,33,33]` (index tie-break); sum always equals total.
- [ ] **Step 2: Run tests, verify FAIL** — Run: `npm test -- money` → FAIL.
- [ ] **Step 3: Implement** `shared/money.ts` per signatures (decimal-string parsing to scaled BigInt; half-up on magnitude) + `shared/types.ts` DTOs used by later tasks (`SaleRequest`, `SaleDto`, `ShiftCloseDto`, `KpiDto`, error envelope `{error:{code,message,details?}}`).
- [ ] **Step 4: Migration** — write `0001_init.sql` exactly per spec §6; seed nothing except `settings` keys with empty/default values (timezone `Asia/Damascus`, shop name `Barhomnz`/`برهومنز`).
- [ ] **Step 5: Verify** — `npm test -- money` PASS; `npx wrangler d1 migrations apply barhomnz --local` succeeds; `wrangler d1 execute --local` lists all tables + invariants reject a manual `on_hand=-1` insert. Commit.

### Task 3: Auth middleware + validation + error envelope *(Muse lead)*

**Files:**
- Create: `functions/api/_lib/auth.ts`, `functions/api/_lib/errors.ts`, `shared/validation.ts`, `functions/api/_middleware.ts`, `tests/api/auth.mjs`
- Modify: `functions/api/health.ts` (behind auth in prod mode only; local identity still passes)

**Interfaces:**
- Consumes: `hono`-free plain Pages Functions signature `(context:{request,env,params}) => Response` (keep zero-framework; matches Approach 1).
- Produces: `getActor(context): {email:string, source:'access'|'local'}` — prod: verify `Cf-Access-Jwt-Assertion` (JWKS via Access certs endpoint, cached) and require env `OWNER_EMAIL` match, else 401/403; local (`env.ENVIRONMENT!=='production'`): fixed `{email: env.LOCAL_OWNER_EMAIL ?? 'owner@local', source:'local'}`. Helpers: `json(data,status)`, `fail(code,status,message,details?)`, `requireFields` replaced by Zod `parseBody(schema, request)`.
- Produces Zod schemas: `productCreate`, `categoryCreate`, `supplierCreate`, `purchaseCreate`, `rateCreate` (decimal-string regex, positive), `shiftOpen`, `shiftClose`, `saleCreate`, `refundCreate`, `adjustmentCreate` (reason enum).

- [ ] **Step 1: Write failing tests** — local mode: request without Access header → actor `owner@local`; production mode with `OWNER_EMAIL` set and no/invalid JWT → 401; valid-shape JWT signed by test key + matching email → passes (unit-test the verifier with an injected JWKS fetch stub).
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** auth + middleware (applies to `/api/*` except none public; health included) + Zod schemas + error envelope helpers.
- [ ] **Step 4: Verify** — unit tests PASS; `wrangler pages dev` local: `GET /api/health` 200 with local identity; with `--env production`? simulate via env var → 401 without JWT. Commit.

### Task 4: Arabic PDF proof-of-concept *(Muse lead)*

**Files:**
- Create: `src/lib/pdf.ts`, `public/fonts/NotoSansArabic-Regular.ttf`, `tests/unit/pdf.test.ts` (font-embed smoke only)
- Modify: `src/pages/Pos.tsx` placeholder only if exists from Task 5 ordering — otherwise expose `receiptPdfBlob(dto): Promise<Blob>` for Tasks 12/13.

**Interfaces:**
- Consumes: receipt DTO type from `shared/types.ts` (`ReceiptDto` — define here if Task 2 left it out: shop lines, items[{nameAr,nameEn,sku,qty,lineTotalMinor}], currency, totals, payment block, ShamCash no. when present).
- Produces: `generateReceiptPdf(dto: ReceiptDto): Promise<Blob>` (lazy `import('jspdf')`).

- [ ] **Step 1: Font + minimal generator** — register embedded Arabic font; render a fixture receipt mixing `برهومنز`, English SKU `AB-12`, Latin digits, TL/SYP amounts.
- [ ] **Step 2: Visual verification step** — generate PDF, open it, screenshot-inspect: Arabic shaped correctly (no tofu/reversed word order), no clipping. Save screenshot path in commit message/PR note. This is the Review-Focus #5 gate — do not defer.
- [ ] **Step 3: Unit smoke test** — generator returns non-empty `%PDF` bytes for fixture DTO.

### Task 5: Shell, i18n/RTL, POS browse (no checkout yet) *(Muse lead; DeepSeek may parallel Task 6 after interfaces freeze)*

**Files:**
- Create: `src/i18n/en.ts`, `src/i18n/ar.ts`, `src/i18n/index.tsx`, `src/App.tsx` rewrite, `src/components/Sidebar.tsx`, `src/components/TopBar.tsx`, `src/components/ui.tsx`, `src/pages/Pos.tsx` (browse+ticket shell), `src/lib/format.ts`, `tests/unit/format.test.ts`
- Modify: `src/main.tsx` (pre-paint lang/dir inline script in `index.html`)

**Interfaces:**
- Consumes: `GET /api/categories`, `GET /api/products?active=1` (Task 6 — until then stub with empty arrays behind `productsApi.list()` in `src/lib/api.ts`).
- Produces: `useI18n(): {t, lang, setLang, dir}`; `formatMoneyMinor(minor, currency, lang)` (tabular nums, explicit currency code); `formatUsdCents(cents)`; shell with sidebar items POS/Inventory/Purchases/Suppliers/Reports, top bar (search input wired to Pos filter, disabled Barcode button with `t('barcodeSoon')`, shift chip placeholder, lang toggle).
- Pos layout: `lg:` grid `65% 35%`, AR mirrored via logical props; ticket drawer below `lg`.

- [ ] **Step 1: Failing tests** — format: `5500c USD en → "55.00 USD"`; SYP `145000 minor → "145,000 SYP"` (whole pounds); catalog parity test (en/ar key sets equal).
- [ ] **Step 2: Run FAIL → implement catalogs + shell + Pos browse** (category tabs, stock pills via Badge, quick-add buttons calling `onAdd(productId)` prop — cart state lands in Task 10; here keep a local count map).
- [ ] **Step 3: Verify** — tests PASS; manual: toggle AR → `dir=rtl`, sidebar right, ticket mirrored; reload persists lang. Commit.

### Task 6: Categories + Products API + Inventory page/KPIs *(DeepSeek lead)*

**Files:**
- Create: `functions/api/categories.ts`, `functions/api/products.ts`, `functions/api/inventory.ts`, `src/pages/Inventory.tsx`, `tests/api/catalog.mjs`
- Modify: `src/lib/api.ts` (real implementations replacing Task 5 stubs), `src/pages/Pos.tsx` (consume real products)

**Interfaces:**
- Consumes: Task 2 schema/types, Task 3 validation/auth.
- Produces endpoints: `GET/POST /api/categories`, `PATCH /api/categories/:id {active}`; `GET /api/products?q&categoryId&active`, `POST /api/products` (201; duplicate SKU → `409 SKU_CONFLICT`), `PATCH /api/products/:id`; `GET /api/inventory/kpis → {totalSkus, lowStockCount, binsInUse, totalUnits, stockValueUsdCents}`.
- Produces Inventory page: KPI cards (Total SKUs / Low Stock / Bins in Use / Total Units / Stock Value), filterable table (search, category, bin, status), badges, "Add suggested categories" button (POSTs the §5 suggestion list only when categories table empty — confirm dialog, never auto-seed).

- [ ] **Step 1: Failing API tests** — create category/product; duplicate SKU different case → 409; KPI math: 3 products (one 0, one ≤ reorder, bins `A1,A1,B2`) → `{totalSkus:3, lowStockCount:2, binsInUse:2, totalUnits:Σ, stockValue=Σ onhand×cost}`.
- [ ] **Step 2: Run FAIL → implement** endpoints + page.
- [ ] **Step 3: Verify** tests PASS via local wrangler; page renders KPIs/badges in EN+AR. Commit.

### Task 7: Stock adjustments (API + drawer) *(DeepSeek)*

**Files:**
- Create: `src/components/AdjustDrawer.tsx`, `tests/api/adjustments.mjs`
- Modify: `functions/api/products.ts` (`POST /api/products/:id/adjust`), `src/pages/Inventory.tsx` (row action)

**Interfaces:**
- Consumes: Task 6 product endpoints; `adjustmentCreate` schema (Task 3): `{delta:int≠0, reason:'count_correction'|'damage'|'loss'|'return_to_supplier', note?}`.
- Produces: `POST .../adjust → {product}` atomically updates `on_hand` (guarded `>=0`) + inserts `inventory_movements(type='adjustment')`; result < 0 → `422 INSUFFICIENT_STOCK` no movement row.

- [ ] **Step 1: Failing tests** — adjust −2 damage OK + movement row reason stored; adjust below zero → 422 and `on_hand` unchanged; missing reason → 400.
- [ ] **Step 2–3: Implement → Verify PASS.** Commit.

### Task 8: Suppliers + Purchases receiving *(DeepSeek lead)*

**Files:**
- Create: `functions/api/suppliers.ts`, `functions/api/purchases.ts`, `src/pages/Suppliers.tsx`, `src/pages/Purchases.tsx`, `tests/api/purchases.mjs`

**Interfaces:**
- Produces: `GET/POST /api/suppliers`, `PATCH /api/suppliers/:id`; `POST /api/purchases {clientRequestId, supplierId, invoiceRef?, note?, lines:[{productId, qty>0, unitCostUsdCents>=0}]}` → 201 purchase DTO (atomic: purchase+items, stock += qty, movements `type='purchase'`, product `cost_usd_cents := latest unit cost`); replay same `clientRequestId` → original DTO, no double stock. `GET /api/purchases?supplierId&from&to`.

- [ ] **Step 1: Failing tests** — receive 10× product → stock +10, cost updated, movement present; replay same request id → stock still +10 once; unknown supplier → 404/422 rollback.
- [ ] **Step 2–3: Implement → Verify PASS;** pages: supplier CRUD + receiving form (line editor) + history list. Commit.

### Task 9: Rates + Shifts (open/close/reconciliation) *(DeepSeek lead, Muse reviews money math)*

**Files:**
- Create: `functions/api/rates.ts`, `functions/api/shifts.ts`, `src/pages/Settings.tsx` (rates + shop settings), shift open/close UI in `src/components/ShiftBar.tsx` + close dialog, `tests/api/shifts.mjs`, `tests/unit/reconcile.test.ts`
- Modify: `src/lib/format.ts` if needed

**Interfaces:**
- Produces: `GET /api/rates?date=YYYY-MM-DD` (latest revision effective that date per currency, or nulls), `POST /api/rates {currency, effectiveDate, unitsPerUsd}` (append revision, never update); `GET /api/shifts/current`; `POST /api/shifts/open {floats:{USD,TL,SYP}}` (409 if one open); `POST /api/shifts/:id/close {countedCash:{USD,TL,SYP}, countedShamCash:{USD,TL,SYP}, notes?} → {shift with expected/variance per currency}` using spec §8.2 formulas over posted sales/refunds.
- Pure helper: `computeExpected(shiftId)` logic shared by close + Task 15 reconciliation report (same code path — extract to `functions/api/_lib/shiftMath.ts`).

- [ ] **Step 1: Failing tests** — reconciliation math fixture (float + cash sale due + cash refund − ShamCash sale … per currency, variances exact); second open while open → 409; close freezes rows (re-close → 409); rate append keeps history row.
- [ ] **Step 2–3: Implement → Verify PASS.** Manual: open shift from top-bar chip, close with counts, see variance. Commit.

### Task 10: POS cart + ticket UI (client) *(Muse lead)*

**Files:**
- Create: `src/lib/cart.ts`, `tests/unit/cart.test.ts`
- Modify: `src/pages/Pos.tsx` (full ticket: steppers, discount input in selected payment currency, payment method/currency segmented controls, tendered/change calc, ShamCash # field, duplicate-warning dialog), `src/lib/api.ts` (checkout client)

**Interfaces:**
- Consumes: Task 5 shell/format, Task 6 products, Task 9 `GET /api/rates` + current shift; `shared/money.ts` for preview totals (preview only — server authoritative).
- Produces: cart reducer `{lines: Record<productId, qty>, add/increment/decrement/setQty/clear}` capped at `on_hand`; `buildSaleRequest(...)` → `SaleRequest` with fresh `clientRequestId` per attempt *intent* (same id on retry of same intent).

- [ ] **Step 1: Failing cart tests** — add beyond stock clamps; discount conversion preview matches Task 2 vectors (pay-currency input → displayed USD net); ShamCash submit disabled until receipt # non-empty (component test optional — assert via `buildSaleRequest` throwing `SHAMCASH_NO_REQUIRED`).
- [ ] **Step 2–3: Implement → Verify PASS;** manual RTL pass. Commit.

### Task 11: Checkout API — server-authoritative sale *(Muse lead)*

**Files:**
- Create: `functions/api/sales.ts`, `tests/api/sales.mjs`
- Modify: `src/pages/Pos.tsx` (wire submit, warning-dialog retry with `acknowledgeDuplicateShamcash:true`, success → clear cart + receipt actions)

**Interfaces:**
- Consumes: `saleCreate` schema (Task 3), Task 2 money fns, Task 9 rate lookup + open-shift requirement.
- Produces: `POST /api/sales` → `201 SaleDto` (receipt snapshot incl. rate snapshot, allocated line discounts/profits) **or** `409 {code:'DUPLICATE_SHAMCASH', earlier:{receiptNo,date,total…}}` when an unacknowledged duplicate ShamCash # exists **or** `422` for: no open shift, missing/stale rate, insufficient stock, discount > converted subtotal, zero-total ShamCash. Atomic batch: sale + items + stock decrements (guarded) + movements (`type='sale'`). Same `clientRequestId` replay → original DTO.
- Produces: `GET /api/sales?from&to&shiftId`, `GET /api/sales/:id`.

Unit-checkable core: extract `priceSale(products, rate, request)` pure fn in `functions/api/_lib/pricing.ts` (shared with tests) returning `{subtotalUsdCents, convertedSubtotalMinor, discountPaymentMinor, totalDueMinor, netUsdCents, discountUsdCents, lines:[{…allocated, profit}]}`.

- [ ] **Step 1: Failing tests (pricing unit + API integration):**
  - Vectors from Task 2 end-to-end (TL 38.50: subtotal 6000c, discount 19250 minor → due 211750, net 5500c; SYP vectors likewise).
  - Missing today's rate (TL) → 422, zero stock change, zero sale rows.
  - Qty > on_hand → 422, stock unchanged (Review Focus #4); two sequential competing sales → second 422.
  - Discount = converted subtotal + 1 minor → 422; discount = subtotal (cash, zero tender) → 201 total 0; same with ShamCash → 422.
  - ShamCash without # → 400; duplicate # without ack → 409 with earlier details + no sale created; with `acknowledgeDuplicate…` → 201.
  - Replay same `clientRequestId` → same receipt, stock decremented once (Review Focus #1).
  - Below-cost net → 201 with `warnings:['BELOW_COST']`.
- [ ] **Step 2: Run FAIL → implement** `pricing.ts` + endpoint (guarded UPDATEs inside `batch()`, re-read products/rates inside handler — never trust client prices).
- [ ] **Step 3: Verify PASS;** manual desktop sale in EN + AR. Commit.

### Task 12: Sales history + receipt actions *(DeepSeek)*

**Files:**
- Create: `src/components/SalesHistory.tsx` (panel/modal in Pos), modify `src/pages/Pos.tsx`
- Modify: `functions/api/sales.ts` only if `GET` gaps found (Task 11 owner)

**Interfaces:**
- Consumes: Task 11 `GET /api/sales`, `SaleDto` receipt snapshot.
- Produces: history list (date/receipt #, total+currency, method, ShamCash #), row actions: Print (thermal), PDF download (Task 4 fn), Refund (Task 14 slot — disabled until then with tooltip key).

- [ ] **Step 1: Failing test** — history renders fixture DTO incl. ShamCash #; PDF button calls generator (mock) with snapshot DTO.
- [ ] **Step 2–3: Implement → Verify.** Commit.

### Task 13: Receipts final — thermal 80mm + PDF *(Muse lead)*

**Files:**
- Create: `src/lib/receipt.ts`, `tests/unit/receipt.test.ts`
- Modify: `src/lib/pdf.ts` (full layout from `ReceiptDto`: items table AR/EN names, discount line, rate line for non-USD, payment block, ShamCash #)

**Interfaces:**
- Consumes: Task 4 `generateReceiptPdf`, Task 11 snapshot DTO.
- Produces: `receiptHtml(dto, t): string` with `@page { size: 80mm auto }` styles + `printReceipt(dto)` (open print window / `window.print()` path); settings-sourced shop header (name/phone/address).

- [ ] **Step 1: Tests** — HTML contains shop name both langs, discount + rate lines only when applicable, ShamCash # iff method=shamcash; PDF fixture renders (reuse Task 4 visual check with long names + refund variant flag).
- [ ] **Step 2–3: Implement → Verify** (print preview at 80mm; PDF screenshot inspected). Commit.

### Task 14: Refunds (full reversal) *(DeepSeek lead, Muse reviews shift math)*

**Files:**
- Create: `functions/api/refunds.ts` (or `POST /api/sales/:id/refunds` in `sales.ts` — choose refunds file, register route), `tests/api/refunds.mjs`
- Modify: `src/components/SalesHistory.tsx` (Refund action + confirm dialog: open-shift required, ShamCash “sent” checkbox + optional external ref), `src/lib/receipt.ts` (refund receipt variant)

**Interfaces:**
- Consumes: Task 9 shift buckets, Task 11 sale DTO (original currency/amount/rate).
- Produces: `POST /api/sales/:id/refunds {clientRequestId, shamcashSentConfirmed?, externalRef?}` → 201 refund DTO: restock all lines + movements (`type='refund'`), counts against **current** shift bucket; second refund same sale → `409 ALREADY_REFUNDED`; ShamCash sale without confirmation → 422. Idempotent replay returns original refund.

- [ ] **Step 1: Failing tests** — refund restocks + current-shift expected drops by original amount in original currency; re-refund 409; refund with no open shift 422; sale history gross unchanged, refund dated separately (report-level assert in Task 15).
- [ ] **Step 2–3: Implement → Verify PASS.** Commit.

### Task 15: Reports + exports *(DeepSeek lead)*

**Files:**
- Create: `functions/api/reports.ts`, `src/pages/Reports.tsx`, `tests/api/reports.mjs`, `tests/unit/csv.test.ts`
- Create: `src/lib/csv.ts` (escaping + formula-injection guard)

**Interfaces:**
- Consumes: Task 9 `shiftMath`, sales/refunds/purchases tables.
- Produces: `GET /api/reports/daily?date=` (gross/discounts/refunds/net/count by method×currency + USD canonical), `/api/reports/profit?from&to`, `/api/reports/top-sellers?from&to&limit=`, `/api/reports/stock`, `/api/reports/low-stock`, `/api/reports/reconciliation?shiftId=`, `/api/reports/purchases?from&to`; `GET /api/reports/export.csv?type=…&range…` (same queries). Pages: date/range pickers, tables (tabular nums), KPI echoes. Profit = Σ net line totals − Σ(qty×cost snapshot) with refund reversals netted by refund date.

- [ ] **Step 1: Failing tests** — fixture day (2 cash USD, 1 ShamCash TL, 1 refund) → daily totals exact per bucket; profit excludes refunded sale's profit on refund date; CSV cell `=cmd` escaped (`'=cmd`); low-stock list = Task 6 rule.
- [ ] **Step 2–3: Implement → Verify PASS.** Commit.

### Task 16: Hardening — a11y, tablet, concurrency pass *(Muse + DeepSeek pair)*

**Files:**
- Modify: `src/components/ui.tsx`, `src/pages/*.tsx` (focus states, aria labels via catalog, keyboard: `/` focuses search, `Esc` closes drawers), `tests/api/concurrency.mjs`

**Interfaces:**
- Produces: concurrency script firing parallel duplicate-checkout + oversell attempts against local D1 → exactly-one-sale / second-422 asserts (Review Focus #1/#4 at API level).

- [ ] **Step 1: Concurrency test FAIL-first** (expected to pass against Task 11 guards — if it fails, fix in `sales.ts`/`pricing.ts` within this task).
- [ ] **Step 2: A11y/RTL/tablet pass** — contrast on badges, ticket drawer < lg, 200% zoom sanity.
- [ ] **Step 3: Verify** full `npm test` + API suites green. Commit.

### Task 17: E2E critical flow + fresh-DB rehearsal *(Muse lead)*

**Files:**
- Create: `tests/e2e/critical-flow.mjs` (scripted fetch flow), `docs/runbook-local.md`
- Modify: none planned

**Interfaces:**
- Produces: one-command local rehearsal: fresh local D1 (delete `.wrangler/state`), `migrations apply`, seed via API (category→product→supplier→purchase→rate→shift open→sale cash TL→sale ShamCash→refund→shift close→reports), assertions at each step; runbook with exact commands.

- [ ] **Step 1: Write flow script; run against `wrangler pages dev` built dist.**
- [ ] **Step 2: Fix any drift** (DTO/field mismatches) at the owning task's files.
- [ ] **Step 3: Verify green from scratch;** update runbook. Commit.

### Task 18: Deploy runbook (owner-approved execution later) *(Muse)*

**Files:**
- Create: `docs/runbook-deploy.md`

**Interfaces:**
- Produces: checklist — `wrangler login`, `d1 create barhomnz`, set real `database_id` in `wrangler.toml` prod env, Pages project `barhomnz` + `DB` binding (prod+preview), Access app on both hostnames with owner-email policy, env `ENVIRONMENT=production` + `OWNER_EMAIL`, remote migrations, `npm run build`, `wrangler pages deploy dist --project-name barhomnz`, smoke list (unauth 401, rate gate, sale→stock, Arabic PDF, thermal, refund, reconciliation), then owner sets rates/shop settings + enters catalog.

- [ ] **Step 1: Write runbook; dry-check every command name against current Wrangler (`wrangler --help` / docs).**
- [ ] **Step 2: Stop.** Remote creation/deploy executes only on owner's explicit go-ahead (spec §10).

---

## Self-Review Checklist (run after writing, fix inline)

- [ ] Spec §3 C1–C19 each map to ≥1 task (C17 barcode = Task 5 disabled button; C19 = Architecture note + no offline code).
- [ ] No step says "handle edge cases" without naming the test that pins it.
- [ ] Types/signatures consistent: `FxRate`, `SaleRequest`, `SaleDto`, money fn names identical across Tasks 2/9/10/11.
- [ ] Review Focus #1–#5 each owned: #1→T11/T16, #2→T11, #3→T2/T11, #4→T11/T16, #5→T4/T13.
- [ ] Plan length sane vs spec; bodies appear only where the algorithm (rounding/allocation) is the decision.

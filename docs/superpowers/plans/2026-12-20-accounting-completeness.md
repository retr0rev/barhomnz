# Barhomnz 4.1 Accounting Completeness Implementation Plan

> **For agentic workers:** This plan is executed in parallel waves by subagents
> on explicit model `opencode-go/deepseek-v4.1-flash`. Use the design doc
> `docs/superpowers/specs/2026-12-20-accounting-completeness-design.md` as the
> source of truth. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver all approved accounting features (detailed statements,
customers + credit sale, account/item trees, receipts/payment vouchers, opening
entry, closing accounts, trial balance verification, TL removal, drawer-now
visibility, detailed inventory statement) plus the listed corrections, tested.

**Architecture:** Extend the existing USD double-entry posting engine, additive
SQLite migration `0020`, new server API modules wired in `server/routes.mjs`, new
React tabs/pages using the existing 4.0.2 kit and i18n pattern. No parallel
accounting module, no destructive migration.

**Tech Stack:** React 19 + TypeScript + Tailwind, Vite, Vitest, Node local server
with SQLite (`node:sqlite`), esbuild server bundle, Playwright/Chrome smoke.

**Spec:** `docs/superpowers/specs/2026-12-20-accounting-completeness-design.md`

## Global Constraints

- All subagents MUST be dispatched explicitly on `opencode-go/deepseek-v4.1-flash`.
- Never touch real `data/` or `%APPDATA%` databases; use temp DB copies/tests.
- Migrations strictly additive (`ALTER TABLE ADD COLUMN`, new tables/indexes/seed rows).
- Keep 4.0.2 visual design (FOREST MIST / kit) — no dense-ledger restyle.
- Accounting base currency USD; journal amounts integer USD cents; active UI
  currencies USD + SYP only after TL removal (legacy TL rows still readable).
- Ar/En i18n parity; no loyalty points restoration.
- Verify at the end: `npx tsc --noEmit`, `npm test`, `npm run build`,
  `npm run server:build`, new unit tests, UI smoke on temp DB copy.

## File Ownership (no two concurrent agents edit the same file)

### Wave 1 (backend, parallel)

**Agent A1 — Accounting engine & documents**
- Owns:
  - `migrations/0020_accounting_completeness.sql` (all tables/columns/seeds per spec)
  - `shared/v4-accounting.ts`, `shared/v4-vouchers.ts` (new)
  - `server/accounting/posting.ts`, `server/accounting/vouchers.ts` (new)
  - `server/api/accountingAccounts.ts`, `server/api/accountingJournal.ts`
  - `server/api/accountingVouchers.ts` (new), `server/api/accountingOpening.ts` (new), `server/api/accountingClosing.ts` (new)
  - tests: `tests/unit/accountingVouchers.test.ts`, `tests/unit/accountingOpeningClosing.test.ts`, updates to `tests/unit/accountingPosting.test.ts`, `tests/unit/accountingHandlers.test.ts`, `tests/unit/migration-v4.test.ts` (only new migration test file preferred `tests/unit/migration-0020.test.ts`; avoid touching existing unless needed)
- Do not edit `server/routes.mjs`, `src/lib/api.ts`, `accountingReports.ts`, `customers.ts`, `shifts.ts`, categories.
- Deliver: migration, group-account posting rejection (`ACCOUNT_IS_GROUP`), voucher service + handlers (`onRequestList`, `onRequestCreate`, `onRequestGet`, `onRequestReverse`), opening handlers (`onRequestList`, `onRequestCreate`, `onRequestReverse`), closing handlers (`onRequestPreview`, `onRequestCreate`, `onRequestReverse`), posting builders for vouchers and party tags, unit tests green.

**Agent A2 — Reports, categories, inventory statement, corrections**
- Owns:
  - `server/api/accountingReports.ts`, `server/api/inventoryStatement.ts` (new)
  - `server/api/categories.ts`, `shared/v2-catalog.ts`
  - `server/api/customers.ts`, `server/api/supplierPayments.ts`, `server/api/_lib/shiftMath.ts`, `server/api/shifts.ts`
  - tests: new `tests/unit/accountingStatement.test.ts`, `tests/unit/inventoryStatement.test.ts`, `tests/unit/categoriesTree.test.ts`, updates to existing shift/reports/customers tests as needed.
- Do not edit `migrations/*`, `posting.ts`, `src/*`, `server/routes.mjs`.
- Deliver: statement report handler (`?partyType=customer|supplier&partyId=&from=&to=` per spec), trial balance new balance flags + standard keeping math, income statement excludes `closing_entry`, categories parentId DTO/validation, inventory statement summary + movements endpoints per spec, customers list ledger fields (`ledgerBalanceUsdCents`, `hasLedgerActivity`) and collect-debt compatibility via voucher table/journal or documented safe path, supplier payments attach `shift_id` (migration adds column; A2 reads/updates it) and shiftMath/shifts include active vouchers + supplier payments in expected drawer math with optional arrays backward compatible, unit tests green.

### Wave 2 (after main wires `server/routes.mjs` + `src/lib/api.ts`; frontend parallel)

**Agent U1 — Customers page + POS credit sale**
- Owns: `src/pages/CustomersPage.tsx` (new), `src/components/customers/*` (new), `src/components/pos/CustomerPickerModal.tsx` (new), `src/components/pos/PaymentModal.tsx`, `src/pages/PosPage.tsx`, `src/lib/checkout.ts`, `src/lib/cartV2.ts` (only customer/credit integration), `src/i18n/v2/customers.ts` (new), `src/i18n/v2/pos.ts`, optionally `src/lib/constants.ts` only if credit labels need (coordinate).
- Main owns router/nav/App/permissions/shell wiring.

**Agent U2 — Accounting UI (tabs, statement, vouchers, opening, closing, account tree)**
- Owns: `src/pages/AccountingPage.tsx`, `src/components/accounting/*` (all files including new tabs/modals, print), `src/components/accounting/print.ts`, `src/i18n/v2/accounting.ts`.
- Main owns shell/nav/shell i18n.

**Agent U3 — Inventory statement UI + item tree + reports page**
- Owns: `src/components/reports/DetailedReports.tsx`, `src/components/reports/InventoryStatementView.tsx` (new), `src/pages/ReportsPage.tsx`, `src/i18n/v2/reports.ts`, `src/pages/ProductsPage.tsx`, `src/i18n/v2/products.ts`, `src/lib/api.ts` NOT owned (main adds API client before wave 2).

**Agent U4 — Drawer-now visibility**
- Owns: `src/lib/drawer.ts` (new), `src/pages/DashboardPage.tsx`, `src/components/Topbar.tsx`, `src/pages/ShiftsPage.tsx`, `src/i18n/v2/dashboard.ts`, `src/i18n/v2/shifts.ts`, `src/i18n/v2/shell.ts` (only topbar drawer keys; coordinate with main), tests `tests/unit/drawer.test.ts`.

### Wave 3 (after U1–U4 + backend merge)

**Agent T — TL removal sweep**
- Owns all remaining UI/server files not being edited concurrently: settings tabs/i18n, rates API/store/helpers, product form/labels, receipts/customer display, cart/sales/expenses/cash movement validation, reports/dashboard currency pickers, remaining constants/i18n, tests updates. Main should be idle or only read.
- Deliver TL absent from all active UI/selectors/new-write validation; USD/SYP only; legacy TL readable; tests/build green.

**Agent QA — Verification**
- Read-only tester; may fix failing tests in owned or all files only after T finishes (or report to main). Runs unit tests, tsc, build, server build, temp-DB API integration checks, optionally Playwright smoke; reports issues. Use temp DB copies only.

## Interfaces / API contracts (main wires routes + api.ts)

Server route paths:
- `GET/POST /api/accounting/vouchers`, `GET /api/accounting/vouchers/:id`, `POST /api/accounting/vouchers/:id/reverse`
- `GET/POST /api/accounting/opening-entry`, `POST /api/accounting/opening-entry/:id/reverse`
- `GET/POST /api/accounting/closing`, `POST /api/accounting/closing/:id/reverse`
- `GET /api/accounting/reports/statement`
- `GET /api/reports/inventory-statement`, `GET /api/reports/inventory-statement/movements`

Client `src/lib/api.ts` additions (main):
- `accountingApi.vouchers.{list,create,get,reverse}`, `accountingApi.opening.{list,create,reverse}`, `accountingApi.closing.{preview,create,reverse}`, `accountingApi.reports.statement(params)`
- `reportsApi.inventoryStatement(params)`, `reportsApi.inventoryStatementMovements(params)`
- CategoryDto `parentId`; `customersApi` CustomerDto add `ledgerBalanceUsdCents?: number`, `hasLedgerActivity?: boolean` and mapping.
- Types: `VoucherDto`, `VoucherInput`, `OpeningEntryDto`, `ClosingPreviewDto`, `ClosingDto`, `PartyStatementDto`, `InventoryStatementDto`, `InventoryStatementMovementsDto` matching handler JSON.

## Review Focus / edge tests

- Unbalanced/voided/reversed entries excluded from statements/trial balance and closing preview; closing included in trial balance/balance sheet, excluded from income statement.
- Credit sale with no customer rejected; credit line posts AR with customer party id/name; customer cached balance and ledger balance reconcile.
- Voucher cash/shamcash requires open shift and affects expected drawer; reverse blocked on closed shift; non-cash reverse works; supplier payment cash reduces drawer expected.
- Opening entry cannot post to group account; AR/AP lines require party; auto opening cash reversed/skipped to avoid duplicate.
- Legacy TL DB rows remain readable/format correctly while new TL writes rejected; no TL in UI.
- Inventory statement opening+in-out=closing, date boundaries, category subtree, movement references (sale/purchase/refund/purchase_return/stocktake/opening/adjustment).
- Repeated requests/idempotency and integer-safe money.

## Tasks (execution checkboxes)

- [ ] Wave 1: dispatch A1, A2 in parallel; main writes `src/lib/api.ts`/routes after their completion and runs tests.
- [ ] Wave 2: dispatch U1, U2, U3, U4 in parallel; main wires router/nav/App/permissions/shell; integrate.
- [ ] Wave 3: dispatch TL sweep T; then run tsc/tests/build; fix conflicts.
- [ ] QA: temp DB API checks + Playwright screenshots; fix issues; update docs/guide; commit/push.

# Barhomnz 5.0 — Advanced Accounting Suite (Suggestions) — Design

Date: 2026-12-20
Status: Approved by owner ("قم بتنفيذ اقتراحاتك")
Base: v4.1 working tree (commit 6016a3a + reset/timezone fixes), migration 0021
pre-created by main with all schema additions.

## Scope (all seven suggestions, pragmatic production-ready slices)

1. **AR/AP aging + payment terms + credit limits**
   - `customers.credit_limit_usd_cents`, `customers.payment_term_days`,
     `suppliers.payment_term_days`.
   - FIFO allocation of credits against debit documents from active journal
     lines (AR/AP) by party; buckets: current, 1–30, 31–60, 61–90, 90+;
     document-level drill-down; totals reconcile conceptually with ledger
     balance (advances reported as difference).
   - Credit limit enforced on POS credit sales (`422 CREDIT_LIMIT_EXCEEDED`
     with details); limit/term editable on Customers UI.
2. **Purchase/sales VAT ledger + tax report**
   - `purchases.tax_rate_bp`, `purchases.tax_usd_cents`; new system account
     `1150` input VAT receivable (`system_key='tax_receivable'`).
   - Purchase form optional tax rate; server computes tax on item subtotal,
     posting Dr Inventory (cost + landed), Dr Input VAT, Cr AP (total incl.
     tax), Cr accrued liabilities (landed). Purchase balance/payment status
     uses total incl. tax; supplier payments/returns account accordingly.
   - Tax report endpoint aggregates output sales tax (sales.tax_usd_cents) and
     input purchase tax (purchases.tax_usd_cents) by period/month with net
     payable/refundable, printable.
3. **Bank reconciliation + cash-flow forecast** (postdated cheque horizon)
   - `bank_reconciliations` / `bank_reconciliation_lines`; snapshot cleared
     lines per statement date; UI computes book/cleared/statement/difference
     live; history; delete/reopen.
   - Cash-flow forecast 30/60/90 days: opening cash across cash/bank/wallet
     accounts, expected inflows from unpaid customer documents (aging due
     dates) + pending incoming cheques, outflows from unpaid supplier documents
     + pending outgoing cheques, buckets, closing projection, print.
4. **Period lock after closing**
   - Derived from active `fiscal_closings` (locked through max `to_date`).
   - Central guard in posting engine + early guards in write endpoints; closing
     reversal allowed to reopen. UI banner + localized `PERIOD_LOCKED` errors.
5. **Inventory valuation FIFO / weighted average + warehouses**
   - Valuation endpoint with `method=average|fifo`: average uses current
     `products.cost_usd_cents × on_hand`; FIFO builds purchase layers (base
     unit cost) and depletes chronologically by movements, falling back to
     current cost for non-purchase inflows; expandable layers, totals, print.
   - Warehouses CRUD + `warehouse_stock` (only non-default allocations stored;
     default warehouse balance = `on_hand − Σ non-default`), transfers between
     warehouses with availability checks and numbering `WT-YYYYMMDD-NNNNNN`;
     Inventory page gains valuation & warehouses tabs. POS/purchases continue
     operating from the main warehouse; branches managed by transfers.
6. **Cost centers, budgets, payroll**
   - Cost centers table; `cost_center_id` on journal lines (posting engine
     already pre-wired) and vouchers; manual journal & voucher forms select
     cost center; cost-center P&L report for period.
   - Budgets per fiscal year with account lines; budget-vs-actual report
     (actual from active P&L journal lines Jan 1..asOf, closing entries
     excluded) with variance and print.
   - Payroll: employees CRUD, monthly draft runs snapshotting active employees
     (gross = base + allowances, net = gross − deductions), posting creates
     Dr salaries expense 5110 gross / Cr payment account (cash/shamcash/bank/
     wallet) net / Cr accrued liabilities 2300 deductions, cash/shamcash
     requires open shift and is included in shiftMath expected drawer;
     reversal mirrors vouchers. UI payroll tab + print sheet.
7. **Scheduled/cloud backups + statement sharing**
   - Settings keys `backup_auto_enabled`, `backup_auto_interval_hours`,
     `backup_auto_keep`, `backup_extra_dir`, `backup_auto_last_at` (seeded).
   - Scheduler in server checks every 5 minutes; when enabled and due, creates
     `auto-*` backup, copies to extra dir (e.g. OneDrive/Drive synced folder),
     updates last-at, prunes old auto backups beyond keep. Data tab UI card.
   - Customer statement modal gets WhatsApp reminder/share link prefilled with
     summary + balance (no external gateway required) in addition to print.

## Constraints / ownership

- Additive migration `migrations/0021_advanced_accounting.sql` created by main
  before agents start. No destructive schema changes.
- Each agent owns distinct files; shared files pre-extended by main:
  `src/lib/api.ts` exports `requestJson` and carries additive DTO fields
  (`CustomerDto/Input` limits/terms, `SupplierDto/Input` terms, Purchase tax
  fields, journal line/voucher `costCenterId`). Agents create own client modules
  (`src/lib/xxxApi.ts`) importing `requestJson` — never edit `src/lib/api.ts`.
- Agents never edit `server/routes.mjs`, `src/pages/AccountingPage.tsx`, or
  `src/i18n/v2/accounting.ts`; main wires routes/tabs/labels after all agents
  finish. Each UI tab has its own i18n file.
- No git commits by agents; no real data/DBs; tests use temp DBs.
- Model for all subagents: `opencode-go/deepseek-v4.1-flash`.
- Verify: `npx tsc --noEmit`, `npm test`, `npm run build`, `npm run server:build`,
  then QA smoke on fresh temp DB; period-lock agent runs after feature merge.

## Interfaces (main routes to wire)

- Aging: `GET /api/accounting/aging?partyType=customer|supplier&asOf=`
- Forecast: `GET /api/accounting/cash-forecast?days=30|60|90`
- Tax: `GET /api/accounting/tax-report?from=&to=`
- Bank rec: `GET/POST /api/accounting/bank-reconciliations`,
  `GET/DELETE /api/accounting/bank-reconciliations/:id`
- Warehouses: `GET/POST/PATCH/DELETE /api/warehouses`,
  `GET /api/warehouses/stock`, `GET/POST /api/warehouses/transfers`,
  `GET /api/reports/inventory-valuation?method=&categoryId=&q=`
- Cost centers: `GET/POST/PATCH/DELETE /api/accounting/cost-centers`,
  `GET /api/accounting/cost-centers/report?from=&to=`
- Budgets: `GET/POST /api/accounting/budgets`,
  `PATCH/DELETE /api/accounting/budgets/:id`
- Payroll: `GET/POST/PATCH/DELETE /api/accounting/employees`,
  `GET/POST /api/accounting/payroll`, `GET/DELETE /api/accounting/payroll/:id`,
  `POST /api/accounting/payroll/:id/post`,
  `POST /api/accounting/payroll/:id/reverse`
- Backup: existing `/api/backup` + `/api/settings` (new keys whitelisted).

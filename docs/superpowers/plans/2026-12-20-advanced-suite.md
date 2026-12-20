# Barhomnz 5.0 Advanced Suite Implementation Plan

> **For agentic workers:** executed by parallel subagents on explicit model
> `opencode-go/deepseek-v4.1-flash`. Design:
> `docs/superpowers/specs/2026-12-20-advanced-suite-design.md`.

**Goal:** Deliver aging/credit limits, purchase VAT + tax report, bank
reconciliation + cash-flow forecast, warehouses + FIFO/average valuation, cost
centers + budgets, payroll, and scheduled/extra-dir backups + WhatsApp
statement reminders.

**Architecture:** Additive migration `0021_advanced_accounting.sql` (main,
done); feature backends/handlers/new UI tabs each in owned files; main wires
`server/routes.mjs`, `AccountingPage.tsx`, `accounting.ts` tab keys, then a
period-lock agent adds closing-derived locks + UI banner/errors.

## Wave A — feature agents (parallel, disjoint files)

- [ ] AG1: aging + credit limits/terms + cash-flow forecast + WhatsApp
  statement reminder (customers/POS/statement UI, aging/forecast tabs).
- [ ] AG2: purchase input VAT (schema/API/UI/posting/account 1150) + tax
  report endpoint/tab + purchase UI.
- [ ] AG3: bank reconciliation tables/handlers/API client/tab/print/tests.
- [ ] AG4: warehouses + transfers + inventory valuation (FIFO/average) + tab/
  views inside InventoryPage/tests.
- [ ] AG5: cost centers CRUD/report + journal/voucher cost-center integration
  + budgets CRUD/budget-vs-actual tab/tests.
- [ ] AG6: employees + payroll runs/post/reverse + shiftMath drawer deduction
  + PayrollTab/tests.
- [ ] AG7: backup scheduler (`backupAuto.mjs`, main timer, extra dir copy,
  settings whitelist) + DataTab auto-backup card/tests.

## Wave B — integration (main)

- [ ] Wire new server routes before catch-alls in `server/routes.mjs`.
- [ ] Add new Accounting tabs (aging, forecast, tax, bank rec, cost centers,
  budgets, payroll) in `AccountingPage.tsx` with tab i18n keys in
  `src/i18n/v2/accounting.ts`.
- [ ] Update `systemReset.test.ts` new tables/seed checks and any account
  count assertions (45 accounts incl. 1150).
- [ ] Run tsc/tests/build/server build; fix integration conflicts.

## Wave C — period lock (dedicated agent after Wave A merge)

- [ ] Central lock helper derived from active `fiscal_closings`
  (`to_date >= date` -> `PERIOD_LOCKED` 423/422). Guard in
  `createJournalEntry`/write endpoints (sales, refunds, purchases, supplier
  payments, expenses, cash movements, vouchers, opening, closing, payroll,
  manual journal, cheques/assets where dated); closing reversal bypasses lock
  to reopen. UI banner in Accounting + localized error mapping; tests for
  blocked backdated writes, allowed reversal/closing, unlocked dates.

## Wave D — QA & docs

- [ ] Full unit tests, tsc, build, server build.
- [ ] Fresh temporary DB API + Playwright smoke covering all new tabs and
  features (no real data touched).
- [ ] Update README/docs/guide mentions and commit/push main (no release tag
  unless requested).

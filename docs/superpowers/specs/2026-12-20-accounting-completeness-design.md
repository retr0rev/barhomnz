# Barhomnz 4.1 — Accounting Completeness, Detailed Statements & Corrections — Design

Date: 2026-12-20
Status: Approved by owner ("اعتمد الخطة" + "قم باضافة كشف تفصيلي للمخزون كذلك")
Base: v4.0.2 (commit 9836df7), migrations 0001–0019.

## Intent and why

The owner wants the accounting suite to behave like a complete, professional
bookkeeping system for a shop: detailed customer/supplier statements (not just
journal summaries), a real Customers window with credit sales (آجل), hierarchical
item and account trees using standard accounting codes, receipt/payment vouchers,
a proper opening entry, period closing accounts, accurate trial balance labels,
removal of Turkish lira, a clear "cash in drawer right now" view, and a detailed
inventory statement. The owner also asked for professional suggestions and for
all discovered accounting errors to be corrected.

The system already has a solid double-entry engine in USD base currency
(auto-posting from sales, refunds, purchases, supplier payments, expenses, cash
movements, inventory adjustments, cheques, fixed assets, depreciation, opening
cash) and additive SQLite migrations. We build on it; we do not add a parallel
accounting module.

## Goals

1. Detailed customer and supplier account statement with invoice/purchase line
   detail, running balance, period filters, print/PDF.
2. Customers page restored (removed in 2.1; tables/API still exist) and credit
   sale (آجل) enabled in POS, linked to AR accounting, customer balance and
   receipt vouchers. Suppliers can be added as customers.
3. Chart of accounts as a hierarchy with standard codes; item/category tree with
   optional parent categories.
4. Receipt vouchers (سند قبض) and payment vouchers (سند دفع), numbered, printable,
   reversible, with automatic journal entries and drawer/shift effects.
5. Opening entry (قيد افتتاحي) screen with balanced lines, party tagging for
   AR/AP, automatic balancing helper to 3900, one active opening entry, reversal,
   print; supersedes the one-time automatic cash opening entry.
6. Closing accounts (الحسابات الختامية) screen: preview revenue/expenses/net for a
   fiscal year, post one closing entry to retained earnings (3200), reverse/reopen,
   print. Reports remain correct after closing (income statement excludes closing
   entries; balance sheet and trial balance include them).
7. Trial balance labels reviewed and standardized; verify and test opening/period/
   closing totals and balance flags; fix any defects found.
8. Remove Turkish lira (TL) from all new UI, options, entry paths, printing,
   settings, rates, products, shifts, reports and server validation for new
   operations. Legacy TL documents remain readable/printable; no destructive
   schema changes.
9. Prominent "cash in drawer now" (النقد المتوقع في الدرج الآن) in dashboard,
   topbar shift indicator and shifts page, per currency plus USD equivalent when
   rates are available; clear state when no shift is open.
10. Detailed inventory statement: per-product opening qty, in/out movements,
    closing qty and cost values for a period, expandable movement ledger with
    document/party references, totals and printable report.
11. Accounting error fixes found during this audit (section "Corrections").
12. Update Arabic guide source/release notes, i18n (ar/en), tests, and run full
    builds/checks.

## Non-goals / guardrails

- No loyalty points restoration (removed in 2.1; not requested). Old columns stay.
- No destructive migrations; only `ALTER TABLE ADD COLUMN`, new tables/indexes,
  new seed accounts. Do not touch real `data/` or `%APPDATA%` DBs; tests use temp
  copies.
- Do not change the previously restored 4.0.1 visual design (FOREST MIST, themes,
  kit components). Reuse the existing kit and i18n patterns.
- Base accounting currency stays USD. Journal amounts remain integer USD cents.
- Legacy TL historical rows stay in DB and render defensively when read; new
  writes cannot use TL.
- "All features of all kinds" is unbounded; this release implements the approved
  scope + high-value corrections. Additional professional suggestions are listed
  as a phased roadmap below, not mixed into this change.
- Every subagent must be dispatched explicitly with model
  `opencode-go/deepseek-v4.1-flash`.

## Approaches considered

1. **Extend existing double-entry engine and tables (chosen).** Reuses posting,
   journal, reports, parties, customers API/tables and UI kit. Lowest risk of
   inconsistent balances; additive migrations.
2. Build a separate accounting/voucher module duplicating customer and stock
   data. Rejected: double entry drift, two trial balances, duplicate customer
   identities, far more code.
3. Replace SQLite schema with normalized rewrites (drop/recreate tables for
   USD/SYP-only currency constraints). Rejected: destructive migrations violate
   data-safety constraint and risk existing shop data.

## Database changes (migration `0020_accounting_completeness.sql`, additive)

- `ALTER TABLE categories ADD COLUMN parent_id INTEGER REFERENCES categories(id) ON DELETE SET NULL;`
  + index `idx_categories_parent`.
- `ALTER TABLE accounts ADD COLUMN is_group INTEGER NOT NULL DEFAULT 0 CHECK (is_group IN (0,1));`
  - Seed group header accounts (`is_system=1, is_group=1, active=1`), using
    standard class codes: `1` الأصول, `11` الأصول المتداولة, `13` الأصول
    الثابتة, `2` الخصوم, `21` الخصوم المتداولة, `3` حقوق الملكية, `4` الإيرادات,
    `5` المصروفات, `50` تكلفة المبيعات, `51` مصروفات تشغيلية, `52` تسويات
    وإهلاك. `INSERT OR IGNORE` on code so migration never fails.
  - Set `parent_id` of existing system accounts (only where NULL) to the proper
    group: 1000–1200→11, 1300/1390→13, 2100–2400→21, 3100–3900→3, 4000–4900→4,
    5000→50, 5100–5170→51, 5180–5200→52; groups parented to 1/2/5 roots.
  - Group accounts cannot receive journal lines; posting validation rejects
    `is_group=1` with `ACCOUNT_IS_GROUP` (422). Picker/select lists exclude
    groups except in account tree display.
- `vouchers` table: id, voucher_no UNIQUE (`RV-YYYYMMDD-000001` /
  `PV-YYYYMMDD-000001`), kind (`receipt`|`payment`), voucher_date, party_type
  (`customer`|`supplier`|`other`|NULL), party_id, party_name, contra_account_id
  FK accounts, method (`cash`|`shamcash`|`card`|`wallet`), currency (`USD`|`SYP`),
  amount_minor > 0, rate_id, rate_units_per_usd, amount_usd_cents > 0, shift_id
  FK shifts NULL, reference, description NOT NULL, note, status
  (`active`|`reversed`), reversal_entry_id, reversed_by, reversed_at,
  client_request_id UNIQUE, created_by, created_at. Indexes on shift_id,
  (kind, voucher_date), (party_type, party_id). USD requires null rate fields;
  SYP requires pinned rate.
- `fiscal_closings`: id, fiscal_year INTEGER, from_date, to_date, entry_id FK
  journal_entries UNIQUE, net_income_usd_cents, revenue_total_usd_cents,
  expense_total_usd_cents, status (`active`|`reversed`), reversal_entry_id,
  reversed_by, reversed_at, created_by, created_at, client_request_id UNIQUE;
  partial unique index one active row per fiscal_year.
- `supplier_payments`: add `shift_id INTEGER REFERENCES shifts(id)` and index.
  Existing rows default NULL. New cash/shamcash supplier payments attach the
  currently open shift when one exists so drawer reconciliation includes them.
- No change to retain legacy `debt_payments`; new debt collections go through
  receipt vouchers and keep customer cached balance in sync.

## Part 1 — Detailed party statement (customer/supplier)

- API: `GET /api/accounting/reports/statement?partyType=customer|supplier&partyId=<id>&from=&to=`.
  Resolve party (customers/suppliers table), default period month-start..today.
  Source lines: active journal lines (`voided_by_entry_id IS NULL AND
  reverses_entry_id IS NULL`) on AR (`accounts.system_key='ar'`) for customers or
  AP (`'ap'`) for suppliers matching `l.party_id = partyId OR (l.party_id IS NULL
  AND lower(trim(l.party_name)) = lower(trim(partyName)))`. Opening balance = net
  before `from`; rows ordered by date/entry/line; running balance updated.
  Sign convention: customers debit−credit (positive = due from customer);
  suppliers credit−debit (positive = due to supplier); each row still exposes raw
  debit/credit and running balance in the display convention.
- Each row includes entry id/no/date, sourceType, sourceRef, description, memo,
  debit/credit USD cents, running balance, and `detail` for source documents:
  - sale: receipt no, sale lines (SKU, localized names, qty, unit, line total,
    net USD), payment methods snapshot, customer; only lines on credit affect AR
    (cash sales do not show unless account statement of a non-AR account; party
    statement focuses AR/AP postings). Include the full invoice line items for
    the credit document.
  - purchase: invoice ref/id, supplier, purchase items (SKU, names, qty, unit,
    unit cost, line total).
  - receipt_voucher / payment_voucher: voucher no, method, amount/currency,
    memo, shift info if any.
  - opening_entry/manual/closing: memo/description and lines.
- Response also includes party contact info, stored legacy customer balance (for
  customers), reconciliation indicator if stored balance differs from statement
  closing, opening/closing totals, period debit/credit totals.
- Posting fixes so statements are complete: add party type/id/name to AR lines
  for credit sale payments; set supplier party id/name on AP lines for purchase,
  purchase return and supplier payment; voucher/opening lines carry party tags.
- UI: reusable `PartyStatementView` (filters, header cards, table with expandable
  invoice item panels, print) exposed:
  - as a new subtab in Financial Reports (`statement` / "كشف حساب تفصيلي") with
    party type + party picker (customers/suppliers lists) and date range;
  - modal/drawer from Customers page row ("كشف حساب") and Parties tab rows.
  - print HTML in `src/components/accounting/print.ts` / new helper includes
    itemized sub-lines under sale/purchase rows, totals, closing, signatures space.
- i18n keys in `src/i18n/v2/accounting.ts` (+ customer page strings).

## Part 2 — Customers window and credit sale (آجل)

- Route `customers` in router/nav (group "البيع" after sales), permission
  `sales_view` (cashiers included). Add App route render. Add shell labels/keywords
  ar/en and command palette entry from NAV_GROUPS.
- New `src/pages/CustomersPage.tsx`: PageHeader, KPIs (total customers, customers
  with balance, total receivable, total spent), search, add/edit/delete, table
  with contact, purchases total, balance, actions (statement, collect debt, edit,
  delete), modals for create/edit (`CustomerModal`), delete confirmation (blocked
  when balance > 0), and receipt voucher modal for collection. Use `customersApi`
  + new statement/voucher APIs. "استيراد من الموردين" picker prefills name/phone
  from suppliers to add a supplier as customer (no schema link needed).
- Customer DTO additive fields (server + client mapper): `ledgerBalanceUsdCents`
  and `hasLedgerActivity` computed from AR journal lines (active) matching
  party_id or name. Balance displayed: ledger balance when activity exists, else
  legacy `credit_balance_usd_cents`; show legacy-unposted warning when stored > 0
  and ledger differs. `credit_balance_usd_cents` kept in sync by credit sales,
  receipt/payment vouchers and legacy collect-debt.
- POS credit sale:
  - Add customer selector to POS cart area (chip/button "العميل: …" or "بدون
    عميل") opening a searchable customer picker with quick-add; persist via
    existing cart `customerId` serialization and pass to payment/checkout.
  - PaymentModal: add `credit` ("آجل") to single-method grid and split rows for
    same-currency payments. If any credit row exists, require selected customer
    (disable confirm + hint otherwise). Credit rows take no tender/change and
    never enter drawer cash buckets. Single credit method = entire invoice on
    account. Cross-currency multi-currency split mode excludes credit (UI hides
    option when rows use mixed currencies). Server already supports `credit` in
    sale_payments; verify and tighten validation (customer required, no tender
    for credit, only USD/SYP after TL removal, allowed in cross-currency only as
    sole full-invoice method or reject with `INVALID_PAYMENT`).
  - Checkout payload includes `customerId`; receipt snapshot includes
    `customerName` (already rendered by receipt when present); sale row stores
    customer_id/customer_name. Update customer `total_spent_usd_cents`/`visits`
    as existing customer logic already does; ensure credit balance increment is
    correct and atomic with sale.
  - Server posting `buildSaleEntry`: include `partyType:'customer', partyId,
    partyName` on AR debit line for credit payments (fix).
  - UI i18n: POS strings for customer selector + credit method; customers page
    strings. Ensure `PaymentModal` tests/checkout/cart tests updated.
- Debt collection: Customers page button opens receipt voucher modal preselected
  to that customer and AR contra account (see Part 4). Legacy
  `POST /api/customers/:id/collect-debt` remains compatible for old clients/tests
  by delegating to the receipt voucher service in USD/cash method semantics while
  still returning updated CustomerDto (updates debt_payments/cached balance when
  feasible; existing unit tests kept green).

## Part 3 — Item tree and chart-of-accounts tree

- Categories: extend shared schemas/DTO/API (`server/api/categories.ts`,
  `shared/v2-catalog.ts`, `src/lib/api.ts`) with optional nullable `parentId`.
  Validate parent exists, not self/descendant; prevent category delete if it has
  children (`CATEGORY_HAS_CHILDREN`) or keep archive-only behavior (existing API
  archives/rejects in use; children preserved with parentId cleared if parent
  archived? keep children active). Category create/patch UI modal gets parent
  selector (exclude self/descendants). Product category filter includes
  descendants when a parent is chosen.
- ProductsPage: add view toggle (existing cards/table view + "شجرة المواد" tree
  view) rendering recursive collapsible categories and products with SKU, unit,
  stock qty, prices; search filters expand matching branches; uncategorized node;
  click product opens existing edit modal. Category management modal shows tree.
- Accounts seed/groups as above; `ACCOUNT_IS_GROUP` check in posting engine
  (reject lines on group accounts). Journal/opening account pickers exclude group
  accounts; `AccountsTab` gets view toggle "شجرة | جدول" with collapsible tree
  showing group rollup totals (own+descendants) and leaf actions (edit/delete)
  while protecting system accounts. AccountModal shows parent selector for custom
  accounts and allows creating under group; group accounts cannot be selected as
  posting accounts. Desktop UI tests check tree expansion and totals.
- "Standard codes": existing 33 system leaf accounts keep their 4-digit codes;
  new group headers use standard class/subclass codes (1/11/13/2/21/3/4/5/50/51/52).

## Part 4 — Receipt and payment vouchers

- Shared schemas in `shared/v4-accounting.ts` (or new `shared/v4-vouchers.ts`):
  create (`kind`, `voucherDate`, `partyType?`, `partyId?`, `partyName?`,
  `contraAccountId`, `method`, `currency` USD|SYP, `amountMinor`, `reference?`,
  `description`, `note?`, `clientRequestId?`) and reverse (`entryDate?`, `note?`).
- Service module `server/accounting/vouchers.ts`:
  - Resolve party: customer/supplier requires existing row (party_id, name
    copied); `other`/null optional free partyName. If contra account system_key is
    `ar` partyType must be customer; `ap` must be supplier.
  - Validate contra account exists, active, not group; date real, <= today;
    currency USD/SYP; amount minor > 0. Convert to USD via pinned rate for
    currency/date when SYP (`RATE_NOT_SET` if missing), USD = amountMinor.
  - Method maps to system account: cash→cash, shamcash→shamcash, card→bank,
    wallet→wallet. Cash/shamcash require an open shift (422 `NO_OPEN_SHIFT`) and
    record shift_id; for payment voucher cash/shamcash validate amount does not
    exceed current expected bucket (422 `INSUFFICIENT_DRAWER_CASH` for cash;
    `INSUFFICIENT_SHAMCASH` for shamcash if negative not allowed — mirror cash
    movement rule).
  - Generate sequential voucher_no per kind/date safely inside the request;
    insert row; post journal via `createJournalEntry` with sourceType
    `receipt_voucher` or `payment_voucher`, sourceId id, sourceRef voucherNo,
    description. Receipt lines: Dr payment-account, Cr contra-account. Payment
    lines: Dr contra-account, Cr payment-account. Party tags on contra line;
    currency/amountMinor memo on payment line and contra line.
  - Update customer cached balance: receipt with customer party decreases
    credit_balance_usd_cents; payment with customer party increases it. Keep
    legacy debt_payments insert for receipt voucher with customer? Optional:
    maintain only via voucher table; legacy route writes debt_payments as before
    for API compatibility.
  - Reverse: only active; verify entry reversible via `reverseEntry` with
    reversal date default today (<= today, >= voucher_date); for cash/shamcash
    require voucher's shift still open (409 `SHIFT_CLOSED`); set voucher status
    reversed + reversal_entry_id/reversed_by/reversed_at; apply opposite customer
    balance adjustment. Reversal journal uses swapped lines; both original and
    reversal excluded from active reports. Reverse endpoint returns updated voucher.
- API routes:
  - `GET  /api/accounting/vouchers?kind=&from=&to=&partyType=&query=&limit=&offset=`
  - `POST /api/accounting/vouchers`
  - `GET  /api/accounting/vouchers/:id`
  - `POST /api/accounting/vouchers/:id/reverse`
  Wired in `server/routes.mjs`.
- Shift integration (`server/api/_lib/shiftMath.ts` + `server/api/shifts.ts`):
  extend expected computation with active vouchers per shift: receipt cash adds
  expected cash; receipt shamcash adds expected shamcash; payment cash/shamcash
  subtracts respective bucket. Include supplier payment rows with shift_id for
  cash/shamcash. Keep pure `computeExpectedFromRows` input backward compatible
  (new optional arrays) and add unit tests. Shift close uses same function, so
  stored expectations match live summary.
- UI: new Accounting tab `vouchers` ("السندات") with list filters (kind, date
  range, search), StatCards or summary, buttons "سند قبض" / "سند دفع", table
  showing no/date/kind/party/method/amount (original currency + USD)/status/entry
  no/actions (view/print/reverse). `VoucherModal` create form with validation:
  date <= today; party type + customer/supplier select or other name; contra
  account select (leaf active accounts; defaults AR/AP for customer/supplier);
  method; currency USD/SYP; amount major-unit input; computed USD equivalent (rate
  lookup from store, missing-rate error); description required; reference/note;
  cash/shamcash hint about open shift & drawer. `VoucherDetailModal` shows lines
  & journal link; reverse confirm modal with date + note. Print HTML helper
  `src/components/accounting/voucherPrint.ts`: shop header, "سند قبض"/"سند دفع",
  voucher no/date, received from/paid to, amount in figures + currency, method,
  contra account, description, note, signatures (المستلم/المحاسب/المدير),
  bilingual/RTL. Print via existing print window mechanism. Add source types to
  journal filter/labels and docs.

## Part 5 — Opening entry

- Accounting tab `opening` ("القيد الافتتاحي") + `OpeningEntryModal`.
- Endpoints:
  - `GET /api/accounting/opening-entry` → list opening entries (source_type
    `opening_entry`) newest first with full journal entry DTO (reuse
    loadEntryDtos), active/voided flags.
  - `POST /api/accounting/opening-entry` body `{entryDate, description? (default
    'قيد افتتاحي'), note?, lines:[{accountId, debitUsdCents?, creditUsdCents?,
    memo?, partyType?, partyId?, partyName?}]}`.
  - `POST /api/accounting/opening-entry/:id/reverse` body `{entryDate?, note?}`.
- Rules: date valid <= today; at least 2 lines; each line exactly one positive
  debit or credit; accounts active and not group; AR/AP lines require partyName
  (partyType customer for ar, supplier for ap; partyId optional existing
  record—if provided copy its canonical name); balanced totals > 0; only one
  active opening entry at a time (409 `OPENING_ENTRY_EXISTS`); create with
  `createJournalEntry` sourceType `opening_entry`, sourceId = year(entryDate),
  sourceRef `OPEN-<year>`. On successful creation, if an active automatic
  `opening_balance` cash entry exists, reverse it (explanation in doc) so cash
  isn't double counted; `syncAccounting` skips auto opening_balance when any
  `opening_entry` row exists. Reversal uses journal reversal logic on active
  opening entry (date default today, <= today, >= entryDate), then user can create
  a new opening entry. Buttons print entry.
- UI line editor modeled on JournalEntryModal with account select (grouped,
  leaves only), debit/credit inputs, memo, party type/select-or-name (loads
  customers/suppliers lists), add/remove line, totals/difference; button
  "موازنة الفرق على 3900" auto-adds/adjusts a 3900 line to balance; save disabled
  until valid; warning if another active opening exists; active entry card with
  lines, totals, print and reverse; history list of voided/reversed entries.

## Part 6 — Closing accounts (الحسابات الختامية)

- Accounting tab `closing` ("الحسابات الختامية") + API:
  - `GET /api/accounting/closing?year=YYYY` → `{year, from, to (default end of
    year capped today), active: ClosingDto|null, preview: {revenue lines, expense
    lines, totalRevenueUsdCents, totalExpensesUsdCents, netIncomeUsdCents},
    history: ClosingDto[]}`. Preview balances = active journal lines (excluding
    `closing_entry` sources) for revenue/expense accounts from `YYYY-01-01` to
    `to`; each line has accountId/code/nameAr/nameEn/amountUsdCents. `to` query
    optional within year and <= today.
  - `POST /api/accounting/closing` body `{year, to?, clientRequestId?}`: reject
    active closing for same year (`CLOSING_EXISTS`, 409), nothing to close
    (`NOTHING_TO_CLOSE`, 422); build balanced closing lines zeroing each
    revenue/expense account's period net, offset to retained earnings `3200`
    (net income credit / loss debit; if only contra activity still balanced);
    date = `to`; sourceType `closing_entry`, sourceId year, sourceRef
    `CLOSE-<year>`, description `قيد إقفال السنة المالية <year>`; insert
    `fiscal_closings` row atomically after entry creation (if insert fails,
    reverse/cleanup entry); return `ClosingDto`.
  - `POST /api/accounting/closing/:id/reverse` body `{entryDate?, note?}`:
    reverse active closing entry via `reverseEntry` (date default today, <= today,
    >= closing toDate), mark status reversed + reversal_entry_id/reversed_by/
    reversed_at; return updated DTO. Allow closing again afterwards.
- Reports: `handleIncomeStatement`/`fetchPeriodAccountBalances` excludes entries
  with `source_type='closing_entry'` so closed periods still show revenue/expense;
  `handleBalanceSheet` keeps including closing entries (retained earnings includes
  closed profit, current earnings net of closing entries); trial balance includes
  closing entries; cash flow unchanged (closing has no cash lines).
- UI: year selector (last 6 years), as-of date input (bounded within year and <=
  today), preview card/table revenue/expenses, totals and net profit/loss; if
  active closing exists show its card (entry no, date, net, status, print, reverse
  button + confirm) and disable new close; otherwise "إنشاء قيد الإقفال" with
  confirmation dialog explaining effect. History list of reversed closings. Print
  closing statement HTML (revenue/expense/net + entry reference + signatures).
- i18n source type labels: `closing_entry` "قيد إقفال", `opening_entry` "قيد
  افتتاحي", `receipt_voucher` "سند قبض", `payment_voucher` "سند دفع".

## Part 7 — Trial balance labels and verification

- Standardize Arabic/English labels in `src/i18n/v2/accounting.ts` and ensure
  print uses same strings: `الرصيد الافتتاحي مدين`, `الرصيد الافتتاحي دائن`,
  `حركة الفترة مدين`, `حركة الفترة دائن`, `الرصيد الختامي مدين`, `الرصيد
  الختامي دائن`; totals row label "الإجمالي"; meta note "الأرصدة الافتتاحية
  متوازنة" etc. Keep all six columns and add column-total labels matching.
- Server `handleTrialBalance`: compute totals exactly per account (already opening
  net + period debit/credit; closing = opening + period), extend response with
  `openingBalanced`, `periodBalanced`, `closingBalanced` and `balanced` = all
  three; verify integer safe sums; skip zero rows as now. Add unit tests covering
  opening/period/closing math, balancing, reversed/voided exclusion, and closing
  entry effect. Fix any discrepancy found (label or math).
- Ensure print trial balance uses identical labels/order and balanced messages.

## Part 8 — Remove Turkish lira (TL)

- Keep `CurrencyCode` parsing defensive for legacy rows in DTO mapping/display;
  introduce active currency list `['USD','SYP']` for all UI controls, forms,
  settings, rates, filters, cart, receipts/new operations. `CURRENCY_META` may
  retain TL only as read-only fallback.
- UI sweeps: Rates/Currencies settings tab (remove TL rate field/input/display;
  only SYP rate), Operations tab (remove TL rounding & denominations fields,
  validation, payload keys), ProductsPage (remove fixed TL sale price field and
  labels; only USD/SYP fixed price kept), label studio/printLabels (TL price
  column/field removed), POS/cart/PaymentModal/CustomerDisplay/receipts/reports/
  dashboard/shifts (currency pickers, quick cash, view currency, opening float
  inputs, expected labels, explanation text, i18n mentions) show USD/SYP only.
  Settings default currency cannot be TL.
- Server new-write validation: rates POST accepts SYP only (TL returns 422
  `UNSUPPORTED_CURRENCY`); settings default_currency/rounding/denom rejects TL;
  sales/refunds/cash-movements/expenses/product fixed price reject TL for new
  operations; voucher schema only USD/SYP; shifts open accepts USD/SYP floats
  (internal TL bucket remains zero for legacy schema compatibility). Legacy GETs
  still map old TL rows; receipt/format helpers still format TL historical data.
  Purchase/label fixed TL values ignored.
- Existing DB columns/constraints untouched. Legacy TL sales/purchases/cheques
  remain visible in lists/reports with their original currency; refunds of legacy
  TL sales remain unsupported as new TL operations unless implementation can
  safely refund without offering TL in UI—document behavior.
- Update i18n ar/en, tests referencing removed TL controls, and guide text.
  Formatting unit tests that assert legacy TL display may remain.

## Part 9 — Cash in drawer now

- Pure helper `src/lib/drawer.ts`: given `CurrentShiftResponse` and rates, produce
  rows `{currency, expectedCashMinor}` for USD/SYP (ignore TL) and
  `totalUsdCents | null` (sum USD expected + SYP expected converted via current
  rate if available; null if missing rate). Unit tests.
- Dashboard: fetch `fetchCurrentShift()` alongside dashboard data; new prominent
  card "النقد في الدرج الآن" (for users who can view shifts) showing open/closed
  state, per-currency expected cash, approximate USD total, shift opening time/user
  and link/button to Shifts. No open shift → empty text + "فتح الصندوق".
- Topbar: extend existing shift button with expected drawer cash (total USD
  approx; title lists per-currency) when shift open; keep compact responsive.
- Shifts page: add prominent "النقد في الدرج الآن" summary at top (expected cash
  only, per USD/SYP + USD total) and clarify existing expected section heading
  ("التوقعات حسب العملة" → "النقد والشام كاش المتوقعان حسب العملة"), keeping
  ShamCash separate. Ensure shift close still uses same expected math.
- Drawer expected includes voucher and supplier-payment effects via shiftMath
  changes (Parts 4, corrections).

## Part 10 — Detailed inventory statement (كشف المخزون التفصيلي)

- New API `server/api/inventoryStatement.ts` wired in routes:
  - `GET /api/reports/inventory-statement?from=&to=&categoryId=&q=&includeZero=`:
    default period month-start..today; validate dates, <= today? allow future `to`
    as today cap? Dates valid; from<=to. Category filter includes descendant
    categories. Returns product rows (active by default; include inactive/zero
    when includeZero/inactive requested? keep active products; includeZero=0 hides
    zero opening+closing with no movement):
    `{productId, sku, nameAr, nameEn, categoryId, categoryNameAr, categoryNameEn,
    unit, baseUnit, openingQty, inQty, outQty, closingQty,
    costUsdCents, openingValueUsdCents, closingValueUsdCents}` plus
    `totals` (qty sums, opening/closing value sums) and `from`/`to`.
  - Quantities from `inventory_movements` using business date derived from linked
    source where available (`sale`→sales.business_date via reference_id,
    `purchase`→purchases.business_date/created_at, `refund`→refunds.business_date,
    `purchase_return`→purchase_returns.business_date via reference_id,
    others/stocktake/opening/adjustment→date(created_at) UTC fallback; use
    `created_at` date consistently if linked date unavailable). Opening = sum
    qty_delta of movements dated before `from`; in = positive qty in period; out =
    abs(negative qty) in period; closing = opening+in-out (must equal current
    on_hand adjusted for movements after `to`; test with seeded data). Values at
    product current cost (`cost_usd_cents`) for opening/closing (documented
    approximation, same as inventory KPIs).
  - `GET /api/reports/inventory-statement/movements?productId=&from=&to=`:
    returns `{product, openingQty, rows:[{date, createdAt, rawType, kind
    (sale/return/purchase/adjustment/damage/opening/other via movementKind),
    reason, qtyDelta, direction, runningQty, referenceType, referenceId, refNo,
    description, partyName, note, actor, unitCostUsdCents?, valueUsdCents?}],
    totals:{inQty,outQty,closingQty}}`. Opening qty = movements before from.
    Resolve refNo/description/party via left joins/subqueries: sale receipt_no +
    customer_name; purchase invoice_ref or `#id` + supplier; refund parent sale
    receipt_no; purchase_return return_no + supplier; stocktake name; adjustment
    note/reason; opening import note. Unit cost from sale_items/purchase_items
    where resolvable else product cost.
- UI: new `DetailedTab` in `ReportsPage` → `src/components/reports/DetailedReports.tsx`
  (`inventory-statement` tab label "كشف المخزون التفصيلي" / "Detailed inventory"):
  filter bar (from/to, category select, search, include zero checkbox, apply),
  summary table grouped/expandable per product showing opening, in, out, closing
  qty, cost and values; clicking/expanding a row loads movement details table
  (date, type, document ref, description/party, in, out, running, cost/value);
  totals row; refresh/error/empty states; print button generating formatted
  bilingual HTML report (summary + movement details for current filter) via
  print window / HTML builder; optional CSV export consistent with filters if
  straightforward (not required). Add link/button from Inventory page header
  ("كشف المخزون التفصيلي") navigating to `#/reports?view=detailed&tab=inventory-statement`
  with existing permissions (reports route); no new permission entry needed.
- Server tests covering opening/in/out/closing, category subtree filter, date
  boundaries, movement detail references.

## Part 11 — Corrections and audit fixes

- Credit-sale AR line party tagging (`buildSaleEntry`) — currently AR debit has no
  customer party, breaking parties report/statements. Fix with partyType/partyId/
  partyName from sale customer.
- Purchase/return/supplier-payment AP lines must carry supplier party id/name so
  supplier statement includes purchases/returns/payments (verify builders; add
  partyId).
- Customer debt collection (`collect-debt`) currently bypasses journal/drawer;
  route through receipt voucher service / journal posting and update customer
  balance consistently (keep legacy response shape).
- Supplier cash/shamcash payments not reflected in shift expected drawer; add
  shift_id linkage and include active supplier payments in shiftMath expected
  subtraction (with migration additive column; attach current open shift at
  payment creation; voided payments excluded).
- Voucher/supplier-payment drawer math integrated in pure shiftMath + shifts
  summary + shift close + reconciliation reports.
- Closing entry exclusion from income statement; balance sheet/trial balance
  consistency as described.
- Trial balance label/check hardening + tests.
- Group accounts rejected in journal/opening/voucher posting; legacy lines
  unaffected.
- Customers legacy balance vs ledger reconciliation fields; statement warning.
- Remove TL leftovers from labels/hints/payloads to avoid sending TL settings.
- Run full unit/type/build/server build and existing integration smoke where
  feasible; fix regressions.

## Part 12 — Professional suggestions (roadmap; not in this change unless noted)

As a 20-year accountant, the next highest-value additions after this release:
1. AR/AP aging report (تقادم الذمم) with due dates and credit limits per customer.
2. Purchase/sales tax (VAT) ledgers and tax return summary, withholding.
3. Bank reconciliation, post-dated cheque lifecycle reports, cash-flow forecast.
4. Period lock after closing (prevent backdated edits before closed date) with
   owner override and audit trail.
5. Customer statements sharing/reminders and supplier payment scheduling.
6. Inventory valuation methods (FIFO/weighted average) and bin/warehouse
   locations, reorder automation, shrinkage analysis.
7. Cost/profit centers, budgets vs actual, project/job costing, payroll and
   accruals, fixed-asset disposal reports.
8. Scheduled backups/cloud copy, audit log review UI, multi-branch consolidation,
   granular numeric permissions/approval limits.
Document these in release notes/README suggestions; do not implement now.

## Verification plan

- Unit tests: migration 0020 idempotence/seed groups; posting party tags/voucher/
  opening/closing; statement API handlers; voucher validation/numbering/drawer
  shift; closing entry calculation/reports exclusion; trial balance; drawer
  helper; TL rejection/settings validation; category parent validation; inventory
  statement calculations; i18n parity; permissions/nav; existing suite.
- Integration/API scripts: update/extend v4 checks for new endpoints; run
  `npx tsc --noEmit`, `npm test`, `npm run build`, `npm run server:build`,
  existing integration scripts against temp DB copies (update expectations for
  new accounts count/TL rejection if needed).
- UI smoke: Chrome/Playwright on temp legacy DB copy: dashboard drawer card,
  topbar cash, customers page + POS credit sale + receipt, statement detail/
  print, vouchers create/print/reverse, opening entry, closing preview/entry,
  item tree, accounts tree, inventory statement expand/print, TL absent from all
  currency selectors, no console errors.
- Docs: update `docs/USER-GUIDE-ar.md` sections (customers/credit sale,
  statement, vouchers, opening, closing, inventory statement, drawer, no TL),
  release notes draft; no installer/release tag unless owner asks.

## Open decisions resolved

- Closing accounts = period/year-end closing entries + preview/print, not just
  income statement/balance sheet reports.
- Standard codes = existing 4-digit leaf system accounts plus standard class group
  codes; no destructive renumbering.
- Item tree = categories with optional parent_id and tree view of categories →
  products.
- Removing TL: legacy records readable; all new operations reject TL; no
  destructive schema changes.
- Customer legacy debts: kept in stored balance for compatibility; ledger view
  becomes authoritative once journal activity exists; statement shows
  reconciliation notice.

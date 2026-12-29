# Barhomnz برهومنز — v5.3.3

نظام نقطة بيع وإدارة مخزون ومحاسبة متكاملة لمتجر الأدوات المنزلية، يعمل بالكامل على جهاز واحد دون إنترنت:
نافذة Tauri + خادم محلي + قاعدة بيانات SQLite واحدة.

A complete offline point-of-sale, inventory and accounting desktop app for a household-goods shop.
Runs entirely on one Windows machine — Tauri window, bundled local Node server, one SQLite file.
No cloud account, no deploy, no network calls (with optional auto exchange-rate sync when online).

## What's new in 5.3.3

- **In-app write-only `sp-today.com` API key management:** add, replace, or remove your `sp-today.com` API key directly
  inside **Settings → Currencies & Rates** without touching Windows environment variables. Once saved, the key is strictly
  write-only — it is never revealed in the UI, never returned by `GET /api/settings` or `GET /api/rates/auto-status`, and
  can be replaced or removed anytime by authorized users (`settings_manage`).
- **Redesigned bilingual PDF & Excel exports (Arabic & English):**
  - Translates all raw database/CSV headers (`lowStockThreshold`, `totalDueMinor`, `paymentMethods`, etc.) into clean
    Arabic or English labels based on the active UI language.
  - Formats currency amounts properly (USD minor cents → `16.50`, SYP minor units → `1,425`), ISO timestamps (`YYYY-MM-DD HH:MM`),
    booleans (`نعم/لا` · `Yes/No`), and payment/status/unit enums.
  - Automatically switches wide PDF tables (7+ columns) to **A4 Landscape** with content-aware proportional column widths,
    logical-order Arabic wrapping before shaping, deep-navy repeated headers, zebra striping, empty-state rows, and page
    numbers (`صفحة X من Y` / `Page X of Y`).
  - Upgrades Excel (`.xlsx`) exports with deep-navy headers, alternating zebra rows, crisp borders, RTL/LTR alignment,
    and Arabic-aware column widths so Arabic text never clips or truncates.
- **Verification:** 115 unit test files / 1,023 tests, TypeScript check (`tsc --noEmit`), UI build and server build all
  pass. No database schema changes. See `docs/release-5.3.3-ar.md`.

## What's new in 5.3.2

- **Automatic USD → New SYP exchange rate sync (`sp-today.com`):** optionally fetches the live USD→SYP rate on the server
  (`SPTODAY_API_KEY`), strictly capped at **3 requests/day** spaced **8 hours apart** while open (persisted in SQLite),
  with city (**Damascus/General** or **Al-Hasakah**) and price-side (**Sell / Buy / Mid**) selectors plus a manual
  **Sync now** action in **Settings → Currencies & Rates**. Automatically converts old-SYP quotes (`14250` → `142.5` new
  SYP) without double-dividing if upstream switches later, and keeps full offline manual rate entry intact.
- **New Syrian Pound denominations (`5, 10, 25, 50, 100, 200, 500`):** added migration `0024_new_syp_denominations.sql`
  updating the default SYP cash-count denominations to `500,200,100,50,25,10,5` (preserving any custom shop list) and
  updated POS quick-cash buttons, rounding hints, and quick-sale placeholders for the new currency scale.
- **Customer–supplier balance offset (مقاصة الزبون / المورد):** added migration `0023_customer_supplier_offset.sql` to
  link customers to suppliers and offset sale totals directly against supplier payables from POS and Quick Final-Total
  Sale, with balanced double-entry postings and shift/purchase integration.
- **Snappier UI & tactile motion polish:** upgraded transitions across buttons, segmented controls, switches, POS tiles,
  cart rows, sidebar, topbar, and command palette using GPU-composited curves, and fixed React DOM attribute warnings.
- **Verification:** 115 unit test files / 1,019 tests, TypeScript check (`tsc --noEmit`), UI build and server build all
  pass. Two additive SQLite migrations (`0023`, `0024`). See `docs/release-5.3.2-ar.md`.

## What's new in 5.3.1

- **Quick Final-Total Sale (فاتورة سريعة بسعر إجمالي):** added a dedicated quick-entry button and modal in both POS and
  Sales so staff can enter paper-notebook invoices with variable per-customer pricing by picking items/quantities and
  typing one final total directly (USD or SYP, Cash / ShamCash / Credit). Shows live capital cost and expected profit,
  blocks below-cost totals, allocates minor units proportionally on the server with balanced double-entry posting, and
  includes **Save & Next** for rapid batch entry.
- **Purchase deduplication & highest base cost (رأس المال):** bulk opening-stock imports now match existing products and
  in-batch rows by normalized Arabic/English name as well as SKU so products are never duplicated when purchase prices
  differ; imports, purchases, purchase-order receipts, and purchase edits/deletes preserve and display the highest base
  purchase cost (`MAX`).
- **True Moving Weighted-Average valuation:** added a `moving_average` inventory valuation method alongside **Current
  cost** and **FIFO**, replaying inflows and outflows with exact minor-unit math.
- **Accounting navigation & performance:** reorganized the 17 accounting tabs into 5 logical groups with lazy-loaded
  tab views, added route-level code splitting across pages, modularized the frontend API client into domain modules
  (`src/lib/api/*`), and stopped `ExitGuard` from polling `/api/shifts/current` before sign-in.
- **Verification:** 113 unit test files / 1,007 tests, TypeScript check (`tsc --noEmit`), UI build and server build all
  pass. No database schema changes. See `docs/release-5.3.1-ar.md`.

## What's new in 5.3.0

- **Smoother, quieter motion:** one exponential deceleration system for dialogs, drawers, view entrances and staggered
  lists; shorter hover/press feedback, capped stagger delays, bounded backdrop blur, RTL-aware drawers, and intentional
  reduced-motion fades with decorative chart motion disabled.
- **Accounting/math audit:** 34 focused accounting, pricing, inventory, tax, shift and reporting files (331 tests) plus
  the full 1,001-test unit suite pass. Real API integrations add 3,413 passing checks. A confirmed purchase posting
  date bug was fixed: store-local receipt dates no longer become the previous UTC accounting day. The audit scope and
  known valuation limitations are recorded in `docs/ACCOUNTING-AUDIT-5.3.0-ar.md`.
- **Correct valuation terminology:** the former “weighted average” option is now labelled **Current cost / التكلفة الحالية**,
  because the report calculates quantity × current product cost rather than a moving weighted average. No ledger or
  calculation behavior changed.
- **New offline Arabic PDF guide:** 19 pages covering POS, exact line totals, units, tax math, purchases, COGS, shifts,
  double entry, reports, troubleshooting and a terminology glossary. Open it from **Settings → Data & Backup → About →
  Open user guide PDF**. The PDF is bundled in the installer and the legacy `docs/USER-GUIDE-ar.pdf` URL is kept in sync.
- **Verification:** 112 unit test files / 1,001 tests and 4 Playwright browser flows pass, including guide opening and
  reduced-motion behavior; Rust `cargo check`, UI build, server build and resource staging pass. No database schema changes.

## What's new in 5.2.0

- **Expanded POS cart:** a near-fullscreen order view shows every selected product with larger controls for quantity,
  selling unit, prices and removal, plus checkout from the same view.
- **Direct line-total entry:** enter either the unit price or the whole line total and keep both fields synchronized —
  3 pieces for $9 becomes $3/piece automatically. Quantity edits preserve the valid unit price and recalculate the total.
- **Exact money validation:** non-divisible totals show a clear error instead of silently rounding; invalid carts cannot
  be held or checked out, while valid total-entered carts survive hold → resume.
- **Accessibility:** price errors are linked to their inputs, the expanded view isolates the background, and modal
  descriptions are exposed through `aria-describedby`; Arabic and English strings are included.
- **Verification:** 997 unit tests and 3 Playwright browser flows pass, including expanded/compact total entry and the
  existing sale → refund → backup → restore flow. No database schema changes. See `docs/release-5.2.0-ar.md`.

## What's new in 5.1.2

- **Verified, automatic backups:** every snapshot is integrity-checked and table-checked before it is accepted; daily
  automatic backups are on by default; closing a shift writes a `shift-*` backup; the newest snapshot is re-verified at
  most once a month; failed automatic backups never prune older good copies.
- **Restore preview + dashboard status:** Restore shows a read-only preview (integrity, products, invoices, customers,
  users, shifts, latest invoice) before the confirmation; the dashboard shows whether the newest backup is fresh with a
  one-click **Back up now** action.
- **Server hardening:** migrations + `_migrations` bookkeeping commit atomically; opening-stock validates unit factors
  before writing any supplier/category/product; SYP cheques check their USD amount against the latest rate (±10%);
  a debt-collection retry that succeeds clears the stale error.
- **One UI kit:** the legacy `components/ui.tsx` was folded into `components/kit` and removed.
- **Small UX wins:** `?` opens a keyboard-shortcut cheat sheet; the sidebar shows a low-stock badge; POS remembers the
  last sale currency per device.
- **Browser E2E:** Playwright smoke test (Edge) covers login → shortcut sheet → POS sale → refund → shift close →
  automatic `shift-*` backup → restore preview → real restore → re-login and data check; runs in the release workflow.
- Installer still needs an Authenticode certificate for SmartScreen — see `docs/CODE_SIGNING.md`.

## What's new in 5.1.1

- **Security and correctness hardening:** API paths are normalized once and shared by the router, route matching and
  permission checks, so repeated or trailing slashes can no longer bypass authorization; authentication fails closed;
  request bodies are size-limited; backend file/path checks are tightened.
- **Atomic accounting:** cheque status changes, purchase edits/deletes and supplier-payment voids now commit in the
  same transaction as their general-ledger postings/reversals — a failed posting can no longer leave a half-applied change.
- **Safer backup restore:** a restore swaps in the validated database through a staged rename and falls back to the
  pre-restore safety copy (and a usable handle) if anything fails; backup path validation is stricter.
- **POS and inventory fixes:** held-cart customer carry-over and resume, discount-rate regression, opening-stock
  import matching for products still pending insertion, and a cleaner sales chart.
- **UI cleanup on the 5.1.0 design system:** removed the unused Alexandria font dependency and simplified the lock
  screen, appearance tab, dashboard/accounting overview and shared kit surfaces.
- **Development:** `npm run dev` / `preview` now proxy `/api` to the local server, and `tauri dev` builds the UI and
  server before launching. The stale committed updater feed is removed (it is generated by the release workflow only).
- No database schema changes or migrations; existing data and settings are untouched. See `docs/release-5.1.1-ar.md`.

## What's new in 5.1.0

- **Unified visual system across every screen:** one navy accent (light/dark), neutral gray surfaces, separate
  success/warning/danger colors, IBM Plex Sans Arabic bundled at 400/500/600, four text sizes (12/14/16/24),
  one control radius (6px) and one card radius (12px), 16px Lucide icons at 1.75 stroke, a single spacing scale,
  and flat surfaces with a single overlay shadow only on modals/drawers/popovers.
- **Shared components updated:** Button (primary/secondary/danger + clear hover/focus/disabled/loading states),
  Card, Modal, Drawer (logical inline-start side), Input/Select/Textarea (hover/focus/disabled/loading),
  Field, Badge, Segmented, Switch, StatCard, PageHeader, EmptyState, Skeleton, Sidebar and Topbar.
- **POS redesigned** on the shared tokens: flat product cards, neutral category chips, shared cart controls,
  overflow scroll cue, consistent payment/discount/customer/held-carts modals.
- **All other screens passed through the same tokens:** dashboard, sales, customers, products, inventory,
  stocktakes, purchases, accounting, reports, shifts, expenses, promotions, settings, customer display,
  login/lock/splash, plus standardized tables (sticky header, 44px rows, tabular numbers) and full RTL/LTR
  logical properties. Category color injection removed from UI; category data untouched.
- **Themes unified:** the five stored theme ids keep working but resolve to the same navy light/dark palette;
  Settings → Appearance now shows light/dark/system plus the single palette preview.
- **Exports everywhere (Arabic-safe):** CSV exports now carry a UTF-8 BOM so Arabic opens correctly in Excel on
  Windows; every detailed report and the inventory statement export to CSV, Excel (.xlsx) and PDF; the audit log
  exports to CSV/Excel/PDF; Settings → Data can export all datasets as one multi-sheet Excel workbook or a
  summary PDF, or export any single dataset as CSV/Excel/PDF.
- **Website refreshed:** new app screenshots, simplified hero with real captures (decorative mockups removed),
  version and download metadata.
- No logic, calculation, database or migration changes. See `docs/release-5.1.0-ar.md`.

## What's new in 5.0.0

- **Advanced accounting suite:** AR/AP aging with payment terms and credit limits, purchase VAT + tax report,
  bank reconciliation, 30/60/90-day cash-flow forecast, FIFO / weighted-average inventory valuation, warehouses
  with transfers, cost centers, budgets vs. actual, payroll (post/reverse, drawer-aware), scheduled backups with
  optional cloud-synced folder mirror, and accounting period lock after closing.
- **Accounting completeness:** restored Customers page with credit sales (آجل), detailed customer/supplier
  statements, receipt & payment vouchers, opening entry, closing accounts, hierarchical chart of accounts (45
  accounts), item/category tree, detailed inventory statement, cash-in-drawer-now widgets, and display of
  Turkish lira removed (USD and SYP remain).
- **Fixes:** complete data-reset cleanup, credit-sale AR party tagging, debt collection through receipt vouchers,
  supplier payments / vouchers / payroll reflected in shift drawer expectations, inventory statement timezone
  dates, trial balance labels and balance checks.
- **Website:** bilingual Cloudflare Pages landing/download page in `website/`.
- See `docs/release-5.0.0-ar.md` for the full Arabic release notes. Database migrations 0020–0021 are additive.

## What's new in 4.0.2

- Unified typography: all headings, body text, tables, modals and the printed PDF user guide now use
  **IBM Plex Sans Arabic** (`IBM Plex Sans` fallback); the Alexandria heading font was removed.
- UI layout, colours, FOREST MIST themes and all features are unchanged from 4.0.1. No database changes.
- See `docs/release-4.0.2-ar.md`.

## What's new in 4.0.1

- Closing the desktop window (X / Alt+F4) now always asks for confirmation: a simple "Close the program?" dialog,
  or the stronger shift-open guard when a shift is still open.
- No more black `cmd`/Node console window on launch (the bundled server is spawned with `CREATE_NO_WINDOW`).
- In-app updates no longer hit a "Retry" file-lock prompt: the Node sidecar is bound to a Windows
  kill-on-close job object, so it terminates instantly when the shell exits for the installer; the process
  watchdog fallback was also sped up to 400 ms. No database changes in 4.0.1.
- See `docs/release-4.0.1-ar.md`, and the complete Arabic user manual in [`docs/USER-GUIDE-ar.md`](docs/USER-GUIDE-ar.md) (printable PDF: [`docs/USER-GUIDE-ar.pdf`](docs/USER-GUIDE-ar.pdf)).

## What's new in 4.0

- **Selectable themes (Settings → Appearance)**: five complete light/dark palettes — Forest Mist (default),
  Dune, Oasis, Damask, Slate — plus Light / Dark / Follow-system mode, instant apply, per-device persistence,
  and pre-paint boot application. Available to every signed-in user.
- **Complete accounting suite** under a new **Accounting** page (owner + manager):
  - 33-account seeded chart of accounts with custom accounts, system-account protections, and balances.
  - Automatic double-entry posting for sales, refunds, purchases, purchase returns, supplier payments,
    expenses, cash movements, inventory adjustments and opening balances — with historical backfill on first open
    and idempotent sync.
  - Manual journal entries with multi-line dynamic form, party tagging, balance validation and reversals.
  - Financial reports: Trial Balance, General Ledger, Income Statement, Balance Sheet, Cash Flow, plus a
    summary dashboard — all printable.
  - Receivables & payables by party (customers/suppliers).
  - Cheques module (incoming/outgoing, statuses pending → deposited → cleared/bounced/cancelled) with automatic
    bank/AR/AP entries and reversal on bounce.
  - Fixed assets with straight-line monthly depreciation runs, accumulated depreciation and automatic entries.
  - New `accounting_view` / `accounting_manage` permissions (manager + owner), audit logging for every mutation.
- See `docs/release-4.0.0-ar.md` for the full Arabic release notes.

## What's new in 3.0

- **Direct ESC/POS printing**: print receipts and X/Z shift reports straight to a network (TCP 9100)
  or Windows USB thermal printer with Arabic shaping (CP1256/UTF-8), auto-open the cash drawer,
  print copies, and print a test receipt — configured in Settings → Printers.
- **Labels studio**: print product labels, shelf labels, and price tags from Products with
  product/shelf templates, EAN-13/CODE128 barcodes, three-currency prices, copies, and custom sizes.
- **Stocktake sessions**: barcode scanning, blind counts, manual counting, progress tracking,
  variance review/approval, and persistent count results.
- **X/Z shift reports & cash movements**: full report builder and printable/ESC-POS reports,
  pay-in/pay-out/drop/no-sale movements with drawer validation, blind shift close, and cash
  denomination settings.
- **Users, roles & permissions**: owner/manager/cashier/stockkeeper roles, per-user discount limits,
  manager approval PINs for over-limit discounts and refunds, UI + API permission enforcement, and a
  full audit log with filters and CSV export.
- **Promotions engine**: percent-off, fixed amount-off, and buy-X-get-Y offers targeting all products,
  a product, or a category with optional schedules; best offer per line is applied automatically in POS;
  retail/wholesale pricing mode.
- **Inventory intelligence**: reorder suggestions (with one-click new purchase order deep link),
  dead stock, and inventory-age reports with CSV exports.
- **Purchasing upgrades**: landed-cost allocation (by value or quantity), purchase returns with
  printable debit notes and stock/balance adjustments, and a supplier price comparison tab.
- **Multi-currency selling**: split payments across USD/TL/SYP on one invoice, optional fixed TL/SYP
  product prices, configurable rounding steps, and dual-currency price display on POS cards.
- **Customer display, product images, receipt sharing**: a live second-screen customer display,
  product images stored in SQLite with upload/resize/remove, QR codes on receipts, and copy-text /
  WhatsApp receipt sharing.
- **FOREST MIST identity**: new monochromatic navy palette (`#001b2e`, `#1d3f58`, `#537692`,
  `#b3cde4`, `#eef3f9`), new logo, regenerated app icons, and re-themed light/dark UI, PDFs, and printouts.

See `docs/release-3.0.0-ar.md` for the full Arabic release notes.

## What's new in 2.1

- Standalone **Expenses** page under Management (period filter, totals, full history, add/void).
- POS polish: cost price ("رأس المال") shown directly on product cards, in-cart count badge at full stock,
  currency symbol hides while typing exchange rates, original unit names restored (دستة / سيريه / كرت).
- Receipt: print the on-screen receipt, download a WYSIWYG PDF of the same receipt, show the
  «نقطة البيع والمخزون» tagline, and use «البائع» instead of «الكاشير».
- Removed the customers & loyalty feature set (customers page, POS customer picker, points/credit/debt,
  loyalty settings tab) and removed the initials avatar next to the cashier name.
- Unit names restored to the original shop wording: قطعة · دستة · طقم · سيريه · كيلوغرام · كرت.

## What's new in 2.0

- Redesigned interface in an indigo/slate/amber identity (later replaced by FOREST MIST in 3.0) with logo, light + dark themes,
  smooth animations, full Arabic (RTL) / English (LTR) support, command palette (`Ctrl+K`) and PIN lock.
- **Dashboard**: today's sales/profit/orders, 14-day performance chart, payment breakdown, top sellers,
  low-stock alerts, recent invoices and inventory values.
- **POS**: split payments across cash, ShamCash (receipt number + duplicate warning), card, wallet,
  credit (customer debt) and loyalty points; invoice discounts (% or fixed); tax inclusive/exclusive;
  held carts; customers; suggested sale prices with manual-price floor; multi-unit selling; receipts
  (80 mm print + Arabic-aware PDF).
- **Customers & loyalty**: profiles, points earn/redeem, credit sales, debt collection, CSV export.
- **Products & inventory**: barcodes with EAN-13 generator, category colors/icons, favorites, per-product
  tax and low-stock thresholds, full stock movement ledger, count/damage/opening adjustments.
- **Purchasing**: purchase orders with full/partial receiving, legacy purchase invoices with edit/delete
  audit, supplier payment vouchers, supplier directory, opening-stock Excel paste import.
- **Sales & returns**: searchable invoice history, full detail drawer, partial/full returns with refund
  method (cash, ShamCash, card, wallet, store credit), restock option and loyalty-points reversal.
- **Reports & expenses**: period overview with profit/margin, charts for sales, categories, payment methods
  and busy hours; detailed legacy reports with CSV/PDF export; drawer expenses deducted from profit.
- **Shifts**: per-currency (USD/TL/SYP) opening floats, live expected cash + ShamCash, close with counted
  cash/ShamCash and variance tracking, expenses deducted, full history.
- **Settings**: store profile, daily exchange rates, tax, loyalty, PIN lock, database info, backups,
  CSV exports, guarded data reset, automatic update checks.

### Your existing data is safe

All 4.0 database changes are **additive migrations** (`0018`–`0019`) on top of 3.0's `0014`–`0017`.
Before applying any pending migration to an existing database the server automatically writes a full
snapshot to `backups/pre-migration-<timestamp>.db`. Existing sales, refunds, purchases, shifts,
expenses, users, settings and product images keep working unchanged; the new accounting tables start
empty (plus the 33 seeded system accounts) and historical documents backfill automatically into
journal entries on first open / sync.

## Run it

```powershell
npm install
npm test          # unit suite (vitest)
npm run build     # UI -> dist/
npm run server:build   # bundle the local server
npm run local     # serve http://127.0.0.1:8787
```

The API server is a separate process. `npm run dev` and `npm run preview` serve the UI
only; both proxy `/api` to `http://127.0.0.1:8787`, so start the API alongside them:
`npm run server:build` once, then `node server/dist/main.mjs` in another terminal.
`npm run local` does both (it rebuilds the server and serves UI + API on port 8787).

First sign-in: `Ahmad` / `Ahmad123##` — change it in Settings → Security on first run.

Desktop shell (dev): `npm run app` (builds the UI and server first, then launches Tauri)
· Installer: `npm run app:build`.

Integration checks:

```powershell
npm run server:build
node tests/integration/v2-api.mjs   # legacy REST flow on a temporary database
node tests/integration/v3-api.mjs   # all v3 features end-to-end (fake TCP ESC/POS printer included)
node tests/integration/v4-api.mjs   # themes permissions + full accounting suite end-to-end
```

## Where the data lives

- Development: `data\barhomnz.db`
- Installed app: `%APPDATA%\com.barhomnz.pos\barhomnz.db`
- Backups: the `backups` folder next to that database (shown in Settings)

## Layout

```
src/        React 19 + Tailwind v4 UI (pages, kit components, i18n v2 strings, libs, store)
server/     Node sidecar: main.mjs, routes.mjs, sqlite.mjs, api/**
shared/     money, validation, types, CSV
migrations/ SQLite schema (0001..0024, additive)
src-tauri/  Tauri shell (Rust)
tests/      unit (vitest), integration (REST), legacy API scripts
website/    static bilingual landing/download page for Cloudflare Pages
docs/       runbooks, client guide, release notes (see docs/release-5.3.3-ar.md)
```

## Releases

Push a tag (`v5.3.3`) — `.github/workflows/release.yml` builds the signed Windows installer on GitHub
Actions and publishes `latest.json`, which the app polls for updates.

# Barhomnz برهومنز — v2.0

نظام نقطة بيع وإدارة مخزون متكامل لمتجر الأدوات المنزلية، يعمل بالكامل على جهاز واحد دون إنترنت:
نافذة Tauri + خادم محلي + قاعدة بيانات SQLite واحدة.

A complete offline point-of-sale and inventory desktop app for a household-goods shop.
Runs entirely on one Windows machine — Tauri window, bundled local Node server, one SQLite file.
No cloud account, no deploy, no network calls.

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

- Redesigned interface in Barhomnz's indigo/slate/amber identity with logo, light + dark themes,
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

All 2.0 database changes are **additive migrations** (`0011`–`0013`). Before applying any pending
migration to an existing database the server automatically writes a full snapshot to
`backups/pre-migration-<timestamp>.db`. Existing sales, refunds, purchases, shifts, expenses, users and
settings keep working unchanged; new columns default to neutral values (tax 0, no points, etc.).

## Run it

```powershell
npm install
npm test          # unit suite (vitest)
npm run build     # UI -> dist/
npm run server:build   # bundle the local server
npm run local     # serve http://127.0.0.1:8787
```

First sign-in: `Ahmad` / `Ahmad123##` — change it in Settings → Security on first run.

Desktop shell (dev): `npm run app` · Installer: `npm run app:build`.

Integration checks:

```powershell
npm run server:build
node tests/integration/v2-api.mjs   # full REST flow on a temporary database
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
migrations/ SQLite schema (0001..0013, additive)
src-tauri/  Tauri shell (Rust)
tests/      unit (vitest), integration (REST), legacy API scripts
docs/       runbooks, client guide, release notes (see docs/release-2.0.0-ar.md)
```

## Releases

Push a tag (`v2.0.0`) — `.github/workflows/release.yml` builds the signed Windows installer on GitHub
Actions and publishes `latest.json`, which the app polls for updates.

# Barhomnz برهومنز

نظام نقطة بيع وإدارة مخزون لمتجر أدوات منزلية، يعمل بالكامل على جهاز واحد
دون إنترنت: نافذة Tauri + خادم محلي + قاعدة بيانات SQLite.

A point-of-sale and inventory app for a household-goods shop. It runs
entirely offline on one Windows machine — Tauri window, local server, one
SQLite file. No cloud account, no deploy, no network calls.

## What it does

- **POS**: product grid + sticky ticket, Cash or ShamCash (receipt number
  required), USD pricing with daily TL/SYP rates, per-ticket discount.
- **Inventory**: SKUs, bins, reorder points, reason-logged stock adjustments,
  bulk opening-stock import pasted from Excel.
- **Purchasing**: suppliers, purchase receiving (stock in, latest cost),
  receipts history and detail.
- **Shifts**: open/close with per-currency cash + ShamCash reconciliation.
- **Reports**: daily sales, profit, top sellers, stock, low stock, shift
  reconciliation, purchase history — CSV and PDF.
- **Receipts**: 80mm thermal print and Arabic-aware PDF.
- **Backups**: local database snapshots with guarded restore.
- **Arabic/English UI** with full RTL.

## Run it

```powershell
npm install
npm test          # unit suite
npm run build     # UI -> dist/
npm run local     # bundle the server and serve http://127.0.0.1:8787
```

First sign-in: `Ahmad` / `Ahmad123##` — change it in Settings on first run.

Desktop shell (dev): `npm run app` · Installer: `npm run app:build`.

## Where the data lives

- Development: `data\barhomnz.db`
- Installed app: the Windows app-data folder for `com.barhomnz.pos`
- Backups: the `backups` folder next to that database (shown in Settings)

## Layout

```
src/        React UI (pages, components, i18n, lib)
server/     Node sidecar: main.mjs, routes.mjs, sqlite.mjs, api/**
shared/     money, validation, types, CSV
migrations/ SQLite schema
src-tauri/  Tauri shell (Rust)
tests/      unit (vitest) and API suites
docs/       runbooks, client guide, release notes
```

## Releases

Push a tag (`v1.1.0`) — `.github/workflows/release.yml` builds the signed
Windows installer on GitHub Actions and publishes `latest.json`, which the
app polls for updates.

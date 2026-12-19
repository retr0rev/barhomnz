# Barhomnz 4.0 — Implementation Contract (Themes + Accounting Suite)

Owner-approved direction: **Themes** (selectable from Settings) + full **Accounting Suite** (double-entry GL with auto/manual journals, financial statements, receivables/payables, cheques, fixed assets), release **4.0.0**. Android discussion is deferred. Repo is clean at v3.0.0 (`42ba04f`, migrations 0001–0017, 645 unit tests, 280 legacy + 1357 v3 integration checks).

Global rules:
- All subagents MUST be dispatched explicitly on `opencode-go/deepseek-v4.1-flash`.
- Never touch the real `data/barhomnz.db` or `%APPDATA%` DB. Migrations are **purely additive** (`BEGIN IMMEDIATE` … `COMMIT`, no drops/rebuilds of existing tables). Keep every existing unit test and legacy API shape working; new DTO fields additive/optional; legacy `v2-api`/`v3-api` integration scripts must stay green.
- Base accounting currency = **USD** (all journal amounts are integer USD cents; existing system already converts every document to USD). No FX revaluation in 4.0; foreign-amount fields are memo only.
- Bilingual Arabic (RTL)/English (LTR), existing i18n pattern (`const ar = {...}; const en: typeof ar = {...}; export default {ar,en}`), `useI18n()` + `tr(areaStrings, lang)`. FOREST MIST palette via semantic tokens (themes extend `index.css`).
- `npx tsc --noEmit`, `npm test`, `npm run build`, `npm run server:build`, `node tests/integration/v2-api.mjs`, `node tests/integration/v3-api.mjs`, new v4 checks all green at the end. No git commits by agents.

---

## Part A — Themes (Appearance tab)

### Requirements
- Settings gets a new **Appearance / المظهر** tab (`appearance`) visible to **every signed-in user** (permission `null`, like Security). SettingsPage `SECTION_KEYS` order: add `'appearance'` after `'store'` (visible; if hidden impossible). Default tab unchanged (`store` for `settings_manage`, else `security`). Deep-link `#/settings?section=appearance` works.
- **5 curated themes** (`ThemeId`): `forest-mist` (default, current v3 navy), `dune` (warm sand), `oasis` (calm green), `damask` (burgundy), `slate` (neutral gray). Each has a complete light and dark token palette.
- **Mode** (`ThemeMode`): `light` | `dark` | `system` (follows `prefers-color-scheme`, live updates). Existing Topbar quick toggle remains working: flips resolved light/dark and sets explicit mode.
- Preference is **per device**: `localStorage` keys `barhomnz-theme-id` and `barhomnz-theme-mode` (keep writing legacy resolved `barhomnz-theme` = `'light'|'dark'` for compatibility; read existing key as fallback mode when new key absent). Apply `<html data-theme="<id>">` + `<html class="dark">`; update `public/boot.js` to apply theme id/mode before first paint (no flash) alongside existing language boot.
- `src/lib/themes.ts` (new): `THEME_IDS`, `ThemeId`, `ThemeMode`, `THEME_META` (`{id, nameAr, nameEn, descriptionAr, descriptionEn, swatches: string[]}`), `DEFAULT_THEME_ID='forest-mist'`, `THEME_ID_STORAGE_KEY`, `THEME_MODE_STORAGE_KEY`, `readStoredTheme`, `readStoredThemeMode`, `resolveIsDark(mode)`, `applyThemeToDom(id, mode)` (sets dataset.theme, classList dark, legacy key), maybe `initThemeFromStorage()`. Unit-testable in jsdom (`tests/unit/themes.test.ts`).
- Store (`src/store/useAppStore.ts`): keep existing `theme: 'light'|'dark'` (resolved) and `toggleTheme()` working; add `themeId`, `themeMode`, `setThemeId(id)` (persists + applies + state), `setThemeMode(mode)` (persists + resolves + applies + state). Initial values read from storage. On mode `system`, subscribe to `matchMedia('(prefers-color-scheme: dark)')` change while app runs (App or store helper) to update resolved theme. `toggleTheme` writes mode explicitly and legacy key.
- CSS (`src/index.css`): all theme tokens become per-theme:
  - Add variables used by patterns/shadows: `--hero-glow`, `--sidebar-glow`, `--shadow-rgb` (space-separated RGB triplet). `.hero-pattern` radial accent uses `var(--hero-glow)` (no literal amber); `.sidebar-pattern` uses `var(--sidebar-glow)`; `--shadow-card/raised/pop/soft/lift` derive from `rgb(var(--shadow-rgb) / …)` or equivalent.
  - Blocks: `:root, :root[data-theme='forest-mist'] { …light forest tokens incl existing danger/success/warning + new vars }`, `.dark, .dark[data-theme='forest-mist'] { …dark forest }`, plus `:root[data-theme='dune']` / `.dark[data-theme='dune']` etc for each theme (dark blocks after light; specificity `:root[data-theme='x']` and `.dark[data-theme='x']` so dark always wins when `.dark` present). Keep semantic danger/success/warning consistent readable values.
  - Ensure every existing token is defined in every theme: `--bg --surface --surface-2 --ink --muted --line --brand --brand-strong --brand-soft --brand-ink --accent --accent-soft --danger --danger-soft --success --success-soft --warning --warning-soft --info --info-soft --sidebar --sidebar-ink --sidebar-muted --sidebar-active --ring --hero-from --hero-to --shadow-soft --shadow-lift --shadow-rgb --hero-glow --sidebar-glow --scroll-thumb`.
  - Suggested palettes (agent finalizes exact harmonious shades, verify contrast AAA-ish for body text / AA for muted):
    * **dune**: primary `#7a5230` / strong `#4e341f`; bg `#f7f2e8`; surface `#fffdf9`; ink `#2b2116`; accent `#b07a45`; line `#dfd1b8`; sidebar `#2e2218`; active `#5b3f28`. Dark: deep `#1c1510`, surface `#261c15`, brand `#d9a96b`, ink `#f3e9dc`.
    * **oasis**: primary `#1f6b4a` / strong `#0d3a27`; bg `#eef5ef`; ink `#0f2418`; accent `#4d8b6a`; line `#b9d6c1`; sidebar `#0c2a1c`; active `#1f5a40`. Dark: `#081a12`, surface `#0f261b`, brand `#7cc79f`, ink `#e8f4ec`.
    * **damask**: primary `#7a2635` / strong `#521724`; bg `#f8eff0`; ink `#2c1419`; accent `#a24a58`; line `#e3c5c9`; sidebar `#2c1017`; active `#6b2130`. Dark: `#1d0b0f`, surface `#2a1218`, brand `#e392a0`, ink `#f6e9eb`.
    * **slate**: primary `#33495e` / strong `#1b2a3a`; bg `#f4f6f8`; ink `#1a242f`; accent `#5f7d97`; line `#cdd7e1`; sidebar `#1b2733`; active `#3a5066`. Dark: `#0f151c`, surface `#162029`, brand `#9fb6c9`, ink `#e9eff5`.
- `src/components/settings/AppearanceTab.tsx` (new): mode segmented control (فاتح / داكن / حسب النظام — Light / Dark / System) with icons (Sun/Moon/Monitor), theme grid of 5 preview cards (mini browser mockup using inline swatch colors from `THEME_META`: sidebar strip, card surface, brand button/accents; localized name/description; radio/aria-pressed/aria-checked; active ring + check icon; click applies instantly via store), note "يُطبَّق المظهر فوراً ويُحفظ على هذا الجهاز" / "Applies instantly and is saved on this device". Palette tokens for the settings UI itself. i18n keys added in `src/i18n/v2/settings.ts` (`tabs.appearance` + `appearance` section ar/en parity). Icons: `Palette`/`Sun`/`Moon`/`Monitor`/`Check`.
- Ownership THEME agent: `src/index.css`, `public/boot.js`, `src/lib/themes.ts`, `src/store/useAppStore.ts`, `src/pages/SettingsPage.tsx`, `src/components/settings/AppearanceTab.tsx`, `src/i18n/v2/settings.ts`, `tests/unit/themes.test.ts`. Do not touch other files. (SettingsPage may also later be touched? Accounting does not touch SettingsPage.)

---

## Part B — Accounting Backend (migrations, posting engine, APIs)

### Migrations

**`migrations/0018_accounting.sql`**
```sql
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL CHECK(length(trim(code)) > 0),
  name_ar TEXT NOT NULL CHECK(length(trim(name_ar)) > 0),
  name_en TEXT NOT NULL CHECK(length(trim(name_en)) > 0),
  type TEXT NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  parent_id INTEGER REFERENCES accounts(id),
  system_key TEXT,
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE UNIQUE INDEX idx_accounts_code_nocase ON accounts(code COLLATE NOCASE);
CREATE UNIQUE INDEX idx_accounts_system_key ON accounts(system_key) WHERE system_key IS NOT NULL;
CREATE INDEX idx_accounts_parent ON accounts(parent_id);
CREATE INDEX idx_accounts_type ON accounts(type);

CREATE TABLE journal_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_no TEXT NOT NULL UNIQUE,
  entry_date TEXT NOT NULL CHECK(length(entry_date) = 10),
  description TEXT NOT NULL CHECK(length(trim(description)) > 0),
  note TEXT,
  source_type TEXT,
  source_id INTEGER,
  source_ref TEXT,
  reverses_entry_id INTEGER REFERENCES journal_entries(id),
  voided_by_entry_id INTEGER REFERENCES journal_entries(id),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_journal_entries_date ON journal_entries(entry_date, id);
CREATE INDEX idx_journal_entries_source ON journal_entries(source_type, source_id);
CREATE UNIQUE INDEX idx_journal_entries_active_source
  ON journal_entries(source_type, source_id)
  WHERE source_type IS NOT NULL AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL;

CREATE TABLE journal_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  debit_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (debit_usd_cents >= 0),
  credit_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_usd_cents >= 0),
  memo TEXT,
  party_type TEXT CHECK (party_type IS NULL OR party_type IN ('customer','supplier','other')),
  party_id INTEGER,
  party_name TEXT,
  currency TEXT CHECK (currency IS NULL OR currency IN ('USD','TL','SYP')),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR amount_minor >= 0),
  CHECK ((debit_usd_cents > 0 AND credit_usd_cents = 0) OR (credit_usd_cents > 0 AND debit_usd_cents = 0))
);
CREATE INDEX idx_journal_lines_entry ON journal_lines(entry_id);
CREATE INDEX idx_journal_lines_account ON journal_lines(account_id, entry_id);
CREATE INDEX idx_journal_lines_party ON journal_lines(party_type, party_name);
```
Then seed system accounts (`INSERT OR IGNORE`; `is_system=1`, `active=1`, unique codes/system_keys):
| code | name_ar | name_en | type | system_key |
|---|---|---|---|---|
| 1000 | النقدية بالدرج | Cash on hand | asset | cash |
| 1010 | شام كاش | ShamCash wallet | asset | shamcash |
| 1020 | البنك والبطاقات | Bank & cards | asset | bank |
| 1030 | المحافظ الإلكترونية | E-wallets | asset | wallet |
| 1040 | الخزنة | Safe | asset | safe |
| 1100 | الذمم المدينة (العملاء) | Accounts receivable | asset | ar |
| 1200 | المخزون | Inventory | asset | inventory |
| 1300 | الأصول الثابتة | Fixed assets | asset | fixed_assets |
| 1390 | مجمع إهلاك الأصول الثابتة | Accumulated depreciation | asset | accum_depreciation |
| 2100 | الذمم الدائنة (الموردون) | Accounts payable | liability | ap |
| 2200 | ضريبة المبيعات المستحقة | Sales tax payable | liability | tax_payable |
| 2300 | تكاليف ومستحقات أخرى | Accrued liabilities | liability | accrued_liabilities |
| 2400 | أرصدة العملاء | Store credit | liability | store_credit |
| 3100 | رأس المال | Capital | equity | capital |
| 3200 | الأرباح المحتجزة | Retained earnings | equity | retained_earnings |
| 3300 | جاري المالك | Owner current account | equity | owner_current |
| 3900 | الأرصدة الافتتاحية | Opening balance equity | equity | opening_equity |
| 4000 | إيرادات المبيعات | Sales revenue | revenue | sales_revenue |
| 4010 | مرتجعات المبيعات | Sales returns | revenue | sales_returns |
| 4020 | خصومات المبيعات | Sales discounts | revenue | sales_discounts |
| 4900 | إيرادات أخرى | Other income | revenue | other_income |
| 5000 | تكلفة المبيعات | Cost of goods sold | expense | cogs |
| 5100 | إيجار | Rent expense | expense | exp_rent |
| 5110 | رواتب وأجور | Salaries & wages | expense | exp_salaries |
| 5120 | كهرباء وماء | Utilities | expense | exp_utilities |
| 5130 | نقل وشحن | Transport & delivery | expense | exp_transport |
| 5140 | صيانة وإصلاحات | Maintenance & repairs | expense | exp_maintenance |
| 5150 | مستلزمات ونظافة | Supplies & cleaning | expense | exp_supplies |
| 5160 | تسويق وإعلان | Marketing & advertising | expense | exp_marketing |
| 5170 | مصروفات متنوعة | Other expenses | expense | exp_other |
| 5180 | فروقات وتسويات المخزون | Inventory adjustments | expense | inventory_adjustments |
| 5190 | إهلاك الأصول الثابتة | Depreciation expense | expense | depreciation_expense |
| 5200 | عجز وزيادة الصندوق | Cash over & short | expense | cash_over_short |

**`migrations/0019_cheques_fixed_assets.sql`**
```sql
CREATE TABLE cheques (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cheque_no TEXT NOT NULL CHECK(length(trim(cheque_no)) > 0),
  direction TEXT NOT NULL CHECK (direction IN ('incoming','outgoing')),
  party_type TEXT NOT NULL DEFAULT 'other' CHECK (party_type IN ('customer','supplier','other')),
  party_name TEXT NOT NULL CHECK(length(trim(party_name)) > 0),
  bank_name TEXT,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD','TL','SYP')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  amount_usd_cents INTEGER NOT NULL CHECK (amount_usd_cents > 0),
  due_date TEXT NOT NULL CHECK (length(due_date) = 10),
  issue_date TEXT CHECK (issue_date IS NULL OR length(issue_date) = 10),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','deposited','cleared','bounced','cancelled')),
  notes TEXT,
  reference TEXT,
  created_by TEXT,
  cleared_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_cheques_due ON cheques(due_date, id);
CREATE INDEX idx_cheques_status ON cheques(status, direction);

CREATE TABLE fixed_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT,
  name_ar TEXT NOT NULL CHECK(length(trim(name_ar)) > 0),
  name_en TEXT NOT NULL CHECK(length(trim(name_en)) > 0),
  category TEXT,
  purchase_date TEXT NOT NULL CHECK(length(purchase_date) = 10),
  cost_usd_cents INTEGER NOT NULL CHECK(cost_usd_cents > 0),
  salvage_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK(salvage_usd_cents >= 0 AND salvage_usd_cents <= cost_usd_cents),
  useful_life_months INTEGER NOT NULL CHECK(useful_life_months > 0 AND useful_life_months <= 1200),
  accumulated_depreciation_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK(accumulated_depreciation_usd_cents >= 0),
  funding_account_id INTEGER NOT NULL REFERENCES accounts(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disposed')),
  notes TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_fixed_assets_status ON fixed_assets(status, id);

CREATE TABLE fixed_asset_depreciations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
  period TEXT NOT NULL CHECK(length(period) = 7),
  amount_usd_cents INTEGER NOT NULL CHECK(amount_usd_cents > 0),
  journal_entry_id INTEGER REFERENCES journal_entries(id),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (asset_id, period)
);
CREATE INDEX idx_fixed_asset_dep_asset ON fixed_asset_depreciations(asset_id, period);
```

### Posting engine — `server/accounting/posting.ts` (A1)
Shared exports (exact signatures):
```ts
export interface PostingLineInput {
  accountId: number; debitUsdCents?: number; creditUsdCents?: number; memo?: string | null;
  partyType?: 'customer'|'supplier'|'other'|null; partyId?: number|null; partyName?: string|null;
  currency?: 'USD'|'TL'|'SYP'|null; amountMinor?: number|null;
}
export interface CreateJournalEntryInput {
  entryDate: string; description: string; note?: string|null;
  sourceType?: string|null; sourceId?: number|null; sourceRef?: string|null;
  reversesEntryId?: number|null; createdBy?: string|null; lines: PostingLineInput[];
}
export async function createJournalEntry(db: DatabaseHandle, input: CreateJournalEntryInput): Promise<{ id: number; entryNo: string }>;
export async function postSource(db: DatabaseHandle, sourceType: string, sourceId: number, opts?: { createdBy?: string | null }): Promise<number | null>;
export async function reverseEntry(db: DatabaseHandle, entryId: number, opts?: { date?: string; reason?: string; createdBy?: string | null }): Promise<number | null>;
export async function reverseSource(db: DatabaseHandle, sourceType: string, sourceId: number, opts?: { date?: string; reason?: string; createdBy?: string | null }): Promise<number | null>;
export async function repostSource(db: DatabaseHandle, sourceType: string, sourceId: number, opts?: { createdBy?: string | null }): Promise<number | null>;
export async function syncAccounting(db: DatabaseHandle, opts?: { createdBy?: string | null }): Promise<{ posted: number; skipped: number }>;
export async function systemAccountId(db: DatabaseHandle, systemKey: string): Promise<number>;
export async function todayStoreDate(db: DatabaseHandle, timeZone?: string | null): Promise<string>;
```
Rules:
- `createJournalEntry`: validate `entryDate` `/^\d{4}-\d{2}-\d{2}$/` and real calendar date (reuse/implement UTC `Date` roundtrip check); description trimmed 1..300; lines >= 2; each line exactly one of debit/credit integer > 0 (safe ints) and the other 0 omitted; all accounts exist and `active=1` (else error with `code:'ACCOUNT_NOT_FOUND'|'ACCOUNT_INACTIVE'` — define simple `AccountingError extends Error { code, status, details? }` export); total debit === total credit and > 0; sum safe ints; source uniqueness handled by partial index (on conflict return existing? createJournalEntry should throw or postSource checks active existing first; for explicit manual entries no source).
- Entry number after insert: insert with temp unique value then `UPDATE journal_entries SET entry_no = 'JE-' || replace(entry_date,'-','') || '-' || printf('%06d', id) WHERE id = ?`, return `{id, entryNo}`. Run entry + lines in one transaction (`db.exec('BEGIN IMMEDIATE')`/`COMMIT`/`ROLLBACK` or `db.batch` careful sync API; note posting may be called while handler has no open transaction — hooks must call AFTER db.batch/commit).
- `postSource`: source types & deterministic builders (all lines USD cents integers; aggregate lines by accountId+party to keep entries tidy; drop zero lines; if no non-zero lines return null without creating entry; if active normal entry exists (`source_type=? AND source_id=? AND reverses_entry_id IS NULL AND voided_by_entry_id IS NULL`) return its id (idempotent)). Entry date/description/sourceRef per rules below; createdBy default null/'system'. Ignore/return null if source row missing or voided (supplier_payments voided_at not null, expenses voided_at not null, cash_movement kind no_sale).
- `reverseEntry(db, entryId, opts)`: load entry; if not found return null; if already `voided_by_entry_id` not null → return existing? Better return null/no-op; create reversal entry: swap each original line debit↔credit (same account, memo `عكس: ${original memo?}` keep party fields, carry currency/amount memo? optional), entryDate = opts.date valid or today store date, description `عكس القيد ${original.entry_no}${reason ? ' — '+reason : ''}`, sourceType `'reversal'`, sourceId = original.id, reversesEntryId = original.id, createdBy; in same transaction update original `voided_by_entry_id = reversalId`; return reversalId. Original/reversal both remain in DB; reports sum active (`voided_by_entry_id IS NULL`) only.
- `reverseSource`: find active normal entry for source; if none return null; call reverseEntry (keeping source_type untouched on old entry but old now voided).
- `repostSource`: reverseSource(active) then postSource (new normal; old voided frees unique index). If source row missing/voided and old active exists, only reverse. For purchase edit reversal date=opts date/today, new entry date = document's own date (so historical period updated and current balance correct).
- `syncAccounting(db)`: ensure opening cash entry? Implement:
   * **Opening capital/cash entry** (sourceType `'opening_balance'`, sourceId 1): only if no entry with source_type='opening_balance' AND no voided one? Once attempted (even zero?) mark? Could create only if earliest shift has non-zero opening floats converted. Compute earliest shift (`ORDER BY business_date ASC, id ASC LIMIT 1`) currency totals rows `shift_currency_totals.opening_float_minor`; for each currency: USD→amount; TL/SYP→convert using latest rate `effective_date <= shift.business_date` (else skip component) via `netUsdCentsFromPaymentMinor(minor, rateLike, currency)` (shared/money expects FxRate shape; construct `{unitsPerUsd}`? inspect netUsdCentsFromPaymentMinor signature in shared/money and server pricing for how rate passed; agent figures). Total opening cash C>0 → entry date = shift business_date or today? Use earliest shift business_date, description "الرصيد الافتتاحي للنقدية" / "Opening cash balance", lines Dr cash C, Cr opening_equity C, source_type 'opening_balance', source_id 1, source_ref 'OPENING'. Store by normal postSource path.
   * Then for each source type query rows with no active entry AND not voided where applicable, ordered by date/id, call postSource; count posted & skipped (skipped = conversions unavailable/zero-cost adjustment/unpostable). Idempotent; return counts. Types order: `purchase`, `purchase_return`, `sale`, `refund`, `supplier_payment`, `expense`, `cash_movement`, `inventory_adjustment`, `cheque_cleared` (only cheques status cleared/cleared_at not null with active? If cheque bounced, reverseSource already ran; sync should only post cheques whose `status='cleared'`), `fixed_asset`, `fixed_asset_depreciation`, `opening_balance`.
   * Note sync only posts missing active entries; it does not detect edits (hooks repost). For historical legacy DB at first accounting open, sync backfills all docs and opening cash.
- **Posting rules** (business dates: sale `business_date`; refund `business_date`; purchase `substr(received_at,1,10)`; purchase_return `business_date`; supplier_payment `substr(paid_at,1,10)`; expense `business_date`; cash_movement `business_date`; inventory_adjustment `substr(created_at,1,10)`; cheque cleared uses `cleared_at`/opts; fixed asset purchase_date; depreciation last day of period; opening balance earliest shift business_date). Descriptions bilingual Arabic (e.g. `فاتورة بيع ${receipt_no}`, `مرتجع بيع — فاتورة ${saleReceiptNo or refund.id}`, `فاتورة شراء ${invoice_ref||id} — ${supplierName}`, `مرتجع مشتريات ${return_no}`, `سند دفع مورد ${reference||id} — ${supplierName}`, `مصروف ${category}`, `حركة نقدية ${kind}`, `تسوية مخزون`, etc.), sourceRef = document number (receipt_no/invoice_ref/return_no/receipt/cheque_no/asset code/entry id). `created_by` actor from row or 'system'.
  1. **sale** (`server/api/sales.ts` hook after insert/batch success): load sale + lines + payment rows + shop? Methods payment accounts map: cash→cash, shamcash→shamcash, card→bank, wallet→wallet, credit→ar, points→sales_discounts (if usd>0); payment rows from `sale_payments` grouped by method: sum `usd_cents` per method; if no `sale_payments` rows: one row method=`sales.payment_method` (cash/shamcash), usd=`sales.net_usd_cents`. PaymentTotal = sum mapped payment USD. `tax = sales.tax_usd_cents`; `discount = sales.discount_usd_cents`; `net = sales.net_usd_cents`; COGS = Σ `sale_items.base_qty * unit_cost_usd_cents`; revenueGrossExTax = Σ `sale_items.net_ex_tax_usd_cents` (fallback `net_line_total_usd_cents`) + `discount` (equivalently `subtotal_usd_cents - tax` per pricing; verify equality in tests; use Σ netExTax + discount as source of truth for inclusive/exclusive consistency).
     Lines: Dr each payment account = amount (credit party customer? no party); Dr sales_discounts = discount (if >0); Dr cogs = COGS; Cr sales_revenue = revenueGrossExTax; Cr tax_payable = tax (if >0); Cr inventory = COGS; balance plug diff = paymentTotal - net: if diff >0 Cr cash_over_short (gain), if diff <0 Dr cash_over_short abs(diff). Check total Dr == total Cr; skip zero lines; if COGS=0 omit inventory/cogs lines.
  2. **refund** (`refunds.ts` hook): load refund + items. effective method = `COALESCE(refund_method, payment_method)` → account: cash→cash, shamcash→shamcash, card→wallet? map card→bank, wallet→wallet, credit→store_credit. `net = refunds.net_usd_cents` (tax-inclusive total refunded USD); `tax = refunds.tax_usd_cents`; `revenueContra = net - tax`; restockCost = Σ `refund_items.cost_usd_cents` where `restock=1`. Lines: Dr sales_returns = revenueContra (if >0); Dr tax_payable = tax (if >0); Cr paymentAccount = net; if restockCost>0 Dr inventory restockCost, Cr cogs restockCost. (Dr total = net- tax + tax + restock = net+restock; Cr = net+restock balanced). Party: if method credit → partyType 'customer', partyName sale.customer_name (if exists) on store_credit line & maybe; optional.
  3. **purchase** (`purchases.ts` hooks create post; patch repost after update; delete reverse after delete): load purchase + supplier name; total=total_cost_usd_cents; landed=landed_cost_usd_cents. Dr inventory total+landed; Cr ap total with partyType 'supplier', partyId supplier_id, partyName supplier name; Cr accrued_liabilities landed if >0.
  4. **purchase_return** (`purchaseReturns.ts` hook create): load return + supplier name; total=total_usd_cents; Dr ap total party supplier (partyId, partyName); Cr inventory total. Entry date business_date, ref return_no, desc `مرتجع مشتريات ${return_no}`.
  5. **supplier_payment** (`supplierPayments.ts` hook create post; delete void reverse after update): only voided_at IS NULL; load payment+supplier name; amount=amount_usd_cents; Dr ap amount party supplier; Cr payment account method (cash→cash, shamcash→shamcash; other methods fallback cash/bank mapping). Entry date substr(paid_at,1,10).
  6. **expense** (`expenses.ts` hook create post; delete void reverse): only voided_at IS NULL; load expense; amount=amount_usd_cents; Dr expense account `exp_${category}` (map all categories; fallback exp_other); Cr payment method account (cash→cash, shamcash→shamcash). Entry date business_date.
  7. **cash_movement** (`cashMovements.ts` hook create post): kind pay_in/pay_out/drop only (no_sale returns null); convert `amount_minor` in `currency` to USD cents using latest rate <= business_date (USD: same; TL/SYP: query exchange_rates `WHERE currency=? AND effective_date<=? ORDER BY effective_date DESC, id DESC LIMIT 1`; if none skip return null; convert using shared/money `netUsdCentsFromPaymentMinor` with rate row `{id, currency, effectiveDate, unitsPerUsd}`; if result <=0 skip). pay_in: Dr cash amt, Cr owner_current amt; pay_out: Dr owner_current, Cr cash; drop: Dr safe, Cr cash. Memo/reason in line memo, desc `حركة نقدية — ${kind} (${reason})`; ref reason or id.
  8. **inventory_adjustment**: rows from `inventory_movements` where `type='adjustment' AND qty_delta <> 0 AND COALESCE(reason,'') <> 'return_to_supplier' AND COALESCE(reference_type,'') <> 'purchase_return'`; cost = abs(qty_delta) * product.cost_usd_cents; skip if cost<=0. Counter: if reason='opening' OR note='opening stock' → account opening_equity (capital contribution for positive; negative debit opening_equity); else inventory_adjustments (expense account: for qty_delta>0 credit inventory_adjustments = gain; qty_delta<0 debit inventory_adjustments = loss). Dr/Cr Inventory accordingly. Entry date substr(created_at,1,10); desc `تسوية مخزون — ${product name} #${movement.id}`; sourceRef movement id string.
  9. **cheque_cleared** (cheques API): only when status='cleared'. Load cheque; amount=amount_usd_cents; incoming: Dr bank amount, Cr ar amount with partyType = (party_type==='supplier'?'supplier':party_type), partyName; outgoing: Dr ap amount party supplier (or partyType/partyName), Cr bank amount. Entry date `cleared_at` (YYYY-MM-DD) or today; desc `تحصيل شيك وارد رقم ${cheque_no} — ${party_name}` / `صرف شيك صادر رقم ${cheque_no} — ${party_name}`; ref cheque_no.
  10. **fixed_asset**: Dr fixed_assets cost_usd_cents; Cr funding account (validate funding account exists & active/non-system? allow any active account except maybe require asset/liability/equity; UI chooses asset accounts; backend validates account exists active and `type IN ('asset','liability','equity')` else 422 INVALID_FUNDING_ACCOUNT). Entry date purchase_date; desc `شراء أصل ثابت — ${name}`, ref code/id.
  11. **fixed_asset_depreciation**: source_id = depreciation row id; Dr depreciation_expense amount; Cr accum_depreciation amount; entry date = last day of period (`YYYY-MM` -> calendar last day); desc `إهلاك ${period} — ${asset name}`, ref `${assetCode||assetId}/${period}`.
  12. **opening_balance** as above.
- Hooks in existing handlers:
  - `sales.ts`: after sale transaction success/before fetch DTO? locate where `saleId` obtained; call `await safePost` helper wrapping `postSource(db,'sale',saleId).catch(err => console.error(...))` so sale never fails due to accounting.
  - `refunds.ts`: after refund batch success; id via `SELECT id FROM refunds WHERE client_request_id = ?`; post.
  - `purchases.ts`: create after insert/batch post new id; PATCH after batch `repostSource(db,'purchase', id)`; DELETE after batch `reverseSource(db,'purchase', id)`. For delete, ensure reverse finds active entry before/after deletion (journal rows don't depend on purchase existing; call after delete is fine). In hooks use `.catch(console.error)`. PATCH updates received date/totals; repost handles.
  - `purchaseReturns.ts`: create after batch post return id.
  - `supplierPayments.ts`: POST after insert post; DELETE after update void reverse.
  - `expenses.ts`: POST after insert post; DELETE after void update reverse.
  - `cashMovements.ts`: POST after insert post.
  - Also manual inventory adjusts/stocktake/import rely on `syncAccounting` on GET accounting endpoints (A1 contract notes); optionally nothing else.
  - `purchaseReturns.ts` and purchase deletion? Purchase with returns cannot delete; fine.
- Migration tests `tests/unit/migration-v4.test.ts`: legacy DB 0017 rows across tables → apply 0018/0019 → legacy preserved, new tables/indexes exist, 31 system accounts seeded with expected codes/keys/types & names, all default sessions etc; fresh DB works; PRAGMA foreign_key_check + integrity_check clean; additive-only (no DROP/ALTER destructive) check. A1 also tests posting engine (`tests/unit/accountingPosting.test.ts`): fresh DB applyMigrations → seed supplier/product/rates/category/product; direct handler flows or SQL inserts? Better use existing handler functions or direct SQL + call postSource for each type; verify balanced entries, exact account balances/line amounts for sale (incl promo/tax? at least basic + inclusive/exclusive tax maybe), refund restock/no-restock, purchase with landed, return, supplier payment, expense, cash movements USD/TL (with rate), inventory adjustments opening vs damage, opening cash entry + sync idempotency, reverse/repost on purchase edit, hook integration via handler tests maybe include one sale through sales handler? Hooks tested in v4-api integration; unit tests can call handlers if simpler. Ensure existing tests all green.

### Permissions (A2 edits)
- `shared/v3-users.ts`: manager permissions append `'accounting_view','accounting_manage'`. Owner `['*']`; cashier & stockkeeper unchanged.
- `src/lib/permissions.ts` (UI-ACCT agent edits): manager same additions; `ROUTE_PERMISSIONS` add `accounting: 'accounting_view'`; updates tests.
- `server/api/_lib/permissions.ts` `permissionForRequest(method, pathname)`: if pathname === '/api/accounting' or startsWith('/api/accounting/') → method GET ? 'accounting_view' : 'accounting_manage'. Ensure placed before any generic rules. Existing tests update add cases.
- Backend A2 tests for permissions (cashier/stockkeeper 403 on GET accounting, manager allowed; mutations need accounting_manage; owner all). Existing permission tests updated additively.
- Admin: no new settings keys needed; appearance is device preference.

### Accounting APIs (A2 + A3)

Common context shape like other handlers: `{ request, env: { DB }, params?, data?: { actor? } }`, responses via existing helpers/JSON envelope ({...} direct JSON with status; errors envelope `{error:{code,message,details?}}` inspect helpers `fail`). Auth actor from `context.data?.actor`; audit via `writeAudit(db, context.data?.actor ?? {}, {...})`. Dates: default today store tz (inspect helpers `todayBusinessDate`/store tz in reports.ts or stocktakes/cashMovements; reuse pattern). ID params: `context.params?.id` or pathname segment fallback.

#### A2 files: `server/api/accountingAccounts.ts`, `accountingJournal.ts`, `accountingReports.ts` (+ `shared/v4-accounting.ts` owned A1).

**Accounts**
- DTO `AccountDto`: `{ id, code, nameAr, nameEn, type, parentId:number|null, systemKey:string|null, isSystem:boolean, active:boolean, note:string|null, debitUsdCents, creditUsdCents, balanceUsdCents (debit - credit, all active journal lines), createdAt, updatedAt }`. `GET /api/accounting/accounts?active=all|1|0` (default all) sorted `code COLLATE NOCASE ASC`; `?includeBalances=0` optional skip aggregates (not needed, always compute).
- `POST /api/accounting/accounts` body `{code:string(1..20), nameAr:string(1..120), nameEn:string(1..120), type:'asset'|'liability'|'equity'|'revenue'|'expense', parentId?:number|null, note?:string|null(<=300), active?:boolean=true}`; trim strings; validate parentId exists if provided & not self on patch; code unique case-insensitive → 409 `ACCOUNT_CODE_TAKEN`; invalid → 400/422 `VALIDATION_ERROR` (use 400 VALIDATION_ERROR style with details.field? match existing handlers; use 422 VALIDATION_ERROR for semantic? Choose 422 VALIDATION_ERROR consistent with report handlers; tests adapt). 201 AccountDto; audit `account.create`.
- `PATCH /api/accounting/accounts/:id`: partial of same fields; 404 `ACCOUNT_NOT_FOUND`; if `isSystem` and any of `code`,`type`,`active` changes or `active=false` or `systemKey` → 422 `SYSTEM_ACCOUNT_PROTECTED` (names/note/parent? allow names/note edits on system; parent allowed? set null/keep allow; active must remain true); non-system changing `code` or `type` while account has journal lines → 422 `ACCOUNT_HAS_ENTRIES`; code conflict 409 ACCOUNT_CODE_TAKEN; parent existence/cycle (walk parents; prevent self/descendant cycle → 422 INVALID_PARENT); return updated AccountDto; audit `account.update` before/after.
- `DELETE /api/accounting/accounts/:id`: 404; system → 422 SYSTEM_ACCOUNT_PROTECTED; has journal_lines → 409 ACCOUNT_HAS_ENTRIES (details count); has children → 422 ACCOUNT_HAS_CHILDREN; delete; audit `account.delete`; return `{deleted:id}`.

**Journal**
- Query DTO builder shared: `JournalEntryDto` `{ id, entryNo, entryDate, description, note:string|null, sourceType:string|null, sourceId:number|null, sourceRef:string|null, reversesEntryId:number|null, voidedByEntryId:number|null, voided:boolean, isReversal:boolean, createdBy:string|null, createdAt, totalDebitUsdCents, totalCreditUsdCents, lines: JournalLineDto[] }`; `JournalLineDto` `{ id, entryId, accountId, accountCode, accountNameAr, accountNameEn, accountType, debitUsdCents, creditUsdCents, memo:string|null, partyType:string|null, partyId:number|null, partyName:string|null, currency:string|null, amountMinor:number|null }`.
- `GET /api/accounting/journal?from=&to=&accountId=&sourceType=&q=&limit=&offset=`: params validated (dates YYYY-MM-DD; from<=to; accountId positive int; sourceType string; q string; limit default 100 max 500; offset >=0). Calls `await syncAccounting(db)` first? Journal GET should sync (guarantees backfill); yes call. Filters entries; `voided` entries remain visible (with voidedByEntryId) — include reversals too; accountId filters entries having at least one line on that account (EXISTS); sourceType matches entry.sourceType (e.g. 'sale','refund','purchase','manual'? manual sourceType null; add special sourceType=manual filter if value 'manual' → source_type IS NULL; for others = value); q LIKE `%q%` across entry_no, description, source_ref, notes, and EXISTS line memo/party_name. Order `entry_date DESC, id DESC`; total count; `limit/offset`; response `{ total, limit, offset, entries: JournalEntryDto[] }` (fetch lines for page entries via IN query). Detail `GET /api/accounting/journal/:id`: 404 `ENTRY_NOT_FOUND`; returns JournalEntryDto.
- `POST /api/accounting/journal` manual entry body `{entryDate, description(1..300), note?<=1000, lines:[{accountId:int>0, debitUsdCents?:int>=0, creditUsdCents?:int>=0, memo?<=200|null, partyType?:'customer'|'supplier'|'other'|null, partyName?:string|null<=160, partyId?:int|null, currency?:'USD'|'TL'|'SYP'|null, amountMinor?:int>=0|null}]}`: validate at least 2 lines; each exactly one of debit/credit positive int safe; balanced total debit===credit >0; description trimmed nonempty; entryDate valid and not in future relative today store date (422 `INVALID_DATE`); accounts exist active (422 `ACCOUNT_NOT_FOUND`/`ACCOUNT_INACTIVE`); partyType provided requires non-empty partyName trimmed (and vice versa? if partyName given without partyType default 'other'? keep strict: both or neither; if partyType provided and name empty → 422 VALIDATION_ERROR; if partyName only set partyType 'other'); currency/amountMinor optional memo pairing: if one provided require other? Allow either? Keep both or neither; validate enum/int. Create via `createJournalEntry` source null, createdBy actor username; audit `journal.create`; return 201 JournalEntryDto (load).
- `POST /api/accounting/journal/:id/reverse` body `{entryDate?:date, reason?:string<=300}`: 404 ENTRY_NOT_FOUND; entry must be active manual (`source_type IS NULL`, `voided_by_entry_id IS NULL`, `reverses_entry_id IS NULL`) else 422 `ENTRY_NOT_REVERSIBLE`; entryDate default today store date, valid & not future; call `reverseEntry(db, id, {date: entryDate, reason, createdBy})`; audit `journal.reverse`; return 201 JournalEntryDto of reversal + old entry now voided (return reversal DTO). If already reversed → 422 ENTRY_NOT_REVERSIBLE.

**Reports** (`accountingReports.ts`; exports `onRequestSummary`, `onRequestSync`, `onRequestGet`)
Active lines condition: join journal_entries e, journal_lines l, accounts a `WHERE e.voided_by_entry_id IS NULL` (both normal and reversal entries included; old reversed excluded).
- Helpers: validate date YYYY-MM-DD; defaults: `to` = today store tz; `from` = first day of current month (`YYYY-MM-01`); if from>to → 422 VALIDATION_ERROR. `asOf` default today. Store timezone from settings (`timezone` key) reuse pattern from reports/stocktakes.
- `POST /api/accounting/sync` → `syncAccounting(db)` → `{ ok:true, posted, skipped, entriesCount: COUNT(*) }`; permission accounting_manage.
- `GET /api/accounting/summary?asOf=` → call syncAccounting; compute as of asOf (entry_date <= asOf). Exact shape:
```
{
  asOf, currency:'USD',
  trialBalance:{ totalDebitUsdCents, totalCreditUsdCents, balanced },
  assetsUsdCents, liabilitiesUsdCents, equityAccountsUsdCents, currentEarningsUsdCents, totalEquityUsdCents, balanceCheckUsdCents,
  revenueUsdCents, expensesUsdCents, netIncomeUsdCents,
  month:{ from, to, revenueUsdCents, expensesUsdCents, netIncomeUsdCents },
  cashAndBankUsdCents, receivablesUsdCents, payablesUsdCents, inventoryUsdCents,
  entriesCount, accountsCount, activeAccountsCount,
  recentEntries: JournalEntryDto[5],
  systemBalances:[{ systemKey, accountId, code, nameAr, nameEn, balanceUsdCents }] // every system_key account, balance = debit-credit signed, sorted code
}
```
Compute: assets=Σ(type asset: debit-credit) (accum dep credit reduces assets); liabilities=Σ(type liability: credit-debit); equityAccounts=Σ(type equity: credit-debit); revenue=Σ(type revenue: credit-debit); expenses=Σ(type expense: debit-credit); currentEarnings=revenue-expenses; totalEquity=equityAccounts+currentEarnings; balanceCheck=assets-(liabilities+totalEquity); trialBalance debit/credit over all active lines <=asOf. cashAndBank keys cash+shamcash+bank+wallet+safe signed debit-credit; receivables=ar; payables= -(ap signed) computed credit-debit; inventory=inventory. month range first day of current month..today (adjust if asOf? use actual current month store date and to=today; if asOf earlier? compute month range ending asOf's month? Simpler month = current calendar month of store today; document.) recentEntries from all entries including voided? active latest 5; use DTO.
- `GET /api/accounting/reports/trial-balance?from=&to=`: default month; rows accounts with nonzero opening/period/closing: `{ accountId, code, nameAr, nameEn, type, openingDebitUsdCents, openingCreditUsdCents, periodDebitUsdCents, periodCreditUsdCents, closingDebitUsdCents, closingCreditUsdCents }`; opening net before from split; period sums in [from,to]; closing net = opening + period debit - period credit split; totals object same numeric keys; `balanced: totals.closingDebitUsdCents === totals.closingCreditUsdCents`. Sort code.
- `GET /api/accounting/reports/ledger?accountId=&from=&to=&partyName=`: accountId required; 404 ACCOUNT_NOT_FOUND if missing; defaults month; rows lines of active entries for account in range (optional partyName exact match if provided non-empty), order entry_date ASC, entry id ASC, line id ASC; `{account:{id,code,nameAr,nameEn,type,systemKey}, from,to, openingBalanceUsdCents (debit-credit before from, filtered by partyName? if partyName filter applied, opening & rows filtered by party too—yes consistent), rows:[{entryId, entryNo, entryDate, description, sourceType, sourceRef, memo, partyName, debitUsdCents, creditUsdCents, runningBalanceUsdCents}], totals:{debitUsdCents, creditUsdCents, closingBalanceUsdCents}}`; opening + rows running.
- `GET /api/accounting/reports/income-statement?from=&to=`: default month; active entries date range. Revenue rows type revenue: amount = credit-debit; include accounts with nonzero (negative allowed for contra) sorted code; expenses rows type expense: amount = debit-credit nonzero. `{from,to,revenue:[{accountId,code,nameAr,nameEn,amountUsdCents}], totalRevenueUsdCents, expenses:[...], totalExpensesUsdCents, costOfGoodsUsdCents (cogs account balance), grossProfitUsdCents=totalRevenue-costOfGoods, netIncomeUsdCents=totalRevenue-totalExpenses}`.
- `GET /api/accounting/reports/balance-sheet?asOf=`: default today; active entries <= asOf; assets rows debit-credit nonzero (accum dep negative value shown negative? Better natural display: for asset rows amount = debit-credit which is negative for accum dep; UI can show negative; total assets sum; liabilities rows credit-debit; equity rows credit-debit; revenue/expense cumulative computed to derive currentEarnings = revenue - expenses; `{asOf, assets:[{accountId,code,nameAr,nameEn,amountUsdCents}], totalAssetsUsdCents, liabilities:[...], totalLiabilitiesUsdCents, equity:[...], equityAccountsTotalUsdCents, currentEarningsUsdCents, totalEquityUsdCents (equityAccounts+currentEarnings), balanced (totalAssets === totalLiabilities+totalEquity), differenceUsdCents (totalAssets-(...))}`.
- `GET /api/accounting/reports/cash-flow?from=&to=`: default month; cash account keys cash, shamcash, bank, wallet, safe. openingCash = Σ cash lines net (debit-credit) before from active; period active entries in [from,to] that have ≥1 line on cash accounts: entryCashDelta = Σ(debit-credit) cash lines; classify: has any line account system_key IN ('fixed_assets','accum_depreciation') → investing; else if has any line account type 'equity' → financing; else operating; sum per class (include entries with delta 0 ignore). closingCash=opening+net. `{from,to, openingCashUsdCents, operatingUsdCents, investingUsdCents, financingUsdCents, netChangeUsdCents, closingCashUsdCents, cashAccounts:[{accountId, systemKey, code, nameAr, nameEn, balanceUsdCents (as of to debit-credit)}]}`.
- `GET /api/accounting/reports/parties?type=all|customer|supplier`: active entries all-time; customer rows = journal lines on system_key 'ar' grouped by `COALESCE(party_name,'')`: `{partyName:string|null, debitUsdCents, creditUsdCents, balanceUsdCents (debit-credit)}`; supplier rows = lines on 'ap' grouped by party_name: balanceUsdCents = credit-debit; `{asOf: todayStoreDate, customers:[...], suppliers:[...], totalReceivableUsdCents: Σ customers balance, totalPayableUsdCents: Σ suppliers balance}`. Sort balance desc then name. type filter may omit other arrays? Always return both arrays unless type filters one to []? Contract: always both arrays; type param filters computation but shape same (if type=customer suppliers=[] and totalPayable=0). UI calls default all.
- Unknown report subpath → 404 NOT_FOUND; method/permission handled middleware.
- Tests A2: handler tests with temp DB creating accounts/manual journals/reports; auto entries maybe by directly invoking posting helpers or SQL inserts + sync; verify trials/income/balance/cash flow/parties numbers & balance checks, date defaults/validation, permissions function cases, audit rows; account validation guards; journal validation/reversal/reporting.

#### A3 files: `cheques` & `fixed assets`
**`server/api/accountingCheques.ts`** exports `onRequestGet`, `onRequestPost`, `onRequestPatch`, `onRequestDelete`, `onRequestStatus`.
- DTO `ChequeDto`: `{ id, chequeNo, direction, partyType, partyName, bankName:string|null, currency, amountMinor, amountUsdCents, dueDate, issueDate:string|null, status, notes:string|null, reference:string|null, createdBy:string|null, clearedAt:string|null, createdAt, updatedAt, isOverdue:boolean }`; `isOverdue = (status==='pending'||status==='deposited') && dueDate < todayStoreDate`.
- Input create: `{chequeNo(1..80 trimmed), direction:'incoming'|'outgoing', partyType?:'customer'|'supplier'|'other' default 'other', partyName(1..160 trimmed), bankName?<=120|null, currency?:'USD'|'TL'|'SYP' default 'USD', amountMinor int>0, amountUsdCents int>0, dueDate date YYYY-MM-DD, issueDate?:date|null, reference?<=120|null, notes?<=500|null}`; if currency==='USD' require amountUsdCents === amountMinor (else 422 VALIDATION_ERROR); status always pending on create; validate dates. 201 DTO; audit `cheque.create`.
- GET `/api/accounting/cheques?direction=&status=&partyType=&q=&from=&to=&overdue=1`: optional filters; `from`/`to` on due_date; `overdue=1` only pending/deposited due_date < today; `q` matches cheque_no, party_name, bank_name, reference, notes; order `due_date ASC, id DESC`; returns ChequeDto[].
- PATCH `/api/accounting/cheques/:id`: only allowed when status in ('pending','deposited'); else 409 `CHEQUE_LOCKED`; partial same fields + status? Status changes via status endpoint only; disallow status field (ignore/reject) ; validate like create (merged values; USD equality); update updated_at; audit `cheque.update`; return DTO.
- DELETE `/api/accounting/cheques/:id`: 404; if status==='cleared' → 409 `CHEQUE_CLEARED` (must bounce first); delete (no active GL entry if bounced/cancelled/pending; if bounced previously active entry already reversed; safe); audit `cheque.delete`; return `{deleted:id}`.
- POST `/api/accounting/cheques/:id/status` body `{status:'pending'|'deposited'|'cleared'|'bounced'|'cancelled', date?:YYYY-MM-DD, note?:string<=300}`: 404 CHEQUE_NOT_FOUND; status transitions allowed:
  - same status: idempotent return DTO 200 (no new journal)
  - from pending → deposited | cleared | bounced | cancelled
  - deposited → cleared | bounced | cancelled | pending (return to portfolio? allow)
  - cleared → bounced (reverses entry)
  - bounced → pending | deposited | cancelled
  - cancelled → terminal (any other → 422 INVALID_CHEQUE_STATUS)
  Validation invalid transition 422 `INVALID_CHEQUE_STATUS` details {from,to}.
  On transition to cleared: date = body.date or today store date (valid, not future); update status='cleared', cleared_at=date, updated_at; then `postSource(db,'cheque_cleared',id)` (entry date uses cleared_at); if posting fails? Ensure DB update; ideally post then? Posting uses current cheque status? It only needs fields + cleared_at; do update then post. If status already cleared same status returns without extra. On transition FROM cleared to bounced: date = body.date or today store date (valid; if date earlier than cleared_at? allow? default today); call `reverseSource(db,'cheque_cleared',id,{date, reason: body.note || 'ارتداد شيك', createdBy})`; update status bounced, cleared_at=null, updated_at; note append? optional notes maybe update notes? skip overwriting notes; update updated_at. Audit `cheque.status` before/after with metadata note; return DTO. Source entry when bounced leaves old entry voided + reversal; if redeposited pending then cleared again later: postSource creates new active normal entry because old voided (unique index allows). Good.
- Audit writes; use `createJournalEntry`/`postSource`/`reverseSource`; errors map to fail envelope.
- Tests cheques: create/validation/list/filter/overdue; status lifecycle incoming/outgoing cleared → GL lines bank/ar/ap/party; bounced reversal; invalid transitions; immutability when cleared; delete guards; audit rows; permissions handled backend tests.

**`server/api/accountingAssets.ts`** exports `onRequestGet`, `onRequestPost`, `onRequestPatch`, `onRequestDelete`, `onRequestDepreciate`.
- DTO `FixedAssetDto`: `{ id, code:string|null, nameAr, nameEn, category:string|null, purchaseDate, costUsdCents, salvageUsdCents, usefulLifeMonths, monthlyDepreciationUsdCents (floor((cost-salvage)/life)), accumulatedDepreciationUsdCents, netBookValueUsdCents (cost - accumulated), fundingAccountId, fundingAccountCode?, fundingAccountNameAr?, fundingAccountNameEn?, status, notes:string|null, createdBy:string|null, createdAt, updatedAt, depreciations:[{id, period, amountUsdCents, journalEntryId:number|null, createdAt}] }` (depreciations sorted period ASC). GET list returns `FixedAssetDto[]` ordered id DESC (no detail route needed). GET query q/status optional? Add `?status=active|disposed` optional filter + q matching names/code/category; include all default.
- POST `/api/accounting/fixed-assets` body `{code?<=40|null, nameAr(1..120), nameEn(1..120), category?<=80|null, purchaseDate YYYY-MM-DD (not future? allow past/today; disallow future 422), costUsdCents int>0, salvageUsdCents int>=0 (default 0) <= cost, usefulLifeMonths int 1..1200, fundingAccountId int>0, notes?<=500|null}`: validate account exists active & type in asset/liability/equity else 422 `INVALID_FUNDING_ACCOUNT`; insert; post via `postSource(db,'fixed_asset',id)` (Dr fixed_assets / Cr funding); audit `fixed_asset.create`; return 201 DTO.
- PATCH `/api/accounting/fixed-assets/:id`: 404 ASSET_NOT_FOUND; if any `fixed_asset_depreciations` rows exist → 409 `ASSET_HAS_DEPRECIATION` (no edits allowed after depreciation; allow notes only? Simpler block all edits when depreciations exist except notes? Contract: block financial edits; allow updating nameAr/nameEn/category/notes always; if depreciations exist and any financial field [purchaseDate,cost,salvage,life,fundingAccountId] changes → 409 ASSET_HAS_DEPRECIATION. If no depreciations and financial fields changed: validate merged fields & funding account; update; `repostSource(db,'fixed_asset',id)` (reverse old + post new; note original entry date may be old, reversal today, new purchaseDate); audit. 200 DTO.
- DELETE `/api/accounting/fixed-assets/:id`: 404; if depreciations exist → 409 ASSET_HAS_DEPRECIATION; `reverseSource(db,'fixed_asset',id)`; delete asset; audit `fixed_asset.delete`; return `{deleted:id}`.
- POST `/api/accounting/fixed-assets/depreciate` body `{period:'YYYY-MM', assetIds?:number[]}`: validate period regex & real month; periodYearMonth >= purchaseDate month for each asset (if purchaseDate later → skip reason 'NOT_ACQUIRED_YET'); period end date = last calendar day of month, must be <= today store date (disallow future periods 422 INVALID_PERIOD_FUTURE). Determine target assets: active, status='active'; if assetIds provided validate all exist (404 ASSET_NOT_FOUND if any missing) else all active assets. For each asset:
   * if already depreciation for period → skip {assetId, reason:'ALREADY_DEPRECIATED'}
   * remaining = cost - salvage - accumulated; if remaining<=0 → skip reason 'FULLY_DEPRECIATED'
   * baseMonthly = floor((cost-salvage)/usefulLifeMonths); amount = min(baseMonthly, remaining); if amount<=0 → skip reason 'ZERO_AMOUNT'
   * compute entry: insert `fixed_asset_depreciations` row (asset_id, period, amount, journal_entry_id null, created_by now) to get depId; post via `postSource(db,'fixed_asset_depreciation', depId)` (date last day period, desc, lines); update dep row `journal_entry_id = entryId`; update asset `accumulated_depreciation_usd_cents = accumulated + amount, updated_at now`; push processed `{assetId, amountUsdCents, depreciationId, journalEntryId, entryNo?}`; if posting returns null/internal error? wrap per asset; ideally transaction consistency; use sequential with try/catch rollback? Keep robust: wrap each asset in BEGIN/COMMIT? Use db transaction; if postSource uses own transaction nesting issue. Implement posting per asset `postSource` then update; if fails throw; test happy path. Return `{period, periodEndDate, processed:[{assetId, amountUsdCents, depreciationId, journalEntryId}], skipped:[{assetId, reason}]}`; audit `fixed_asset.depreciate` summary metadata period/processed count/total; status 200.
- Tests assets: create posts balanced entry Dr fixed asset / Cr funding; monthly calc floor; depreciate period posts entry, accumulates until capped remaining, duplicate skipped, future period error, purchased later skip; patch/delete guards; funding validation; list DTO; audit.

**Route wiring (orchestrator later in `server/routes.mjs`)**: imports accountingAccounts/Journal/Reports/Cheques/Assets; routes as listed above; ensure specific static routes before parameterized where relevant (e.g. POST `/api/accounting/fixed-assets/depreciate` before any `/api/accounting/fixed-assets/:id`; GET `/api/accounting/reports/:rest` before? explicit). Add none inside `/api/accounting` conflicting with generic auth. No route file edits by agents.

---

## Part C — Frontend API + UI

### FE-API agent — `src/lib/api.ts` additions (owner FE-API; create `tests/unit/accountingApi.test.ts`)
- Export `requestJson`? Keep internal; add `accountingApi` object & exported DTO types in `src/lib/api.ts` (append near v3 groups):
  Types:
  ```
  AccountType, AccountDto, AccountInput, AccountPatchInput,
  JournalLineDto, JournalEntryDto, JournalEntryListResponse, JournalEntryInput, JournalLineInput,
  TrialBalanceRowDto, TrialBalanceReportDto, LedgerReportDto, IncomeStatementReportDto, BalanceSheetReportDto, CashFlowReportDto, PartyBalanceDto, PartiesReportDto, AccountingSummaryDto,
  ChequeDirection, ChequeStatus, ChequeDto, ChequeInput, ChequePatchInput, ChequeStatusInput,
  FixedAssetDto, FixedAssetDepreciationDto, FixedAssetInput, FixedAssetPatchInput, DepreciateResultDto
  ```
  Exact fields per backend DTO sections above (camelCase). API methods:
  ```
  accountingApi = {
    summary(asOf?: string): Promise<AccountingSummaryDto>,
    sync(): Promise<{ok:boolean; posted:number; skipped:number; entriesCount:number}>,
    accounts: { list(params?: {active?: 'all'|'1'|'0'}): Promise<AccountDto[]>; create(input: AccountInput); update(id:number, input: AccountPatchInput); remove(id:number): Promise<{deleted:number}> },
    journal: { list(params?: {from?:string; to?:string; accountId?:number; sourceType?:string; q?:string; limit?:number; offset?:number}): Promise<JournalEntryListResponse>; get(id:number): Promise<JournalEntryDto>; create(input: JournalEntryInput): Promise<JournalEntryDto>; reverse(id:number, input?: {entryDate?:string; reason?:string}): Promise<JournalEntryDto> },
    reports: { trialBalance(params?:{from?:string;to?:string}), ledger(params:{accountId:number;from?:string;to?:string;partyName?:string}), incomeStatement(params?:{from?:string;to?:string}), balanceSheet(asOf?:string), cashFlow(params?:{from?:string;to?:string}), parties(type?:'all'|'customer'|'supplier') },
    cheques: { list(params?:{direction?:ChequeDirection;status?:ChequeStatus;partyType?:string;q?:string;from?:string;to?:string;overdue?:boolean}), create(input:ChequeInput), update(id:number,input:ChequePatchInput), remove(id:number), setStatus(id:number,input:ChequeStatusInput) },
    fixedAssets: { list(params?:{status?:string;q?:string}), create(input:FixedAssetInput), update(id:number,input:FixedAssetPatchInput), remove(id:number), depreciate(input:{period:string;assetIds?:number[]}) },
  }
  ```
  URLs `/accounting/summary...` etc relative requestJson paths (already api base `/api`? inspect api.ts: existing requestJson called with `/promotions` etc because base constant includes /api? Check existing uses: `requestJson<...>('/promotions')`? earlier F2 wrote promotionsApi GET `/promotions...`; yes requestJson prefixes API_BASE `/api`. Use paths without `/api` consistent). Query strings via URLSearchParams; errors throw ApiRequestError preserving code/details.
- Tests mock fetch like existing apiV2 tests; verify endpoints/methods/bodies/query & parse output; keep ALL existing exports/tests green.
- No other files (UI-ACCT owns permissions/nav/etc).

### UI-ACCT agent
Ownership: `src/pages/AccountingPage.tsx` (new), `src/components/accounting/*` (new), `src/i18n/v2/accounting.ts` (new), `src/lib/router.ts`, `src/lib/nav.tsx`, `src/App.tsx`, `src/i18n/v2/shell.ts`, `src/lib/permissions.ts`, optional `tests/unit/accountingPermissions.test.ts` (or update existing permissions tests if additive changes break). Do NOT touch api.ts, themes store/theme files/SettingsPage, backend, index.css.
1. Routing/nav/permissions:
   - `Route` union add `'accounting'`. `ROUTE_PERMISSIONS` add `accounting: 'accounting_view'`. `ROLE_PERMISSIONS.manager` add `accounting_view`, `accounting_manage`.
   - nav.tsx: add item in Management group (before `reports` or after `purchases`? Place in الإدارة near `reports`: `{route:'accounting', labelKey:'accounting', descKey? existing shape, icon: BookOpenText or Calculator}`). shell.ts ar/en nav items: accounting label "المحاسبة" / "Accounting", description "دليل الحسابات والقيود والتقارير المالية" / "Chart of accounts, journals and financial reports". Ensure `typeof en` parity and existing keys untouched.
   - App.tsx render `<AccountingPage />` for route accounting inside normal shell keyed view-enter (existing pattern). Permission guard auto uses ROUTE_PERMISSIONS/canAccessRoute. Cashier/stockkeeper must not see nav & redirected if hash navigated.
   - AppSidebar/Topbar title uses shell nav labels automatically. Command palette automatic via NAV groups.
2. `src/pages/AccountingPage.tsx`: full page with internal tab state (`overview | accounts | journal | reports | parties | cheques | assets`), tab strip pill buttons like SettingsPage with icons (LayoutDashboard/BarChart3, BookOpenText/ListTree, NotebookPen/BookOpen, FileBarChart, Users/HandCoins, Banknote/ScrollText, Building2/Landmark); title "المحاسبة" + subtitle; optional global refresh button; responsive `p-5 sm:p-6` + max width ~1400; use semantic tokens only; all sub-components in `src/components/accounting/` (e.g., OverviewTab.tsx, AccountsTab.tsx, JournalTab.tsx, JournalEntryModal.tsx, ReportsTab.tsx, PartiesTab.tsx, ChequesTab.tsx, ChequeModal.tsx, AssetsTab.tsx, AssetModal.tsx, print helpers). Every tab handles loading skeleton/error retry/empty states/toasts (`sonner` toast pattern), ApiRequestError code mapping localized.
3. Overview tab: load `accountingApi.summary()`; cards: cash & bank, receivables, payables, inventory, revenue (all-time), expenses, net income (month), total assets, liabilities, equity; trial balance balanced indicator (success/danger badge), balance check; month P&L mini cards; "مزامنة/ترحيل القيود" button for managers (`hasPermission(sessionUser,'accounting_manage')`) calling accountingApi.sync() → toast counts + refresh; recent entries list clickable? show entryNo/date/desc/amount; system balances grid/short table for accounts (cash, bank, AR, AP, inventory, revenue, expenses, capital, retained...). Hide mutating sync for read-only users (view only).
4. Accounts tab: fetch accounts list (plus summary for balances? `accounts.list()` includes debit/credit/balance). Filters type pills (all/asset/liability/equity/revenue/expense) + search; group display by type sections or table sorted code (table likely best: code, name localized, type badge, debit, credit, balance natural display; system badge "نظامي"; inactive badge). Actions for accounting_manage only: "حساب جديد" opens AccountModal (fields code, nameAr, nameEn, type select, parent select optional from accounts grouped, note, active switch on edit); edit/delete icon buttons; system accounts non-deletable & protected fields disabled (code/type/active disabled; allow names/note editing); delete confirm via kit ConfirmDialog; validation inline; errors mapping ACCOUNT_CODE_TAKEN/SYSTEM_ACCOUNT_PROTECTED/ACCOUNT_HAS_ENTRIES/ACCOUNT_HAS_CHILDREN/INVALID_PARENT; toasts; reload list after mutations.
5. Journal tab: filters (from/to date inputs default month? list default all or this month? use no dates default to show newest 100; date inputs optional; sourceType select: all, sale, refund, purchase, purchase_return, supplier_payment, expense, cash_movement, inventory_adjustment, cheque_cleared, fixed_asset, fixed_asset_depreciation, opening_balance, manual; search q; account filter select optional; clear filters). Load accountingApi.journal.list({...limit:100, offset}); pagination prev/next using total; table: entryNo, date, description (with note/sourceRef subtitle), source badge localized, debit total, credits total, status badge (قيد تلقائي/يدوي + معكوس if voided + عكس قيد if reversal); row click opens Detail modal (loading fetch get(id)): header info, lines table account code/name, memo, party, debit, credit; totals; reverse button if sourceType===null && !voided && !isReversal && accounting_manage → opens reason/date confirm modal → accountingApi.journal.reverse(id,{entryDate,reason}) → toast + refresh list & close/update detail. New manual entry button (accounting_manage): JournalEntryModal:
   - fields entryDate default today (type=date max today), description, note.
   - lines dynamic array (min 2): each row: account select (active accounts; grouped label `code — name localized`), memo input, optional partyType select (بدون/عميل/مورد/أخرى) + partyName input shown/enabled when selected, debit USD input, credit USD input (major USD inputs; when typing debit clear credit & vice versa; parseMoneyInput(value,'USD') allows decimals, blank=0; validate int >=0; convert to cents). Add line button, remove button (disabled if <=2). Balance footer showing total debit, total credit, difference; save disabled/validation if unbalanced or totals<=0 or missing account; inline errors. Submit payload lines debitUsdCents/creditUsdCents, amount fields, entryDate, description, note trimmed. On success toast, close, refresh list; error mapping VALIDATION_ERROR/INVALID_DATE/ACCOUNT_INACTIVE/generic.
   - Default create 2 empty lines. Total entry maybe route if not accounting_manage hide new/reverse buttons.
6. Reports tab: sub-navigation pills: trial-balance, income-statement, balance-sheet, cash-flow, ledger. Shared date controls: from/to (default first of current month/today) for trial/income/cash-flow; asOf for balance-sheet; ledger: account select + from/to + optional partyName. Load per subtab when active/filter apply; use local `datetime`? plain date inputs with Apply button; validation from<=to localized. Render:
   - Trial balance: table code, account name, opening debit/credit, period debit/credit, closing debit/credit with totals footer; balanced badge.
   - Income statement: revenue section rows & total, expenses rows & total, cards gross profit/cogs/net income (positive green, negative danger).
   - Balance sheet: assets section total, liabilities total, equity rows + current earnings line + total equity; totals & balanced badge/difference.
   - Cash flow: opening cash, operating/investing/financing, net change, closing cash cards + table of cash accounts balances.
   - Ledger: account header, opening balance, rows date/entryNo/description/debit/credit/running balance, totals; empty state.
   - Print button on each report using `printDocumentHtml`/helper from `src/lib/printHtml.ts` (inspect its exact exports: likely `printDocumentHtml(html, opts)`; build HTML with inline styles, shop name/settings, report title, period, tables, FOREST MIST colors #001b2e/#1d3f58/#537692/#b3cde4/#eef3f9; include `escapeHtml` maybe implement local or import). Printing hidden when not supported no issue.
7. Parties tab: load `accountingApi.reports.parties()`; two cards/tables side-by-side (responsive): العملاء (مدينون): rows partyName or "غير محدد", debit, credit, balance (positive receivable); total; الموردون (دائنون): rows partyName, debit, credit, balance payable; total. Info hint: "لإضافة ذمة عميل أو مورد استخدم قيداً يدوياً على حساب الذمم مع تحديد الطرف" / English. Button per row maybe "عرض القيود" set journal filter q=partyName via onNavigate prop to journal tab (optional nice: pass callback from AccountingPage switching tab and setting journal quick filter? implement if easy else skip). Empty states.
8. Cheques tab: load accountingApi.cheques.list(); summary mini-cards computed: incoming pending/deposited total USD, outgoing pending/deposited total USD, overdue count; filters direction/status/search/overdue checkbox + refresh; table: chequeNo, direction badge (وارد/صادر with colors brand vs accent), partyName (partyType localized subtitle), bankName, amount original (formatMoney(amountMinor,currency,lang)) + USD equivalent (formatMoney(amountUsdCents,'USD',lang) if currency !== USD; for USD show once), dueDate + overdue badge, issueDate optional, status badge localized (pending حفظ/بالانتظار, deposited مودع, cleared محصّل/مصروف? use "تم التحصيل"/"تم الصرف" generic "مُسوّى"? status labels: قيد الحفظ/مُودَع/مُحصَّل/مرتد/ملغى), actions dropdown/buttons: context transitions per contract (valid buttons localized), edit/delete for pending/deposited; create button opens ChequeModal fields: direction segmented, chequeNo, partyType select, partyName, bankName, currency select, amount in currency (parseMoneyInput with currency; for USD equal), USD equivalent auto-calculated via store.rates `convertCurrencyMinorToUsdCents` when currency TL/SYP and rates available (user editable; for USD auto equal & disabled), issueDate optional, dueDate required, reference, notes; validation inline; submit; status transition confirm for cleared/bounced maybe direct with loading + toast; errors INVALID_CHEQUE_STATUS/CHEQUE_LOCKED/CHEQUE_CLEARED/VALIDATION_ERROR mapped. After status change toast; refresh; if cleared mention journal updated.
9. Assets tab: load accountingApi.fixedAssets.list(); header actions "أصل جديد" and depreciation run box (period `<input type="month">` default current YYYY-MM + button "ترحيل الإهلاك" with loading; calls depreciate({period}); toast processed count/total + skipped count; refresh). Summary cards: count active, total cost, accumulated depreciation, net book value. Table/cards: name localized + code/category, purchaseDate, cost, salvage, life months, monthly depreciation, accumulated, net book value, status badge, actions view depreciations (expand/modal list period/amount/entry), edit/delete (disabled if depreciations exist with hint); AssetModal fields names, code, category, purchaseDate (max today), cost USD major, salvage USD major default 0, usefulLifeMonths integer, funding account select (asset-type accounts active: cash/bank/safe/wallet etc; maybe all active asset accounts; if editing keep current), notes. Validation salvage<=cost, ints; errors ASSET_HAS_DEPRECIATION/INVALID_FUNDING_ACCOUNT/VALIDATION_ERROR mapped; toasts; reload.
10. i18n accounting.ts: comprehensive ar/en parity (`const ar={...}; const en: typeof ar={...}; export default {ar,en}`), all tab labels, headers, buttons, columns, statuses, source type labels, modal fields/hints/errors/toasts, report titles/filters/printed titles, party/cheque/asset terms, confirmation texts. Proper Arabic accounting terminology. Use `useI18n()` + `tr(accountingStrings, lang)`; kit components; palette tokens only; no raw old colors; logical RTL classes (`ms/me/ps/pe/text-start/end`, `.num`). Responsive horizontal scroll tables; touch-friendly buttons; loading guards.
11. Verify tsc clean for owned files (others in flight allowed), existing i18n/permissions/nav tests updated if additive perms break expectations (report). Optional vite build later after others done. Final report: files, FE api method names assumed (should match FE-API contract), tabs implemented, i18n keys, tests/tsc results, notes for orchestrator especially routes/API mismatches.

---

## Execution waves
- **Wave 1 (parallel):**
  - A1 core accounting (migrations 0018/0019, posting.ts, shared/v4-accounting.ts, hooks, tests).
  - A2 accounting accounts/journal/reports + backend permissions (depends on A1 skeleton; A1 must create migration files, shared/v4-accounting.ts, and posting.ts skeleton exports FIRST).
  - A3 cheques + fixed assets API/tests (depends on A1 posting.ts skeleton).
  - FE-API `src/lib/api.ts` accounting API/types + tests.
  - THEME agent (themes lib/css/store/boot/AppearanceTab/SettingsPage/settings i18n/tests).
  - UI-ACCT accounting page/components/i18n/routing/nav/permissions/shell (depends on FE-API types; can code concurrently against contract).
- Orchestrator wires `server/routes.mjs` after backend agents finish; runs tsc/tests/build/server:build/v2+v3 integration.
- **Wave 2:** integration test `tests/integration/v4-api.mjs` (comprehensive ~500+ checks: migrations/backfill, auto postings for all doc types, manual journal/reverse, reports math/balance checks, accounts guards, cheques lifecycle GL, fixed assets/depreciation, permissions, audit; fresh temp DB; preserves legacy v2/v3 scripts). Browser UI verification with playwright-core copy legacy DB: themes switching (each theme computed tokens, dark mode, persistence), accounting page tabs load, accounts list, manual journal create/reverse, reports render, cheques create/clear/bounce status, fixed asset create/depreciate, cashier hides accounting nav/403; screenshots review.
- **Wave 3:** version bump 4.0.0 (package.json, package-lock root+packages[""], src-tauri/tauri.conf.json, Cargo.toml, Cargo.lock), docs `docs/release-4.0.0-ar.md`, README & CLIENT-GUIDE updates, final verification, commit/push main, tag v4.0.0, monitor CI, edit release title/notes, verify assets/latest.json 4.0.0. Bump vitest timeout if needed; CI must pass.

## Review focus (test/verify explicitly)
- Double-entry invariant: every active journal entry balanced; global trial balance balanced; balance sheet balances after arbitrary mix of sales/refunds/purchases/returns/payments/expenses/cash movements/adjustments/manual entries/reversals.
- Idempotency: `syncAccounting` run twice never duplicates; re-running with edits uses reverse+repost; no orphan entries after source delete/void.
- Reversal correctness: reversing entry swaps lines and excludes original from reports; cash flow/ledger/balance sheet consistent; only manual entries reversible via API.
- Backfill on legacy 0017 DB with existing sales/purchases/refunds/expenses/cash movements/shifts & missing TL/SYP rates: sync never crashes, skips unconvertible cash movements safely, balances remain exact.
- Theme isolation: switching theme + dark/light/system updates all tokens & patterns; persisted across reload; appearance tab visible to cashier; legacy Topbar toggle still works; no flash (boot.js); accounting UI uses tokens so it follows themes.
- Permissions: cashier/stockkeeper denied `/api/accounting*` (403) & hidden nav; manager can view and manage; owner all; audit rows for all accounting mutations.
- Data protection: migrations additive only; pre-migration backup untouched behavior; legacy tests & integration green.

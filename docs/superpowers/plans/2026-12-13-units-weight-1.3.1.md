# Units and Weight Reference (1.3.1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the box unit with dozen, add pack and kg, and add an optional gram-based weight reference shown when a product is sold by kilogram.

**Architecture:** The unit list is a shared string union validated by Zod and enforced by a SQLite CHECK. A `0006` migration rebuilds `products` to widen the CHECK and add `weight_grams INTEGER NULL`, mapping existing `box` rows to `dozen`. Weight is pure reference data: product DTOs carry `weightGrams`, Inventory edits it only for `kg`, and POS displays it; cart, checkout, stock, money, receipts and reports are untouched.

**Tech Stack:** TypeScript, React 18, Zod, Node 24 `node:sqlite`, Vitest, Tauri.

**Spec:** `docs/superpowers/specs/2026-12-13-units-weight-1.3.1-design.md`

## Global Constraints

- Units, in display order: `piece` (قطعة), `dozen` (دستة), `set` (طقم), `pack` (سيريه), `kg` (كيلوغرام).
- Existing `box` products become `dozen`; no `box` value may survive the migration.
- `weightGrams` is an integer `>= 0` or `NULL`; never a float in the DB.
- Weight is editable only when `unit === 'kg'`; switching away sends `null`.
- Weight never affects quantity, stock, price, totals, receipts or reports.
- Money remains integer minor units; no floats in calculations.
- Release version is `1.3.1` in `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`.

## Review Focus

- A legacy product still on `box` after migration would show a blank unit label at POS (Migration task test).
- A non-kg product carrying a weight would show a meaningless reference (form/API test).
- A weight with more than three decimals or Arabic-Indic digits would be rejected like other money inputs; the UI must not crash on invalid text (helper test).
- Rebuilding `products` with foreign keys enabled would fail on databases with movements/sales (migration smoke test).
- Old pasted opening sheets using «علبة» must still import, mapped to dozen (parser test).

---

### Task 1: Schema, shared contract, and migration

**Files:**
- Create: `migrations/0006_units_and_weight.sql`
- Modify: `shared/types.ts:35-36`
- Modify: `shared/validation.ts:59`, `shared/validation.ts:160-170`
- Test: temporary DB smoke command (no committed test file)

**Interfaces:**
- Produces: `type ProductUnit = 'piece' | 'dozen' | 'set' | 'pack' | 'kg'`.
- Produces: `PRODUCT_UNITS` array in that exact order.
- Produces: `products.weight_grams INTEGER NULL`.

- [ ] **Step 1: Widen the shared union and Zod enum**

```ts
export type ProductUnit = 'piece' | 'dozen' | 'set' | 'pack' | 'kg';
export const PRODUCT_UNITS = ['piece', 'dozen', 'set', 'pack', 'kg'] as const satisfies readonly ProductUnit[];
```

Add `weightGrams: nonNegativeInt.nullable().optional()` to `productCreate`.

- [ ] **Step 2: Write migration `0006_units_and_weight.sql`**

Rebuild `products` because SQLite cannot alter the unit CHECK:
`PRAGMA foreign_keys = OFF;` → create `products_new` with the current columns
plus `weight_grams`, new unit CHECK and the two name checks → copy with
`CASE WHEN unit = 'box' THEN 'dozen' ELSE unit END` and `NULL` weight → drop
`products` → rename → recreate `idx_products_sku_nocase`,
`idx_products_category`, `idx_products_bin` → `PRAGMA foreign_keys = ON;`.

- [ ] **Step 3: Verify on a copy of a real database**

Run a throwaway server against a temp data dir seeded before this change,
confirm `0006` applies, `SELECT DISTINCT unit FROM products` has no `box`,
and `PRAGMA table_info(products)` contains `weight_grams`.

- [ ] **Step 4: Commit**

```bash
git add migrations/0006_units_and_weight.sql shared/types.ts shared/validation.ts
git commit -m "feat(db): widen product units and add weight grams"
```

---

### Task 2: Product API and client contract

**Files:**
- Modify: `server/api/products.ts:62-140`, `:334-360`, `:442-470`
- Modify: `src/lib/api.ts:30-90`, `:150-180`, `:630-645`
- Modify: `server/api/import/opening.ts` only if its row unit type is explicit
- Test: `tests/unit/inventory.test.ts` (unit helper added in Task 3)

**Interfaces:**
- Consumes: `ProductUnit`, `PRODUCT_UNITS`, `weightGrams`.
- Produces: product DTO `{ ..., weightGrams: number | null }`.
- Produces: `ProductInput.weightGrams?: number | null`, `ProductPatchInput.weightGrams?: number | null`.
- Produces: `mapProduct` returns `weightGrams: nullableFiniteNumber(row.weightGrams)`.

- [ ] **Step 1: Extend the server product row/DTO/patch and SQL**

Select `weight_grams`; map to `weightGrams`; add to INSERT column list and
binds; add `weight_grams = ?` to UPDATE with
`data.weightGrams === undefined ? existing.weight_grams : data.weightGrams`.
Add `weightGrams: nonNegativeInt.nullable().optional()` to the local
`productPatch`.

- [ ] **Step 2: Extend the client product types and mapper**

`ProductSummary.weightGrams: number | null`; `ProductInput.weightGrams?: number | null`;
`ProductPatchInput` keeps the inherited optional; `productUnit` accepts the
five codes and falls back to `piece`; `openingImportApi` unit type uses
`ProductUnit` values.

- [ ] **Step 3: Verify**

Run: `npx tsc --noEmit && npm run server:build`
Expected: both pass.

- [ ] **Step 4: Commit**

```bash
git add server/api/products.ts server/api/import/opening.ts src/lib/api.ts
git commit -m "feat(products): expose the reference weight"
```

---

### Task 3: Kilogram input helpers and parser aliases

**Files:**
- Modify: `src/lib/inventory.ts`
- Modify: `src/lib/format.ts`
- Modify: `src/lib/openingImport.ts:38`, `:65-98`
- Test: `tests/unit/inventory.test.ts`, `tests/unit/openingImport.test.ts`

**Interfaces:**
- Produces: `kgInputToGrams(raw: string): number` — accepts `"1"`, `"1.25"`,
  `"1.250"`, `".5"`; throws on empty, negative, more than three decimals,
  unsafe range.
- Produces: `gramsToKgInput(grams: number): string` — `1250 → "1.25"`,
  `1000 → "1"`, `750 → "0.75"`.
- Produces: `formatWeightGrams(grams: number, lang?: Lang): string` — same
  value with locale decimal separator and LTR isolation.
- Produces: opening unit aliases: `dozen` ← دستة/دزينة/box/علبة/علب;
  `pack` ← سيريه/كيس/كرتون/باكيت; `kg` ← كيلو/كغ/كيلوغرام/kilogram;
  `set` ← طقم/أطقم.

- [ ] **Step 1: Write failing helper tests**

Assert `kgInputToGrams('1.25') === 1250`, `kgInputToGrams('0.001') === 1`,
`kgInputToGrams('1.2345')` throws, `gramsToKgInput(1250) === '1.25'`,
`gramsToKgInput(1000) === '1'`, and `formatWeightGrams(1250, 'ar')`
contains `1` and `25`.

- [ ] **Step 2: Run the tests to confirm failure**

Run: `npx vitest run tests/unit/inventory.test.ts`
Expected: FAIL — helpers are not exported.

- [ ] **Step 3: Implement the helpers**

Parse with `^\d+(?:\.\d{0,3})?$|^\.\d{1,3}$`, convert with BigInt string math
(`whole * 1000 + fraction.padEnd(3, '0')`), reject above
`Number.MAX_SAFE_INTEGER`. Format by splitting grams into whole/fraction,
trimming trailing zeros, then joining with the locale decimal separator and
the existing LTR isolate.

- [ ] **Step 4: Update parser aliases and the unit union**

`ParsedOpeningRow.unit` and `UNIT_ALIASES` use `ProductUnit`; remove the
`دستة → set` mapping and add the aliases above. Update the one test that
expects `unit: 'box'` to `'dozen'` and add a `سيريه`/`كيلوغرام` case.

- [ ] **Step 5: Run tests**

Run: `npx vitest run tests/unit/inventory.test.ts tests/unit/openingImport.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/lib/inventory.ts src/lib/format.ts src/lib/openingImport.ts tests/unit/inventory.test.ts tests/unit/openingImport.test.ts
git commit -m "feat(units): add kilogram parsing and new aliases"
```

---

### Task 4: Inventory, quick-create and POS surfaces

**Files:**
- Modify: `src/pages/Inventory.tsx:55`, `:74-95`, `:220-295`, `:620-690`, `:930-1010`
- Modify: `src/components/NewProductDialog.tsx`
- Modify: `src/pages/Pos.tsx:810-835`
- Modify: `src/i18n/ar.ts`, `src/i18n/en.ts`

**Interfaces:**
- Consumes: `kgInputToGrams`, `gramsToKgInput`, `formatWeightGrams`, `ProductUnit`.
- Produces: `units` i18n keys `piece, dozen, set, pack, kg` (no `box`).
- Produces: Inventory «الوزن» column and a kg-only form field.
- Produces: POS card weight line for `unit === 'kg' && weightGrams !== null`.

- [ ] **Step 1: Update i18n unit labels and add weight labels**

Arabic: `piece: قطعة`, `dozen: دستة`, `set: طقم`, `pack: سيريه`,
`kg: كيلوغرام`; add `inventory.weight`, `inventory.weightPlaceholder`,
`inventory.errWeight = 'أدخل الوزن بالكيلوغرام (3 منازل كحد أقصى).'`.
English equivalents (`dozen`, `pack`, `kg`, `Weight (kg)`, …). Replace the
old `errMoney` wording only if the field label changed.

- [ ] **Step 2: Inventory form state and submission**

Add `weight: string` to `ProductForm`/`EMPTY_PRODUCT_FORM`; populate it in
`openEdit` with `gramsToKgInput(product.weightGrams)` when unit is `kg`,
else `''`. On submit compute
`weightGrams = form.unit === 'kg' && form.weight.trim() !== '' ? kgInputToGrams(form.weight) : null`;
on parse failure show `t.inventory.errWeight`; include `weightGrams` in the
shared create/update payload. When the unit select changes away from `kg`,
clear `form.weight`.

- [ ] **Step 3: Inventory form field and table column**

Render the «الوزن (كغ)» input only for `unit === 'kg'`, next to the unit
select. Add a table column after «الكمية»: `weightGrams === null ? '—' :
`${formatWeightGrams(weightGrams, lang)} ${t.units.kg}``. Keep the unit
option list in the new order.

- [ ] **Step 4: Quick-create dialog**

Add the five unit options and, for `kg`, the weight input with the same
validation; send `weightGrams` in `productsApi.create`.

- [ ] **Step 5: POS reference line**

Under the cost reference on each product card, when the product is kg and
has a weight, show `t.pos.weight` + `formatWeightGrams(...) + t.units.kg`.
Keep it muted and single-line.

- [ ] **Step 6: Verify**

Run: `npx tsc --noEmit && npm run build`
Expected: both pass.

- [ ] **Step 7: Commit**

```bash
git add src/pages/Inventory.tsx src/components/NewProductDialog.tsx src/pages/Pos.tsx src/i18n/ar.ts src/i18n/en.ts
git commit -m "feat(ui): kilogram weight reference in inventory and POS"
```

---

### Task 5: Tests, docs, version and release

**Files:**
- Modify: `tests/unit/cart.test.ts` only if the product fixture needs `weightGrams` (not required)
- Create: `docs/release-1.3.1-ar.md`
- Modify: `src/i18n/ar.ts`, `src/i18n/en.ts` (`whatsNew`, version string)
- Modify: `docs/glossary-accounting-ar.md` if unit names appear
- Modify: `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`

**Interfaces:**
- Produces: version `1.3.1` everywhere.

- [ ] **Step 1: Run the full suite and builds**

Run: `npx tsc --noEmit && npm test && npm run build && npm run server:build`
Expected: all pass; 239+ tests.

- [ ] **Step 2: Write the Arabic release note**

Describe the five units, the box→dozen migration, the kg-only weight field,
and that weight is reference-only and does not change stock or totals.

- [ ] **Step 3: Update About what's new**

Arabic and English, version `1.3.1`, four bullets matching the release note.

- [ ] **Step 4: Bump all five version files to 1.3.1**

- [ ] **Step 5: Final verification on a temp database**

Start the server on a temp data dir, create a kg product with `weightGrams`,
read it back, create a dozen product, and confirm the stock CSV header is
unchanged.

- [ ] **Step 6: Commit and release**

```bash
git add .
git commit -m "release: 1.3.1 — new product units and kilogram weight reference"
git push
git tag -a v1.3.1 -m "Barhomnz 1.3.1 — units and weight reference"
git push origin v1.3.1
```
Then watch the GitHub Release workflow to success.

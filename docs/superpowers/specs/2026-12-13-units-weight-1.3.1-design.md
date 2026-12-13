# Units and weight reference — 1.3.1 design

## Intent

Household-goods shop needs five product units and a weight reference for
kilogram products. Weight is informational only in this release; quantities
stay whole numbers, so stock and money math do not change.

## Goals

- Units: قطعة / دستة / طقم / سيريه / كيلوغرام (`piece` / `dozen` / `set` /
  `pack` / `kg`).
- Rename the existing `box` unit to `dozen`, migrating existing products.
- Optional weight stored as integer grams on the product, editable only when
  the unit is `kg`.
- Show the weight as a reference in Inventory and on the POS product card.

## Non-goals

- Selling fractional quantities / by weight. Quantities remain positive
  integers and stock/ledger semantics are unchanged.
- Weight on receipts, sales lines, refunds or reports.
- Changing pricing, discounts or checkout math.

## Decisions

- Storage: `products.weight_grams INTEGER NULL CHECK (... >= 0)`, so no
  floating-point values enter the database.
- Input: kilograms with up to three decimals, converted to grams with exact
  string math (same style as `usdInputToCents`).
- Visibility: input only when `unit === 'kg'`; switching away clears it.
  Inventory gets a «الوزن» column; the POS card shows `1.25 كغ`.
- Legacy imports: `box`/`علبة` map to `dozen`; `سيريه`/`كيس`/`كرتون` map to
  `pack`; `كيلو`/`كغ`/`kilogram` map to `kg`; `دستة`/`دزينة` map to `dozen`.
- Migration `0006`: rebuild `products` (SQLite cannot alter the unit CHECK
  in place), copy rows with `box → dozen`, add `weight_grams`, recreate the
  three product indexes, and manage `PRAGMA foreign_keys` around the rebuild.
- Release: 1.3.1, with About «what's new» and `docs/release-1.3.1-ar.md`.

## Calls left to the builder

- Exact wording for the weight column/placeholder.
- Whether the weight column is shown on all inventory rows (`—` when absent);
  yes for consistent table alignment.
- Formatting trims trailing zeros (`1.250` → `1.25`, `1.000` → `1`).

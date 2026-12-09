# Barhomnz — Deploy Runbook (Cloudflare Pages + D1)

> **Status:** ready to execute, gated on owner go-ahead. Remote database
> creation, Access policy changes, and deployment are **not** done by agents
> without explicit owner approval (spec §10). Verify any command name with
> `npx wrangler --help` / `npx wrangler <cmd> --help` at execution time —
> Wrangler v4 is installed locally.

Project: `barhomnz` · Database: `barhomnz` (binding `DB`) · SPA build output: `dist/`

## 0. Prerequisites

- Cloudflare account (owner's).
- `npx wrangler login` completed on this machine.
- Node/npm available; dependencies installed (`npm install`).

## 1. Build

```bash
npm test          # unit suite must be green
npm run build     # tsc --noEmit && vite build → dist/
```

## 2. Create remote D1 databases

Production and preview each get a **separate** database (never share shop
data between previews and production):

```bash
npx wrangler d1 create barhomnz
npx wrangler d1 create barhomnz-preview
```

Copy the returned `database_id`s into `wrangler.toml` for **both** environments
(replace the zero-UUID placeholder set during local scaffolding):

```toml
[[d1_databases]]
binding = "DB"
database_name = "barhomnz"
database_id = "<real-id>"

[[env.preview.d1_databases]]
binding = "DB"
database_name = "barhomnz-preview"
database_id = "<preview-real-id>"
```

Commit that change before deploying.

## 3. Apply remote migrations

```bash
npx wrangler d1 migrations apply barhomnz --remote          # production
npx wrangler d1 migrations apply barhomnz-preview --remote  # preview database
```

Expected: all migrations in `migrations/` applied; tables per spec §6;
settings seeded (timezone `Asia/Damascus`, shop names). **No sample
products/categories are seeded** — the shop starts empty by design.

## 4. Create the Pages project

```bash
npx wrangler pages project create barhomnz --production-branch main
```

(Or create `barhomnz` in the Cloudflare dashboard → Workers & Pages → Create.)

## 5. Environment variables & secrets

Non-secret config (Pages project → Settings → Environment variables, or
`[env.production.vars]` / preview equivalents in `wrangler.toml`):

| Key | Value |
|---|---|
| `ENVIRONMENT` | `production` — for **both** production and preview (preview is also behind Access) |
| `OWNER_EMAIL` | owner's email exactly as allowed in Access |
| `ACCESS_TEAM_DOMAIN` | `<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | **required** — the Access application AUD tag; missing → every `/api/*` request fails closed with 401 |

Set the same values for the preview environment (Pages → Settings →
Environment variables → Preview), and point preview at the
`barhomnz-preview` database from §2.

Secrets (dashboard or `npx wrangler pages secret put <KEY> --project-name barhomnz`):
none required beyond the above today — Access JWT verification needs no
shared secret. **Never commit real IDs/emails beyond placeholders or put
secrets in `wrangler.toml`.**

Behavior that depends on these (already implemented, Task 3):

- Local dev: loopback hostname (`localhost` / `127.0.0.1` / `::1`) with
  `ENVIRONMENT` unset (or `development` / `local`) → fixed local identity
  (`owner@local`); no env vars needed.
- Everywhere else — `ENVIRONMENT=production` (always, even on localhost),
  or a non-loopback host with `ENVIRONMENT` unset/unknown — requires a valid
  `Cf-Access-Jwt-Assertion` whose email equals `OWNER_EMAIL` and whose `aud`
  equals `ACCESS_AUD`. Missing config fails closed (`401 UNAUTHORIZED`), and
  a valid token with the wrong email/audience is `403 FORBIDDEN`.
- All non-GET mutations must be same-origin `application/json`; otherwise
  `403 CSRF_ORIGIN` / `403 CSRF_CONTENT_TYPE`.

## 6. Cloudflare Access (owner-only)

1. Zero Trust → Access → Applications → Create: self-hosted app covering the
   production hostname (custom domain if attached, otherwise
   `barhomnz.pages.dev`).
2. Policy: **Allow** only the owner's email; default deny everyone else.
3. **Also protect preview hostnames** (`*.barhomnz.pages.dev` preview URLs) so
   they cannot bypass the production policy. Preview runs with
   `ENVIRONMENT=production` against the `barhomnz-preview` database; if its
   Access application has a different AUD tag, set the preview environment's
   `ACCESS_AUD` to that tag.
4. Copy the application AUD tag → `ACCESS_AUD`; note the team domain →
   `ACCESS_TEAM_DOMAIN`.

## 7. Deploy

```bash
npm run build
npx wrangler pages deploy dist --project-name barhomnz
```

## 8. Production smoke checklist

Run through the deployed app (signed in as owner) and confirm each:

- [ ] Unauthenticated request to `https://<host>/api/health` → 401 envelope.
- [ ] Signed-in app loads; language toggle EN ⇄ AR (RTL mirrors correctly).
- [ ] Settings → shop name/phone/address + timezone saved; daily TL/SYP rates set.
- [ ] Open shift with floats; create a category (or use "suggested categories");
      create a product with opening stock; verify stock movement/audit.
- [ ] Supplier → purchase receiving increases stock and sets latest cost.
- [ ] Cash sale in USD and in TL (converted at today's rate); change correct.
- [ ] ShamCash sale: receipt number required; reusing the number warns with the
      earlier sale; acknowledge-and-retry succeeds once.
- [ ] Oversell attempt is rejected; stock never goes negative.
- [ ] Thermal receipt prints at 80mm; PDF downloads with readable Arabic.
- [ ] Refund a sale: stock restored, current-shift totals drop by the original
      amount/currency; second refund blocked.
- [ ] Reports: daily/profit/top-sellers/stock/low-stock render; CSV export downloads.
- [ ] Close shift with counted cash + ShamCash: expected/variance per currency shown.

## 9. Day-one data entry order

1. Settings: shop profile + today's TL/SYP rates.
2. Inventory: categories (suggested button available), then products with
   opening quantities (counted from shelves; bin labels as used in the shop).
3. Suppliers, then purchases for any stock being received now.
4. Open the first shift with the drawer's starting float per currency.

## 10. Rollback

- Pages keeps prior deployments: dashboard → barhomnz → Deployments →
  "Rollback" on the previous deployment, or redeploy the previous `dist/`
  build (`npx wrangler pages deploy dist --project-name barhomnz` from the
  older commit).
- Database migrations are forward-only in v1; removing a migration requires
  the normal D1 caution — take a `wrangler d1 export` backup before risky
  schema changes:

```bash
npx wrangler d1 export barhomnz --remote --output backup.sql
```

## 11. Local development (unchanged)

```bash
npm run dev                                             # Vite UI only
npm run db:migrate:local                                # local D1 migrations
npx wrangler pages dev dist --port 8788                 # full stack (SPA + Functions + local D1)
npm test                                                # unit suites
node tests/api/<suite>.mjs                              # integration suites (sequential, own ports)
```

Local dev needs **no env vars**: a loopback URL (`localhost` / `127.0.0.1` /
`::1`) with `ENVIRONMENT` unset uses the fixed local identity
(`owner@local`, §5). Production/preview set `ENVIRONMENT=production` and are
always gated by Access.

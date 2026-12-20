# Barhomnz website (Cloudflare Pages)

Official bilingual landing and download page for Barhomnz. Pure static HTML, CSS and JS — **no build step**.

## Folder

```
website/
├── index.html
├── 404.html
├── styles.css
├── app.js
├── favicon.svg
├── _headers          Cloudflare Pages security + cache headers
├── _redirects        /download, /releases, /github, /guide shortcuts
├── robots.txt
├── sitemap.xml
└── assets/
    ├── logo.svg, logo.png, og-cover.png
    ├── fonts/        IBM Plex Sans Arabic (Arabic + Latin, 400/600/700)
    └── screenshots/  real app captures (WebP)
```

## Deploy — option A: Git integration (recommended)

1. Push this repository to GitHub (already at `retr0rev/barhomnz`).
2. In the Cloudflare dashboard open **Workers & Pages → Create → Pages → Connect to Git**.
3. Pick the `retr0rev/barhomnz` repository.
4. Project name: `barhomnz` (gives `https://barhomnz.pages.dev`).
5. Production branch: `main`.
6. Framework preset: **None**.
7. Build command: leave **empty**.
8. Build output directory: `website`.
9. Save and Deploy. Every push to `main` redeploys production; other branches/PRs get preview URLs automatically.

## Deploy — option B: Direct upload with Wrangler

From the repository root:

```powershell
npx wrangler login
npx wrangler pages project create barhomnz --production-branch main
npx wrangler pages deploy website --project-name barhomnz
```

Preview deployment:

```powershell
npx wrangler pages deploy website --project-name barhomnz --branch=preview
```

In CI, set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` and run the deploy command directly.

## Custom domain

1. Cloudflare dashboard → **Workers & Pages → barhomnz → Custom domains → Set up a domain**.
2. Enter your domain (for example `barhomnz.com`) and follow the DNS instructions (automatic if the domain is on Cloudflare DNS; otherwise add the shown CNAME to `barhomnz.pages.dev`).
3. HTTPS is issued automatically.
4. If you use a custom domain, update the absolute URLs in `index.html` (`og:image`), `sitemap.xml` and `robots.txt` from `https://barhomnz.pages.dev/` to your domain.

## Local preview

```powershell
python -m http.server 8080 -d website
# or
npx serve website
```

Open `http://localhost:8080`.

## Notes

- The download button calls `https://api.github.com/repos/retr0rev/barhomnz/releases/latest` and updates the version/size/link automatically; if the API is rate-limited, the static fallback links to the latest GitHub release page.
- `_headers` enforces a strict Content-Security-Policy; keep scripts/styles external (no inline styles or scripts) when editing.
- To regenerate the social preview image after design changes, screenshot `index.html` at 1200×630 and replace `assets/og-cover.png`.

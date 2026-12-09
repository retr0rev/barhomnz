/**
 * POS browse view + ticket shell (no checkout yet).
 *
 * Data comes from `productsApi`/`categoriesApi` (Task 6 replaces the stubs).
 * The cart here is local quick-add counts only — Task 10 replaces it with the
 * real cart reducer and full ticket/payment controls. The search query is
 * owned by App and shared with the top bar.
 */
import { useCallback, useEffect, useState } from 'react'
import { categoriesApi, productsApi, type CategorySummary, type ProductSummary } from '../lib/api'
import { formatUsdCents } from '../lib/format'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { Badge, Button, IconButton, Icon, type BadgeTone } from '../components/ui'
import { SalesHistory } from '../components/SalesHistory'

interface PosProps {
  query: string
}

type StockState = 'inStock' | 'lowStock' | 'outOfStock'

const STOCK_TONES: Record<StockState, BadgeTone> = {
  inStock: 'success',
  lowStock: 'warning',
  outOfStock: 'danger',
}

/** Product/category name with cross-language fallback (spec §5). */
function displayName(
  named: { nameEn: string | null; nameAr: string | null },
  lang: Lang,
  fallback: string,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary || secondary || fallback
}

function stockState(product: ProductSummary): StockState {
  if (product.onHand <= 0) return 'outOfStock'
  if (product.onHand <= product.reorderPoint) return 'lowStock'
  return 'inStock'
}

export function Pos({ query }: PosProps) {
  const { t, lang } = useI18n()
  const [products, setProducts] = useState<ProductSummary[]>([])
  const [categories, setCategories] = useState<CategorySummary[]>([])
  const [categoryId, setCategoryId] = useState<number | 'all'>('all')
  const [counts, setCounts] = useState<Record<number, number>>({})
  const [loading, setLoading] = useState(true)
  const [showHistory, setShowHistory] = useState(false)

  /** Catalog refresh used after a refund restocks products (Task 12/14). */
  const reloadProducts = useCallback(async () => {
    try {
      setProducts(await productsApi.list())
    } catch {
      // Keep the current catalog; the history panel surfaced the refund.
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const [nextProducts, nextCategories] = await Promise.all([
          productsApi.list(),
          categoriesApi.list(),
        ])
        if (!cancelled) {
          setProducts(nextProducts)
          setCategories(nextCategories)
        }
      } catch {
        // Keep the empty catalog state; navigating away and back retries.
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [])

  const search = query.trim().toLowerCase()
  const visibleProducts = products.filter(product => {
    if (categoryId !== 'all' && product.categoryId !== categoryId) return false
    if (!search) return true
    return [product.nameEn, product.nameAr, product.sku].some(value =>
      value ? value.toLowerCase().includes(search) : false,
    )
  })

  const ticketLines = products
    .filter(product => (counts[product.id] ?? 0) > 0)
    .map(product => ({ product, qty: counts[product.id] ?? 0 }))

  const subtotalCents = ticketLines.reduce(
    (sum, line) => sum + line.product.priceUsdCents * line.qty,
    0,
  )
  const ticketCount = ticketLines.reduce((sum, line) => sum + line.qty, 0)

  function setQty(product: ProductSummary, qty: number) {
    setCounts(previous => {
      const next = { ...previous }
      const clamped = Math.max(0, Math.min(product.onHand, qty))
      if (clamped === 0) {
        delete next[product.id]
      } else {
        next[product.id] = clamped
      }
      return next
    })
  }

  function addProduct(product: ProductSummary) {
    setQty(product, (counts[product.id] ?? 0) + 1)
  }

  function removeLine(productId: number) {
    setCounts(previous => {
      const next = { ...previous }
      delete next[productId]
      return next
    })
  }

  const filteredOut = products.length > 0 && visibleProducts.length === 0

  return (
    <div className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-[65fr_35fr] lg:items-start lg:p-6">
      <section className="min-w-0 space-y-4" aria-label={t.pos.title}>
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h1 className="text-lg font-semibold text-ink">{t.pos.title}</h1>
          <div className="flex items-center gap-3">
            <p className="text-xs uppercase tracking-wide text-slate-400">{t.pos.categories}</p>
            <Button
              variant="secondary"
              onClick={() => setShowHistory(true)}
              className="px-3 py-1.5 text-xs"
            >
              <Icon name="purchases" className="h-4 w-4" />
              {t.history.title}
            </Button>
          </div>
        </div>

        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          <button
            type="button"
            onClick={() => setCategoryId('all')}
            aria-pressed={categoryId === 'all'}
            className={`whitespace-nowrap rounded-full border px-3.5 py-1.5 text-sm font-medium transition-colors ${
              categoryId === 'all'
                ? 'border-primary bg-primary text-white'
                : 'border-border bg-card text-slate-600 hover:border-primary/40 hover:text-ink'
            }`}
          >
            {t.pos.allCategories}
          </button>
          {categories.map(category => {
            const active = categoryId === category.id
            return (
              <button
                key={category.id}
                type="button"
                onClick={() => setCategoryId(category.id)}
                aria-pressed={active}
                className={`whitespace-nowrap rounded-full border px-3.5 py-1.5 text-sm font-medium transition-colors ${
                  active
                    ? 'border-primary bg-primary text-white'
                    : 'border-border bg-card text-slate-600 hover:border-primary/40 hover:text-ink'
                }`}
              >
                {displayName(category, lang, String(category.id))}
              </button>
            )
          })}
        </div>

        {loading ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
            {Array.from({ length: 8 }, (_, index) => (
              <div
                key={index}
                className="h-36 animate-pulse rounded-xl border border-border bg-card"
              />
            ))}
          </div>
        ) : visibleProducts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card px-6 py-16 text-center">
            <p className="text-sm font-medium text-slate-600">
              {filteredOut ? t.pos.noResults : t.pos.noProducts}
            </p>
            {products.length === 0 ? (
              <p className="mt-1 text-xs text-slate-400">{t.pos.noProductsHint}</p>
            ) : null}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
            {visibleProducts.map(product => {
              const state = stockState(product)
              const name = displayName(product, lang, product.sku)
              const qty = counts[product.id] ?? 0
              const addDisabled = state === 'outOfStock' || qty >= product.onHand
              return (
                <article
                  key={product.id}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-3 shadow-sm transition-colors hover:border-primary/40"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <Badge tone={STOCK_TONES[state]}>{t.stock[state]}</Badge>
                      <span className="whitespace-nowrap text-sm font-semibold tabular-nums text-ink">
                        {formatUsdCents(product.priceUsdCents, lang)}
                      </span>
                    </div>
                    <div>
                      <h2 className="line-clamp-2 text-sm font-medium leading-snug text-ink">
                        {name}
                      </h2>
                      <p className="mt-1 text-xs text-slate-500">
                        <span className="tabular-nums">{product.sku}</span>
                        {' · '}
                        {t.units[product.unit]}
                        {product.binLabel ? ` · ${product.binLabel}` : ''}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-slate-500">
                      {t.pos.onHand}: <span className="tabular-nums">{product.onHand}</span>
                    </span>
                    <div className="flex items-center gap-1.5">
                      {qty > 0 ? <Badge tone="neutral">{qty}</Badge> : null}
                      <IconButton
                        aria-label={`${t.pos.add}: ${name}`}
                        onClick={() => addProduct(product)}
                        disabled={addDisabled}
                        className="h-8 w-8 bg-primary text-white hover:bg-indigo-600 hover:text-white disabled:hover:bg-primary"
                      >
                        <Icon name="plus" className="h-4 w-4" />
                      </IconButton>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </section>

      <aside
        className="flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm lg:sticky lg:top-4 lg:self-start"
        aria-label={t.ticket.title}
      >
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-ink">{t.ticket.title}</h2>
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-500">
              <span className="tabular-nums">{ticketCount}</span> {t.ticket.items}
            </span>
            <Button
              variant="ghost"
              onClick={() => setCounts({})}
              disabled={ticketLines.length === 0}
              className="px-2 py-1 text-xs"
            >
              {t.ticket.clear}
            </Button>
          </div>
        </header>

        <div className="px-4 py-3">
          {ticketLines.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-sm font-medium text-slate-500">{t.ticket.empty}</p>
              <p className="mt-1 text-xs text-slate-400">{t.ticket.emptyHint}</p>
            </div>
          ) : (
            <ul className="divide-y divide-border">
              {ticketLines.map(line => {
                const name = displayName(line.product, lang, line.product.sku)
                return (
                  <li key={line.product.id} className="flex items-center gap-2 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-ink">{name}</p>
                      <p className="text-xs text-slate-500">
                        <span className="tabular-nums">
                          {formatUsdCents(line.product.priceUsdCents, lang)}
                          {' × '}
                          {line.qty}
                          {' = '}
                          {formatUsdCents(line.product.priceUsdCents * line.qty, lang)}
                        </span>
                      </p>
                    </div>
                    <div className="flex items-center gap-0.5">
                      <IconButton
                        aria-label={`${t.ticket.decrement}: ${name}`}
                        onClick={() => setQty(line.product, line.qty - 1)}
                      >
                        <Icon name="minus" className="h-4 w-4" />
                      </IconButton>
                      <span className="w-6 text-center text-sm font-medium tabular-nums text-ink">
                        {line.qty}
                      </span>
                      <IconButton
                        aria-label={`${t.ticket.increment}: ${name}`}
                        onClick={() => setQty(line.product, line.qty + 1)}
                        disabled={line.qty >= line.product.onHand}
                      >
                        <Icon name="plus" className="h-4 w-4" />
                      </IconButton>
                      <IconButton
                        aria-label={`${t.ticket.remove}: ${name}`}
                        onClick={() => removeLine(line.product.id)}
                      >
                        <Icon name="trash" className="h-4 w-4" />
                      </IconButton>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <footer className="space-y-3 border-t border-border px-4 py-4">
          <div className="flex items-center justify-between text-sm">
            <span className="text-slate-600">{t.ticket.subtotal}</span>
            <span className="font-medium tabular-nums text-ink">
              {formatUsdCents(subtotalCents, lang)}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-slate-600">{t.ticket.discount}</span>
            <span className="tabular-nums text-slate-400" title={t.comingSoon}>
              —
            </span>
          </div>
          <div className="flex items-center justify-between border-t border-border pt-3 text-base font-semibold text-ink">
            <span>{t.ticket.total}</span>
            <span className="tabular-nums">{formatUsdCents(subtotalCents, lang)}</span>
          </div>
          <Button
            disabled
            aria-disabled="true"
            title={t.ticket.checkoutSoon}
            className="w-full py-2.5"
          >
            {t.ticket.checkout}
          </Button>
        </footer>
      </aside>

      <SalesHistory
        open={showHistory}
        onClose={() => setShowHistory(false)}
        onRefunded={reloadProducts}
      />
    </div>
  )
}

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  BadgePercent,
  Check,
  CircleAlert,
  Info,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  ApiRequestError,
  categoriesApi,
  productsApi,
  promotionsApi,
  type CategorySummary,
  type ProductSummary,
  type PromotionDto,
  type PromotionInput,
  type PromotionTargetType,
  type PromotionType,
} from '../lib/api'
import { cn } from '../lib/cn'
import {
  formatDateTime,
  formatMoney,
  formatNumber,
  formatPercentBp,
  normalizeDigits,
  parseMoneyInput,
  toMajorInput,
} from '../lib/format'
import { useLoad } from '../lib/hooks'
import type { Lang } from '../i18n/en'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import promotionsStrings from '../i18n/v2/promotions'
import { useAppStore } from '../store/useAppStore'
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  Segmented,
  Select,
  Skeleton,
  Switch,
  type BadgeTone,
} from '../components/kit'

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

type PromotionsStrings = (typeof promotionsStrings)['ar']
type EditorState = { mode: 'create' } | { mode: 'edit'; promotion: PromotionDto }
type PromotionStatus = 'active' | 'scheduled' | 'expired' | 'paused'

const STATUS_TONE: Record<PromotionStatus, BadgeTone> = {
  active: 'success',
  scheduled: 'info',
  expired: 'neutral',
  paused: 'warning',
}

function localizedName(
  pair: { nameAr?: string | null; nameEn?: string | null },
  lang: Lang,
): string {
  const ar = pair.nameAr?.trim() ?? ''
  const en = pair.nameEn?.trim() ?? ''
  return lang === 'ar' ? ar || en : en || ar
}

/** Same rule the backend `activeNow` filter and pricing engine use. */
function promotionStatus(
  p: { active: boolean; startsAt: number | null; endsAt: number | null },
  now: number,
): PromotionStatus {
  if (!p.active) return 'paused'
  if (p.startsAt !== null && now < p.startsAt) return 'scheduled'
  if (p.endsAt !== null && now > p.endsAt) return 'expired'
  return 'active'
}

function countLabel(count: number, lang: Lang, s: PromotionsStrings): string {
  const n = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0
  const text = formatNumber(n, 0, 0, lang)
  if (n === 0) return s.list.countNone
  if (lang === 'en') {
    return n === 1 ? s.list.countOne : fill(s.list.countMany, { n: text })
  }
  if (n === 1) return s.list.countOne
  if (n === 2) return s.list.countTwo
  const mod100 = n % 100
  if (mod100 >= 3 && mod100 <= 10) return fill(s.list.countFew, { n: text })
  if (mod100 >= 11 && mod100 <= 99) return fill(s.list.countMany, { n: text })
  return fill(s.list.countOther, { n: text })
}

function apiErrorText(err: unknown, s: PromotionsStrings): string {
  if (err instanceof ApiRequestError) {
    switch (err.code) {
      case 'VALIDATION_ERROR':
        return s.errors.validation
      case 'PROMOTION_NOT_FOUND':
        return s.errors.notFound
      case 'FORBIDDEN':
        return s.errors.forbidden
      case 'NETWORK_ERROR':
        return s.errors.network
      default:
        return err.message || s.errors.generic
    }
  }
  if (err instanceof Error && err.message) return err.message
  return s.errors.generic
}

/** Epoch ms → `YYYY-MM-DDTHH:mm` in the device's local timezone. */
function msToLocalInput(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return ''
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** `datetime-local` string → epoch ms, null when blank, 'invalid' when malformed. */
function localInputToMs(value: string): number | null | 'invalid' {
  const text = value.trim()
  if (!text) return null
  const ms = new Date(text).getTime()
  return Number.isFinite(ms) ? ms : 'invalid'
}

function parseIntRange(raw: string, min: number, max: number): number | null {
  const text = normalizeDigits(raw ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

/** Percent input (0–100, up to 2 decimals) → basis points (1% = 100 bp). */
function parsePercentBp(raw: string): number | null {
  const text = normalizeDigits(raw ?? '').trim()
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null
  const pct = Number(text)
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return null
  const bp = Math.round(pct * 100)
  if (!Number.isSafeInteger(bp) || bp < 1 || bp > 10000) return null
  return bp
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <div className="mb-3 flex items-center gap-2.5">
      <h3 className="font-display text-[13px] font-semibold text-ink">{children}</h3>
      <span className="h-px flex-1 bg-line" aria-hidden="true" />
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Table cells                                                                */
/* -------------------------------------------------------------------------- */

function ValueSummary({
  p,
  lang,
  s,
}: {
  p: PromotionDto
  lang: Lang
  s: PromotionsStrings
}) {
  if (p.type === 'percent_off') {
    return (
      <div className="space-y-0.5">
        <p className="num text-[13px] font-semibold text-ink">
          {fill(s.value.percent, { percent: formatPercentBp(p.percentBp, 2, lang) })}
        </p>
        {p.minQty > 1 ? (
          <p className="text-[11px] leading-4 text-muted">
            {fill(s.value.minQtyHint, { n: formatNumber(p.minQty, 0, 0, lang) })}
          </p>
        ) : null}
      </div>
    )
  }
  if (p.type === 'amount_off') {
    return (
      <div className="space-y-0.5">
        <p className="num text-[13px] font-semibold text-ink">
          {formatMoney(-p.amountUsdCents, 'USD', lang)}
        </p>
        <p className="text-[11px] leading-4 text-muted">{s.value.perUnit}</p>
        {p.minQty > 1 ? (
          <p className="text-[11px] leading-4 text-muted">
            {fill(s.value.minQtyHint, { n: formatNumber(p.minQty, 0, 0, lang) })}
          </p>
        ) : null}
      </div>
    )
  }
  return (
    <p className="num text-[13px] font-semibold text-ink">
      {fill(s.value.buyGet, {
        buy: formatNumber(p.buyQty, 0, 0, lang),
        get: formatNumber(p.getQty, 0, 0, lang),
      })}
    </p>
  )
}

function PeriodSummary({
  p,
  lang,
  s,
}: {
  p: PromotionDto
  lang: Lang
  s: PromotionsStrings
}) {
  if (p.startsAt === null && p.endsAt === null) {
    return <span className="text-[12.5px] text-muted">{s.period.always}</span>
  }
  return (
    <div className="space-y-0.5">
      {p.startsAt !== null ? (
        <p className="text-[12px] leading-5 text-ink">
          {fill(s.period.from, { date: formatDateTime(p.startsAt, lang) })}
        </p>
      ) : null}
      {p.endsAt !== null ? (
        <p
          className={cn(
            'text-[12px] leading-5',
            p.startsAt !== null ? 'text-muted' : 'text-ink',
          )}
        >
          {fill(p.startsAt !== null ? s.period.to : s.period.until, {
            date: formatDateTime(p.endsAt, lang),
          })}
        </p>
      ) : null}
    </div>
  )
}

function PromotionsTableSkeleton() {
  return (
    <>
      {[0, 1, 2, 3].map((row) => (
        <tr key={row} className="border-t border-line/70">
          <td className="px-3 py-4">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="mt-1.5 h-3 w-10" />
          </td>
          <td className="px-3 py-4">
            <Skeleton className="h-5 w-28 rounded-full" />
            <Skeleton className="mt-1.5 h-3 w-36" />
          </td>
          <td className="px-3 py-4">
            <Skeleton className="h-4 w-24" />
          </td>
          <td className="px-3 py-4">
            <Skeleton className="h-4 w-20" />
          </td>
          <td className="px-3 py-4">
            <Skeleton className="h-4 w-32" />
          </td>
          <td className="px-3 py-4">
            <Skeleton className="h-5 w-20 rounded-full" />
            <Skeleton className="mt-2 h-5 w-16" />
          </td>
          <td className="px-3 py-4">
            <Skeleton className="ms-auto h-8 w-16" />
          </td>
        </tr>
      ))}
    </>
  )
}

/* -------------------------------------------------------------------------- */
/*  Page                                                                       */
/* -------------------------------------------------------------------------- */

export function PromotionsPage() {
  const { lang } = useI18n()
  const s = tr(promotionsStrings, lang)
  const storeCategories = useAppStore((st) => st.categories)

  const {
    data: promoData,
    loading: promosLoading,
    error: promosError,
    reload: reloadPromos,
    setData: setPromos,
  } = useLoad<PromotionDto[]>(() => promotionsApi.list(), [])
  const {
    data: productData,
    loading: productsLoading,
    error: productsError,
  } = useLoad<ProductSummary[]>(() => productsApi.list({ active: 'all' }), [])

  /* Archived categories may still be targeted by existing promotions; the
     store only holds active ones, so fetch the full list once as a fallback. */
  const [extraCategories, setExtraCategories] = useState<CategorySummary[]>([])
  useEffect(() => {
    let cancelled = false
    categoriesApi
      .list({ includeInactive: true })
      .then((rows) => {
        if (!cancelled) setExtraCategories(rows)
      })
      .catch(() => {
        /* store categories still cover the active targets */
      })
    return () => {
      cancelled = true
    }
  }, [])

  const promotions = useMemo(() => promoData ?? [], [promoData])
  const products = useMemo(() => productData ?? [], [productData])
  const showSkeleton = promosLoading && promoData === null
  const fatalError = promosError !== null && promoData === null

  const productById = useMemo(() => {
    const map = new Map<number, ProductSummary>()
    for (const p of products) map.set(p.id, p)
    return map
  }, [products])

  const sortedProducts = useMemo(() => {
    const locale = lang === 'ar' ? 'ar' : 'en'
    return [...products].sort((a, b) => {
      const aActive = a.active !== false
      const bActive = b.active !== false
      if (aActive !== bActive) return aActive ? -1 : 1
      const aName = localizedName(a, lang) || a.sku
      const bName = localizedName(b, lang) || b.sku
      return aName.localeCompare(bName, locale)
    })
  }, [products, lang])

  const categoryById = useMemo(() => {
    const map = new Map<number, CategorySummary>()
    for (const c of storeCategories) map.set(c.id, c)
    for (const c of extraCategories) if (!map.has(c.id)) map.set(c.id, c)
    return map
  }, [storeCategories, extraCategories])

  const sortedCategories = useMemo(() => {
    const locale = lang === 'ar' ? 'ar' : 'en'
    return [...categoryById.values()].sort((a, b) =>
      localizedName(a, lang).localeCompare(localizedName(b, lang), locale),
    )
  }, [categoryById, lang])

  function productName(id: number): string {
    const p = productById.get(id)
    if (!p) return fill(s.fallbacks.product, { id })
    return localizedName(p, lang) || p.sku || fill(s.fallbacks.product, { id })
  }

  function categoryName(id: number): string {
    const c = categoryById.get(id)
    if (!c) return fill(s.fallbacks.category, { id })
    return localizedName(c, lang) || fill(s.fallbacks.category, { id })
  }

  function targetLabel(p: PromotionDto): string {
    if (p.targetType === 'product') {
      return p.productId !== null ? productName(p.productId) : s.targets.product
    }
    if (p.targetType === 'category') {
      return p.categoryId !== null ? categoryName(p.categoryId) : s.targets.category
    }
    return s.targets.all
  }

  const [editor, setEditor] = useState<EditorState | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<PromotionDto | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [togglingId, setTogglingId] = useState<number | null>(null)

  async function handleToggle(p: PromotionDto, next: boolean) {
    if (togglingId !== null) return
    setTogglingId(p.id)
    try {
      const updated = await promotionsApi.update(p.id, { active: next })
      setPromos((promoData ?? []).map((row) => (row.id === p.id ? updated : row)))
      toast.success(
        fill(next ? s.toasts.toggledOn : s.toasts.toggledOff, {
          name: updated.name || p.name,
        }),
      )
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setTogglingId(null)
    }
  }

  function handleSaved() {
    setEditor(null)
    void reloadPromos()
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await promotionsApi.remove(deleteTarget.id)
      toast.success(fill(s.toasts.deleted, { name: deleteTarget.name }))
      setDeleteTarget(null)
      await reloadPromos()
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setDeleting(false)
    }
  }

  const now = Date.now()

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1400px]">
        <PageHeader
          title={s.title}
          description={s.description}
          actions={
            <Button
              icon={<Plus className="size-4" />}
              onClick={() => setEditor({ mode: 'create' })}
            >
              {s.newPromotion}
            </Button>
          }
        />

        <div
          role="note"
          className="mb-4 flex items-start gap-3 rounded-2xl border border-brand/30 bg-brand-soft px-4 py-3"
        >
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface/80 text-brand">
            <Info className="size-4" />
          </span>
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-ink">{s.info.title}</p>
            <p className="mt-0.5 text-[12.5px] leading-6 text-ink/75">{s.info.body}</p>
          </div>
        </div>

        {promosError !== null && promoData !== null ? (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-2.5 text-[12px] text-danger"
          >
            <span className="inline-flex items-center gap-1.5">
              <CircleAlert className="size-4 shrink-0" />
              {fill(s.refreshError, { message: promosError })}
            </span>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw className="size-3.5" />}
              onClick={() => void reloadPromos()}
              className="h-8 text-danger hover:bg-danger-soft"
            >
              {s.retry}
            </Button>
          </div>
        ) : null}

        {fatalError ? (
          <Card>
            <EmptyState
              icon={<TriangleAlert className="size-6" />}
              title={s.loadErrorTitle}
              description={promosError ?? undefined}
              action={
                <Button
                  variant="secondary"
                  icon={<RefreshCw className="size-4" />}
                  onClick={() => void reloadPromos()}
                >
                  {s.retry}
                </Button>
              }
            />
          </Card>
        ) : (
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-4 sm:px-5">
              <div className="flex items-center gap-2">
                <h2 className="font-display text-[16px] font-semibold text-ink">
                  {s.list.title}
                </h2>
                <Badge tone="neutral" className="num">
                  {showSkeleton ? '…' : countLabel(promotions.length, lang, s)}
                </Badge>
              </div>
            </div>

            {!showSkeleton && promotions.length === 0 ? (
              <EmptyState
                icon={<BadgePercent className="size-6" />}
                title={s.empty.title}
                description={s.empty.description}
                action={
                  <Button
                    icon={<Plus className="size-4" />}
                    onClick={() => setEditor({ mode: 'create' })}
                  >
                    {s.newPromotion}
                  </Button>
                }
              />
            ) : (
              <div className="thin-scroll overflow-x-auto">
                <table className="w-full min-w-[1060px] text-start text-sm">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-start font-medium"
                      >
                        {s.table.colName}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-start font-medium"
                      >
                        {s.table.colType}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-start font-medium"
                      >
                        {s.table.colTarget}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-start font-medium"
                      >
                        {s.table.colValue}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-start font-medium"
                      >
                        {s.table.colPeriod}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-start font-medium"
                      >
                        {s.table.colStatus}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-3 py-2.5 text-end font-medium"
                      >
                        {s.table.colActions}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {showSkeleton ? (
                      <PromotionsTableSkeleton />
                    ) : (
                      promotions.map((p) => {
                        const status = promotionStatus(p, now)
                        const target = targetLabel(p)
                        const editingRow = togglingId === p.id
                        return (
                          <tr
                            key={p.id}
                            className="border-t border-line/70 align-middle transition-colors hover:bg-surface-2/50"
                          >
                            <td className="px-3 py-3.5 align-middle">
                              <p
                                className="max-w-[240px] truncate text-[13px] font-medium text-ink"
                                title={p.name}
                              >
                                {p.name}
                              </p>
                              <p className="num mt-0.5 text-[11px] leading-4 text-muted">
                                #{p.id}
                              </p>
                            </td>
                            <td className="px-3 py-3.5 align-middle">
                              <Badge tone="brand">{s.types[p.type]}</Badge>
                              <p className="mt-1 max-w-[215px] text-[11.5px] leading-5 text-muted">
                                {s.typeDescriptions[p.type]}
                              </p>
                            </td>
                            <td className="px-3 py-3.5 align-middle">
                              <p
                                className="max-w-[200px] truncate text-[12.5px] text-ink"
                                title={target}
                              >
                                {target}
                              </p>
                            </td>
                            <td className="px-3 py-3.5 align-middle">
                              <ValueSummary p={p} lang={lang} s={s} />
                            </td>
                            <td className="px-3 py-3.5 align-middle">
                              <PeriodSummary p={p} lang={lang} s={s} />
                            </td>
                            <td className="px-3 py-3.5 align-middle">
                              <div className="flex flex-col items-start gap-1.5">
                                <Badge tone={STATUS_TONE[status]} dot>
                                  {s.status[status]}
                                </Badge>
                                <span className="inline-flex items-center gap-2">
                                  <Switch
                                    checked={p.active}
                                    onChange={(next) => void handleToggle(p, next)}
                                    disabled={togglingId !== null}
                                    label={fill(s.table.toggleAria, { name: p.name })}
                                  />
                                  {editingRow ? (
                                    <LoaderCircle
                                      className="size-3.5 animate-spin text-muted"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <span className="text-[11.5px] text-muted">
                                      {s.table.enabledLabel}
                                    </span>
                                  )}
                                </span>
                              </div>
                            </td>
                            <td className="px-3 py-3.5 align-middle">
                              <div className="flex items-center justify-end gap-1">
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={fill(s.table.editAria, { name: p.name })}
                                  title={fill(s.table.editAria, { name: p.name })}
                                  onClick={() => setEditor({ mode: 'edit', promotion: p })}
                                >
                                  <Pencil className="size-4" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={fill(s.table.deleteAria, { name: p.name })}
                                  title={fill(s.table.deleteAria, { name: p.name })}
                                  onClick={() => setDeleteTarget(p)}
                                  className="text-danger hover:bg-danger-soft"
                                >
                                  <Trash2 className="size-4" />
                                </Button>
                              </div>
                            </td>
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}
      </div>

      {editor ? (
        <PromotionFormModal
          key={editor.mode === 'edit' ? `edit-${editor.promotion.id}` : 'create'}
          mode={editor.mode}
          promotion={editor.mode === 'edit' ? editor.promotion : null}
          products={sortedProducts}
          productsLoading={productsLoading && productData === null}
          productsError={productsError !== null && productData === null}
          categories={sortedCategories}
          lang={lang}
          s={s}
          onClose={() => setEditor(null)}
          onSaved={handleSaved}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={s.deleteDialog.title}
        confirmLabel={s.deleteDialog.confirm}
        cancelLabel={s.deleteDialog.cancel}
        loading={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      >
        {deleteTarget ? (
          <div className="space-y-2">
            <p className="font-medium text-ink">
              {fill(s.deleteDialog.message, { name: deleteTarget.name })}
            </p>
            <p className="text-[12.5px] leading-6 text-muted">{s.deleteDialog.warning}</p>
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Create / edit modal                                                        */
/* -------------------------------------------------------------------------- */

function PromotionFormModal({
  mode,
  promotion,
  products,
  productsLoading,
  productsError,
  categories,
  lang,
  s,
  onClose,
  onSaved,
}: {
  mode: 'create' | 'edit'
  promotion: PromotionDto | null
  products: ProductSummary[]
  productsLoading: boolean
  productsError: boolean
  categories: CategorySummary[]
  lang: Lang
  s: PromotionsStrings
  onClose: () => void
  onSaved: () => void
}) {
  const isEdit = mode === 'edit' && promotion !== null

  const [name, setName] = useState(promotion?.name ?? '')
  const [type, setType] = useState<PromotionType>(promotion?.type ?? 'percent_off')
  const [targetType, setTargetType] = useState<PromotionTargetType>(
    promotion?.targetType ?? 'all',
  )
  const [productId, setProductId] = useState(
    promotion?.productId != null ? String(promotion.productId) : '',
  )
  const [categoryId, setCategoryId] = useState(
    promotion?.categoryId != null ? String(promotion.categoryId) : '',
  )
  const [productQuery, setProductQuery] = useState('')
  const [percent, setPercent] = useState(() =>
    promotion && promotion.percentBp > 0 ? String(promotion.percentBp / 100) : '',
  )
  const [amount, setAmount] = useState(() =>
    promotion && promotion.amountUsdCents > 0
      ? toMajorInput(promotion.amountUsdCents, 'USD')
      : '',
  )
  const [minQty, setMinQty] = useState(String(promotion?.minQty ?? 1))
  const [buyQty, setBuyQty] = useState(String(promotion?.buyQty ?? 1))
  const [getQty, setGetQty] = useState(String(promotion?.getQty ?? 1))
  const [active, setActive] = useState(promotion?.active ?? true)
  const [startsAt, setStartsAt] = useState(msToLocalInput(promotion?.startsAt ?? null))
  const [endsAt, setEndsAt] = useState(msToLocalInput(promotion?.endsAt ?? null))
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)

  function clearError(...keys: string[]) {
    setErrors((prev) => {
      let changed = false
      const next = { ...prev }
      for (const key of keys) {
        if (next[key] !== undefined) {
          delete next[key]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  const productMap = useMemo(() => {
    const map = new Map<number, ProductSummary>()
    for (const p of products) map.set(p.id, p)
    return map
  }, [products])

  const categoryMap = useMemo(() => {
    const map = new Map<number, CategorySummary>()
    for (const c of categories) map.set(c.id, c)
    return map
  }, [categories])

  const filteredProducts = useMemo(() => {
    const q = productQuery.trim().toLowerCase()
    if (!q) return products
    return products.filter((p) => {
      const haystack = [p.nameAr ?? '', p.nameEn ?? '', p.sku, p.barcode ?? '']
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [products, productQuery])

  /* Keep the selected product visible even when the search text hides it. */
  const productOptions = useMemo(() => {
    const selectedNum = productId ? Number(productId) : Number.NaN
    if (
      Number.isInteger(selectedNum) &&
      selectedNum > 0 &&
      !filteredProducts.some((p) => p.id === selectedNum)
    ) {
      const selected = productMap.get(selectedNum)
      if (selected) return [selected, ...filteredProducts]
    }
    return filteredProducts
  }, [filteredProducts, productId, productMap])

  const selectedProductMissing =
    productId !== '' && !productMap.has(Number(productId))

  const categoryOptions = useMemo(
    () => categories.filter((c) => c.active !== false || String(c.id) === categoryId),
    [categories, categoryId],
  )
  const selectedCategoryMissing =
    categoryId !== '' && !categoryMap.has(Number(categoryId))

  function productOptionLabel(p: ProductSummary): string {
    return fill(s.form.productOption, {
      name: localizedName(p, lang) || p.sku,
      sku: p.sku,
    })
  }

  function categoryOptionLabel(c: CategorySummary): string {
    return localizedName(c, lang) || fill(s.fallbacks.category, { id: c.id })
  }

  const startParsed = localInputToMs(startsAt)
  const endParsed = localInputToMs(endsAt)
  const previewStatus: PromotionStatus | null =
    startParsed === 'invalid' || endParsed === 'invalid'
      ? null
      : promotionStatus({ active, startsAt: startParsed, endsAt: endParsed }, Date.now())

  const parsedBuy = parseIntRange(buyQty, 1, 10000)
  const parsedGet = parseIntRange(getQty, 1, 10000)
  const buyGetHint =
    parsedBuy !== null && parsedGet !== null
      ? fill(s.form.buyGetHint, {
          buy: formatNumber(parsedBuy, 0, 0, lang),
          get: formatNumber(parsedGet, 0, 0, lang),
          total: formatNumber(parsedBuy + parsedGet, 0, 0, lang),
        })
      : s.form.buyGetHintBase

  function handleTypeChange(next: PromotionType) {
    setType(next)
    clearError('percent', 'amount', 'minQty', 'buyQty', 'getQty')
  }

  function handleTargetTypeChange(next: PromotionTargetType) {
    setTargetType(next)
    if (next !== 'product') {
      setProductId('')
      setProductQuery('')
    }
    if (next !== 'category') setCategoryId('')
    clearError('productId', 'categoryId')
  }

  function handleClose() {
    if (saving) return
    onClose()
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const nextErrors: Record<string, string> = {}

    const trimmedName = name.trim()
    if (!trimmedName) nextErrors.name = s.form.nameRequired
    else if (trimmedName.length > 120) nextErrors.name = s.form.nameTooLong

    let productIdValue: number | null = null
    if (targetType === 'product') {
      const n = Number(productId)
      if (!productId || !Number.isSafeInteger(n) || n < 1) {
        nextErrors.productId = s.form.productRequired
      } else {
        productIdValue = n
      }
    }

    let categoryIdValue: number | null = null
    if (targetType === 'category') {
      const n = Number(categoryId)
      if (!categoryId || !Number.isSafeInteger(n) || n < 1) {
        nextErrors.categoryId = s.form.categoryRequired
      } else {
        categoryIdValue = n
      }
    }

    let percentBp = 0
    if (type === 'percent_off') {
      const parsed = parsePercentBp(percent)
      if (parsed === null) nextErrors.percent = s.form.percentError
      else percentBp = parsed
    }

    let amountUsdCents = 0
    if (type === 'amount_off') {
      const parsed = parseMoneyInput(amount, 'USD')
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        nextErrors.amount = s.form.amountError
      } else {
        amountUsdCents = parsed
      }
    }

    let buyQtyValue = 1
    let getQtyValue = 1
    if (type === 'buy_x_get_y') {
      const b = parseIntRange(buyQty, 1, 10000)
      if (b === null) nextErrors.buyQty = s.form.qtyIntError
      else buyQtyValue = b
      const g = parseIntRange(getQty, 1, 10000)
      if (g === null) nextErrors.getQty = s.form.qtyIntError
      else getQtyValue = g
    }

    let minQtyValue = 1
    if (type !== 'buy_x_get_y') {
      const m = parseIntRange(minQty, 1, 100000)
      if (m === null) nextErrors.minQty = s.form.minQtyError
      else minQtyValue = m
    }

    const startValue = localInputToMs(startsAt)
    const endValue = localInputToMs(endsAt)
    let startsAtValue: number | null = null
    let endsAtValue: number | null = null
    if (startValue === 'invalid') nextErrors.startsAt = s.form.startsAtError
    else startsAtValue = startValue
    if (endValue === 'invalid') nextErrors.endsAt = s.form.endsAtError
    else endsAtValue = endValue
    if (
      nextErrors.startsAt === undefined &&
      nextErrors.endsAt === undefined &&
      startsAtValue !== null &&
      endsAtValue !== null &&
      endsAtValue < startsAtValue
    ) {
      nextErrors.range = s.form.rangeError
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      return
    }

    const payload: PromotionInput = {
      name: trimmedName,
      type,
      targetType,
      productId: targetType === 'product' ? productIdValue : null,
      categoryId: targetType === 'category' ? categoryIdValue : null,
      percentBp: type === 'percent_off' ? percentBp : 0,
      amountUsdCents: type === 'amount_off' ? amountUsdCents : 0,
      minQty: type === 'buy_x_get_y' ? 1 : minQtyValue,
      buyQty: type === 'buy_x_get_y' ? buyQtyValue : 1,
      getQty: type === 'buy_x_get_y' ? getQtyValue : 1,
      active,
      startsAt: startsAtValue,
      endsAt: endsAtValue,
    }

    setErrors({})
    setSaving(true)
    try {
      if (isEdit && promotion) {
        const saved = await promotionsApi.update(promotion.id, payload)
        toast.success(fill(s.toasts.updated, { name: saved.name || trimmedName }))
      } else {
        const saved = await promotionsApi.create(payload)
        toast.success(fill(s.toasts.created, { name: saved.name || trimmedName }))
      }
      onSaved()
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={handleClose}
      size="lg"
      dismissible={!saving}
      title={isEdit ? s.form.editTitle : s.form.createTitle}
      description={isEdit ? s.form.editDesc : s.form.createDesc}
      icon={isEdit ? <Pencil className="size-5" /> : <BadgePercent className="size-5" />}
      closeLabel={s.form.cancel}
      footer={
        <>
          <p className="me-auto hidden text-[11.5px] text-muted sm:block">
            {s.form.requiredNote}
          </p>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.form.cancel}
          </Button>
          <Button
            type="submit"
            form="promotion-form"
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {isEdit ? s.form.saveEdit : s.form.saveCreate}
          </Button>
        </>
      }
    >
      <form
        id="promotion-form"
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="space-y-5"
      >
        <section>
          <SectionTitle>{s.form.sectionBasics}</SectionTitle>
          <Field label={s.form.name} required error={errors.name} htmlFor="promotion-name">
            <Input
              id="promotion-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value)
                clearError('name')
              }}
              placeholder={s.form.namePlaceholder}
              invalid={!!errors.name}
              data-autofocus
              autoComplete="off"
            />
          </Field>
        </section>

        <section>
          <SectionTitle>{s.form.sectionRules}</SectionTitle>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-[12.5px] font-medium text-ink">{s.form.typeLabel}</p>
              <Segmented<PromotionType>
                fullWidth
                value={type}
                onChange={handleTypeChange}
                options={[
                  { value: 'percent_off', label: s.types.percent_off },
                  { value: 'amount_off', label: s.types.amount_off },
                  { value: 'buy_x_get_y', label: s.types.buy_x_get_y },
                ]}
              />
              <p className="text-[11.5px] leading-5 text-muted">{s.typeDescriptions[type]}</p>
            </div>

            <div className="space-y-1.5">
              <p className="text-[12.5px] font-medium text-ink">{s.form.targetTypeLabel}</p>
              <Segmented<PromotionTargetType>
                fullWidth
                value={targetType}
                onChange={handleTargetTypeChange}
                options={[
                  { value: 'all', label: s.targets.all },
                  { value: 'product', label: s.targets.product },
                  { value: 'category', label: s.targets.category },
                ]}
              />
            </div>

            {targetType === 'product' ? (
              <div className="space-y-2.5 rounded-2xl border border-line bg-surface-2/40 p-3.5">
                {products.length > 6 ? (
                  <Input
                    leading={<Search className="size-4" />}
                    value={productQuery}
                    onChange={(e) => setProductQuery(e.target.value)}
                    placeholder={s.form.productSearchPlaceholder}
                    aria-label={s.form.productSearchAria}
                    autoComplete="off"
                  />
                ) : null}
                <Field
                  label={s.form.productLabel}
                  required
                  error={errors.productId}
                  htmlFor="promotion-product"
                  hint={
                    productsError && products.length === 0
                      ? s.form.productsUnavailable
                      : undefined
                  }
                >
                  <Select
                    id="promotion-product"
                    value={productId}
                    onChange={(e) => {
                      setProductId(e.target.value)
                      clearError('productId')
                    }}
                    invalid={!!errors.productId}
                  >
                    <option value="">
                      {productOptions.length === 0 && !selectedProductMissing
                        ? productsLoading
                          ? s.form.productLoading
                          : productsError
                            ? s.form.productsUnavailable
                            : s.form.productNoMatches
                        : s.form.productPlaceholder}
                    </option>
                    {selectedProductMissing ? (
                      <option value={productId}>
                        {fill(s.fallbacks.product, { id: productId })}
                      </option>
                    ) : null}
                    {productOptions.map((p) => (
                      <option key={p.id} value={String(p.id)}>
                        {productOptionLabel(p)}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            ) : null}

            {targetType === 'category' ? (
              <div className="rounded-2xl border border-line bg-surface-2/40 p-3.5">
                <Field
                  label={s.form.categoryLabel}
                  required
                  error={errors.categoryId}
                  htmlFor="promotion-category"
                >
                  <Select
                    id="promotion-category"
                    value={categoryId}
                    onChange={(e) => {
                      setCategoryId(e.target.value)
                      clearError('categoryId')
                    }}
                    invalid={!!errors.categoryId}
                  >
                    <option value="">{s.form.categoryPlaceholder}</option>
                    {selectedCategoryMissing ? (
                      <option value={categoryId}>
                        {fill(s.fallbacks.category, { id: categoryId })}
                      </option>
                    ) : null}
                    {categoryOptions.map((c) => (
                      <option key={c.id} value={String(c.id)}>
                        {categoryOptionLabel(c)}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            ) : null}

            {targetType === 'all' ? (
              <p className="rounded-2xl border border-line bg-surface-2/40 px-3.5 py-3 text-[12px] leading-5 text-muted">
                {s.form.targetAllHint}
              </p>
            ) : null}

            <div className="grid gap-4 sm:grid-cols-2">
              {type === 'percent_off' ? (
                <Field
                  label={s.form.percentLabel}
                  required
                  error={errors.percent}
                  hint={s.form.percentHint}
                  htmlFor="promotion-percent"
                >
                  <Input
                    id="promotion-percent"
                    value={percent}
                    onChange={(e) => {
                      setPercent(e.target.value)
                      clearError('percent')
                    }}
                    placeholder={s.form.percentPlaceholder}
                    inputMode="decimal"
                    dir="ltr"
                    className="num text-start"
                    trailing={<span className="text-[12px] font-medium text-muted">%</span>}
                    invalid={!!errors.percent}
                    autoComplete="off"
                  />
                </Field>
              ) : null}

              {type === 'amount_off' ? (
                <Field
                  label={s.form.amountLabel}
                  required
                  error={errors.amount}
                  hint={s.form.amountHint}
                  htmlFor="promotion-amount"
                >
                  <Input
                    id="promotion-amount"
                    value={amount}
                    onChange={(e) => {
                      setAmount(e.target.value)
                      clearError('amount')
                    }}
                    placeholder={s.form.amountPlaceholder}
                    inputMode="decimal"
                    dir="ltr"
                    className="num text-start"
                    leading={<span className="text-[12px] font-medium text-muted">$</span>}
                    invalid={!!errors.amount}
                    autoComplete="off"
                  />
                </Field>
              ) : null}

              {type === 'buy_x_get_y' ? (
                <>
                  <Field
                    label={s.form.buyQtyLabel}
                    required
                    error={errors.buyQty}
                    htmlFor="promotion-buy-qty"
                  >
                    <Input
                      id="promotion-buy-qty"
                      value={buyQty}
                      onChange={(e) => {
                        setBuyQty(e.target.value)
                        clearError('buyQty')
                      }}
                      inputMode="numeric"
                      dir="ltr"
                      className="num text-start"
                      invalid={!!errors.buyQty}
                      autoComplete="off"
                    />
                  </Field>
                  <Field
                    label={s.form.getQtyLabel}
                    required
                    error={errors.getQty}
                    htmlFor="promotion-get-qty"
                  >
                    <Input
                      id="promotion-get-qty"
                      value={getQty}
                      onChange={(e) => {
                        setGetQty(e.target.value)
                        clearError('getQty')
                      }}
                      inputMode="numeric"
                      dir="ltr"
                      className="num text-start"
                      invalid={!!errors.getQty}
                      autoComplete="off"
                    />
                  </Field>
                </>
              ) : null}

              {type !== 'buy_x_get_y' ? (
                <Field
                  label={s.form.minQtyLabel}
                  required
                  error={errors.minQty}
                  hint={s.form.minQtyHint}
                  htmlFor="promotion-min-qty"
                >
                  <Input
                    id="promotion-min-qty"
                    value={minQty}
                    onChange={(e) => {
                      setMinQty(e.target.value)
                      clearError('minQty')
                    }}
                    inputMode="numeric"
                    dir="ltr"
                    className="num text-start"
                    invalid={!!errors.minQty}
                    autoComplete="off"
                  />
                </Field>
              ) : null}
            </div>

            {type === 'buy_x_get_y' ? (
              <p className="text-[11.5px] leading-5 text-muted">{buyGetHint}</p>
            ) : null}
          </div>
        </section>

        <section>
          <SectionTitle>{s.form.sectionSchedule}</SectionTitle>
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-4 rounded-2xl border border-line bg-surface-2/40 px-4 py-3">
              <div className="min-w-0">
                <label
                  htmlFor="promotion-active"
                  className="text-[12.5px] font-medium text-ink"
                >
                  {s.form.activeLabel}
                </label>
                <p className="mt-0.5 text-[11.5px] leading-5 text-muted">
                  {s.form.activeHint}
                </p>
              </div>
              <Switch
                id="promotion-active"
                checked={active}
                onChange={setActive}
                label={s.form.activeLabel}
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={s.form.startsAtLabel}
                error={errors.startsAt}
                htmlFor="promotion-starts-at"
              >
                <Input
                  id="promotion-starts-at"
                  type="datetime-local"
                  value={startsAt}
                  onChange={(e) => {
                    setStartsAt(e.target.value)
                    clearError('startsAt', 'range')
                  }}
                  invalid={!!errors.startsAt}
                />
              </Field>
              <Field
                label={s.form.endsAtLabel}
                error={errors.endsAt ?? errors.range}
                htmlFor="promotion-ends-at"
              >
                <Input
                  id="promotion-ends-at"
                  type="datetime-local"
                  value={endsAt}
                  onChange={(e) => {
                    setEndsAt(e.target.value)
                    clearError('endsAt', 'range')
                  }}
                  invalid={!!(errors.endsAt || errors.range)}
                />
              </Field>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11.5px] leading-5 text-muted">{s.form.scheduleHint}</p>
              {previewStatus ? (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted">
                  {s.form.statusPreview}
                  <Badge tone={STATUS_TONE[previewStatus]} dot>
                    {s.status[previewStatus]}
                  </Badge>
                </span>
              ) : null}
            </div>
          </div>
        </section>
      </form>
    </Modal>
  )
}

export default PromotionsPage

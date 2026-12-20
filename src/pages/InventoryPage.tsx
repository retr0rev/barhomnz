/**
 * Inventory page (Barhomnz 2.0).
 *
 * Stock KPI cards, the movement audit ledger (newest first, client-side
 * filters over the latest 300 rows), low-stock alerts and the adjust-stock
 * modal. Deep links: `?filter=low` starts with the low-only chip on;
 * `?productId=` opens the adjust modal for that product.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  Banknote,
  CircleAlert,
  CircleCheck,
  Download,
  FileText,
  History,
  Layers,
  PackageSearch,
  PackageX,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  TriangleAlert,
  UserRound,
  Warehouse,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  exportCsvUrl,
  inventoryApi,
  productsApi,
  type InventoryKpis,
  type ProductSummary,
  type StockMovementDto,
} from '../lib/api'
import { cn } from '../lib/cn'
import {
  MOVEMENT_KINDS,
  MOVEMENT_KIND_LABELS,
  MOVEMENT_KIND_TONES,
  type MovementKind,
} from '../lib/constants'
import { fill, tr } from '../i18n/v2/tr'
import {
  formatDateTime,
  formatMoney,
  formatNumber,
  formatQty,
} from '../lib/format'
import { saveUrl } from '../lib/download'
import { useLoad } from '../lib/hooks'
import { CategoryIcon } from '../lib/icons'
import { navigate } from '../lib/router'
import { useI18n } from '../i18n'
import { useAppStore } from '../store/useAppStore'
import strings from '../i18n/v2/inventory'
import reportsStrings from '../i18n/v2/reports'
import advancedStrings from '../i18n/v2/inventoryAdvanced'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Input,
  PageHeader,
  Segmented,
  Select,
  Skeleton,
  StatCard,
} from '../components/kit'
import { AdjustStockModal } from '../components/inventory/AdjustStockModal'
import { InventoryValuationView } from '../components/inventory/InventoryValuationView'
import { WarehousesView } from '../components/inventory/WarehousesView'

type InventoryView = 'stock' | 'valuation' | 'warehouses'

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Tint derived from the category colour stored in the database. */
function categorySoft(color: string | null | undefined, percent = 14): string {
  return `color-mix(in srgb, ${color || 'var(--brand)'} ${percent}%, transparent)`
}

/** Category colour that stays legible on both light and dark surfaces. */
function categoryInk(color: string | null | undefined): string {
  return color ? `color-mix(in srgb, ${color} 72%, var(--ink))` : 'var(--brand)'
}

/** Effective low-stock threshold (SCHEMA.md rule). */
function effectiveThreshold(product: ProductSummary, globalThreshold: number): number {
  return (
    product.lowStockThreshold ??
    (product.reorderPoint > 0 ? product.reorderPoint : globalThreshold)
  )
}

function isLowOrOut(product: ProductSummary, globalThreshold: number): boolean {
  if (product.onHand <= 0) return true
  return product.onHand <= effectiveThreshold(product, globalThreshold)
}

function pickName(
  nameEn: string | null | undefined,
  nameAr: string | null | undefined,
  lang: 'ar' | 'en',
): string | null {
  const name = lang === 'en' ? nameEn ?? nameAr : nameAr ?? nameEn
  return name && name.trim() ? name : null
}

function displayName(
  nameEn: string | null | undefined,
  nameAr: string | null | undefined,
  sku: string | null | undefined,
  lang: 'ar' | 'en',
): string {
  const name = pickName(nameEn, nameAr, lang)
  if (name) return name
  return sku && sku.trim() ? sku : '—'
}

type References = typeof strings.ar.references
type ReferenceKey = keyof References

const REFERENCE_TYPE_KEYS: Record<string, ReferenceKey> = {
  sale: 'sale',
  invoice: 'sale',
  refund: 'return',
  return: 'return',
  purchase: 'purchase',
  purchase_order: 'purchaseOrder',
  adjustment: 'adjustment',
  damage: 'damage',
  opening: 'opening',
  other: 'other',
}

function referenceLabel(movement: StockMovementDto, references: References): string | null {
  if (movement.referenceId === null || movement.referenceId === undefined) return null
  const type = (movement.referenceType ?? '').trim().toLowerCase()
  const key = REFERENCE_TYPE_KEYS[type]
  const label = key
    ? references[key]
    : movement.referenceType?.trim() || references.fallback
  return `${label} #${movement.referenceId}`
}

function signedQty(change: number, lang: 'ar' | 'en'): string {
  if (change > 0) return `+${formatQty(change, lang)}`
  if (change < 0) return `−${formatQty(Math.abs(change), lang)}`
  return formatQty(0, lang)
}

function InlineRefreshError({
  message,
  retryLabel,
  onRetry,
}: {
  message: string
  retryLabel: string
  onRetry: () => void
}) {
  return (
    <div
      role="alert"
      className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-2.5 text-[12px] text-danger"
    >
      <span className="inline-flex items-center gap-1.5">
        <CircleAlert className="size-4 shrink-0" />
        {message}
      </span>
      <Button
        variant="ghost"
        size="sm"
        icon={<RefreshCw className="size-3.5" />}
        onClick={onRetry}
        className="h-8 text-danger hover:bg-danger-soft"
      >
        {retryLabel}
      </Button>
    </div>
  )
}

const KIND_FILTERS: readonly (MovementKind | 'all')[] = ['all', ...MOVEMENT_KINDS]

/* -------------------------------------------------------------------------- */
/*  Page                                                                       */
/* -------------------------------------------------------------------------- */

export default function InventoryPage({
  params,
}: {
  params?: Record<string, string>
}) {
  const { lang } = useI18n()
  const t = tr(strings, lang)
  const adv = tr(advancedStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const bumpData = useAppStore((state) => state.bumpData)
  const globalThreshold = settings?.lowStockThreshold ?? 0

  const productsState = useLoad<ProductSummary[]>(() => productsApi.list(), [])
  const kpisState = useLoad<InventoryKpis>(() => inventoryApi.kpis(), [])
  const movementsState = useLoad<StockMovementDto[]>(
    () => inventoryApi.movements({ limit: 300 }),
    [],
  )

  const products = productsState.data ?? []
  const movements = movementsState.data ?? []
  const kpis = kpisState.data

  const productsLoading = productsState.loading && productsState.data === null
  const movementsLoading = movementsState.loading && movementsState.data === null
  const kpisLoading = kpisState.loading && kpisState.data === null
  const productsFatal = productsState.error !== null && productsState.data === null
  const movementsFatal = movementsState.error !== null && movementsState.data === null
  const statsLoading = productsLoading && kpisLoading

  const [view, setView] = useState<InventoryView>(() =>
    params?.view === 'valuation' || params?.view === 'warehouses' ? params.view : 'stock',
  )
  const [kindFilter, setKindFilter] = useState<MovementKind | 'all'>('all')
  const [movementQuery, setMovementQuery] = useState('')
  const [onlyLow, setOnlyLow] = useState(() => params?.filter === 'low')
  const [exporting, setExporting] = useState(false)
  const [adjust, setAdjust] = useState<{ productId: number | null } | null>(null)

  /* Deep link: #/inventory?filter=low starts with the low-only chip on. */
  useEffect(() => {
    if (params?.filter !== 'low') return
    setOnlyLow(true)
    // The productId effect clears the URL once the product modal is opened.
    if (!params?.productId) navigate('inventory')
  }, [params?.filter, params?.productId])

  /* Deep link: #/inventory?productId=12 opens the adjust modal for that product. */
  useEffect(() => {
    const raw = params?.productId
    if (!raw) return
    if (productsState.data === null) {
      if (productsState.error !== null) {
        toast.error(t.errors.productNotFound)
        navigate('inventory')
      }
      return
    }
    const id = Number(raw)
    const found = Number.isFinite(id)
      ? productsState.data.find((product) => product.id === id)
      : undefined
    if (found) setAdjust({ productId: found.id })
    else toast.error(t.errors.productNotFound)
    navigate('inventory')
  }, [params?.productId, productsState.data, productsState.error, t.errors.productNotFound])

  const collator = useMemo(
    () => new Intl.Collator(lang === 'en' ? 'en' : 'ar'),
    [lang],
  )

  const computedStats = useMemo(() => {
    let cost = 0
    let retail = 0
    let low = 0
    let out = 0
    for (const p of products) {
      cost += Math.round(p.onHand * (p.costUsdCents ?? 0))
      retail += Math.round(p.onHand * (p.salePriceUsdCents ?? 0))
      if (p.onHand <= 0) out += 1
      else if (p.onHand <= effectiveThreshold(p, globalThreshold)) low += 1
    }
    return { cost, retail, low, out }
  }, [products, globalThreshold])

  const stats = useMemo(() => {
    if (kpis) {
      return {
        cost: kpis.stockValueUsdCents,
        retail: kpis.retailStockValueUsdCents,
        low: kpis.lowStockCount,
        out: kpis.outOfStockCount,
      }
    }
    return computedStats
  }, [kpis, computedStats])

  const alerts = useMemo(
    () =>
      products
        .filter((p) => isLowOrOut(p, globalThreshold))
        .sort(
          (a, b) =>
            a.onHand - b.onHand ||
            collator.compare(
              displayName(a.nameEn, a.nameAr, a.sku, lang),
              displayName(b.nameEn, b.nameAr, b.sku, lang),
            ) ||
            a.id - b.id,
        ),
    [products, globalThreshold, collator, lang],
  )

  const alertIds = useMemo(() => new Set(alerts.map((p) => p.id)), [alerts])

  const productById = useMemo(
    () => new Map(products.map((p) => [p.id, p])),
    [products],
  )

  const filteredMovements = useMemo(() => {
    const q = movementQuery.trim().toLowerCase()
    return movements
      .filter((m) => {
        if (kindFilter !== 'all' && m.kind !== kindFilter) return false
        if (onlyLow && !alertIds.has(m.productId)) return false
        if (q) {
          const product = productById.get(m.productId)
          const nameEn = m.productNameEn ?? product?.nameEn ?? ''
          const nameAr = m.productNameAr ?? product?.nameAr ?? ''
          const sku = m.sku || product?.sku || ''
          const haystack = `${nameEn} ${nameAr} ${sku}`.toLowerCase()
          if (!haystack.includes(q)) return false
        }
        return true
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)
  }, [movements, kindFilter, onlyLow, alertIds, movementQuery, productById])

  const hasMovementFilters =
    kindFilter !== 'all' || movementQuery.trim() !== '' || onlyLow

  function clearMovementFilters() {
    setKindFilter('all')
    setMovementQuery('')
    setOnlyLow(false)
  }

  function retryAll() {
    void productsState.reload()
    void kpisState.reload()
    void movementsState.reload()
  }

  function handleAdjustSaved(productName: string, delta: number) {
    setAdjust(null)
    void productsState.reload()
    void kpisState.reload()
    void movementsState.reload()
    bumpData()
    navigate('inventory')
    if (delta > 0) {
      toast.success(fill(t.toast.increase, { name: productName, qty: formatQty(delta, lang) }))
    } else {
      toast.success(
        fill(t.toast.decrease, { name: productName, qty: formatQty(Math.abs(delta), lang) }),
      )
    }
  }

  async function handleExport() {
    setExporting(true)
    try {
      const filename = `barhomnz-inventory-${new Date().toISOString().slice(0, 10)}.csv`
      const saved = await saveUrl(exportCsvUrl('inventory'), filename)
      if (saved) toast.success(t.toast.exported, { description: filename })
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : t.errors.exportFailed
      toast.error(message)
    } finally {
      setExporting(false)
    }
  }

  const topError = !productsFatal
    ? (productsState.error ??
      (kpisState.error !== null && kpis === null ? kpisState.error : null) ??
      (movementsFatal ? null : movementsState.error))
    : null

  const loadingHint = <Skeleton className="h-3 w-28" />

  const costHint = kpis
    ? fill(t.stats.costHintKpis, {
        skus: formatNumber(kpis.totalSkus, 0, 0, lang),
        units: formatQty(kpis.totalUnits, lang),
      })
    : t.stats.costHint
  const retailHint = fill(t.stats.retailHint, {
    margin: formatMoney(stats.retail - stats.cost, 'USD', lang),
  })

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1500px]">
        <PageHeader
          title={t.header.title}
          description={t.header.description}
          actions={
            <>
              <Button
                icon={<SlidersHorizontal className="size-4" />}
                onClick={() => setAdjust({ productId: null })}
              >
                {t.header.adjustAction}
              </Button>
              <Button
                variant="secondary"
                icon={<Download className="size-4" />}
                loading={exporting}
                onClick={() => void handleExport()}
              >
                {t.header.exportAction}
              </Button>
              <Button
                variant="secondary"
                icon={<FileText className="size-4" />}
                onClick={() =>
                  navigate('reports', { view: 'detailed', tab: 'inventory-statement' })
                }
              >
                {tr(reportsStrings, lang).detailed.tabs.inventoryStatement}
              </Button>
            </>
          }
        />

        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div role="group" aria-label={adv.views.aria}>
            <Segmented<InventoryView>
              value={view}
              onChange={setView}
              options={[
                {
                  value: 'stock',
                  label: adv.views.stock,
                  icon: <PackageSearch className="size-3.5" />,
                },
                {
                  value: 'valuation',
                  label: adv.views.valuation,
                  icon: <Layers className="size-3.5" />,
                },
                {
                  value: 'warehouses',
                  label: adv.views.warehouses,
                  icon: <Warehouse className="size-3.5" />,
                },
              ]}
            />
          </div>
        </div>

        {view === 'valuation' ? (
          <InventoryValuationView />
        ) : view === 'warehouses' ? (
          <WarehousesView />
        ) : (
          <>
            {topError ? (
              <InlineRefreshError
                message={fill(t.errors.refreshFailed, { message: topError })}
                retryLabel={t.errors.retry}
                onRetry={retryAll}
              />
            ) : null}

            {productsFatal ? (
              <Card>
                <EmptyState
                  icon={<TriangleAlert className="size-6" />}
                  title={t.errors.loadFailed}
                  description={productsState.error ?? undefined}
                  action={
                    <Button
                      variant="secondary"
                      icon={<RefreshCw className="size-4" />}
                      onClick={retryAll}
                    >
                      {t.errors.retry}
                    </Button>
                  }
                />
              </Card>
            ) : (
              <>
                <div className="stagger-children grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
              <StatCard
                label={t.stats.costValue}
                countValue={stats.cost}
                formatCount={(n) => formatMoney(n, 'USD', lang)}
                icon={<Warehouse className="size-5" />}
                tone="brand"
                loading={statsLoading}
                hint={statsLoading ? loadingHint : costHint}
              />
              <StatCard
                label={t.stats.retailValue}
                countValue={stats.retail}
                formatCount={(n) => formatMoney(n, 'USD', lang)}
                icon={<Banknote className="size-5" />}
                tone="info"
                loading={statsLoading}
                hint={statsLoading ? loadingHint : retailHint}
              />
              <StatCard
                label={t.stats.low}
                countValue={stats.low}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<TriangleAlert className="size-5" />}
                tone="warning"
                loading={statsLoading}
                hint={statsLoading ? loadingHint : t.stats.lowHint}
              />
              <StatCard
                label={t.stats.out}
                countValue={stats.out}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<PackageX className="size-5" />}
                tone="danger"
                loading={statsLoading}
                hint={statsLoading ? loadingHint : t.stats.outHint}
              />
            </div>

            <div className="mt-4 grid gap-4 xl:grid-cols-3">
              {/* Movements ledger ----------------------------------------------- */}
              <Card className="min-w-0 overflow-hidden xl:col-span-2">
                <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
                  <CardHeader
                    title={t.movements.title}
                    subtitle={t.movements.subtitle}
                    icon={<History className="size-5" />}
                    action={
                      <Badge tone="neutral" className="num whitespace-nowrap">
                        {movementsFatal || movementsLoading
                          ? '…'
                          : fill(
                              filteredMovements.length === 1
                                ? t.movements.count.one
                                : t.movements.count.other,
                              {
                                count: formatNumber(filteredMovements.length, 0, 0, lang),
                              },
                            )}
                      </Badge>
                    }
                  />
                  <div className="mt-3.5 flex flex-wrap items-center gap-2">
                    <Input
                      leading={<Search className="size-4" />}
                      wrapperClassName="min-w-[200px] flex-1"
                      value={movementQuery}
                      onChange={(e) => setMovementQuery(e.target.value)}
                      placeholder={t.movements.searchPlaceholder}
                      aria-label={t.movements.searchAria}
                      autoComplete="off"
                    />
                    <Select
                      aria-label={t.movements.kindAria}
                      value={kindFilter}
                      onChange={(e) =>
                        setKindFilter(e.target.value as MovementKind | 'all')
                      }
                      className="w-[150px] shrink-0"
                    >
                      {KIND_FILTERS.map((k) => (
                        <option key={k} value={k}>
                          {k === 'all'
                            ? t.movements.allKinds
                            : tr(MOVEMENT_KIND_LABELS[k], lang)}
                        </option>
                      ))}
                    </Select>
                    <button
                      type="button"
                      aria-pressed={onlyLow}
                      onClick={() => setOnlyLow((v) => !v)}
                      title={t.movements.onlyLowTitle}
                      className={cn(
                        'inline-flex h-10 shrink-0 items-center gap-2 rounded-xl border px-3 text-[12.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        onlyLow
                          ? 'border-warning/25 bg-warning-soft text-warning'
                          : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-ink',
                      )}
                    >
                      <TriangleAlert className="size-4" />
                      {t.movements.onlyLow}
                      <span
                        className={cn(
                          'num inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-[10.5px] leading-5',
                          onlyLow
                            ? 'bg-surface/70 text-warning'
                            : 'bg-surface-2 text-muted',
                        )}
                      >
                        {formatNumber(alerts.length, 0, 0, lang)}
                      </span>
                    </button>
                  </div>
                </div>

                {movementsFatal ? (
                  <EmptyState
                    icon={<TriangleAlert className="size-6" />}
                    title={t.movements.loadFailed}
                    description={movementsState.error ?? undefined}
                    action={
                      <Button
                        variant="secondary"
                        icon={<RefreshCw className="size-4" />}
                        onClick={() => void movementsState.reload()}
                      >
                        {t.errors.retry}
                      </Button>
                    }
                  />
                ) : !movementsLoading && movements.length === 0 ? (
                  <EmptyState
                    icon={<History className="size-6" />}
                    title={t.movements.emptyTitle}
                    description={t.movements.emptyDescription}
                  />
                ) : !movementsLoading && filteredMovements.length === 0 ? (
                  <EmptyState
                    icon={<PackageSearch className="size-6" />}
                    title={t.movements.noMatchTitle}
                    description={t.movements.noMatchDescription}
                    action={
                      hasMovementFilters ? (
                        <Button variant="secondary" onClick={clearMovementFilters}>
                          {t.movements.clearFilters}
                        </Button>
                      ) : undefined
                    }
                  />
                ) : (
                  <div className="thin-scroll max-h-[560px] overflow-auto px-1.5 pb-1.5">
                    <table className="w-full min-w-[736px] table-fixed text-start">
                      <colgroup>
                        <col />
                        <col className="w-[100px]" />
                        <col className="w-[66px]" />
                        <col className="w-[68px]" />
                        <col className="w-[64px]" />
                        <col className="w-[112px]" />
                        <col className="w-[122px]" />
                      </colgroup>
                      <thead className="sticky top-0 z-10">
                        <tr className="bg-surface-2 text-[11px] leading-4 text-muted">
                          <th scope="col" className="px-2 py-2.5 text-start font-medium">
                            {t.movements.colProduct}
                          </th>
                          <th scope="col" className="px-2 py-2.5 text-start font-medium">
                            {t.movements.colKind}
                          </th>
                          <th scope="col" className="px-2 py-2.5 text-start font-medium">
                            {t.movements.colChange}
                          </th>
                          <th scope="col" className="px-2 py-2.5 text-start font-medium">
                            {t.movements.colBalance}
                          </th>
                          <th scope="col" className="px-2 py-2.5 text-start font-medium">
                            {t.movements.colCost}
                          </th>
                          <th scope="col" className="px-2 py-2.5 text-start font-medium">
                            {t.movements.colReference}
                          </th>
                          <th scope="col" className="px-2 py-2.5 text-start font-medium">
                            {t.movements.colDate}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {movementsLoading ? (
                          <MovementTableSkeleton />
                        ) : (
                          filteredMovements.map((m) => {
                            const product = productById.get(m.productId)
                            const nameEn = m.productNameEn ?? product?.nameEn ?? null
                            const nameAr = m.productNameAr ?? product?.nameAr ?? null
                            const sku = m.sku || product?.sku || ''
                            const name = displayName(nameEn, nameAr, sku, lang)
                            const color = m.categoryColor ?? product?.categoryColor ?? null
                            const icon = m.categoryIcon ?? product?.categoryIcon ?? null
                            const ref = referenceLabel(m, t.references)
                            const actor = m.actor || t.movements.systemActor
                            return (
                              <tr
                                key={m.id}
                                className={cn(
                                  'border-t border-line/60 align-middle transition-colors hover:bg-surface-2/50',
                                  m.qtyChange < 0 && 'bg-danger-soft/20',
                                )}
                              >
                                <td className="px-2 py-2.5 align-middle">
                                  <div className="flex items-center gap-2.5">
                                    <span
                                      className="flex size-8 shrink-0 items-center justify-center rounded-[10px]"
                                      style={{
                                        backgroundColor: categorySoft(color, 14),
                                        color: categoryInk(color),
                                      }}
                                      aria-hidden="true"
                                    >
                                      <CategoryIcon name={icon} className="size-4" />
                                    </span>
                                    <div className="min-w-0 flex-1">
                                      <p
                                        className="truncate text-[12.5px] font-medium leading-5 text-ink"
                                        title={name}
                                      >
                                        {name}
                                      </p>
                                      <p
                                        className="truncate text-[10.5px] leading-4 text-muted"
                                        title={sku || undefined}
                                      >
                                        {sku ? (
                                          <span dir="ltr" className="num">
                                            {sku}
                                          </span>
                                        ) : (
                                          t.movements.noSku
                                        )}
                                      </p>
                                    </div>
                                  </div>
                                </td>
                                <td className="px-2 py-2.5 align-middle">
                                  <Badge
                                    tone={MOVEMENT_KIND_TONES[m.kind]}
                                    className="px-2 py-0.5 text-[10.5px] font-medium leading-4"
                                  >
                                    {tr(MOVEMENT_KIND_LABELS[m.kind], lang)}
                                  </Badge>
                                </td>
                                <td className="px-2 py-2.5 align-middle">
                                  <span
                                    dir="ltr"
                                    className={cn(
                                      'num whitespace-nowrap text-[12px] font-semibold',
                                      m.qtyChange > 0
                                        ? 'text-success'
                                        : m.qtyChange < 0
                                          ? 'text-danger'
                                          : 'text-muted',
                                    )}
                                  >
                                    {signedQty(m.qtyChange, lang)}
                                  </span>
                                </td>
                                <td className="px-2 py-2.5 align-middle">
                                  <p className="num text-[12px] font-semibold leading-4 text-ink">
                                    {formatQty(m.qtyAfter, lang)}
                                  </p>
                                  <p className="num mt-0.5 text-[10px] leading-4 text-muted">
                                    {fill(t.movements.fromBefore, {
                                      qty: formatQty(m.qtyBefore, lang),
                                    })}
                                  </p>
                                </td>
                                <td className="px-2 py-2.5 align-middle">
                                  <span
                                    dir="ltr"
                                    className="num block text-[12px] font-medium leading-4 text-ink"
                                  >
                                    {formatMoney(m.unitCostUsdCents, 'USD', lang)}
                                  </span>
                                  <span className="mt-0.5 block text-[10px] leading-4 text-muted">
                                    {t.movements.perUnit}
                                  </span>
                                </td>
                                <td className="px-2 py-2.5 align-middle">
                                  <div className="min-w-0">
                                    {m.note ? (
                                      <p
                                        className="truncate text-[11.5px] leading-4 text-ink"
                                        title={m.note}
                                      >
                                        {m.note}
                                      </p>
                                    ) : null}
                                    {ref ? (
                                      <p
                                        className={cn(
                                          'truncate text-[10.5px] leading-4 text-muted',
                                          m.note && 'mt-0.5',
                                        )}
                                        title={ref}
                                      >
                                        {ref}
                                      </p>
                                    ) : null}
                                    {!m.note && !ref ? (
                                      <span className="text-[11.5px] text-muted">—</span>
                                    ) : null}
                                  </div>
                                </td>
                                <td className="px-2 py-2.5 align-middle">
                                  <div className="min-w-0">
                                    <p className="num whitespace-nowrap text-[10.5px] leading-4 text-ink">
                                      {formatDateTime(m.createdAt, lang)}
                                    </p>
                                    <p
                                      className="mt-0.5 flex items-center gap-1 text-[10px] leading-4 text-muted"
                                      title={actor}
                                    >
                                      <UserRound
                                        className="size-3 shrink-0"
                                        aria-hidden="true"
                                      />
                                      <span className="truncate">{actor}</span>
                                    </p>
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

              {/* Alerts + info -------------------------------------------------- */}
              <div className="min-w-0 space-y-4">
                <Card className="overflow-hidden">
                  <div className="border-b border-line px-4 py-4 sm:px-5">
                    <CardHeader
                      title={t.alerts.title}
                      subtitle={
                        productsLoading
                          ? t.alerts.subtitleLoading
                          : alerts.length === 0
                            ? t.alerts.subtitleSafe
                            : t.alerts.subtitleAttention
                      }
                      icon={<TriangleAlert className="size-5" />}
                      action={
                        <Badge
                          tone={alerts.length === 0 ? 'success' : 'warning'}
                          dot
                          className="num"
                        >
                          {productsLoading
                            ? '…'
                            : formatNumber(alerts.length, 0, 0, lang)}
                        </Badge>
                      }
                    />
                  </div>

                  {productsLoading ? (
                    <AlertsSkeleton />
                  ) : alerts.length === 0 ? (
                    <EmptyState
                      compact
                      icon={<CircleCheck className="size-5" />}
                      title={t.alerts.safeTitle}
                      description={t.alerts.safeDescription}
                    />
                  ) : (
                    <ul className="thin-scroll max-h-[430px] divide-y divide-line/60 overflow-y-auto">
                      {alerts.map((p) => {
                        const out = p.onHand <= 0
                        const threshold = effectiveThreshold(p, globalThreshold)
                        const name = displayName(p.nameEn, p.nameAr, p.sku, lang)
                        return (
                          <li
                            key={p.id}
                            className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-2/50 sm:px-5"
                          >
                            <span
                              className="flex size-9 shrink-0 items-center justify-center rounded-xl"
                              style={{
                                backgroundColor: categorySoft(p.categoryColor, 14),
                                color: categoryInk(p.categoryColor),
                              }}
                              aria-hidden="true"
                            >
                              <CategoryIcon
                                name={p.categoryIcon}
                                className="size-[18px]"
                              />
                            </span>
                            <div className="min-w-0 flex-1">
                              <p
                                className="truncate text-[12.5px] font-medium text-ink"
                                title={name}
                              >
                                {name}
                              </p>
                              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                                <Badge
                                  tone={out ? 'danger' : 'warning'}
                                  dot
                                  className="px-2 py-0.5 text-[10.5px] leading-4"
                                >
                                  {out ? t.alerts.outBadge : t.alerts.lowBadge}
                                </Badge>
                                <span className="num text-[10.5px] leading-4 text-muted">
                                  {fill(t.alerts.stockHint, {
                                    stock: formatQty(p.onHand, lang),
                                    threshold: formatQty(threshold, lang),
                                  })}
                                </span>
                              </div>
                            </div>
                            <Button
                              variant="secondary"
                              size="sm"
                              aria-label={fill(t.alerts.adjustAria, { name })}
                              title={t.alerts.adjustTitle}
                              onClick={() => setAdjust({ productId: p.id })}
                              className="h-8 shrink-0 px-2.5 text-[12px]"
                            >
                              {t.alerts.adjustButton}
                            </Button>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </Card>

                <Card className="border-brand/15 bg-brand-soft p-4 shadow-none">
                  <div className="flex items-start gap-3">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-surface/70 text-brand">
                      <ShieldCheck className="size-[18px]" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <p className="text-[12.5px] font-semibold text-ink">
                        {t.audit.title}
                      </p>
                      <p className="mt-1 text-[11.5px] leading-5 text-muted">
                        {t.audit.description}
                      </p>
                    </div>
                  </div>
                </Card>
              </div>
            </div>
              </>
            )}
          </>
        )}
      </div>

      {adjust ? (
        <AdjustStockModal
          products={products}
          initialProductId={adjust.productId}
          onClose={() => setAdjust(null)}
          onSaved={handleAdjustSaved}
        />
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Skeletons                                                                  */
/* -------------------------------------------------------------------------- */

function MovementTableSkeleton() {
  return (
    <>
      {Array.from({ length: 8 }).map((_, i) => (
        <tr key={i} className="border-t border-line/60">
          <td className="px-2 py-3">
            <div className="flex items-center gap-2.5">
              <Skeleton className="size-8 shrink-0 rounded-[10px]" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <Skeleton className="h-3 w-28" />
                <Skeleton className="h-2.5 w-16" />
              </div>
            </div>
          </td>
          <td className="px-2 py-3">
            <Skeleton className="h-5 w-14 rounded-full" />
          </td>
          <td className="px-2 py-3">
            <Skeleton className="h-3 w-9" />
          </td>
          <td className="px-2 py-3">
            <div className="space-y-1.5">
              <Skeleton className="h-3 w-8" />
              <Skeleton className="h-2.5 w-10" />
            </div>
          </td>
          <td className="px-2 py-3">
            <div className="space-y-1.5">
              <Skeleton className="h-3 w-10" />
              <Skeleton className="h-2.5 w-8" />
            </div>
          </td>
          <td className="px-2 py-3">
            <div className="space-y-1.5">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-2.5 w-14" />
            </div>
          </td>
          <td className="px-2 py-3">
            <div className="space-y-1.5">
              <Skeleton className="h-3 w-[92px]" />
              <Skeleton className="h-2.5 w-14" />
            </div>
          </td>
        </tr>
      ))}
    </>
  )
}

function AlertsSkeleton() {
  return (
    <div className="space-y-1 p-3">
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 px-1.5 py-2.5">
          <Skeleton className="size-9 shrink-0 rounded-xl" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className="h-3 w-32" />
            <Skeleton className="h-2.5 w-24" />
          </div>
          <Skeleton className="h-8 w-14 shrink-0 rounded-[10px]" />
        </div>
      ))}
    </div>
  )
}

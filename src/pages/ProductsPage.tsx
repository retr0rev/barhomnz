import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  Archive,
  Barcode,
  Boxes,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Download,
  ImagePlus,
  Info,
  ListTree,
  PackagePlus,
  PackageSearch,
  PackageX,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Star,
  Table2,
  Tags,
  Trash2,
  TriangleAlert,
  Warehouse,
} from 'lucide-react'
import { toast } from 'sonner'
import type { ProductUnit, SecondaryUnit } from '../../shared/types'
import {
  ApiRequestError,
  categoriesApi,
  exportCsvUrl,
  newClientRequestId,
  productImageUrl,
  productsApi,
  type CategoryInput,
  type CategorySummary,
  type ProductInput,
  type ProductPatchInput,
  type ProductSummary,
} from '../lib/api'
import { convertUsdBaseToCurrencyMinor } from '../lib/rates'
import { cn } from '../lib/cn'
import { CATEGORY_COLORS, PRODUCT_UNITS, UNIT_LABELS } from '../lib/constants'
import {
  formatMoney,
  formatNumber,
  formatPercentBp,
  formatProductCount,
  formatQty,
  normalizeDigits,
  parseMoneyInput,
  toMajorInput,
} from '../lib/format'
import { gramsToKgInput, kgInputToGrams } from '../lib/inventory'
import { DEFAULT_UNIT_FACTORS, SECONDARY_UNIT_KEYS, productBaseUnit } from '../lib/units'
import { useLoad } from '../lib/hooks'
import { CATEGORY_ICON_OPTIONS, CategoryIcon, categoryIconLabel } from '../lib/icons'
import { navigate } from '../lib/router'
import { saveUrl } from '../lib/download'
import { useAppStore, type AppRates } from '../store/useAppStore'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import productsStrings from '../i18n/v2/products'
import { LabelPrintModal } from '../components/labels/LabelPrintModal'
import { Badge } from '../components/kit/Badge'
import { Button } from '../components/kit/Button'
import { Card } from '../components/kit/Card'
import { ConfirmDialog } from '../components/kit/ConfirmDialog'
import { EmptyState } from '../components/kit/EmptyState'
import { Field } from '../components/kit/Field'
import { Input } from '../components/kit/Input'
import { Modal } from '../components/kit/Modal'
import { PageHeader } from '../components/kit/PageHeader'
import { Segmented } from '../components/kit/Segmented'
import { Select } from '../components/kit/Select'
import { Skeleton } from '../components/kit/Skeleton'
import { StatCard } from '../components/kit/StatCard'
import { Switch } from '../components/kit/Switch'
import { Textarea } from '../components/kit/Textarea'

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

type Lang = 'ar' | 'en'
type StockState = 'in' | 'low' | 'out'
type StockFilter = 'all' | StockState
type ProductViewMode = 'table' | 'tree'
type ProductsText = (typeof productsStrings)['ar']

interface CategoryTreeItem {
  id: number
  parentId?: number | null
  sortOrder?: number
  nameAr?: string | null
  nameEn?: string | null
}

/**
 * Flatten categories in parent→child DFS order with depth for indentation.
 * Cycles/orphans are still emitted as roots so nothing disappears.
 */
export function categoryTreeRows<T extends CategoryTreeItem>(
  list: readonly T[],
): Array<{ cat: T; depth: number }> {
  const byId = new Map<number, T>()
  for (const cat of list) byId.set(cat.id, cat)
  const children = new Map<number, T[]>()
  const roots: T[] = []
  for (const cat of list) {
    const pid = cat.parentId ?? null
    if (pid !== null && pid !== cat.id && byId.has(pid)) {
      const siblings = children.get(pid) ?? []
      siblings.push(cat)
      children.set(pid, siblings)
    } else {
      roots.push(cat)
    }
  }
  const cmp = (a: T, b: T): number => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id - b.id
  roots.sort(cmp)
  for (const siblings of children.values()) siblings.sort(cmp)
  const out: Array<{ cat: T; depth: number }> = []
  const seen = new Set<number>()
  const walk = (cat: T, depth: number): void => {
    if (seen.has(cat.id)) return
    seen.add(cat.id)
    out.push({ cat, depth })
    for (const child of children.get(cat.id) ?? []) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  for (const cat of list) if (!seen.has(cat.id)) walk(cat, 0)
  return out
}

/** All category ids in the subtree rooted at `rootId` (inclusive). */
export function categoryDescendantIds(
  list: readonly CategoryTreeItem[],
  rootId: number,
): Set<number> {
  const children = new Map<number, number[]>()
  for (const cat of list) {
    const pid = cat.parentId ?? null
    if (pid === null) continue
    const siblings = children.get(pid) ?? []
    siblings.push(cat.id)
    children.set(pid, siblings)
  }
  const result = new Set<number>()
  const stack: number[] = [rootId]
  while (stack.length > 0) {
    const id = stack.pop() as number
    if (result.has(id)) continue
    result.add(id)
    for (const child of children.get(id) ?? []) stack.push(child)
  }
  return result
}

interface ProductModalState {
  mode: 'create' | 'edit'
  product?: ProductSummary
}

function effectiveThreshold(product: ProductSummary, globalThreshold: number): number {
  return (
    product.lowStockThreshold ??
    (product.reorderPoint > 0 ? product.reorderPoint : globalThreshold)
  )
}

function stockStateOf(product: ProductSummary, globalThreshold: number): StockState {
  if (product.onHand <= 0) return 'out'
  if (product.onHand <= effectiveThreshold(product, globalThreshold)) return 'low'
  return 'in'
}

function localizedName(
  pair: { nameAr?: string | null; nameEn?: string | null },
  lang: Lang,
  fallback = '',
): string {
  const ar = pair.nameAr?.trim() ?? ''
  const en = pair.nameEn?.trim() ?? ''
  const chosen = lang === 'ar' ? ar || en : en || ar
  return chosen || fallback
}

/** Tint derived from the category colour stored in the database. */
function categorySoft(color: string | null | undefined, percent = 14): string {
  return `color-mix(in srgb, ${color || 'var(--brand)'} ${percent}%, transparent)`
}

/** Category colour that stays legible on both light and dark surfaces. */
function categoryInk(color: string | null | undefined): string {
  return color ? `color-mix(in srgb, ${color} 72%, var(--ink))` : 'var(--brand)'
}

function priceEquivalents(usdCents: number, rates: AppRates | null, lang: Lang): string[] {
  const parts: string[] = []
  const rate = rates?.SYP
  if (rate?.unitsPerUsd) {
    try {
      const minor = convertUsdBaseToCurrencyMinor(usdCents, 'SYP', rate)
      parts.push(formatMoney(minor, 'SYP', lang))
    } catch {
      // Skip a missing or malformed rate gracefully.
    }
  }
  return parts
}

function parseNonNegInt(raw: string): number | null {
  const text = normalizeDigits(raw ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

function parsePositiveInt(raw: string): number | null {
  const value = parseNonNegInt(raw)
  return value !== null && value >= 1 ? value : null
}

function parseSignedInt(raw: string): number | null {
  const text = normalizeDigits(raw ?? '').trim()
  if (!/^-?\d+$/.test(text)) return null
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

/* -------------------------------------------------------------------------- */
/*  Product image helpers (client-side resize before upload)                   */
/* -------------------------------------------------------------------------- */

const PRODUCT_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const PRODUCT_IMAGE_MAX_SOURCE_BYTES = 8 * 1024 * 1024
const PRODUCT_IMAGE_MAX_OUTPUT_BYTES = 700 * 1024
const PRODUCT_IMAGE_ATTEMPTS: Array<{ maxSide: number; quality: number }> = [
  { maxSide: 640, quality: 0.82 },
  { maxSide: 640, quality: 0.65 },
  { maxSide: 480, quality: 0.65 },
  { maxSide: 480, quality: 0.5 },
  { maxSide: 360, quality: 0.5 },
]

function dataUrlByteLength(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result !== '') resolve(reader.result)
      else reject(new Error('empty'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsDataURL(file)
  })
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('image load failed'))
    img.src = src
  })
}

async function resizeProductImage(file: File): Promise<string> {
  const raw = await readFileAsDataUrl(file)
  const img = await loadImageElement(raw)
  const naturalWidth = img.naturalWidth || img.width || 0
  const naturalHeight = img.naturalHeight || img.height || 0
  if (naturalWidth < 1 || naturalHeight < 1) throw new Error('invalid dimensions')
  for (const attempt of PRODUCT_IMAGE_ATTEMPTS) {
    const scale = Math.min(1, attempt.maxSide / Math.max(naturalWidth, naturalHeight))
    const width = Math.max(1, Math.round(naturalWidth * scale))
    const height = Math.max(1, Math.round(naturalHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('canvas unavailable')
    // JPEG has no alpha channel: paint a white backdrop so transparent PNG/WebP
    // areas do not turn black.
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(img, 0, 0, width, height)
    const dataUrl = canvas.toDataURL('image/jpeg', attempt.quality)
    if (!dataUrl.startsWith('data:image/jpeg;base64,')) throw new Error('encode failed')
    if (dataUrlByteLength(dataUrl) <= PRODUCT_IMAGE_MAX_OUTPUT_BYTES) return dataUrl
  }
  throw new Error('too large')
}

function apiErrorText(err: unknown, s: ProductsText): string {
  if (err instanceof ApiRequestError) {
    switch (err.code) {
      case 'SKU_CONFLICT':
        return s.errors.skuConflict
      case 'BARCODE_CONFLICT':
        return s.errors.barcodeConflict
      case 'PRODUCT_IN_USE':
        return s.errors.productInUse
      case 'CATEGORY_IN_USE':
        return s.errors.categoryInUse
      case 'CATEGORY_HAS_CHILDREN':
        return s.errors.categoryHasChildren
      case 'INVALID_PARENT':
        return s.errors.invalidParent
      case 'INVALID_UNIT':
      case 'INVALID_UNIT_FACTORS':
        return s.errors.invalidUnit
      default:
        return err.message || s.errors.generic
    }
  }
  if (err instanceof Error && err.message) return err.message
  return s.errors.generic
}

function todayStamp(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <div className="mb-3 flex items-center gap-2.5">
      <h3 className="font-display text-[13px] font-semibold text-ink">{children}</h3>
      <span className="h-px flex-1 bg-line" aria-hidden="true" />
    </div>
  )
}

function Equivalents({ parts, className }: { parts: string[]; className?: string }) {
  if (parts.length === 0) return null
  return (
    <span
      className={cn(
        'flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-4 text-muted',
        className,
      )}
    >
      {parts.map((part, index) => (
        <span key={index} className="inline-flex items-center gap-1.5">
          {index > 0 ? (
            <span className="opacity-50" aria-hidden="true">
              ·
            </span>
          ) : null}
          <span dir="ltr" className="num">
            {part}
          </span>
        </span>
      ))}
    </span>
  )
}

function InlineRefreshError({
  message,
  onRetry,
  s,
}: {
  message: string
  onRetry: () => void
  s: ProductsText
}) {
  return (
    <div
      role="alert"
      className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-2.5 text-[12px] text-danger"
    >
      <span className="inline-flex items-center gap-1.5">
        <CircleAlert className="size-4 shrink-0" />
        {fill(s.refreshError, { message })}
      </span>
      <Button
        variant="ghost"
        size="sm"
        icon={<RefreshCw className="size-3.5" />}
        onClick={onRetry}
        className="h-8 text-danger hover:bg-danger-soft"
      >
        {s.retry}
      </Button>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Page                                                                       */
/* -------------------------------------------------------------------------- */

export default function ProductsPage({
  params,
}: {
  params?: Record<string, string>
}) {
  const { lang } = useI18n()
  const s = tr(productsStrings, lang)
  const settings = useAppStore((st) => st.settings)
  const categories = useAppStore((st) => st.categories)
  const rates = useAppStore((st) => st.rates)
  const refreshCategories = useAppStore((st) => st.refreshCategories)
  const bumpData = useAppStore((st) => st.bumpData)

  const { data, loading, error, reload } = useLoad<ProductSummary[]>(
    () => productsApi.list({ active: 'all' }),
    [],
  )
  const products = useMemo(() => data ?? [], [data])
  const activeProducts = useMemo(() => products.filter((p) => p.active !== false), [products])
  const showSkeleton = loading && data === null
  const fatalError = error !== null && data === null
  const globalThreshold = settings?.lowStockThreshold ?? 0

  const [query, setQuery] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [stockFilter, setStockFilter] = useState<StockFilter>('all')
  const [viewMode, setViewMode] = useState<ProductViewMode>('table')
  const [showArchived, setShowArchived] = useState(false)

  const [productModal, setProductModal] = useState<ProductModalState | null>(null)
  const [categoryOpen, setCategoryOpen] = useState(false)
  const [labelsOpen, setLabelsOpen] = useState(false)
  const [archiveTarget, setArchiveTarget] = useState<ProductSummary | null>(null)
  const [archiving, setArchiving] = useState(false)
  const [restoringId, setRestoringId] = useState<number | null>(null)
  const [exporting, setExporting] = useState(false)

  /* Deep link: #/products?action=new opens the create modal once. */
  useEffect(() => {
    if (params?.action !== 'new') return
    setProductModal({ mode: 'create' })
    navigate('products')
  }, [params?.action])

  /* Category filter options: active store categories plus any archived
     category still referenced by a product (so those rows stay filterable). */
  const filterCategories = useMemo(() => {
    const map = new Map<
      number,
      {
        id: number
        nameAr: string | null
        nameEn: string | null
        parentId: number | null
        sortOrder: number
      }
    >()
    for (const c of categories) {
      map.set(c.id, {
        id: c.id,
        nameAr: c.nameAr,
        nameEn: c.nameEn,
        parentId: c.parentId ?? null,
        sortOrder: c.sortOrder ?? 0,
      })
    }
    for (const p of products) {
      if (p.categoryId === null || map.has(p.categoryId)) continue
      map.set(p.categoryId, {
        id: p.categoryId,
        nameAr: p.categoryNameAr ?? null,
        nameEn: p.categoryNameEn ?? null,
        parentId: null,
        sortOrder: 0,
      })
    }
    return [...map.values()]
  }, [categories, products])

  const filterCategoryTree = useMemo(
    () => categoryTreeRows(filterCategories),
    [filterCategories],
  )

  const selectedCategoryIds = useMemo(() => {
    if (categoryFilter === 'all' || categoryFilter === 'none') return null
    const id = Number(categoryFilter)
    if (!Number.isFinite(id)) return null
    return categoryDescendantIds(filterCategories, id)
  }, [categoryFilter, filterCategories])

  const hasUncategorized = useMemo(
    () => products.some((p) => p.categoryId === null),
    [products],
  )

  /* Keep the category filter valid if a category is deleted/archived away. */
  useEffect(() => {
    if (categoryFilter === 'all' || categoryFilter === 'none') return
    if (!filterCategories.some((c) => String(c.id) === categoryFilter)) {
      setCategoryFilter('all')
    }
  }, [filterCategories, categoryFilter])

  useEffect(() => {
    if (categoryFilter === 'none' && !hasUncategorized) setCategoryFilter('all')
  }, [categoryFilter, hasUncategorized])

  const stats = useMemo(() => {
    let cost = 0
    let retail = 0
    let low = 0
    let out = 0
    let activeCount = 0
    let archivedCount = 0
    for (const p of products) {
      if (p.active === false) {
        archivedCount += 1
        continue
      }
      activeCount += 1
      cost += Math.round(p.onHand * (p.costUsdCents ?? 0))
      retail += Math.round(p.onHand * (p.salePriceUsdCents ?? 0))
      const st = stockStateOf(p, globalThreshold)
      if (st === 'low') low += 1
      else if (st === 'out') out += 1
    }
    return { activeCount, archivedCount, cost, retail, low, out }
  }, [products, globalThreshold])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const locale = lang === 'ar' ? 'ar' : 'en'
    const catValue =
      categoryFilter === 'all' || categoryFilter === 'none'
        ? categoryFilter
        : Number(categoryFilter)
    return products
      .filter((p) => {
        if (!showArchived && p.active === false) return false
        if (catValue === 'none') {
          if (p.categoryId !== null) return false
        } else if (selectedCategoryIds) {
          // Parent category selection includes all descendant categories.
          if (p.categoryId === null || !selectedCategoryIds.has(p.categoryId)) return false
        } else if (typeof catValue === 'number' && !Number.isNaN(catValue)) {
          if (p.categoryId !== catValue) return false
        }
        if (q) {
          const haystack = [p.nameAr ?? '', p.nameEn ?? '', p.sku, p.barcode ?? '']
            .join(' ')
            .toLowerCase()
          if (!haystack.includes(q)) return false
        }
        if (stockFilter !== 'all' && stockStateOf(p, globalThreshold) !== stockFilter) {
          return false
        }
        return true
      })
      .sort((a, b) => {
        const aActive = a.active !== false
        const bActive = b.active !== false
        if (aActive !== bActive) return aActive ? -1 : 1
        const aFav = a.isFavorite === true
        const bFav = b.isFavorite === true
        if (aFav !== bFav) return aFav ? -1 : 1
        return localizedName(a, lang, a.sku).localeCompare(
          localizedName(b, lang, b.sku),
          locale,
        )
      })
  }, [
    products,
    query,
    categoryFilter,
    selectedCategoryIds,
    stockFilter,
    showArchived,
    globalThreshold,
    lang,
  ])

  const hasActiveFilters =
    query.trim() !== '' || categoryFilter !== 'all' || stockFilter !== 'all'
  const hasArchivedProducts = stats.archivedCount > 0

  function clearFilters() {
    setQuery('')
    setCategoryFilter('all')
    setStockFilter('all')
  }

  function handleProductSaved() {
    setProductModal(null)
    void reload()
    void refreshCategories()
    bumpData()
  }

  function handleCategoryChanged() {
    void reload()
    bumpData()
  }

  async function handleExport() {
    setExporting(true)
    try {
      const saved = await saveUrl(
        exportCsvUrl('products'),
        `barhomnz-products-${todayStamp()}.csv`,
      )
      if (saved) toast.success(s.toasts.exported)
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setExporting(false)
    }
  }

  async function confirmArchive() {
    if (!archiveTarget || archiving) return
    setArchiving(true)
    try {
      await productsApi.archive(archiveTarget.id)
      toast.success(
        fill(s.toasts.archivedName, {
          name: localizedName(archiveTarget, lang, archiveTarget.sku),
        }),
      )
      setArchiveTarget(null)
      await reload()
      await refreshCategories()
      bumpData()
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setArchiving(false)
    }
  }

  async function handleRestore(product: ProductSummary) {
    if (restoringId !== null) return
    setRestoringId(product.id)
    try {
      await productsApi.update(product.id, { active: true })
      toast.success(
        fill(s.toasts.restoredName, {
          name: localizedName(product, lang, product.sku),
        }),
      )
      await reload()
      await refreshCategories()
      bumpData()
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setRestoringId(null)
    }
  }

  const loadingHint = <Skeleton className="h-3 w-28" />
  const lowHint = stats.low === 0 ? s.stats.lowHintNone : s.stats.lowHintSome
  const outHint = stats.out === 0 ? s.stats.outHintNone : s.stats.outHintSome

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1500px]">
        <PageHeader
          title={s.title}
          description={s.description}
          actions={
            <>
              <Button
                icon={<Plus className="size-4" />}
                onClick={() => setProductModal({ mode: 'create' })}
              >
                {s.addProduct}
              </Button>
              <Button
                variant="secondary"
                icon={<Tags className="size-4" />}
                onClick={() => setCategoryOpen(true)}
              >
                {s.manageCategories}
              </Button>
              <Button
                variant="secondary"
                icon={<Printer className="size-4" />}
                title={s.printLabelsTitle}
                onClick={() => setLabelsOpen(true)}
              >
                {s.printLabels}
              </Button>
              <Button
                variant="secondary"
                icon={<Download className="size-4" />}
                loading={exporting}
                onClick={() => void handleExport()}
              >
                {s.exportCsv}
              </Button>
            </>
          }
        />

        {error !== null && data !== null ? (
          <InlineRefreshError
            message={error}
            onRetry={() => void reload()}
            s={s}
          />
        ) : null}

        {fatalError ? (
          <Card>
            <EmptyState
              icon={<TriangleAlert className="size-6" />}
              title={s.loadErrorTitle}
              description={error ?? undefined}
              action={
                <Button
                  variant="secondary"
                  icon={<RefreshCw className="size-4" />}
                  onClick={() => void reload()}
                >
                  {s.retry}
                </Button>
              }
            />
          </Card>
        ) : (
          <>
            <div className="stagger-children grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
              <StatCard
                label={s.stats.activeCount}
                countValue={stats.activeCount}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<Boxes className="size-5" />}
                tone="brand"
                loading={showSkeleton}
                hint={
                  showSkeleton
                    ? loadingHint
                    : fill(s.stats.activeHint, {
                        total: formatNumber(products.length, 0, 0, lang),
                      })
                }
              />
              <StatCard
                label={s.stats.costValue}
                value={<span className="num">{formatMoney(stats.cost, 'USD', lang)}</span>}
                icon={<Warehouse className="size-5" />}
                tone="info"
                loading={showSkeleton}
                hint={
                  showSkeleton
                    ? loadingHint
                    : fill(s.stats.retailHint, {
                        value: formatMoney(stats.retail, 'USD', lang),
                      })
                }
              />
              <StatCard
                label={s.stats.lowCount}
                countValue={stats.low}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<TriangleAlert className="size-5" />}
                tone="warning"
                loading={showSkeleton}
                hint={showSkeleton ? loadingHint : lowHint}
              />
              <StatCard
                label={s.stats.outCount}
                countValue={stats.out}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<PackageX className="size-5" />}
                tone="danger"
                loading={showSkeleton}
                hint={showSkeleton ? loadingHint : outHint}
              />
            </div>

            <Card className="mt-4 overflow-hidden">
              <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2">
                    <h2 className="font-display text-[16px] font-semibold text-ink">
                      {s.listTitle}
                    </h2>
                    <Badge tone="neutral" className="num">
                      {showSkeleton ? '…' : formatProductCount(filtered.length, lang)}
                    </Badge>
                  </div>
                  <button
                    type="button"
                    aria-pressed={showArchived}
                    onClick={() => setShowArchived((v) => !v)}
                    className={cn(
                      'inline-flex h-9 items-center gap-2 rounded-xl border px-3 text-[12.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      showArchived
                        ? 'border-brand/25 bg-brand-soft text-brand'
                        : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-ink',
                    )}
                  >
                    <Archive className="size-4" />
                    {s.showArchived}
                    <span
                      className={cn(
                        'num inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-[10.5px] leading-5',
                        showArchived
                          ? 'bg-surface/70 text-brand'
                          : 'bg-surface-2 text-muted',
                      )}
                    >
                      {showSkeleton ? '…' : formatNumber(stats.archivedCount, 0, 0, lang)}
                    </span>
                  </button>
                </div>

                <div className="mt-3.5 flex flex-wrap items-center gap-2">
                  <Input
                    leading={<Search className="size-4" />}
                    wrapperClassName="min-w-[220px] flex-1"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={s.searchPlaceholder}
                    aria-label={s.searchAria}
                    autoComplete="off"
                  />
                  <Select
                    aria-label={s.categoryFilterAria}
                    value={categoryFilter}
                    onChange={(e) => setCategoryFilter(e.target.value)}
                    className="w-[170px] shrink-0"
                  >
                    <option value="all">{s.allCategories}</option>
                    {filterCategoryTree.map(({ cat, depth }) => (
                      <option key={cat.id} value={String(cat.id)}>
                        {`${'— '.repeat(depth)}${localizedName(cat, lang, `#${cat.id}`)}`}
                      </option>
                    ))}
                    {hasUncategorized ? <option value="none">{s.uncategorized}</option> : null}
                  </Select>
                  <Segmented
                    value={stockFilter}
                    onChange={(v) => setStockFilter(v as StockFilter)}
                    options={[
                      { value: 'all', label: s.stockAll },
                      { value: 'in', label: s.stockIn },
                      { value: 'low', label: s.stockLow },
                      { value: 'out', label: s.stockOut },
                    ]}
                  />
                  <div role="group" aria-label={s.viewModeAria} className="ms-auto">
                    <Segmented
                      value={viewMode}
                      onChange={(v) => setViewMode(v as ProductViewMode)}
                      options={[
                        {
                          value: 'table',
                          label: s.viewTable,
                          icon: <Table2 className="size-3.5" />,
                        },
                        {
                          value: 'tree',
                          label: s.viewTree,
                          icon: <ListTree className="size-3.5" />,
                        },
                      ]}
                    />
                  </div>
                </div>
              </div>

              {!showSkeleton && products.length === 0 ? (
                <EmptyState
                  icon={<PackagePlus className="size-6" />}
                  title={s.emptyCatalogTitle}
                  description={s.emptyCatalogDesc}
                  action={
                    <Button
                      icon={<Plus className="size-4" />}
                      onClick={() => setProductModal({ mode: 'create' })}
                    >
                      {s.addProduct}
                    </Button>
                  }
                />
              ) : !showSkeleton && filtered.length === 0 ? (
                <EmptyState
                  icon={<PackageSearch className="size-6" />}
                  title={s.emptyFilteredTitle}
                  description={s.emptyFilteredDesc}
                  action={
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {hasActiveFilters ? (
                        <Button variant="secondary" onClick={clearFilters}>
                          {s.clearFilters}
                        </Button>
                      ) : null}
                      {!showArchived && hasArchivedProducts ? (
                        <Button
                          variant="secondary"
                          icon={<Archive className="size-4" />}
                          onClick={() => setShowArchived(true)}
                        >
                          {s.showArchived}
                        </Button>
                      ) : null}
                      <Button
                        icon={<Plus className="size-4" />}
                        onClick={() => setProductModal({ mode: 'create' })}
                      >
                        {s.addProduct}
                      </Button>
                    </div>
                  }
                />
              ) : viewMode === 'tree' ? (
                showSkeleton ? (
                  <div className="space-y-2 p-4" aria-hidden="true">
                    {Array.from({ length: 5 }).map((_, i) => (
                      <Skeleton key={i} className="h-12 rounded-2xl" />
                    ))}
                  </div>
                ) : (
                  <ProductTreeView
                    categories={categories}
                    products={filtered}
                    lang={lang}
                    s={s}
                    globalThreshold={globalThreshold}
                    onEdit={(product) => setProductModal({ mode: 'edit', product })}
                  />
                )
              ) : (
                <div className="thin-scroll overflow-x-auto px-2 pb-2">
                  <table className="w-full min-w-[980px] text-start">
                    <thead>
                      <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {s.thProduct}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {s.thCategory}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {s.thPrice}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {s.thStock}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {s.thStatus}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                          {s.thActions}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {showSkeleton ? (
                        <ProductTableSkeleton />
                      ) : (
                        filtered.map((p) => {
                          const st = stockStateOf(p, globalThreshold)
                          const threshold = effectiveThreshold(p, globalThreshold)
                          const name = localizedName(p, lang, p.sku)
                          const catName =
                            p.categoryId !== null
                              ? localizedName(
                                  { nameAr: p.categoryNameAr, nameEn: p.categoryNameEn },
                                  lang,
                                )
                              : ''
                          const baseUnit = productBaseUnit(p)
                          const saleEquivParts = priceEquivalents(
                            p.salePriceUsdCents ?? 0,
                            rates,
                            lang,
                          )
                          const archived = p.active === false
                          const openEdit = () =>
                            setProductModal({ mode: 'edit', product: p })
                          return (
                            <tr
                              key={p.id}
                              tabIndex={0}
                              onClick={openEdit}
                              onKeyDown={(e) => {
                                if (e.target !== e.currentTarget) return
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault()
                                  openEdit()
                                }
                              }}
                              className={cn(
                                'cursor-pointer border-t border-line/70 transition-colors hover:bg-surface-2/60 focus-visible:bg-surface-2/70',
                                archived && 'bg-surface-2/30',
                              )}
                            >
                              <td className="px-3 py-3 align-middle">
                                <div className="flex items-center gap-3">
                                  {p.hasImage ? (
                                    <img
                                      src={productImageUrl(p.id, p.imageUpdatedAt)}
                                      alt=""
                                      loading="lazy"
                                      className="size-10 shrink-0 rounded-[13px] border border-line bg-surface-2 object-cover"
                                    />
                                  ) : (
                                    <span
                                      className="flex size-10 shrink-0 items-center justify-center rounded-[13px]"
                                      style={{
                                        backgroundColor: categorySoft(p.categoryColor, 14),
                                        color: categoryInk(p.categoryColor),
                                      }}
                                      aria-hidden="true"
                                    >
                                      <CategoryIcon name={p.categoryIcon} className="size-[19px]" />
                                    </span>
                                  )}
                                  <div className="min-w-0">
                                    <p
                                      className={cn(
                                        'max-w-[240px] truncate text-[13px] font-medium text-ink xl:max-w-[280px]',
                                        archived && 'text-muted',
                                      )}
                                      title={name}
                                    >
                                      {name}
                                    </p>
                                    <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-4 text-muted">
                                      <span dir="ltr" className="num">
                                        {p.sku}
                                      </span>
                                      {p.barcode ? (
                                        <>
                                          <span className="opacity-50" aria-hidden="true">
                                            ·
                                          </span>
                                          <span
                                            dir="ltr"
                                            className="num inline-flex items-center gap-1"
                                            title={fill(s.barcodeTitle, { code: p.barcode })}
                                          >
                                            <Barcode className="size-3 shrink-0" />
                                            {p.barcode}
                                          </span>
                                        </>
                                      ) : null}
                                    </p>
                                  </div>
                                </div>
                              </td>
                              <td className="px-3 py-3 align-middle">
                                {catName ? (
                                  <Badge
                                    tone="neutral"
                                    className="gap-1.5 bg-surface-2/70 font-medium text-ink"
                                  >
                                    <span
                                      className="size-1.5 shrink-0 rounded-full"
                                      style={{ backgroundColor: categoryInk(p.categoryColor) }}
                                      aria-hidden="true"
                                    />
                                    <span className="max-w-[150px] truncate">{catName}</span>
                                  </Badge>
                                ) : (
                                  <span className="text-[11.5px] text-muted">{s.uncategorized}</span>
                                )}
                              </td>
                              <td className="px-3 py-3 align-middle">
                                <p
                                  className={cn(
                                    'num text-[13px] font-semibold text-ink',
                                    archived && 'text-muted',
                                  )}
                                >
                                  {formatMoney(p.salePriceUsdCents ?? 0, 'USD', lang)}
                                </p>
                                <Equivalents parts={saleEquivParts} className="mt-0.5" />
                                {typeof p.wholesalePriceUsdCents === 'number' ? (
                                  <p className="num mt-0.5 text-[10.5px] leading-4 text-brand">
                                    {fill(s.wholesaleLabel, {
                                      value: formatMoney(p.wholesalePriceUsdCents, 'USD', lang),
                                    })}
                                  </p>
                                ) : null}
                                <p className="num mt-0.5 text-[10.5px] leading-4 text-muted">
                                  {fill(s.costLabel, {
                                    value: formatMoney(p.costUsdCents ?? 0, 'USD', lang),
                                  })}
                                </p>
                              </td>
                              <td className="px-3 py-3 align-middle">
                                <div className="flex flex-col items-start gap-1">
                                  <span className="inline-flex items-baseline gap-1">
                                    <span
                                      dir="ltr"
                                      className={cn(
                                        'num text-[13px] font-semibold',
                                        st === 'out'
                                          ? 'text-danger'
                                          : st === 'low'
                                            ? 'text-warning'
                                            : 'text-ink',
                                      )}
                                    >
                                      {formatQty(p.onHand, lang)}
                                    </span>
                                    <span className="text-[11px] text-muted">
                                      {tr(UNIT_LABELS[baseUnit], lang)}
                                    </span>
                                  </span>
                                  <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                                    <Badge
                                      tone={
                                        st === 'out'
                                          ? 'danger'
                                          : st === 'low'
                                            ? 'warning'
                                            : 'success'
                                      }
                                      dot
                                    >
                                      {st === 'out'
                                        ? s.stockOut
                                        : st === 'low'
                                          ? s.stockLow
                                          : s.stockIn}
                                    </Badge>
                                    {st === 'low' ? (
                                      <span className="num text-[10.5px] text-muted">
                                        {fill(s.thresholdLabel, {
                                          value: formatQty(threshold, lang),
                                        })}
                                      </span>
                                    ) : null}
                                  </span>
                                </div>
                              </td>
                              <td className="px-3 py-3 align-middle">
                                {archived ? (
                                  <Badge tone="neutral" className="gap-1">
                                    <Archive className="size-3" />
                                    {s.statusArchived}
                                  </Badge>
                                ) : p.isFavorite ? (
                                  <Badge tone="accent" className="gap-1">
                                    <Star className="size-3 fill-current" />
                                    {s.statusFavorite}
                                  </Badge>
                                ) : (
                                  <Badge tone="brand" dot>
                                    {s.statusActive}
                                  </Badge>
                                )}
                              </td>
                              <td className="px-3 py-3 align-middle">
                                <div className="flex items-center justify-end gap-0.5">
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label={fill(s.editAria, { name })}
                                    title={s.editTitle}
                                    className="text-muted hover:text-ink"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      openEdit()
                                    }}
                                  >
                                    <Pencil className="size-4" />
                                  </Button>
                                  {!archived ? (
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      aria-label={fill(s.archiveAria, { name })}
                                      title={s.archiveTitle}
                                      className="text-muted hover:bg-danger-soft hover:text-danger"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        setArchiveTarget(p)
                                      }}
                                    >
                                      <Archive className="size-4" />
                                    </Button>
                                  ) : (
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      aria-label={fill(s.restoreAria, { name })}
                                      title={s.restoreTitle}
                                      loading={restoringId === p.id}
                                      className="text-brand hover:bg-brand-soft"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        void handleRestore(p)
                                      }}
                                    >
                                      <RotateCcw className="size-4" />
                                    </Button>
                                  )}
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label={fill(s.adjustAria, { name })}
                                    title={s.adjustTitle}
                                    className="text-muted hover:text-brand"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      navigate('inventory', { productId: String(p.id) })
                                    }}
                                  >
                                    <SlidersHorizontal className="size-4" />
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
          </>
        )}
      </div>

      {productModal ? (
        <ProductFormModal
          key={
            productModal.mode === 'edit'
              ? `edit-${productModal.product?.id ?? 'unknown'}`
              : 'create'
          }
          product={productModal.mode === 'edit' ? (productModal.product ?? null) : null}
          onClose={() => setProductModal(null)}
          onSaved={handleProductSaved}
        />
      ) : null}

      <LabelPrintModal
        open={labelsOpen}
        onClose={() => setLabelsOpen(false)}
        products={activeProducts}
      />

      {categoryOpen ? (
        <CategoryManagerModal
          products={products}
          onClose={() => setCategoryOpen(false)}
          onChanged={handleCategoryChanged}
        />
      ) : null}

      <ConfirmDialog
        open={archiveTarget !== null}
        title={s.archiveDialog.title}
        description={
          archiveTarget
            ? fill(s.archiveDialog.description, {
                name: localizedName(archiveTarget, lang, archiveTarget.sku),
              })
            : undefined
        }
        confirmLabel={s.archiveDialog.confirm}
        cancelLabel={s.archiveDialog.cancel}
        loading={archiving}
        onClose={() => {
          if (!archiving) setArchiveTarget(null)
        }}
        onConfirm={() => void confirmArchive()}
      >
        <p className="text-[12.5px] leading-6 text-muted">{s.archiveDialog.body}</p>
      </ConfirmDialog>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Item tree view                                                             */
/* -------------------------------------------------------------------------- */

const UNCATEGORIZED_KEY = -1

function ProductTreeView({
  categories,
  products,
  lang,
  s,
  globalThreshold,
  onEdit,
}: {
  categories: CategorySummary[]
  products: ProductSummary[]
  lang: Lang
  s: ProductsText
  globalThreshold: number
  onEdit: (product: ProductSummary) => void
}) {
  // Default all branches expanded; only explicitly collapsed ids are stored.
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set())

  const model = useMemo(() => {
    const list: CategorySummary[] = categories.filter((c) => c.active !== false)
    const byId = new Map<number, CategorySummary>()
    for (const cat of list) byId.set(cat.id, cat)
    // Products may reference a category missing from the active store list
    // (e.g. archived category shown via "Show archived"); keep them visible.
    for (const p of products) {
      if (p.categoryId === null || byId.has(p.categoryId)) continue
      const fallback: CategorySummary = {
        id: p.categoryId,
        nameAr: p.categoryNameAr ?? null,
        nameEn: p.categoryNameEn ?? null,
        active: true,
        color: p.categoryColor ?? '#1d3f58',
        icon: p.categoryIcon ?? 'package',
        sortOrder: 0,
        parentId: null,
      }
      list.push(fallback)
      byId.set(fallback.id, fallback)
    }

    const children = new Map<number, CategorySummary[]>()
    const roots: CategorySummary[] = []
    for (const cat of list) {
      const pid = cat.parentId ?? null
      if (pid !== null && pid !== cat.id && byId.has(pid)) {
        const siblings = children.get(pid) ?? []
        siblings.push(cat)
        children.set(pid, siblings)
      } else {
        roots.push(cat)
      }
    }
    const cmp = (a: CategorySummary, b: CategorySummary): number =>
      (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id - b.id
    roots.sort(cmp)
    for (const siblings of children.values()) siblings.sort(cmp)

    const productsByCat = new Map<number, ProductSummary[]>()
    const uncategorized: ProductSummary[] = []
    for (const p of products) {
      if (p.categoryId !== null && byId.has(p.categoryId)) {
        const bucket = productsByCat.get(p.categoryId) ?? []
        bucket.push(p)
        productsByCat.set(p.categoryId, bucket)
      } else {
        uncategorized.push(p)
      }
    }

    const qtyOf = (items: ProductSummary[]): number =>
      items.reduce((sum, p) => sum + (Number.isFinite(p.onHand) ? p.onHand : 0), 0)
    const stats = new Map<number, { count: number; qty: number }>()
    const visiting = new Set<number>()
    const aggregate = (id: number): { count: number; qty: number } => {
      const cached = stats.get(id)
      if (cached) return cached
      if (visiting.has(id)) return { count: 0, qty: 0 }
      visiting.add(id)
      const own = productsByCat.get(id) ?? []
      let count = own.length
      let qty = qtyOf(own)
      for (const child of children.get(id) ?? []) {
        const sub = aggregate(child.id)
        count += sub.count
        qty += sub.qty
      }
      visiting.delete(id)
      const result = { count, qty }
      stats.set(id, result)
      return result
    }
    for (const root of roots) aggregate(root.id)
    for (const cat of list) aggregate(cat.id)

    return {
      roots,
      children,
      productsByCat,
      uncategorized,
      stats,
      uncategorizedCount: uncategorized.length,
      uncategorizedQty: qtyOf(uncategorized),
    }
  }, [categories, products])

  function toggle(id: number): void {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function renderProduct(p: ProductSummary): ReactNode {
    const name = localizedName(p, lang, p.sku)
    const archived = p.active === false
    const st = stockStateOf(p, globalThreshold)
    const baseUnit = productBaseUnit(p)
    const openEdit = (): void => onEdit(p)
    return (
      <li key={p.id}>
        <div
          role="button"
          tabIndex={0}
          aria-label={fill(s.editAria, { name })}
          title={s.editTitle}
          onClick={openEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              openEdit()
            }
          }}
          className={cn(
            'flex cursor-pointer items-center gap-3 rounded-xl border border-transparent px-2 py-2 transition-colors hover:border-line hover:bg-surface-2/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            archived && 'opacity-70',
          )}
        >
          {p.hasImage ? (
            <img
              src={productImageUrl(p.id, p.imageUpdatedAt)}
              alt=""
              loading="lazy"
              className="size-9 shrink-0 rounded-[11px] border border-line bg-surface-2 object-cover"
            />
          ) : (
            <span
              className="flex size-9 shrink-0 items-center justify-center rounded-[11px]"
              style={{
                backgroundColor: categorySoft(p.categoryColor, 14),
                color: categoryInk(p.categoryColor),
              }}
              aria-hidden="true"
            >
              <CategoryIcon name={p.categoryIcon} className="size-[17px]" />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span
              className={cn(
                'block max-w-[280px] truncate text-[12.5px] font-medium text-ink',
                archived && 'text-muted',
              )}
              title={name}
            >
              {name}
            </span>
            <span dir="ltr" className="num mt-0.5 block text-[10.5px] leading-4 text-muted">
              {p.sku}
            </span>
          </span>
          <span className="num inline-flex shrink-0 items-baseline gap-1">
            <span
              className={cn(
                'text-[12.5px] font-semibold',
                st === 'out' ? 'text-danger' : st === 'low' ? 'text-warning' : 'text-ink',
              )}
            >
              {formatQty(p.onHand, lang)}
            </span>
            <span className="text-[10.5px] text-muted">
              {tr(UNIT_LABELS[baseUnit], lang)}
            </span>
          </span>
          <span className="num w-24 shrink-0 text-end text-[12.5px] font-semibold text-ink">
            {formatMoney(p.salePriceUsdCents ?? 0, 'USD', lang)}
          </span>
        </div>
      </li>
    )
  }

  function renderNode(cat: CategorySummary): ReactNode {
    const childCats = model.children.get(cat.id) ?? []
    const ownProducts = model.productsByCat.get(cat.id) ?? []
    const aggregate = model.stats.get(cat.id) ?? { count: 0, qty: 0 }
    const isCollapsed = collapsed.has(cat.id)
    const name = localizedName(cat, lang, `#${cat.id}`)
    return (
      <li
        key={cat.id}
        className="overflow-hidden rounded-2xl border border-line/70 bg-surface"
      >
        <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
          <button
            type="button"
            aria-expanded={!isCollapsed}
            aria-label={
              isCollapsed
                ? fill(s.tree.expandAria, { name })
                : fill(s.tree.collapseAria, { name })
            }
            title={
              isCollapsed
                ? fill(s.tree.expandAria, { name })
                : fill(s.tree.collapseAria, { name })
            }
            onClick={() => toggle(cat.id)}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {isCollapsed ? (
              <ChevronRight
                className={cn('size-4', lang === 'ar' && 'rotate-180')}
              />
            ) : (
              <ChevronDown className="size-4" />
            )}
          </button>
          <span
            className="flex size-8 shrink-0 items-center justify-center rounded-xl"
            style={{
              backgroundColor: categorySoft(cat.color, 14),
              color: categoryInk(cat.color),
            }}
            aria-hidden="true"
          >
            <CategoryIcon name={cat.icon} className="size-[17px]" />
          </span>
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span className="truncate text-[13px] font-semibold text-ink" title={name}>
              {name}
            </span>
            <Badge tone="neutral" className="num">
              {fill(s.tree.productsCount, {
                count: formatNumber(aggregate.count, 0, 0, lang),
              })}
            </Badge>
            <Badge tone="info" className="num">
              {fill(s.tree.stockQtyLabel, { qty: formatQty(aggregate.qty, lang) })}
            </Badge>
          </span>
        </div>
        {!isCollapsed ? (
          <div className="border-t border-line/70 px-3 py-2">
            {ownProducts.length === 0 && childCats.length === 0 ? (
              <p className="px-2 py-1.5 text-[11.5px] text-muted">{s.tree.emptyCategory}</p>
            ) : null}
            {ownProducts.length > 0 ? (
              <ul className="space-y-1">{ownProducts.map((p) => renderProduct(p))}</ul>
            ) : null}
            {childCats.length > 0 ? (
              <ul className="mt-1.5 space-y-1.5 ps-4">{childCats.map((child) => renderNode(child))}</ul>
            ) : null}
          </div>
        ) : null}
      </li>
    )
  }

  const uncategorizedCollapsed = collapsed.has(UNCATEGORIZED_KEY)

  return (
    <div className="px-3 pb-3">
      <ul className="space-y-2">
        {model.roots.map((root) => renderNode(root))}
        {model.uncategorizedCount > 0 || products.length === 0 ? (
          <li className="overflow-hidden rounded-2xl border border-dashed border-line bg-surface-2/30">
            <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
              <button
                type="button"
                aria-expanded={!uncategorizedCollapsed}
                aria-label={
                  uncategorizedCollapsed
                    ? fill(s.tree.expandAria, { name: s.tree.uncategorized })
                    : fill(s.tree.collapseAria, { name: s.tree.uncategorized })
                }
                onClick={() => toggle(UNCATEGORIZED_KEY)}
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {uncategorizedCollapsed ? (
                  <ChevronRight
                    className={cn('size-4', lang === 'ar' && 'rotate-180')}
                  />
                ) : (
                  <ChevronDown className="size-4" />
                )}
              </button>
              <span
                className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface-2 text-muted"
                aria-hidden="true"
              >
                <Tags className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <span className="truncate text-[13px] font-semibold text-ink">
                  {s.tree.uncategorized}
                </span>
                <Badge tone="neutral" className="num">
                  {fill(s.tree.productsCount, {
                    count: formatNumber(model.uncategorizedCount, 0, 0, lang),
                  })}
                </Badge>
                <Badge tone="info" className="num">
                  {fill(s.tree.stockQtyLabel, {
                    qty: formatQty(model.uncategorizedQty, lang),
                  })}
                </Badge>
              </span>
            </div>
            {!uncategorizedCollapsed ? (
              <div className="border-t border-line/70 px-3 py-2">
                {model.uncategorized.length === 0 ? (
                  <p className="px-2 py-1.5 text-[11.5px] text-muted">
                    {s.tree.emptyCategory}
                  </p>
                ) : (
                  <ul className="space-y-1">
                    {model.uncategorized.map((p) => renderProduct(p))}
                  </ul>
                )}
              </div>
            ) : null}
          </li>
        ) : null}
      </ul>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Loading skeleton rows                                                      */
/* -------------------------------------------------------------------------- */

function ProductTableSkeleton() {
  return (
    <>
      {Array.from({ length: 6 }).map((_, i) => (
        <tr key={i} className="border-t border-line/70">
          <td className="px-3 py-3.5">
            <div className="flex items-center gap-3">
              <Skeleton className="size-10 shrink-0 rounded-[13px]" />
              <div className="space-y-1.5">
                <Skeleton className="h-3.5 w-36" />
                <Skeleton className="h-2.5 w-24" />
              </div>
            </div>
          </td>
          <td className="px-3 py-3.5">
            <Skeleton className="h-5 w-20 rounded-full" />
          </td>
          <td className="px-3 py-3.5">
            <div className="space-y-1.5">
              <Skeleton className="h-3.5 w-20" />
              <Skeleton className="h-2.5 w-24" />
            </div>
          </td>
          <td className="px-3 py-3.5">
            <div className="space-y-1.5">
              <Skeleton className="h-3.5 w-16" />
              <Skeleton className="h-5 w-14 rounded-full" />
            </div>
          </td>
          <td className="px-3 py-3.5">
            <Skeleton className="h-5 w-14 rounded-full" />
          </td>
          <td className="px-3 py-3.5">
            <div className="flex justify-end gap-1">
              <Skeleton className="size-8 rounded-[10px]" />
              <Skeleton className="size-8 rounded-[10px]" />
              <Skeleton className="size-8 rounded-[10px]" />
            </div>
          </td>
        </tr>
      ))}
    </>
  )
}

/* -------------------------------------------------------------------------- */
/*  Product create / edit modal                                                */
/* -------------------------------------------------------------------------- */

interface ProductFormErrors {
  names?: string
  sku?: string
  cost?: string
  sale?: string
  wholesale?: string
  saleSyp?: string
  tax?: string
  threshold?: string
  reorder?: string
  opening?: string
  weight?: string
  factors?: Partial<Record<SecondaryUnit, string>>
}

function ProductFormModal({
  product,
  onClose,
  onSaved,
}: {
  product: ProductSummary | null
  onClose: () => void
  onSaved: () => void
}) {
  const { lang } = useI18n()
  const s = tr(productsStrings, lang)
  const settings = useAppStore((st) => st.settings)
  const categories = useAppStore((st) => st.categories)
  const rates = useAppStore((st) => st.rates)
  const isEdit = product !== null

  const defaultUnitFactors = settings?.unitFactors ?? DEFAULT_UNIT_FACTORS
  const defaultTaxBp = settings?.taxRateBp ?? 0
  const globalThreshold = settings?.lowStockThreshold ?? 0

  const [nameAr, setNameAr] = useState(product?.nameAr ?? '')
  const [nameEn, setNameEn] = useState(product?.nameEn ?? '')
  const [sku, setSku] = useState(product?.sku ?? '')
  const [barcode, setBarcode] = useState(product?.barcode ?? '')
  const [categoryId, setCategoryId] = useState(
    product?.categoryId != null ? String(product.categoryId) : '',
  )
  const [unit, setUnit] = useState<ProductUnit>(product?.unit ?? 'piece')
  const [weightStr, setWeightStr] = useState(
    product?.weightGrams != null ? gramsToKgInput(product.weightGrams) : '',
  )
  const [factorStr, setFactorStr] = useState<Record<SecondaryUnit, string>>(() => {
    const result = {} as Record<SecondaryUnit, string>
    for (const key of SECONDARY_UNIT_KEYS) {
      const fromProduct = product?.unitFactors?.[key]
      const effective =
        typeof fromProduct === 'number' && Number.isSafeInteger(fromProduct) && fromProduct > 0
          ? fromProduct
          : defaultUnitFactors[key]
      result[key] = String(effective)
    }
    return result
  })
  const [description, setDescription] = useState(product?.description ?? '')
  const [costStr, setCostStr] = useState(
    product ? toMajorInput(product.costUsdCents ?? 0, 'USD') : '0.00',
  )
  const [saleStr, setSaleStr] = useState(
    product ? toMajorInput(product.salePriceUsdCents ?? 0, 'USD') : '0.00',
  )
  const [wholesaleStr, setWholesaleStr] = useState(
    product?.wholesalePriceUsdCents != null
      ? toMajorInput(product.wholesalePriceUsdCents, 'USD')
      : '',
  )
  const [saleSypStr, setSaleSypStr] = useState(
    product?.salePriceSypMinor != null ? toMajorInput(product.salePriceSypMinor, 'SYP') : '',
  )
  const [taxStr, setTaxStr] = useState(
    product?.taxRateBp != null ? String(product.taxRateBp / 100) : '',
  )
  const [thresholdStr, setThresholdStr] = useState(
    product?.lowStockThreshold != null ? String(product.lowStockThreshold) : '',
  )
  const [binStr, setBinStr] = useState(product?.binLabel ?? '')
  const [reorderStr, setReorderStr] = useState(
    product ? String(product.reorderPoint ?? 0) : '0',
  )
  const [openingStr, setOpeningStr] = useState('0')
  const [isFavorite, setIsFavorite] = useState(product?.isFavorite === true)
  const [isActive, setIsActive] = useState(product?.active !== false)
  const [errors, setErrors] = useState<ProductFormErrors>({})
  const [saving, setSaving] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [imageDataUrl, setImageDataUrl] = useState<string | null>(null)
  const [removeImageFlag, setRemoveImageFlag] = useState(false)
  const [imageProcessing, setImageProcessing] = useState(false)
  const [imageError, setImageError] = useState<string | null>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)

  const existingImageUrl =
    product && product.hasImage ? productImageUrl(product.id, product.imageUpdatedAt) : null
  const imagePreviewSrc = imageDataUrl ?? (removeImageFlag ? null : existingImageUrl)

  const isKg = unit === 'kg'

  const unitOptions = useMemo<ProductUnit[]>(() => {
    if (!isEdit || product === null) return [...PRODUCT_UNITS]
    if (productBaseUnit(product) === 'kg') return ['kg']
    return PRODUCT_UNITS.filter((u) => u !== 'kg')
  }, [isEdit, product])

  const categoryOptions = useMemo(() => {
    const list = categories.map((c) => ({
      id: c.id,
      label: localizedName(c, lang, `#${c.id}`),
    }))
    if (product?.categoryId != null && !list.some((c) => c.id === product.categoryId)) {
      const fallback = localizedName(
        { nameAr: product.categoryNameAr, nameEn: product.categoryNameEn },
        lang,
      )
      if (fallback) list.push({ id: product.categoryId, label: fallback })
    }
    return list
  }, [categories, product, lang])

  function clearError(key: keyof ProductFormErrors) {
    setErrors((prev) => {
      if (prev[key] === undefined) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  function clearFactorError(key: SecondaryUnit) {
    setErrors((prev) => {
      if (!prev.factors?.[key]) return prev
      const nextFactors = { ...prev.factors }
      delete nextFactors[key]
      const next = { ...prev }
      if (Object.keys(nextFactors).length > 0) next.factors = nextFactors
      else delete next.factors
      return next
    })
  }

  const saleCentsPreview = parseMoneyInput(saleStr)
  const salePreviewValid =
    saleStr.trim() !== '' && Number.isFinite(saleCentsPreview) && saleCentsPreview >= 0
  const salePreviewParts = salePreviewValid
    ? priceEquivalents(saleCentsPreview, rates, lang)
    : []

  async function handleGenerateBarcode() {
    if (generating) return
    setGenerating(true)
    try {
      const code = await productsApi.generateBarcode()
      if (!code) {
        toast.error(s.errors.barcodeFailed)
        return
      }
      setBarcode(code)
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setGenerating(false)
    }
  }

  async function handleImageChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null
    // Reset so picking the same file again still fires `change`.
    e.target.value = ''
    if (!file || imageProcessing) return
    const type = (file.type || '').toLowerCase()
    if (!PRODUCT_IMAGE_TYPES.includes(type)) {
      setImageError(s.form.imageInvalidType)
      return
    }
    if (file.size > PRODUCT_IMAGE_MAX_SOURCE_BYTES) {
      setImageError(s.form.imageTooLarge)
      return
    }
    setImageProcessing(true)
    setImageError(null)
    try {
      const dataUrl = await resizeProductImage(file)
      setImageDataUrl(dataUrl)
      setRemoveImageFlag(false)
    } catch (err) {
      if (err instanceof Error && err.message === 'too large') {
        setImageError(s.form.imageTooLarge)
      } else {
        setImageError(s.form.imageProcessFailed)
      }
    } finally {
      setImageProcessing(false)
    }
  }

  function handleRemoveImage() {
    if (imageProcessing) return
    setImageDataUrl(null)
    setImageError(null)
    setRemoveImageFlag(product?.hasImage === true)
    if (imageInputRef.current) imageInputRef.current.value = ''
  }

  /** Uploads or removes the product image after the product row itself is saved. */
  async function syncProductImage(savedId: number) {
    try {
      if (imageDataUrl) {
        await productsApi.uploadImage(savedId, imageDataUrl)
      } else if (removeImageFlag && product?.hasImage) {
        await productsApi.removeImage(savedId)
      }
    } catch {
      toast.warning(s.toasts.savedImageFailed)
    }
  }

  async function handleDelete() {
    if (!product || deleting) return
    setDeleting(true)
    try {
      await productsApi.remove(product.id)
      toast.success(
        fill(s.toasts.deleted, {
          name: localizedName(product, lang, product.sku),
        }),
      )
      onSaved()
    } catch (err) {
      toast.error(apiErrorText(err, s))
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving || deleting) return

    const nextErrors: ProductFormErrors = {}
    const trimmedAr = nameAr.trim()
    const trimmedEn = nameEn.trim()
    if (!trimmedAr && !trimmedEn) nextErrors.names = s.validation.namesRequired

    const trimmedSku = sku.trim()
    if (isEdit && !trimmedSku) nextErrors.sku = s.validation.skuRequired

    const costCents = parseMoneyInput(costStr)
    if (costStr.trim() === '') {
      nextErrors.cost = s.validation.moneyRequired
    } else if (!Number.isFinite(costCents) || costCents < 0) {
      nextErrors.cost = s.validation.moneyInvalid
    }

    const saleCents = parseMoneyInput(saleStr)
    if (saleStr.trim() === '') {
      nextErrors.sale = s.validation.moneyRequired
    } else if (!Number.isFinite(saleCents) || saleCents < 0) {
      nextErrors.sale = s.validation.moneyInvalid
    }

    let wholesalePriceUsdCents: number | null = null
    if (wholesaleStr.trim() !== '') {
      const parsed = parseMoneyInput(wholesaleStr, 'USD')
      if (!Number.isFinite(parsed) || parsed < 0) {
        nextErrors.wholesale = s.validation.wholesaleInvalid
      } else {
        wholesalePriceUsdCents = parsed
      }
    }

    let salePriceSypMinor: number | null = null
    if (saleSypStr.trim() !== '') {
      const parsed = parseMoneyInput(saleSypStr, 'SYP')
      if (!Number.isFinite(parsed) || parsed < 0) {
        nextErrors.saleSyp = s.validation.saleSypInvalid
      } else {
        salePriceSypMinor = parsed
      }
    }

    let taxRateBp: number | null = null
    if (taxStr.trim() !== '') {
      // Percent input × 100 = basis points, stored as an integer.
      const parsed = parseMoneyInput(taxStr)
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10000) {
        nextErrors.tax = s.validation.taxInvalid
      } else {
        taxRateBp = parsed
      }
    }

    let lowStockThreshold: number | null = null
    if (thresholdStr.trim() !== '') {
      const parsed = parseNonNegInt(thresholdStr)
      if (parsed === null) nextErrors.threshold = s.validation.thresholdInvalid
      else lowStockThreshold = parsed
    }

    let reorderPoint = 0
    if (reorderStr.trim() !== '') {
      const parsed = parseNonNegInt(reorderStr)
      if (parsed === null) nextErrors.reorder = s.validation.reorderInvalid
      else reorderPoint = parsed
    }

    let openingStock = 0
    if (!isEdit && openingStr.trim() !== '') {
      const parsed = parseNonNegInt(openingStr)
      if (parsed === null) nextErrors.opening = s.validation.openingInvalid
      else openingStock = parsed
    }

    let weightGrams: number | null = null
    if (isKg && weightStr.trim() !== '') {
      try {
        weightGrams = kgInputToGrams(weightStr)
      } catch {
        nextErrors.weight = s.validation.weightInvalid
      }
    }

    const factors: Record<SecondaryUnit, number> = {
      dozen: 1,
      set: 1,
      pack: 1,
      carton: 1,
    }
    if (!isKg) {
      const factorErrors: Partial<Record<SecondaryUnit, string>> = {}
      for (const key of SECONDARY_UNIT_KEYS) {
        const parsed = parsePositiveInt(factorStr[key])
        if (parsed === null) factorErrors[key] = s.validation.factorInvalid
        else factors[key] = parsed
      }
      if (Object.keys(factorErrors).length > 0) nextErrors.factors = factorErrors
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      const focusOrder: Array<[boolean, string]> = [
        [!!nextErrors.names, 'product-name-ar'],
        [!!nextErrors.sku, 'product-sku'],
        [!!nextErrors.cost, 'product-cost'],
        [!!nextErrors.sale, 'product-sale'],
        [!!nextErrors.wholesale, 'product-wholesale'],
        [!!nextErrors.saleSyp, 'product-sale-syp'],
        [!!nextErrors.tax, 'product-tax'],
        [!!nextErrors.threshold, 'product-threshold'],
        [!!nextErrors.reorder, 'product-reorder'],
        [!!nextErrors.opening, 'product-opening'],
        [!!nextErrors.weight, 'product-weight'],
        [!!nextErrors.factors?.dozen, 'product-factor-dozen'],
        [!!nextErrors.factors?.set, 'product-factor-set'],
        [!!nextErrors.factors?.pack, 'product-factor-pack'],
        [!!nextErrors.factors?.carton, 'product-factor-carton'],
      ]
      const firstId = focusOrder.find(([hasError]) => hasError)?.[1]
      if (firstId) {
        requestAnimationFrame(() => document.getElementById(firstId)?.focus())
      }
      return
    }

    const displayName = localizedName(
      { nameAr: trimmedAr, nameEn: trimmedEn },
      lang,
      trimmedSku,
    )

    setSaving(true)
    try {
      if (product) {
        const patch: ProductPatchInput = {
          sku: trimmedSku,
          nameAr: trimmedAr || null,
          nameEn: trimmedEn || null,
          barcode: barcode.trim() || null,
          description: description.trim() || null,
          categoryId: categoryId === '' ? null : Number(categoryId),
          unit,
          costUsdCents: costCents,
          salePriceUsdCents: saleCents,
          wholesalePriceUsdCents,
          salePriceSypMinor,
          weightGrams: isKg ? weightGrams : null,
          unitFactors: isKg ? undefined : factors,
          binLabel: binStr.trim() || null,
          reorderPoint,
          taxRateBp,
          isFavorite,
          lowStockThreshold,
          active: isActive,
        }
        const saved = await productsApi.update(product.id, patch)
        const savedId = typeof saved?.id === 'number' ? saved.id : product.id
        await syncProductImage(savedId)
        toast.success(fill(s.toasts.updated, { name: displayName }))
        onSaved()
      } else {
        const input: ProductInput = {
          sku: trimmedSku || undefined,
          nameAr: trimmedAr || null,
          nameEn: trimmedEn || null,
          barcode: barcode.trim() || null,
          description: description.trim() || null,
          categoryId: categoryId === '' ? null : Number(categoryId),
          unit,
          costUsdCents: costCents,
          salePriceUsdCents: saleCents,
          wholesalePriceUsdCents,
          salePriceSypMinor,
          weightGrams: isKg ? weightGrams : null,
          unitFactors: isKg ? undefined : factors,
          binLabel: binStr.trim() || null,
          reorderPoint,
          taxRateBp,
          isFavorite,
          lowStockThreshold,
          active: isActive,
        }
        const created = await productsApi.create(input)
        await syncProductImage(created.id)
        if (openingStock > 0) {
          try {
            await productsApi.adjust(created.id, {
              clientRequestId: newClientRequestId(),
              delta: openingStock,
              reason: 'opening',
              note: 'رصيد افتتاحي',
            })
          } catch (err) {
            toast.warning(
              fill(s.toasts.openingFailed, { message: apiErrorText(err, s) }),
            )
            onSaved()
            return
          }
        }
        toast.success(
          fill(s.toasts.created, {
            name: localizedName(
              { nameAr: trimmedAr, nameEn: trimmedEn },
              lang,
              trimmedSku || created.sku,
            ),
          }),
        )
        onSaved()
      }
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  if (confirmDelete && product) {
    return (
      <ConfirmDialog
        open
        onClose={() => {
          if (!deleting) setConfirmDelete(false)
        }}
        title={s.form.deleteTitle}
        description={fill(s.form.deleteDesc, {
          name: localizedName(product, lang, product.sku),
        })}
        confirmLabel={s.form.deleteConfirm}
        cancelLabel={s.form.cancel}
        loading={deleting}
        onConfirm={() => void handleDelete()}
      >
        <p className="text-[12.5px] leading-6 text-muted">{s.form.deleteBody}</p>
      </ConfirmDialog>
    )
  }

  const saleHint = (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <span>{s.form.saleHintEquiv}</span>
      {salePreviewValid ? (
        salePreviewParts.length > 0 ? (
          salePreviewParts.map((part, index) => (
            <span key={index} className="inline-flex items-center gap-1.5">
              {index > 0 ? (
                <span className="opacity-50" aria-hidden="true">
                  ·
                </span>
              ) : null}
              <span dir="ltr" className="num">
                {part}
              </span>
            </span>
          ))
        ) : (
          <span>{s.form.ratesUnavailable}</span>
        )
      ) : (
        <span>—</span>
      )}
      <span className="text-[10.5px]">{s.form.saleHintRates}</span>
    </span>
  )

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      dismissible={!saving && !deleting}
      title={isEdit ? s.form.editTitle : s.form.createTitle}
      description={isEdit ? s.form.editDesc : s.form.createDesc}
      icon={isEdit ? <Pencil className="size-5" /> : <PackagePlus className="size-5" />}
      closeLabel={s.form.cancel}
      footer={
        <>
          {isEdit ? (
            <Button
              variant="ghost"
              icon={<Trash2 className="size-4" />}
              onClick={() => setConfirmDelete(true)}
              disabled={saving}
              className="me-auto text-danger hover:bg-danger-soft"
            >
              {s.form.delete}
            </Button>
          ) : (
            <p className="me-auto hidden text-[11.5px] text-muted sm:block">
              {s.form.requiredNote}
            </p>
          )}
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {s.form.cancel}
          </Button>
          <Button
            type="submit"
            form="product-form"
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {isEdit ? s.form.saveEdit : s.form.saveCreate}
          </Button>
        </>
      }
    >
      <form
        id="product-form"
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="space-y-5"
      >
        <section>
          <SectionTitle>{s.form.sectionBasic}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={s.form.nameAr}
              required
              error={errors.names}
              htmlFor="product-name-ar"
            >
              <Input
                id="product-name-ar"
                dir="rtl"
                value={nameAr}
                onChange={(e) => {
                  setNameAr(e.target.value)
                  clearError('names')
                }}
                placeholder={s.form.nameArPlaceholder}
                maxLength={200}
                invalid={!!errors.names}
                data-autofocus
                autoComplete="off"
              />
            </Field>

            <Field label={s.form.nameEn} htmlFor="product-name-en">
              <Input
                id="product-name-en"
                dir="ltr"
                className="text-left"
                value={nameEn}
                onChange={(e) => {
                  setNameEn(e.target.value)
                  clearError('names')
                }}
                placeholder={s.form.nameEnPlaceholder}
                maxLength={200}
                autoComplete="off"
              />
            </Field>

            <Field
              label={s.form.sku}
              required={isEdit}
              error={errors.sku}
              htmlFor="product-sku"
              hint={isEdit ? s.form.skuHintEdit : s.form.skuHintCreate}
            >
              <Input
                id="product-sku"
                dir="ltr"
                className="num text-left"
                value={sku}
                onChange={(e) => {
                  setSku(e.target.value)
                  clearError('sku')
                }}
                placeholder={s.form.skuPlaceholder}
                maxLength={64}
                invalid={!!errors.sku}
                autoComplete="off"
              />
            </Field>

            <Field label={s.form.barcode} htmlFor="product-barcode" hint={s.form.barcodeHint}>
              <div className="flex items-center gap-2">
                <Input
                  id="product-barcode"
                  dir="ltr"
                  className="num text-left"
                  value={barcode}
                  onChange={(e) => setBarcode(e.target.value)}
                  placeholder={s.form.barcodePlaceholder}
                  maxLength={64}
                  autoComplete="off"
                />
                <Button
                  variant="secondary"
                  icon={<Barcode className="size-4" />}
                  loading={generating}
                  onClick={() => void handleGenerateBarcode()}
                  className="shrink-0 px-3"
                >
                  {s.form.generate}
                </Button>
              </div>
            </Field>

            <Field label={s.form.category} htmlFor="product-category">
              <Select
                id="product-category"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
              >
                <option value="">{s.uncategorized}</option>
                {categoryOptions.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.label}
                  </option>
                ))}
              </Select>
            </Field>

            <Field
              label={s.form.unit}
              htmlFor="product-unit"
              hint={isKg ? s.form.unitHintKg : s.form.unitHintPiece}
            >
              <Select
                id="product-unit"
                value={unit}
                disabled={isEdit && unitOptions.length === 1}
                onChange={(e) => {
                  setUnit(e.target.value as ProductUnit)
                  clearError('weight')
                  clearError('factors')
                }}
              >
                {unitOptions.map((u) => (
                  <option key={u} value={u}>
                    {tr(UNIT_LABELS[u], lang)}
                  </option>
                ))}
              </Select>
            </Field>

            {isKg ? (
              <Field
                label={s.form.weight}
                error={errors.weight}
                htmlFor="product-weight"
                hint={s.form.weightHint}
                className="sm:col-span-2"
              >
                <Input
                  id="product-weight"
                  dir="ltr"
                  inputMode="decimal"
                  className="num text-left"
                  value={weightStr}
                  onChange={(e) => {
                    setWeightStr(e.target.value)
                    clearError('weight')
                  }}
                  placeholder={s.form.weightPlaceholder}
                  invalid={!!errors.weight}
                  autoComplete="off"
                />
              </Field>
            ) : (
              <div className="rounded-2xl border border-line bg-surface-2/40 p-3.5 sm:col-span-2">
                <div className="mb-2">
                  <p className="text-[12.5px] font-medium text-ink">{s.form.factorsTitle}</p>
                  <p className="mt-0.5 text-[11.5px] leading-5 text-muted">
                    {s.form.factorsHint}
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {SECONDARY_UNIT_KEYS.map((key) => (
                    <Field
                      key={key}
                      label={`${tr(UNIT_LABELS[key], lang)} (${s.form.factorPieces})`}
                      htmlFor={`product-factor-${key}`}
                      error={errors.factors?.[key]}
                    >
                      <Input
                        id={`product-factor-${key}`}
                        dir="ltr"
                        inputMode="numeric"
                        className="num text-left"
                        value={factorStr[key]}
                        onChange={(e) => {
                          const value = e.target.value
                          setFactorStr((prev) => ({ ...prev, [key]: value }))
                          clearFactorError(key)
                        }}
                        invalid={!!errors.factors?.[key]}
                        autoComplete="off"
                      />
                    </Field>
                  ))}
                </div>
              </div>
            )}

            <Field
              label={s.form.description}
              htmlFor="product-description"
              hint={s.form.descriptionHint}
              className="sm:col-span-2"
            >
              <Textarea
                id="product-description"
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={s.form.descriptionPlaceholder}
                className="min-h-[72px]"
                maxLength={1000}
              />
            </Field>
          </div>
        </section>

        <section>
          <SectionTitle>{s.form.sectionImage}</SectionTitle>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
            <div className="flex size-32 shrink-0 items-center justify-center overflow-hidden rounded-2xl border border-line bg-surface-2">
              {imagePreviewSrc ? (
                <img src={imagePreviewSrc} alt="" className="size-full object-cover" />
              ) : (
                <div className="flex flex-col items-center gap-1.5 px-2 text-center text-muted">
                  <ImagePlus className="size-7" aria-hidden="true" />
                  <span className="text-[11px] leading-4">{s.form.imageEmpty}</span>
                </div>
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={imageInputRef}
                  id="product-image-input"
                  type="file"
                  accept={PRODUCT_IMAGE_TYPES.join(',')}
                  className="hidden"
                  onChange={(e) => void handleImageChange(e)}
                  disabled={imageProcessing || saving}
                  tabIndex={-1}
                />
                <Button
                  variant="secondary"
                  icon={<ImagePlus className="size-4" />}
                  loading={imageProcessing}
                  onClick={() => imageInputRef.current?.click()}
                  disabled={saving}
                >
                  {imagePreviewSrc ? s.form.imageChange : s.form.imageChoose}
                </Button>
                {imagePreviewSrc ? (
                  <Button
                    variant="ghost"
                    icon={<Trash2 className="size-4" />}
                    onClick={handleRemoveImage}
                    disabled={imageProcessing || saving}
                    className="text-danger hover:bg-danger-soft"
                  >
                    {s.form.imageRemove}
                  </Button>
                ) : null}
              </div>
              <p className="text-[11.5px] leading-5 text-muted">{s.form.imageHint}</p>
              {imageError ? (
                <p
                  role="alert"
                  className="flex items-start gap-1 text-[11.5px] leading-5 text-danger"
                >
                  <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                  <span>{imageError}</span>
                </p>
              ) : null}
            </div>
          </div>
        </section>

        <section>
          <SectionTitle>{s.form.sectionPricing}</SectionTitle>
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={s.form.cost}
                required
                error={errors.cost}
                htmlFor="product-cost"
                hint={s.form.costHint}
              >
                <Input
                  id="product-cost"
                  inputMode="decimal"
                  className="num"
                  leading={
                    <span className="text-[12px] font-medium text-muted" aria-hidden="true">
                      $
                    </span>
                  }
                  value={costStr}
                  onChange={(e) => {
                    setCostStr(e.target.value)
                    clearError('cost')
                  }}
                  placeholder="0.00"
                  invalid={!!errors.cost}
                  autoComplete="off"
                />
              </Field>

              <Field
                label={s.form.sale}
                required
                error={errors.sale}
                htmlFor="product-sale"
                hint={saleHint}
              >
                <Input
                  id="product-sale"
                  inputMode="decimal"
                  className="num"
                  leading={
                    <span className="text-[12px] font-medium text-muted" aria-hidden="true">
                      $
                    </span>
                  }
                  value={saleStr}
                  onChange={(e) => {
                    setSaleStr(e.target.value)
                    clearError('sale')
                  }}
                  placeholder="0.00"
                  invalid={!!errors.sale}
                  autoComplete="off"
                />
              </Field>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <Field
                label={s.form.wholesale}
                error={errors.wholesale}
                htmlFor="product-wholesale"
                hint={s.form.wholesaleHint}
              >
                <Input
                  id="product-wholesale"
                  inputMode="decimal"
                  className="num"
                  leading={
                    <span className="text-[12px] font-medium text-muted" aria-hidden="true">
                      $
                    </span>
                  }
                  value={wholesaleStr}
                  onChange={(e) => {
                    setWholesaleStr(e.target.value)
                    clearError('wholesale')
                  }}
                  placeholder={s.form.wholesalePlaceholder}
                  invalid={!!errors.wholesale}
                  autoComplete="off"
                />
              </Field>

              <Field
                label={s.form.saleSyp}
                error={errors.saleSyp}
                htmlFor="product-sale-syp"
                hint={s.form.saleSypHint}
              >
                <Input
                  id="product-sale-syp"
                  dir="ltr"
                  inputMode="numeric"
                  className="num text-left"
                  leading={
                    <span className="text-[11px] font-medium text-muted" aria-hidden="true">
                      ل.س
                    </span>
                  }
                  value={saleSypStr}
                  onChange={(e) => {
                    setSaleSypStr(e.target.value)
                    clearError('saleSyp')
                  }}
                  placeholder="0"
                  invalid={!!errors.saleSyp}
                  autoComplete="off"
                />
              </Field>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={s.form.tax}
                error={errors.tax}
                htmlFor="product-tax"
                hint={fill(s.form.taxHint, {
                  value: formatPercentBp(defaultTaxBp, 1, lang),
                })}
              >
                <Input
                  id="product-tax"
                  dir="ltr"
                  inputMode="decimal"
                  className="num text-left"
                  value={taxStr}
                  onChange={(e) => {
                    setTaxStr(e.target.value)
                    clearError('tax')
                  }}
                  placeholder={formatPercentBp(defaultTaxBp, 1, lang)}
                  invalid={!!errors.tax}
                  autoComplete="off"
                />
              </Field>

              <Field
                label={s.form.threshold}
                error={errors.threshold}
                htmlFor="product-threshold"
                hint={fill(s.form.thresholdHint, {
                  value: formatQty(globalThreshold, lang),
                })}
              >
                <Input
                  id="product-threshold"
                  dir="ltr"
                  inputMode="numeric"
                  className="num text-left"
                  value={thresholdStr}
                  onChange={(e) => {
                    setThresholdStr(e.target.value)
                    clearError('threshold')
                  }}
                  placeholder={formatQty(globalThreshold, lang)}
                  invalid={!!errors.threshold}
                  autoComplete="off"
                />
              </Field>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={s.form.bin}
                htmlFor="product-bin"
                hint={s.form.binHint}
              >
                <Input
                  id="product-bin"
                  value={binStr}
                  onChange={(e) => setBinStr(e.target.value)}
                  placeholder={s.form.binPlaceholder}
                  maxLength={64}
                  autoComplete="off"
                />
              </Field>

              <Field
                label={s.form.reorderPoint}
                error={errors.reorder}
                htmlFor="product-reorder"
                hint={s.form.reorderPointHint}
              >
                <Input
                  id="product-reorder"
                  dir="ltr"
                  inputMode="numeric"
                  className="num text-left"
                  value={reorderStr}
                  onChange={(e) => {
                    setReorderStr(e.target.value)
                    clearError('reorder')
                  }}
                  placeholder="0"
                  invalid={!!errors.reorder}
                  autoComplete="off"
                />
              </Field>
            </div>

            {!isEdit ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label={s.form.opening}
                  error={errors.opening}
                  htmlFor="product-opening"
                  hint={s.form.openingHint}
                >
                  <Input
                    id="product-opening"
                    dir="ltr"
                    inputMode="numeric"
                    className="num text-left"
                    value={openingStr}
                    onChange={(e) => {
                      setOpeningStr(e.target.value)
                      clearError('opening')
                    }}
                    placeholder="0"
                    invalid={!!errors.opening}
                    autoComplete="off"
                  />
                </Field>
                <div className="flex items-start gap-2.5 rounded-xl border border-brand/15 bg-brand-soft/60 px-3.5 py-3 text-[11.5px] leading-5 text-muted sm:mt-[27px]">
                  <Info className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden="true" />
                  <p>{s.form.openingInfo}</p>
                </div>
              </div>
            ) : null}
          </div>
        </section>

        <section>
          <SectionTitle>{s.form.sectionStatus}</SectionTitle>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2/50 px-4 py-3">
              <div className="min-w-0">
                <p className="text-[12.5px] font-medium text-ink">{s.form.favorite}</p>
                <p className="mt-0.5 text-[11px] leading-4 text-muted">{s.form.favoriteHint}</p>
              </div>
              <Switch checked={isFavorite} onChange={setIsFavorite} label={s.form.favorite} />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2/50 px-4 py-3">
              <div className="min-w-0">
                <p className="text-[12.5px] font-medium text-ink">{s.form.active}</p>
                <p className="mt-0.5 text-[11px] leading-4 text-muted">{s.form.activeHint}</p>
              </div>
              <Switch checked={isActive} onChange={setIsActive} label={s.form.active} />
            </div>
          </div>
        </section>
      </form>
    </Modal>
  )
}

/* -------------------------------------------------------------------------- */
/*  Category manager modal                                                     */
/* -------------------------------------------------------------------------- */

interface CategoryFormErrors {
  names?: string
  sortOrder?: string
}

function CategoryManagerModal({
  products,
  onClose,
  onChanged,
}: {
  products: ProductSummary[]
  onClose: () => void
  onChanged: () => void
}) {
  const { lang } = useI18n()
  const s = tr(productsStrings, lang)
  const storeCategories = useAppStore((st) => st.categories)
  const refreshCategories = useAppStore((st) => st.refreshCategories)
  const { data, reload } = useLoad<CategorySummary[]>(
    () => categoriesApi.list({ includeInactive: true }),
    [],
  )
  // Show all categories (including inactive); fall back to the store's active
  // list until the first full fetch resolves.
  const categories = data ?? storeCategories

  const [editingId, setEditingId] = useState<number | null>(null)
  const [nameAr, setNameAr] = useState('')
  const [nameEn, setNameEn] = useState('')
  const [color, setColor] = useState(CATEGORY_COLORS[0])
  const [icon, setIcon] = useState('package')
  const [sortOrderStr, setSortOrderStr] = useState('0')
  const [parentIdStr, setParentIdStr] = useState('')
  const [errors, setErrors] = useState<CategoryFormErrors>({})
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<CategorySummary | null>(null)
  const [togglingId, setTogglingId] = useState<number | null>(null)
  const nameArRef = useRef<HTMLInputElement>(null)

  const sorted = useMemo(() => categoryTreeRows(categories), [categories])

  /* Parent picker: active categories except the edited one and its subtree. */
  const parentOptions = useMemo(() => {
    const excluded = new Set<number>()
    if (editingId !== null) {
      for (const id of categoryDescendantIds(categories, editingId)) excluded.add(id)
      excluded.add(editingId)
    }
    return categoryTreeRows(
      categories.filter((c) => c.active !== false && !excluded.has(c.id)),
    )
  }, [categories, editingId])

  const counts = useMemo(() => {
    const map = new Map<number, number>()
    for (const p of products) {
      if (p.categoryId === null) continue
      map.set(p.categoryId, (map.get(p.categoryId) ?? 0) + 1)
    }
    return map
  }, [products])

  /* Focus + select the Arabic name when an existing category is picked. */
  useEffect(() => {
    if (editingId === null) return
    const el = nameArRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [editingId])

  function resetForm() {
    setEditingId(null)
    setNameAr('')
    setNameEn('')
    setColor(CATEGORY_COLORS[0])
    setIcon('package')
    setSortOrderStr('0')
    setParentIdStr('')
    setErrors({})
  }

  function startEdit(cat: CategorySummary) {
    setEditingId(cat.id)
    setNameAr(cat.nameAr ?? '')
    setNameEn(cat.nameEn ?? '')
    setColor(/^#[0-9a-fA-F]{6}$/.test(cat.color) ? cat.color : CATEGORY_COLORS[0])
    setIcon(CATEGORY_ICON_OPTIONS.some((o) => o.name === cat.icon) ? cat.icon : 'package')
    setSortOrderStr(String(cat.sortOrder ?? 0))
    setParentIdStr(cat.parentId != null ? String(cat.parentId) : '')
    setErrors({})
  }

  async function handleSave(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving || deleting) return

    const nextErrors: CategoryFormErrors = {}
    const trimmedAr = nameAr.trim()
    const trimmedEn = nameEn.trim()
    if (!trimmedAr && !trimmedEn) nextErrors.names = s.validation.namesRequired

    let sortOrder = 0
    if (sortOrderStr.trim() !== '') {
      const parsed = parseSignedInt(sortOrderStr)
      if (parsed === null) nextErrors.sortOrder = s.validation.sortOrderInvalid
      else sortOrder = parsed
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      const firstId = nextErrors.names
        ? 'category-name-ar'
        : nextErrors.sortOrder
          ? 'category-sort-order'
          : null
      if (firstId) requestAnimationFrame(() => document.getElementById(firstId)?.focus())
      return
    }

    const displayName = localizedName(
      { nameAr: trimmedAr, nameEn: trimmedEn },
      lang,
      `#${editingId ?? ''}`,
    )

    setSaving(true)
    try {
      const input: CategoryInput = {
        nameAr: trimmedAr || null,
        nameEn: trimmedEn || null,
        color,
        icon,
        sortOrder,
        parentId: parentIdStr ? Number(parentIdStr) : null,
      }
      if (editingId !== null) {
        await categoriesApi.update(editingId, input)
        toast.success(fill(s.toasts.categoryUpdated, { name: displayName }))
      } else {
        await categoriesApi.create(input)
        toast.success(fill(s.toasts.categoryCreated, { name: displayName }))
      }
      await refreshCategories()
      await reload()
      onChanged()
      resetForm()
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  async function handleToggleActive(cat: CategorySummary) {
    if (togglingId !== null) return
    setTogglingId(cat.id)
    try {
      await categoriesApi.update(cat.id, { active: !cat.active })
      const name = localizedName(cat, lang, `#${cat.id}`)
      toast.success(
        fill(cat.active ? s.toasts.categoryArchived : s.toasts.categoryRestored, { name }),
      )
      await refreshCategories()
      await reload()
      onChanged()
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setTogglingId(null)
    }
  }

  async function handleConfirmDelete() {
    if (!pendingDelete || deleting) return
    const target = pendingDelete
    setDeleting(true)
    try {
      await categoriesApi.remove(target.id)
      toast.success(
        fill(s.toasts.categoryDeleted, {
          name: localizedName(target, lang, `#${target.id}`),
        }),
      )
      if (editingId === target.id) resetForm()
      await refreshCategories()
      await reload()
      onChanged()
      setPendingDelete(null)
    } catch (err) {
      toast.error(apiErrorText(err, s))
    } finally {
      setDeleting(false)
    }
  }

  /* Delete confirmation replaces the manager modal so focus traps never stack. */
  if (pendingDelete) {
    return (
      <ConfirmDialog
        open
        onClose={() => {
          if (!deleting) setPendingDelete(null)
        }}
        title={s.categories.deleteTitle}
        description={fill(s.categories.deleteDesc, {
          name: localizedName(pendingDelete, lang, `#${pendingDelete.id}`),
        })}
        confirmLabel={s.categories.deleteConfirm}
        cancelLabel={s.form.cancel}
        loading={deleting}
        onConfirm={() => void handleConfirmDelete()}
      >
        <p className="text-[12.5px] leading-6 text-muted">{s.categories.deleteBody}</p>
      </ConfirmDialog>
    )
  }

  const editing =
    editingId !== null ? categories.find((c) => c.id === editingId) : undefined

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={s.categories.title}
      description={s.categories.description}
      icon={<Tags className="size-5" />}
      dismissible={!saving && !deleting}
      closeLabel={s.categories.close}
      footer={
        <Button variant="secondary" onClick={onClose} disabled={saving}>
          {s.categories.close}
        </Button>
      }
    >
      <div className="grid gap-6 lg:grid-cols-2">
        {/* Current categories */}
        <div className="min-w-0">
          <div className="mb-3 flex items-center gap-2">
            <h3 className="font-display text-[14px] font-semibold text-ink">
              {s.categories.currentTitle}
            </h3>
            <Badge tone="neutral" className="num">
              {formatNumber(sorted.length, 0, 0, lang)}
            </Badge>
          </div>

          {sorted.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line bg-surface-2/40">
              <EmptyState
                compact
                icon={<Tags className="size-5" />}
                title={s.categories.emptyTitle}
                description={s.categories.emptyDesc}
              />
            </div>
          ) : (
            <ul className="thin-scroll max-h-[480px] space-y-1 overflow-y-auto pe-1">
              {sorted.map(({ cat, depth }) => {
                const active = editingId === cat.id
                const name = localizedName(cat, lang, `#${cat.id}`)
                const count = counts.get(cat.id) ?? 0
                return (
                  <li
                    key={cat.id}
                    style={depth > 0 ? { marginInlineStart: depth * 16 } : undefined}
                    className={cn(
                      'flex items-center gap-2.5 rounded-2xl border px-2.5 py-2 transition-colors',
                      active
                        ? 'border-brand/30 bg-brand-soft/50'
                        : 'border-transparent hover:border-line hover:bg-surface-2/60',
                      !cat.active && 'bg-surface-2/30',
                    )}
                  >
                    <span
                      className="flex size-9 shrink-0 items-center justify-center rounded-xl"
                      style={{
                        backgroundColor: categorySoft(cat.color, 14),
                        color: categoryInk(cat.color),
                      }}
                      aria-hidden="true"
                    >
                      <CategoryIcon name={cat.icon} className="size-[18px]" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p
                        className={cn(
                          'flex items-center gap-1.5 truncate text-[12.5px] font-medium text-ink',
                          !cat.active && 'text-muted',
                        )}
                        title={name}
                      >
                        <span className="truncate">{name}</span>
                        {!cat.active ? (
                          <Badge tone="neutral" className="shrink-0 gap-1 px-1.5 py-0 text-[10px] leading-4">
                            <Archive className="size-2.5" />
                            {s.categories.archived}
                          </Badge>
                        ) : null}
                      </p>
                      <p className="mt-0.5 text-[10.5px] leading-4 text-muted">
                        {formatProductCount(count, lang)}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={fill(s.categories.editAria, { name })}
                      title={s.editTitle}
                      onClick={() => startEdit(cat)}
                      className={cn(
                        'shrink-0 text-muted hover:text-ink',
                        active && 'bg-brand-soft text-brand',
                      )}
                    >
                      <Pencil className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={fill(
                        cat.active ? s.categories.archiveAria : s.categories.restoreAria,
                        { name },
                      )}
                      title={cat.active ? s.archiveTitle : s.restoreTitle}
                      loading={togglingId === cat.id}
                      onClick={() => void handleToggleActive(cat)}
                      className={cn(
                        'shrink-0',
                        cat.active
                          ? 'text-muted hover:bg-danger-soft hover:text-danger'
                          : 'text-brand hover:bg-brand-soft',
                      )}
                    >
                      {cat.active ? (
                        <Archive className="size-4" />
                      ) : (
                        <RotateCcw className="size-4" />
                      )}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={fill(s.categories.deleteAria, { name })}
                      title={s.form.delete}
                      onClick={() => setPendingDelete(cat)}
                      className="shrink-0 text-muted hover:bg-danger-soft hover:text-danger"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {/* Add / edit form */}
        <div className="min-w-0 rounded-2xl border border-line bg-surface-2/40 p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="font-display text-[14px] font-semibold text-ink">
              {editingId !== null ? s.categories.editTitle : s.categories.addTitle}
            </h3>
            {editingId !== null ? (
              <Badge tone="brand" className="max-w-[160px]">
                <span className="truncate">
                  {editing
                    ? localizedName(editing, lang, `#${editing.id}`)
                    : localizedName({ nameAr, nameEn }, lang)}
                </span>
              </Badge>
            ) : null}
          </div>

          <form id="category-form" onSubmit={(e) => void handleSave(e)} noValidate>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={s.categories.nameAr}
                required
                error={errors.names}
                htmlFor="category-name-ar"
              >
                <Input
                  ref={nameArRef}
                  id="category-name-ar"
                  dir="rtl"
                  value={nameAr}
                  onChange={(e) => {
                    setNameAr(e.target.value)
                    if (errors.names) setErrors((prev) => ({ ...prev, names: undefined }))
                  }}
                  placeholder={s.categories.nameArPlaceholder}
                  maxLength={120}
                  invalid={!!errors.names}
                  data-autofocus
                  autoComplete="off"
                />
              </Field>
              <Field label={s.categories.nameEn} htmlFor="category-name-en">
                <Input
                  id="category-name-en"
                  dir="ltr"
                  className="text-left"
                  value={nameEn}
                  onChange={(e) => {
                    setNameEn(e.target.value)
                    if (errors.names) setErrors((prev) => ({ ...prev, names: undefined }))
                  }}
                  placeholder={s.categories.nameEnPlaceholder}
                  maxLength={120}
                  autoComplete="off"
                />
              </Field>
            </div>

            <div className="mt-4">
              <Field
                label={s.categories.parentLabel}
                htmlFor="category-parent"
                hint={s.categories.parentHint}
              >
                <Select
                  id="category-parent"
                  aria-label={s.categories.parentAria}
                  value={parentIdStr}
                  onChange={(e) => setParentIdStr(e.target.value)}
                >
                  <option value="">{s.categories.parentNone}</option>
                  {parentOptions.map(({ cat, depth }) => (
                    <option key={cat.id} value={String(cat.id)}>
                      {`${'— '.repeat(depth)}${localizedName(cat, lang, `#${cat.id}`)}`}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>

            <div className="mt-4">
              <p className="mb-2 text-[12.5px] font-medium text-ink">
                {s.categories.colorTitle}
              </p>
              <div className="flex flex-wrap gap-2" role="group" aria-label={s.categories.colorTitle}>
                {CATEGORY_COLORS.map((c) => {
                  const selected = color.toLowerCase() === c.toLowerCase()
                  return (
                    <button
                      key={c}
                      type="button"
                      aria-label={fill(s.categories.colorAria, { color: c })}
                      aria-pressed={selected}
                      title={c}
                      onClick={() => setColor(c)}
                      className="relative flex size-8 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-2"
                      style={{
                        backgroundColor: c,
                        boxShadow: selected
                          ? `0 0 0 2px var(--surface-2), 0 0 0 4px ${c}`
                          : undefined,
                      }}
                    >
                      {selected ? (
                        <Check className="size-3.5 text-white" strokeWidth={3} />
                      ) : null}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="mt-4">
              <p className="mb-2 flex items-center justify-between gap-2 text-[12.5px] font-medium text-ink">
                <span>{s.categories.iconTitle}</span>
                <span className="text-[11px] font-normal text-muted">
                  {categoryIconLabel(icon, lang)}
                </span>
              </p>
              <div
                className="grid grid-cols-5 gap-1.5 sm:grid-cols-6"
                role="group"
                aria-label={s.categories.iconAria}
              >
                {CATEGORY_ICON_OPTIONS.map((opt) => {
                  const selected = icon === opt.name
                  const label = categoryIconLabel(opt.name, lang)
                  return (
                    <button
                      key={opt.name}
                      type="button"
                      aria-label={label}
                      aria-pressed={selected}
                      title={label}
                      onClick={() => setIcon(opt.name)}
                      className={cn(
                        'flex h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl border text-[10px] leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        selected
                          ? 'border-brand/40 bg-brand-soft text-brand'
                          : 'border-line bg-surface text-muted hover:border-brand/25 hover:text-ink',
                      )}
                    >
                      <CategoryIcon name={opt.name} className="size-[18px]" />
                      <span className="max-w-full truncate px-0.5 pt-0.5">{label}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="mt-4">
              <Field
                label={s.categories.sortOrder}
                error={errors.sortOrder}
                htmlFor="category-sort-order"
                hint={s.categories.sortOrderHint}
              >
                <Input
                  id="category-sort-order"
                  dir="ltr"
                  inputMode="numeric"
                  className="num w-32 text-left"
                  value={sortOrderStr}
                  onChange={(e) => {
                    setSortOrderStr(e.target.value)
                    if (errors.sortOrder) {
                      setErrors((prev) => ({ ...prev, sortOrder: undefined }))
                    }
                  }}
                  placeholder={s.categories.sortOrderPlaceholder}
                  invalid={!!errors.sortOrder}
                  autoComplete="off"
                />
              </Field>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              {editingId !== null ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={resetForm}
                  disabled={saving}
                >
                  {s.categories.cancelEdit}
                </Button>
              ) : null}
              <Button
                type="submit"
                form="category-form"
                loading={saving}
                icon={
                  editingId !== null ? (
                    <Check className="size-4" />
                  ) : (
                    <Plus className="size-4" />
                  )
                }
              >
                {editingId !== null ? s.categories.saveEdit : s.categories.saveCreate}
              </Button>
            </div>
          </form>
        </div>
      </div>
    </Modal>
  )
}

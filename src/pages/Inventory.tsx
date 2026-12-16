/**
 * Inventory page (Task 6 UI + Task 7 adjustments).
 *
 * KPI cards come from `GET /api/inventory/kpis`; per the owner KPI
 * decision, `lowStockCount` keeps the C14 definition (`on_hand > 0 &&
 * <= reorder`) and the card shows a secondary out-of-stock count
 * computed client-side from the active products list (`onHand === 0`).
 *
 * Products are created/edited/archived here; quantities change only via
 * purchases, sales/refunds and the {@link AdjustDrawer} (the edit modal
 * shows `onHand` read-only). The categories panel lists every category
 * (including archived) with add/edit/archive, plus the one-click
 * "add suggested categories" action that POSTs only suggestions whose
 * English name is not already present (after an explicit confirm).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { KpiDto, ProductUnit, SecondaryUnit } from '../../shared/types'
import {
  ApiRequestError,
  categoriesApi,
  fetchSettings,
  inventoryApi,
  productsApi,
  type CategorySummary,
  type ProductSummary,
} from '../lib/api'
import {
  SECONDARY_UNIT_KEYS,
  productBaseUnit,
  productUnitOptions,
} from '../lib/units'
import {
  centsToUsdInput,
  countOutOfStock,
  filterProducts,
  gramsToKgInput,
  kgInputToGrams,
  stockStatusOf,
  usdInputToCents,
  type StockStatus,
} from '../lib/inventory'
import { formatUsdCents, formatWeightGrams } from '../lib/format'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { Badge, Button, EmptyState, Icon, IconButton, PageHeader, useEscapeKey, type BadgeTone } from '../components/ui'
import { AdjustDrawer } from '../components/AdjustDrawer'

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

const STOCK_BADGE_TONES: Record<StockStatus, BadgeTone> = {
  in: 'success',
  low: 'warning',
  out: 'danger',
}

const STOCK_LABEL_KEYS: Record<StockStatus, 'inStock' | 'lowStock' | 'outOfStock'> = {
  in: 'inStock',
  low: 'lowStock',
  out: 'outOfStock',
}

const PRODUCT_UNITS: ProductUnit[] = ['piece', 'dozen', 'set', 'pack', 'kg', 'carton']

/** Suggested household-goods categories (§5/C8) — offered, never auto-seeded. */
const SUGGESTED_CATEGORIES: Array<{ nameEn: string; nameAr: string }> = [
  { nameEn: 'Kitchenware', nameAr: 'أدوات مطبخ' },
  { nameEn: 'Cookware', nameAr: 'أواني طبخ' },
  { nameEn: 'Dinnerware', nameAr: 'أدوات مائدة' },
  { nameEn: 'Cleaning Supplies', nameAr: 'أدوات تنظيف' },
  { nameEn: 'Small Appliances', nameAr: 'أجهزة صغيرة' },
  { nameEn: 'Storage & Organization', nameAr: 'تخزين وتنظيم' },
  { nameEn: 'Bathroom', nameAr: 'أدوات حمام' },
  { nameEn: 'Home Decor', nameAr: 'ديكور منزلي' },
]

interface ProductForm {
  sku: string
  nameEn: string
  nameAr: string
  categoryId: string
  cost: string
  weight: string
  openingQty: string
  bin: string
  reorderPoint: string
  unit: ProductUnit
  factorDozen: string
  factorSet: string
  factorPack: string
  factorCarton: string
}

const EMPTY_PRODUCT_FORM: ProductForm = {
  sku: '',
  nameEn: '',
  nameAr: '',
  categoryId: '',
  cost: '',
  weight: '',
  openingQty: '0',
  bin: '',
  reorderPoint: '0',
  unit: 'piece',
  factorDozen: '12',
  factorSet: '1',
  factorPack: '1',
  factorCarton: '1',
}

const FACTOR_FIELD_KEYS: Record<SecondaryUnit, keyof ProductForm> = {
  dozen: 'factorDozen',
  set: 'factorSet',
  pack: 'factorPack',
  carton: 'factorCarton',
}

function factorsFormValues(factors: Partial<Record<SecondaryUnit, number>>): Pick<
  ProductForm,
  'factorDozen' | 'factorSet' | 'factorPack' | 'factorCarton'
> {
  const merged = { dozen: 12, set: 1, pack: 1, carton: 1, ...factors }
  return {
    factorDozen: String(merged.dozen),
    factorSet: String(merged.set),
    factorPack: String(merged.pack),
    factorCarton: String(merged.carton),
  }
}

interface CategoryForm {
  nameEn: string
  nameAr: string
}

const EMPTY_CATEGORY_FORM: CategoryForm = { nameEn: '', nameAr: '' }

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

/** Whole-number input `>= 0`, or null when invalid (empty counts invalid). */
function parseNonNegativeInt(raw: string): number | null {
  const value = raw.trim()
  if (!/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

interface InventoryProps {
  /** Notified with fresh KPIs after every load so App can badge the sidebar. */
  onKpisChange?: (kpis: KpiDto) => void
}

export function Inventory({ onKpisChange }: InventoryProps) {
  const { t, lang } = useI18n()
  const onKpisChangeRef = useRef(onKpisChange)
  onKpisChangeRef.current = onKpisChange

  const [products, setProducts] = useState<ProductSummary[]>([])
  const [categories, setCategories] = useState<CategorySummary[]>([])
  const [kpis, setKpis] = useState<KpiDto | null>(null)
  const [globalFactors, setGlobalFactors] = useState<
    Pick<ProductForm, 'factorDozen' | 'factorSet' | 'factorPack' | 'factorCarton'>
  >(factorsFormValues({}))
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [search, setSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState<StockStatus | 'all'>('all')
  const [binFilter, setBinFilter] = useState('')

  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<ProductSummary | null>(null)
  const [form, setForm] = useState<ProductForm>(EMPTY_PRODUCT_FORM)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<number | null>(null)

  const [adjustProduct, setAdjustProduct] = useState<ProductSummary | null>(null)

  const [categoryFormOpen, setCategoryFormOpen] = useState(false)
  const [editingCategory, setEditingCategory] = useState<CategorySummary | null>(null)
  const [categoryForm, setCategoryForm] = useState<CategoryForm>(EMPTY_CATEGORY_FORM)
  const [categoryError, setCategoryError] = useState<string | null>(null)
  const [categorySaving, setCategorySaving] = useState(false)
  const [categoryBusyId, setCategoryBusyId] = useState<number | null>(null)
  const [suggestedBusy, setSuggestedBusy] = useState(false)
  const [suggestedMessage, setSuggestedMessage] = useState<string | null>(null)
  const [suggestedError, setSuggestedError] = useState<string | null>(null)

  // Esc closes the product form modal (Task 16 a11y). `closeForm` is a
  // hoisted function declaration defined below.
  useEscapeKey(formOpen, closeForm)

  /**
   * Reload products/categories/KPIs. `silent` refreshes after an in-place
   * action (edit, archive, adjust, category change) keep the current table
   * rendered: swapping it for the short loading skeleton collapses the page
   * height and makes the browser clamp the scroll position back to the top.
   */
  const load = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true
    if (!silent) setLoading(true)
    setLoadError(null)
    try {
      const [nextProducts, nextCategories, nextKpis, settings] = await Promise.all([
        productsApi.list(),
        categoriesApi.list({ includeInactive: true }),
        inventoryApi.kpis(),
        fetchSettings().catch(() => ({}) as Record<string, string>),
      ])
      setProducts(nextProducts)
      setCategories(nextCategories)
      setKpis(nextKpis)
      const fromSettings: Partial<Record<SecondaryUnit, number>> = {}
      for (const unit of SECONDARY_UNIT_KEYS) {
        const raw = settings[`unit_factor_${unit}`]?.trim()
        const value = raw ? Number(raw) : NaN
        if (/^\d+$/.test(raw ?? '') && Number.isSafeInteger(value) && value > 0) {
          fromSettings[unit] = value
        }
      }
      setGlobalFactors(factorsFormValues(fromSettings))
      onKpisChangeRef.current?.(nextKpis)
    } catch {
      setLoadError(t.inventory.errLoad)
    } finally {
      if (!silent) setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  const activeCategories = useMemo(
    () => categories.filter((category) => category.active),
    [categories],
  )

  const categoryById = useMemo(
    () => new Map(categories.map((category) => [category.id, category])),
    [categories],
  )

  const visibleProducts = useMemo(
    () =>
      filterProducts(products, {
        q: search,
        categoryId: categoryFilter === '' ? 'all' : Number(categoryFilter),
        status: statusFilter,
        bin: binFilter,
      }),
    [products, search, categoryFilter, statusFilter, binFilter],
  )

  // Owner KPI decision: lowStockCount stays C14; "out" is client-side.
  const outCount = countOutOfStock(products)

  function openCreate() {
    setEditing(null)
    setForm({ ...EMPTY_PRODUCT_FORM, ...globalFactors })
    setFormError(null)
    setFormOpen(true)
  }

  function openEdit(product: ProductSummary) {
    setEditing(product)
    setForm({
      sku: product.sku,
      nameEn: product.nameEn ?? '',
      nameAr: product.nameAr ?? '',
      categoryId: product.categoryId === null ? '' : String(product.categoryId),
      cost: centsToUsdInput(product.costUsdCents ?? 0),
      weight:
        product.unit === 'kg' && product.weightGrams != null
          ? gramsToKgInput(product.weightGrams)
          : '',
      openingQty: String(product.onHand),
      bin: product.binLabel ?? '',
      reorderPoint: String(product.reorderPoint),
      unit: product.unit,
      ...factorsFormValues(product.unitFactors ?? {}),
    })
    setFormError(null)
    setFormOpen(true)
  }

  function closeForm() {
    if (!saving) setFormOpen(false)
  }

  async function handleProductSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const sku = form.sku.trim()
    // Create: a blank code is generated server-side. Edit: the code must
    // stay present so receipts and reports keep their identifier.
    if (!sku && editing) {
      setFormError(t.inventory.errSku)
      return
    }
    const nameEn = form.nameEn.trim() || null
    const nameAr = form.nameAr.trim() || null
    if (!nameEn && !nameAr) {
      setFormError(t.inventory.errName)
      return
    }
    let costUsdCents: number
    try {
      // A blank money field means zero, not invalid: a new item can be
      // entered before its cost is known.
      costUsdCents = form.cost.trim() === '' ? 0 : usdInputToCents(form.cost)
    } catch {
      setFormError(t.inventory.errMoney)
      return
    }
    let weightGrams: number | null = null
    if (form.unit === 'kg' && form.weight.trim() !== '') {
      try {
        weightGrams = kgInputToGrams(form.weight)
      } catch {
        setFormError(t.inventory.errWeight)
        return
      }
    }
    const reorderPoint = parseNonNegativeInt(form.reorderPoint)
    if (reorderPoint === null) {
      setFormError(t.inventory.errReorder)
      return
    }
    let openingQty = 0
    if (!editing) {
      const parsedOpening = parseNonNegativeInt(form.openingQty)
      if (parsedOpening === null) {
        setFormError(t.inventory.errQty)
        return
      }
      openingQty = parsedOpening
    }

    const categoryId = form.categoryId === '' ? null : Number(form.categoryId)
    const baseUnit = editing ? productBaseUnit(editing) : form.unit === 'kg' ? 'kg' : 'piece'
    let unitFactors: Record<SecondaryUnit, number> | undefined
    if (baseUnit === 'piece') {
      const factors = {} as Record<SecondaryUnit, number>
      for (const unit of SECONDARY_UNIT_KEYS) {
        const parsed = parseNonNegativeInt(String(form[FACTOR_FIELD_KEYS[unit]]))
        if (parsed === null || parsed < 1 || parsed > 1_000_000) {
          setFormError(t.inventory.errUnitFactor)
          return
        }
        factors[unit] = parsed
      }
      unitFactors = factors
    }
    const shared = {
      sku: sku || undefined,
      nameEn,
      nameAr,
      categoryId,
      costUsdCents,
      weightGrams,
      binLabel: form.bin.trim() || null,
      reorderPoint,
      unit: baseUnit === 'kg' ? ('kg' as ProductUnit) : form.unit,
      ...(unitFactors ? { unitFactors } : {}),
    }

    setSaving(true)
    setFormError(null)
    try {
      if (editing) {
        await productsApi.update(editing.id, shared)
      } else {
        await productsApi.create({ ...shared, onHand: openingQty })
      }
      setFormOpen(false)
      setForm(EMPTY_PRODUCT_FORM)
      await load({ silent: true })
    } catch (err) {
      setFormError(
        err instanceof ApiRequestError && err.code === 'SKU_CONFLICT'
          ? t.inventory.errSkuConflict
          : t.inventory.errSave,
      )
    } finally {
      setSaving(false)
    }
  }

  async function archiveProduct(product: ProductSummary) {
    const name = displayName(product, lang, product.sku)
    if (!window.confirm(`${t.inventory.archiveConfirm} ${name}`)) return
    setBusyId(product.id)
    setLoadError(null)
    try {
      await productsApi.archive(product.id)
      await load({ silent: true })
    } catch {
      setLoadError(t.inventory.errArchive)
    } finally {
      setBusyId(null)
    }
  }

  function handleAdjusted() {
    setAdjustProduct(null)
    void load({ silent: true })
  }

  /**
   * Permanent delete. Allowed only for a product with no sales/purchases
   * (the server enforces it); anything with history must be archived so
   * old receipts and reports stay valid.
   */
  async function deleteProduct(product: ProductSummary) {
    const name = displayName(product, lang, product.sku)
    if (!window.confirm(`${t.inventory.deleteProductConfirm}\n\n${name}`)) return
    setBusyId(product.id)
    setLoadError(null)
    try {
      await productsApi.remove(product.id)
      await load({ silent: true })
    } catch (err) {
      setLoadError(
        err instanceof ApiRequestError && err.code === 'PRODUCT_IN_USE'
          ? t.inventory.errDeleteProduct
          : t.inventory.errDelete,
      )
    } finally {
      setBusyId(null)
    }
  }

  function openCreateCategory() {
    setEditingCategory(null)
    setCategoryForm(EMPTY_CATEGORY_FORM)
    setCategoryError(null)
    setCategoryFormOpen(true)
  }

  function openEditCategory(category: CategorySummary) {
    setEditingCategory(category)
    setCategoryForm({
      nameEn: category.nameEn ?? '',
      nameAr: category.nameAr ?? '',
    })
    setCategoryError(null)
    setCategoryFormOpen(true)
  }

  async function handleCategorySubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const nameEn = categoryForm.nameEn.trim() || null
    const nameAr = categoryForm.nameAr.trim() || null
    if (!nameEn && !nameAr) {
      setCategoryError(t.inventory.errCategoryName)
      return
    }
    setCategorySaving(true)
    setCategoryError(null)
    try {
      if (editingCategory) {
        await categoriesApi.update(editingCategory.id, { nameEn, nameAr })
      } else {
        await categoriesApi.create({ nameEn, nameAr })
      }
      setCategoryFormOpen(false)
      setCategoryForm(EMPTY_CATEGORY_FORM)
      await load({ silent: true })
    } catch {
      setCategoryError(t.inventory.errCategorySave)
    } finally {
      setCategorySaving(false)
    }
  }

  async function toggleCategoryActive(category: CategorySummary) {
    setCategoryBusyId(category.id)
    setLoadError(null)
    try {
      await categoriesApi.update(category.id, { active: !category.active })
      await load({ silent: true })
    } catch {
      setLoadError(t.inventory.errCategorySave)
    } finally {
      setCategoryBusyId(null)
    }
  }

  /** Permanent delete of a category with no products assigned. */
  async function deleteCategory(category: CategorySummary) {
    const name = displayName(category, lang, String(category.id))
    if (!window.confirm(`${t.inventory.deleteCategoryConfirm}\n\n${name}`)) return
    setCategoryBusyId(category.id)
    setLoadError(null)
    try {
      await categoriesApi.remove(category.id)
      await load({ silent: true })
    } catch (err) {
      setLoadError(
        err instanceof ApiRequestError && err.code === 'CATEGORY_IN_USE'
          ? t.inventory.errDeleteCategory
          : t.inventory.errDelete,
      )
    } finally {
      setCategoryBusyId(null)
    }
  }

  async function addSuggestedCategories() {
    if (!window.confirm(t.inventory.suggestedConfirm)) return
    const existing = new Set(
      categories
        .map((category) => category.nameEn?.trim().toLowerCase())
        .filter((name): name is string => Boolean(name)),
    )
    const missing = SUGGESTED_CATEGORIES.filter(
      (suggestion) => !existing.has(suggestion.nameEn.toLowerCase()),
    )
    setSuggestedMessage(null)
    setSuggestedError(null)
    if (missing.length === 0) {
      setSuggestedMessage(t.inventory.suggestedNone)
      return
    }
    setSuggestedBusy(true)
    try {
      for (const suggestion of missing) {
        await categoriesApi.create({ nameEn: suggestion.nameEn, nameAr: suggestion.nameAr })
      }
      await load({ silent: true })
      setSuggestedMessage(t.inventory.suggestedDone)
    } catch {
      setSuggestedError(t.inventory.errSuggested)
    } finally {
      setSuggestedBusy(false)
    }
  }

  const kpiCards: Array<{ label: string; value: string; secondary?: string }> = [
    { label: t.inventory.kpiSkus, value: kpis ? String(kpis.totalSkus) : '—' },
    {
      label: t.inventory.kpiLow,
      value: kpis ? String(kpis.lowStockCount) : '—',
      secondary: `${t.inventory.kpiOut}: ${outCount}`,
    },
    { label: t.inventory.kpiBins, value: kpis ? String(kpis.binsInUse) : '—' },
    { label: t.inventory.kpiUnits, value: kpis ? String(kpis.totalUnits) : '—' },
    {
      label: t.inventory.kpiValue,
      value: kpis ? formatUsdCents(kpis.stockValueUsdCents, lang) : '—',
    },
  ]

  return (
    <div className="space-y-4 p-4 lg:p-6">
      <PageHeader
        title={t.inventory.title}
        subtitle={t.inventory.subtitle}
        actions={
          <Button onClick={openCreate}>
            <Icon name="plus" className="h-4 w-4" />
            {t.inventory.addProduct}
          </Button>
        }
      />

      {loadError ? (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
        >
          {loadError}
        </div>
      ) : null}

      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <dl className="grid grid-flow-col auto-cols-[minmax(8.5rem,1fr)] divide-x divide-border overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {kpiCards.map((card) => (
            <div key={card.label} className="min-w-0 bg-card p-4">
              <dt className="truncate text-xs font-medium text-slate-500">{card.label}</dt>
              <dd className="mt-1 truncate text-2xl font-semibold tabular-nums text-ink">
                {card.value}
              </dd>
              {card.secondary ? (
                <dd
                  className={`mt-0.5 truncate text-xs tabular-nums ${
                    outCount > 0 ? 'text-rose-600' : 'text-slate-400'
                  }`}
                >
                  {card.secondary}
                </dd>
              ) : null}
            </div>
          ))}
        </dl>
      </section>

      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
          <div className="relative min-w-0 flex-1 sm:max-w-xs">
            <Icon
              name="search"
              className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
            />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t.inventory.searchPlaceholder}
              aria-label={t.inventory.searchPlaceholder}
              className="w-full rounded-lg border border-border bg-canvas py-2 pe-3 ps-9 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
          <select
            value={categoryFilter}
            onChange={(event) => setCategoryFilter(event.target.value)}
            aria-label={t.inventory.allCategories}
            className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
          >
            <option value="">{t.inventory.allCategories}</option>
            {activeCategories.map((category) => (
              <option key={category.id} value={category.id}>
                {displayName(category, lang, String(category.id))}
              </option>
            ))}
          </select>
          <select
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as StockStatus | 'all')}
            aria-label={t.inventory.statusAll}
            className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
          >
            <option value="all">{t.inventory.statusAll}</option>
            <option value="in">{t.inventory.statusIn}</option>
            <option value="low">{t.inventory.statusLow}</option>
            <option value="out">{t.inventory.statusOut}</option>
          </select>
          <input
            value={binFilter}
            onChange={(event) => setBinFilter(event.target.value)}
            placeholder={t.inventory.binFilterPlaceholder}
            aria-label={t.inventory.columnBin}
            className="w-full rounded-lg border border-border bg-canvas px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 sm:w-40"
          />
        </div>

        {loading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 4 }, (_, index) => (
              <div key={index} className="h-10 animate-pulse rounded-md bg-slate-100" />
            ))}
          </div>
        ) : products.length === 0 ? (
          <EmptyState
            icon="inventory"
            title={t.inventory.empty}
            hint={t.inventory.emptyHint}
            action={
              <Button onClick={openCreate}>
                <Icon name="plus" className="h-4 w-4" />
                {t.inventory.addProduct}
              </Button>
            }
          />
        ) : visibleProducts.length === 0 ? (
          <EmptyState
            icon="search"
            title={t.inventory.noResults}
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setSearch('')
                  setCategoryFilter('')
                  setStatusFilter('all')
                  setBinFilter('')
                }}
              >
                {t.inventory.clearFilters}
              </Button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[800px] text-start text-sm">
              <thead className="border-b border-border bg-slate-50 text-xs text-slate-500">
                <tr>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.inventory.columnSku}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.inventory.columnProduct}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.inventory.columnCategory}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.inventory.columnBin}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.inventory.columnQty}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.inventory.weight}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.inventory.columnCost}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.inventory.columnStatus}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-medium">
                    {t.inventory.actions}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {visibleProducts.map((product) => {
                  const status = stockStatusOf(product)
                  const category =
                    product.categoryId === null ? null : categoryById.get(product.categoryId)
                  return (
                    <tr key={product.id} className="align-middle transition-colors hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 tabular-nums text-slate-600">{product.sku}</td>
                      <td className="px-4 py-2.5 font-medium text-ink">
                        {displayName(product, lang, product.sku)}
                        {product.unit !== productBaseUnit(product) ? (
                          <p className="text-[11px] font-normal text-slate-400">
                            {t.inventory.defaultUnit}: {t.units[product.unit]}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">
                        {category ? displayName(category, lang, String(category.id)) : '—'}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">{product.binLabel ?? '—'}</td>
                      <td className="px-4 py-2.5 tabular-nums text-slate-600">
                        {product.onHand} {t.units[productBaseUnit(product)]}
                      </td>
                      <td className="px-4 py-2.5 tabular-nums text-slate-600">
                        {product.unit === 'kg' && product.weightGrams != null
                          ? `${formatWeightGrams(product.weightGrams, lang)} ${t.units.kg}`
                          : '—'}
                      </td>
                      <td className="px-4 py-2.5 tabular-nums text-slate-600">
                        {formatUsdCents(product.costUsdCents ?? 0, lang)}
                        <span className="text-[11px] text-slate-400">
                          {' '}
                          / {t.units[productBaseUnit(product)]}
                        </span>
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge tone={STOCK_BADGE_TONES[status]}>
                          {t.stock[STOCK_LABEL_KEYS[status]]}
                        </Badge>
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            variant="secondary"
                            className="min-h-9 px-2.5 py-2 text-xs"
                            onClick={() => setAdjustProduct(product)}
                          >
                            {t.inventory.adjust}
                          </Button>
                          <Button
                            variant="ghost"
                            className="min-h-9 px-2.5 py-2 text-xs"
                            onClick={() => openEdit(product)}
                          >
                            {t.inventory.edit}
                          </Button>
                          <Button
                            variant="ghost"
                            className="min-h-9 px-2.5 py-2 text-xs"
                            disabled={busyId === product.id}
                            onClick={() => void archiveProduct(product)}
                          >
                            {t.inventory.archive}
                          </Button>
                          <Button
                            variant="dangerGhost"
                            className="min-h-9 px-2.5 py-2 text-xs"
                            disabled={busyId === product.id}
                            title={t.inventory.deleteConfirm}
                            onClick={() => void deleteProduct(product)}
                          >
                            {t.inventory.delete}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="rounded-xl border border-border bg-card p-4 shadow-card">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-ink">{t.inventory.categoriesTitle}</h2>
            <p className="mt-0.5 text-xs text-slate-500">{t.inventory.categoriesSubtitle}</p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              className="min-h-9 px-2.5 py-2 text-xs"
              onClick={() => void addSuggestedCategories()}
              disabled={suggestedBusy}
            >
              {t.inventory.suggestedCategories}
            </Button>
            <Button className="min-h-9 px-2.5 py-2 text-xs" onClick={openCreateCategory}>
              <Icon name="plus" className="h-3.5 w-3.5" />
              {t.inventory.addCategory}
            </Button>
          </div>
        </div>

        {suggestedMessage ? (
          <p role="status" className="mt-3 text-sm text-emerald-700">
            {suggestedMessage}
          </p>
        ) : null}
        {suggestedError ? (
          <p role="alert" className="mt-3 text-sm text-rose-600">
            {suggestedError}
          </p>
        ) : null}

        {categoryFormOpen ? (
          <form
            onSubmit={(event) => void handleCategorySubmit(event)}
            className="mt-4 grid gap-3 rounded-lg border border-border bg-slate-50 p-3 sm:grid-cols-[1fr_1fr_auto]"
          >
            <div className="space-y-1.5">
              <label htmlFor="cat-name-en" className="text-xs font-medium text-slate-600">
                {t.inventory.nameEn}
              </label>
              <input
                id="cat-name-en"
                maxLength={120}
                value={categoryForm.nameEn}
                onChange={(event) =>
                  setCategoryForm({ ...categoryForm, nameEn: event.target.value })
                }
                className={INPUT_CLASS}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="cat-name-ar" className="text-xs font-medium text-slate-600">
                {t.inventory.nameAr}
              </label>
              <input
                id="cat-name-ar"
                maxLength={120}
                value={categoryForm.nameAr}
                onChange={(event) =>
                  setCategoryForm({ ...categoryForm, nameAr: event.target.value })
                }
                className={INPUT_CLASS}
              />
            </div>
            <div className="flex items-end gap-2">
              <Button
                variant="secondary"
                onClick={() => setCategoryFormOpen(false)}
                disabled={categorySaving}
              >
                {t.inventory.cancel}
              </Button>
              <Button type="submit" disabled={categorySaving}>
                {t.inventory.save}
              </Button>
            </div>
            {categoryError ? (
              <p role="alert" className="text-sm text-rose-600 sm:col-span-3">
                {categoryError}
              </p>
            ) : null}
          </form>
        ) : null}

        {loading ? null : categories.length === 0 ? (
          <p className="mt-4 rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-slate-500">
            {t.inventory.categoriesEmpty}
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-border">
            {categories.map((category) => (
              <li key={category.id} className="flex flex-wrap items-center gap-2 py-2.5">
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">
                  {displayName(category, lang, String(category.id))}
                </span>
                <Badge tone={category.active ? 'success' : 'neutral'}>
                  {category.active ? t.inventory.active : t.inventory.archived}
                </Badge>
                <Button
                  variant="secondary"
                  className="min-h-9 px-2.5 py-2 text-xs"
                  onClick={() => openEditCategory(category)}
                >
                  {t.inventory.edit}
                </Button>
                <Button
                  variant="ghost"
                  className="min-h-9 px-2.5 py-2 text-xs"
                  disabled={categoryBusyId === category.id}
                  onClick={() => void toggleCategoryActive(category)}
                >
                  {category.active ? t.inventory.archive : t.inventory.restore}
                </Button>
                <Button
                  variant="dangerGhost"
                  className="min-h-9 px-2.5 py-2 text-xs"
                  disabled={categoryBusyId === category.id}
                  title={t.inventory.deleteConfirm}
                  onClick={() => void deleteCategory(category)}
                >
                  {t.inventory.delete}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {formOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-label={editing ? t.inventory.editProduct : t.inventory.addProduct}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeForm()
          }}
        >
          <form
            onSubmit={(event) => void handleProductSubmit(event)}
            className="max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-pop animate-dialog-in"
          >
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-base font-semibold text-ink">
                {editing ? t.inventory.editProduct : t.inventory.addProduct}
              </h2>
              <IconButton aria-label={t.inventory.cancel} onClick={closeForm} disabled={saving}>
                <Icon name="close" className="h-4 w-4" />
              </IconButton>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="product-name-en" className="text-xs font-medium text-slate-600">
                  {t.inventory.nameEn}
                </label>
                <input
                  id="product-name-en"
                  maxLength={200}
                  value={form.nameEn}
                  onChange={(event) => setForm({ ...form, nameEn: event.target.value })}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="product-name-ar" className="text-xs font-medium text-slate-600">
                  {t.inventory.nameAr}
                </label>
                <input
                  id="product-name-ar"
                  maxLength={200}
                  value={form.nameAr}
                  onChange={(event) => setForm({ ...form, nameAr: event.target.value })}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="product-sku" className="text-xs font-medium text-slate-600">
                  {t.inventory.sku}
                </label>
                <input
                  id="product-sku"
                  maxLength={64}
                  value={form.sku}
                  onChange={(event) => setForm({ ...form, sku: event.target.value })}
                  placeholder={editing ? '' : t.inventory.skuAutoPlaceholder}
                  className={INPUT_CLASS}
                />
                {editing ? null : (
                  <p className="text-xs text-slate-500">{t.inventory.skuAutoHint}</p>
                )}
              </div>
              <div className="space-y-1.5">
                <label htmlFor="product-category" className="text-xs font-medium text-slate-600">
                  {t.inventory.category}
                </label>
                <select
                  id="product-category"
                  value={form.categoryId}
                  onChange={(event) => setForm({ ...form, categoryId: event.target.value })}
                  className={INPUT_CLASS}
                >
                  <option value="">{t.inventory.noCategory}</option>
                  {activeCategories.map((category) => (
                    <option key={category.id} value={category.id}>
                      {displayName(category, lang, String(category.id))}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="product-cost" className="text-xs font-medium text-slate-600">
                  {t.inventory.costUsd}
                </label>
                <input
                  id="product-cost"
                  inputMode="decimal"
                  value={form.cost}
                  onChange={(event) => setForm({ ...form, cost: event.target.value })}
                  placeholder="0.00"
                  className={INPUT_CLASS}
                />
              </div>

              {editing ? (
                <div className="space-y-1.5">
                  <label htmlFor="product-onhand" className="text-xs font-medium text-slate-600">
                    {t.inventory.onHand}
                  </label>
                  <input
                    id="product-onhand"
                    readOnly
                    value={editing.onHand}
                    className={`${INPUT_CLASS} bg-slate-50 text-slate-500`}
                  />
                  <p className="text-xs text-slate-500">{t.inventory.editQtyHint}</p>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <label htmlFor="product-opening" className="text-xs font-medium text-slate-600">
                    {t.inventory.openingQty}
                  </label>
                  <input
                    id="product-opening"
                    inputMode="numeric"
                    value={form.openingQty}
                    onChange={(event) => setForm({ ...form, openingQty: event.target.value })}
                    className={INPUT_CLASS}
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <label htmlFor="product-bin" className="text-xs font-medium text-slate-600">
                  {t.inventory.bin}
                </label>
                <input
                  id="product-bin"
                  maxLength={64}
                  value={form.bin}
                  onChange={(event) => setForm({ ...form, bin: event.target.value })}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="product-reorder" className="text-xs font-medium text-slate-600">
                  {t.inventory.reorderPoint}
                </label>
                <input
                  id="product-reorder"
                  inputMode="numeric"
                  value={form.reorderPoint}
                  onChange={(event) => setForm({ ...form, reorderPoint: event.target.value })}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="product-unit" className="text-xs font-medium text-slate-600">
                  {t.inventory.unit}
                </label>
                <select
                  id="product-unit"
                  value={form.unit}
                  disabled={editing !== null && productBaseUnit(editing) === 'kg'}
                  onChange={(event) => {
                    const unit = event.target.value as ProductUnit
                    setForm({ ...form, unit, weight: unit === 'kg' ? form.weight : '' })
                  }}
                  className={INPUT_CLASS}
                >
                  {(editing
                    ? productUnitOptions(editing)
                    : PRODUCT_UNITS.map((unit) => ({ unit, factor: 1 }))
                  ).map((option) => (
                    <option key={option.unit} value={option.unit}>
                      {t.units[option.unit]}
                    </option>
                  ))}
                </select>
                {editing ? (
                  <p className="text-[11px] text-slate-400">
                    {t.inventory.defaultUnit}: {t.units[form.unit]}
                  </p>
                ) : (
                  <p className="text-[11px] text-slate-400">
                    {t.inventory.baseUnit}: {t.units[form.unit === 'kg' ? 'kg' : 'piece']}
                  </p>
                )}
              </div>
              {form.unit === 'kg' ? (
                <div className="space-y-1.5">
                  <label htmlFor="product-weight" className="text-xs font-medium text-slate-600">
                    {t.inventory.weightKg}
                  </label>
                  <input
                    id="product-weight"
                    inputMode="decimal"
                    value={form.weight}
                    onChange={(event) => setForm({ ...form, weight: event.target.value })}
                    placeholder={t.inventory.weightPlaceholder}
                    className={INPUT_CLASS}
                  />
                </div>
              ) : null}
              {form.unit !== 'kg' || (editing !== null && productBaseUnit(editing) === 'piece') ? (
                <div className="space-y-2 rounded-lg border border-border bg-canvas/50 p-3 sm:col-span-2">
                  <div>
                    <p className="text-xs font-semibold text-slate-700">
                      {t.inventory.unitFactorsTitle}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      {t.inventory.unitFactorsHint}
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {SECONDARY_UNIT_KEYS.map((unit) => (
                      <label key={unit} className="space-y-1">
                        <span className="block text-[11px] font-medium text-slate-600">
                          1 {t.units[unit]} =
                        </span>
                        <div className="flex items-center gap-1.5">
                          <input
                            inputMode="numeric"
                            aria-label={`1 ${t.units[unit]} =`}
                            value={String(form[FACTOR_FIELD_KEYS[unit]])}
                            onChange={(event) =>
                              setForm({
                                ...form,
                                [FACTOR_FIELD_KEYS[unit]]: event.target.value,
                              })
                            }
                            className={`${INPUT_CLASS} min-w-0 flex-1`}
                          />
                          <span className="text-[11px] text-slate-500">
                            {t.units.piece}
                          </span>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>

            {formError ? (
              <p role="alert" className="text-sm text-rose-600">
                {formError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button variant="secondary" onClick={closeForm} disabled={saving}>
                {t.inventory.cancel}
              </Button>
              <Button type="submit" disabled={saving}>
                {t.inventory.save}
              </Button>
            </div>
          </form>
        </div>
      ) : null}

      <AdjustDrawer
        product={adjustProduct}
        onClose={() => setAdjustProduct(null)}
        onAdjusted={handleAdjusted}
      />
    </div>
  )
}

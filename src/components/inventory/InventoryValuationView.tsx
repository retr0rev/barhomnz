/**
 * Inventory valuation view (v5.0 advanced suite) — current cost and FIFO
 * valuation of active stock, with expandable FIFO cost layers, totals and a
 * printable Tide document.
 *
 * Rendered inside the Inventory page's "valuation" mode. All strings come
 * from `i18n/v2/inventoryAdvanced.ts`.
 */
import { Fragment, useMemo, useState, type ReactNode } from 'react'
import {
  ChevronDown,
  ChevronUp,
  Layers,
  Package,
  PackageSearch,
  Printer,
  RefreshCw,
  Scale,
  Search,
  TriangleAlert,
  Wallet,
} from 'lucide-react'
import type { ProductUnit } from '../../../shared/types'
import type { CategorySummary } from '../../lib/api'
import {
  inventoryAdvancedApi,
  type ValuationLayerDto,
  type ValuationMethod,
  type ValuationReportDto,
  type ValuationRowDto,
} from '../../lib/inventoryAdvancedApi'
import { UNIT_LABELS } from '../../lib/constants'
import {
  formatBusinessDate,
  formatMoney,
  formatNumber,
  formatQty,
} from '../../lib/format'
import { escapeHtml, printDocumentHtml } from '../../lib/printHtml'
import { cn } from '../../lib/cn'
import { useLoad } from '../../lib/hooks'
import { useI18n } from '../../i18n'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import { useAppStore } from '../../store/useAppStore'
import strings from '../../i18n/v2/inventoryAdvanced'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Input,
  Select,
  Skeleton,
  StatCard,
} from '../kit'

type ValuationStrings = (typeof strings)['ar']['valuation']

const DASH = '—'
const KNOWN_UNITS: readonly string[] = ['piece', 'dozen', 'set', 'pack', 'kg', 'carton']

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

function displayName(
  named: { nameAr: string | null; nameEn: string | null },
  lang: Lang,
  fallback = DASH,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary?.trim() || secondary?.trim() || fallback
}

function categoryLabel(row: ValuationRowDto, lang: Lang): string {
  return displayName({ nameAr: row.categoryNameAr, nameEn: row.categoryNameEn }, lang, DASH)
}

function unitLabel(unit: string, lang: Lang): string {
  if (KNOWN_UNITS.includes(unit)) return tr(UNIT_LABELS[unit as ProductUnit], lang)
  return unit || DASH
}

interface CategoryOption {
  id: number
  labelAr: string
  labelEn: string
  depth: number
}

/** Depth-first parent → child category list for the indented select. */
export function valuationCategoryOptions(categories: CategorySummary[]): CategoryOption[] {
  const byId = new Map(categories.map((cat) => [cat.id, cat]))
  const children = new Map<number | null, CategorySummary[]>()
  for (const cat of categories) {
    const parent = cat.parentId ?? null
    const key = parent !== null && byId.has(parent) ? parent : null
    const list = children.get(key) ?? []
    list.push(cat)
    children.set(key, list)
  }
  for (const list of children.values()) {
    list.sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
  }
  const rows: CategoryOption[] = []
  const visited = new Set<number>()
  const walk = (parent: number | null, depth: number) => {
    for (const cat of children.get(parent) ?? []) {
      if (visited.has(cat.id)) continue
      visited.add(cat.id)
      rows.push({
        id: cat.id,
        labelAr: cat.nameAr?.trim() || cat.nameEn?.trim() || `#${cat.id}`,
        labelEn: cat.nameEn?.trim() || cat.nameAr?.trim() || `#${cat.id}`,
        depth,
      })
      walk(cat.id, depth + 1)
    }
  }
  walk(null, 0)
  // Defensive: categories stuck in a parent cycle are still listed.
  for (const cat of categories) {
    if (visited.has(cat.id)) continue
    rows.push({
      id: cat.id,
      labelAr: cat.nameAr?.trim() || cat.nameEn?.trim() || `#${cat.id}`,
      labelEn: cat.nameEn?.trim() || cat.nameAr?.trim() || `#${cat.id}`,
      depth: 0,
    })
  }
  return rows
}

/* -------------------------------------------------------------------------- */
/*  Printable HTML (Tide, inline styles only)                          */
/* -------------------------------------------------------------------------- */

const C = {
  navy: '#0d1b2a',
  deep: '#1f5bd8',
  mid: '#5c7c9e',
  light: '#b9d5f2',
  tint: '#eef5f7',
  white: '#ffffff',
} as const

interface PrintCellOpts {
  align?: 'start' | 'end' | 'center'
  bold?: boolean
  bg?: string
  colSpan?: number
  muted?: boolean
  nowrap?: boolean
}

function pth(label: string, align: 'start' | 'end' | 'center' = 'start'): string {
  return `<th style="padding:6px 7px;border:1px solid ${C.mid};background:${C.deep};color:${C.white};font-weight:600;font-size:10.5px;text-align:${align};">${escapeHtml(label)}</th>`
}

function ptd(html: string, opts: PrintCellOpts = {}): string {
  const align = opts.align ?? 'start'
  const styles = [
    'padding:5px 7px',
    `border:1px solid ${C.light}`,
    'font-size:10.5px',
    'vertical-align:top',
    `text-align:${align}`,
    opts.bold ? 'font-weight:700' : '',
    opts.bg ? `background:${opts.bg}` : '',
    opts.muted ? `color:${C.mid}` : '',
    opts.nowrap ? 'white-space:nowrap' : '',
  ]
    .filter(Boolean)
    .join(';')
  return `<td${opts.colSpan ? ` colspan="${opts.colSpan}"` : ''} style="${styles};">${html}</td>`
}

export interface ValuationPrintOptions {
  report: ValuationReportDto
  lang: Lang
  s: ValuationStrings
  shopName: string
  categoryName?: string | null
  generatedAt?: Date
}

/** Build the printable HTML fragment for the valuation report. */
export function buildInventoryValuationPrintHtml(options: ValuationPrintOptions): string {
  const { report, lang, s, categoryName, generatedAt = new Date() } = options
  const p = s.print
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const shop = options.shopName.trim() || 'Barhomnz'
  const methodLabel =
    report.method === 'fifo'
      ? s.methodFifo
      : report.method === 'moving_average'
        ? s.methodMovingAverage
        : s.methodAverage
  const money = (cents: number): string => escapeHtml(formatMoney(cents, 'USD', lang))
  const printedAt = (() => {
    try {
      return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-US', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(generatedAt)
    } catch {
      return generatedAt.toLocaleString()
    }
  })()

  const metaParts = [`${p.method}: ${escapeHtml(methodLabel)}`]
  metaParts.push(`${p.date}: ${escapeHtml(formatBusinessDate(generatedAt.toISOString().slice(0, 10), lang))}`)
  if (categoryName && categoryName.trim()) metaParts.push(`${p.category}: ${escapeHtml(categoryName.trim())}`)
  if (report.q.trim()) metaParts.push(`${p.search}: ${escapeHtml(report.q.trim())}`)

  const headers = [
    { label: s.table.sku },
    { label: s.table.product },
    { label: s.table.category },
    { label: s.table.unit },
    { label: s.table.onHand, align: 'end' as const },
    { label: s.table.unitCost, align: 'end' as const },
    { label: s.table.totalValue, align: 'end' as const },
  ]

  const rowHtml: string[] = report.rows.map((row) => {
    const name = displayName(row, lang, row.sku || DASH)
    let cells =
      '<tr>' +
      ptd(escapeHtml(row.sku || DASH), { nowrap: true }) +
      ptd(escapeHtml(name)) +
      ptd(escapeHtml(categoryLabel(row, lang))) +
      ptd(escapeHtml(unitLabel(row.unit, lang)), { nowrap: true }) +
      ptd(escapeHtml(formatQty(row.onHandQty, lang)), { align: 'end', nowrap: true }) +
      ptd(money(row.unitCostUsdCents), { align: 'end', nowrap: true }) +
      ptd(money(row.totalValueUsdCents), { align: 'end', nowrap: true, bold: true }) +
      '</tr>'
    if (report.method === 'fifo' && row.layers.length > 0) {
      const layerRows = row.layers
        .map(
          (layer) =>
            `<tr>` +
            ptd(DASH, { muted: true }) +
            ptd(escapeHtml(s.layers.sources[layer.source])) +
            ptd(escapeHtml(layer.ref ?? DASH), { muted: true, nowrap: true }) +
            ptd(escapeHtml(formatBusinessDate(layer.date, lang) || layer.date || DASH), {
              muted: true,
              nowrap: true,
            }) +
            ptd(escapeHtml(formatQty(layer.remainingQty, lang)), { align: 'end', nowrap: true }) +
            ptd(money(layer.unitCostUsdCents), { align: 'end', nowrap: true }) +
            ptd(money(layer.remainingValueUsdCents), { align: 'end', nowrap: true }) +
            `</tr>`,
        )
        .join('')
      cells += `<tr>${ptd(escapeHtml(s.layers.title), { colSpan: 7, bg: C.tint, bold: true, muted: true })}</tr>${layerRows}`
    }
    return cells
  })
  if (rowHtml.length === 0) {
    rowHtml.push(`<tr>${ptd(escapeHtml(s.emptyTitle), { colSpan: 7, align: 'center', muted: true })}</tr>`)
  }
  rowHtml.push(
    '<tr>' +
      ptd(escapeHtml(p.totals), { colSpan: 4, bold: true, bg: C.tint }) +
      ptd(escapeHtml(formatQty(report.totals.totalQty, lang)), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      ptd(DASH, { align: 'end', bg: C.tint, muted: true }) +
      ptd(money(report.totals.totalValueUsdCents), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      '</tr>',
  )

  const table =
    `<table style="width:100%;border-collapse:collapse;margin-top:8px;">` +
    `<thead><tr>${headers.map((h) => pth(h.label, h.align ?? 'start')).join('')}</tr></thead>` +
    `<tbody>${rowHtml.join('')}</tbody></table>`

  return (
    `<div dir="${dir}" style="font-family:'Segoe UI',Tahoma,Arial,sans-serif;color:${C.navy};background:${C.white};padding:0;">` +
    `<div style="border-bottom:3px solid ${C.deep};padding-bottom:10px;display:flex;justify-content:space-between;align-items:flex-end;gap:12px;">` +
    `<div><div style="font-size:19px;font-weight:800;color:${C.deep};">${escapeHtml(shop)}</div>` +
    `<div style="font-size:14px;font-weight:700;margin-top:3px;">${escapeHtml(p.title)}</div></div>` +
    `<div style="font-size:10px;color:${C.mid};text-align:${lang === 'ar' ? 'left' : 'right'};">${escapeHtml(printedAt)}</div>` +
    `</div>` +
    `<div style="margin-top:8px;font-size:10.5px;color:${C.deep};display:flex;flex-wrap:wrap;gap:6px 18px;">` +
    metaParts.map((part) => `<span>${part}</span>`).join('') +
    `</div>` +
    table +
    `<div style="margin-top:10px;font-size:9.5px;color:${C.mid};border-top:1px solid ${C.light};padding-top:6px;">${escapeHtml(s.note)}</div>` +
    `</div>`
  )
}

/* -------------------------------------------------------------------------- */
/*  Component                                                                 */
/* -------------------------------------------------------------------------- */

export function InventoryValuationView() {
  const { lang } = useI18n()
  const t = tr(strings, lang)
  const s = t.valuation
  const categories = useAppStore((state) => state.categories)
  const settings = useAppStore((state) => state.settings)
  const shopName =
    (lang === 'ar' ? settings?.shopNameAr : settings?.shopNameEn) ?? settings?.shopNameEn ?? ''

  const [method, setMethod] = useState<ValuationMethod>('average')
  const [categoryId, setCategoryId] = useState<number | null>(null)
  const [searchDraft, setSearchDraft] = useState('')
  const [includeZeroDraft, setIncludeZeroDraft] = useState(false)
  const [applied, setApplied] = useState<{ q: string; includeZero: boolean }>({
    q: '',
    includeZero: false,
  })
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())

  const reportState = useLoad<ValuationReportDto>(
    () =>
      inventoryAdvancedApi.valuation({
        method,
        categoryId,
        q: applied.q,
        includeZero: applied.includeZero,
      }),
    [method, categoryId, applied],
  )

  const report = reportState.data
  const loading = reportState.loading && report === null
  const fatal = reportState.error !== null && report === null

  const categoryOptions = useMemo(
    () => valuationCategoryOptions(categories),
    [categories],
  )

  const selectedCategoryName = useMemo(() => {
    if (categoryId === null) return null
    const found = categoryOptions.find((option) => option.id === categoryId)
    if (!found) return null
    return lang === 'ar' ? found.labelAr : found.labelEn
  }, [categoryOptions, categoryId, lang])

  const methodLabel =
    method === 'fifo'
      ? s.methodFifo
      : method === 'moving_average'
        ? s.methodMovingAverage
        : s.methodAverage

  function applyFilters() {
    setApplied({ q: searchDraft.trim(), includeZero: includeZeroDraft })
  }

  function clearFilters() {
    setSearchDraft('')
    setIncludeZeroDraft(false)
    setCategoryId(null)
    setApplied({ q: '', includeZero: false })
  }

  function toggleRow(productId: number) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(productId)) next.delete(productId)
      else next.add(productId)
      return next
    })
  }

  function handlePrint() {
    if (!report) return
    const html = buildInventoryValuationPrintHtml({
      report,
      lang,
      s,
      shopName,
      categoryName: selectedCategoryName,
    })
    printDocumentHtml(html, { title: `${s.print.title} — ${shopName || 'Barhomnz'}` })
  }

  const hasFilters = applied.q !== '' || applied.includeZero || categoryId !== null

  return (
    <div className="space-y-4">
      {/* Filters ---------------------------------------------------------- */}
      <Card className="p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[190px]">
            <p className="mb-2 text-xs font-medium text-muted">{s.methodAria}</p>
            <div role="group" aria-label={s.methodAria} className="inline-flex rounded-control border border-line bg-surface-2 p-1">
              {(['average', 'moving_average', 'fifo'] as const).map((value) => {
                const active = method === value
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setMethod(value)}
                    className={cn(
                      'inline-flex h-8 items-center gap-2 rounded-control px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      active ? 'bg-surface text-ink' : 'text-muted hover:text-ink',
                    )}
                  >
                    {value === 'fifo' ? (
                      <Layers className="size-4" />
                    ) : value === 'moving_average' ? (
                      <Scale className="size-4" />
                    ) : (
                      <Package className="size-4" />
                    )}
                    {value === 'fifo'
                      ? s.methodFifo
                      : value === 'moving_average'
                        ? s.methodMovingAverage
                        : s.methodAverage}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="min-w-[180px] flex-1 sm:max-w-[240px]">
            <label htmlFor="valuation-category" className="mb-2 block text-xs font-medium text-muted">
              {s.categoryLabel}
            </label>
            <Select
              id="valuation-category"
              value={categoryId === null ? '' : String(categoryId)}
              onChange={(e) => setCategoryId(e.target.value === '' ? null : Number(e.target.value))}
            >
              <option value="">{s.allCategories}</option>
              {categoryOptions.map((option) => (
                <option key={option.id} value={String(option.id)}>
                  {`${'\u00A0\u00A0'.repeat(option.depth)}${lang === 'ar' ? option.labelAr : option.labelEn}`}
                </option>
              ))}
            </Select>
          </div>

          <div className="min-w-[200px] flex-1">
            <label htmlFor="valuation-search" className="mb-2 block text-xs font-medium text-muted">
              {s.searchPlaceholder}
            </label>
            <Input
              id="valuation-search"
              leading={<Search className="size-4" />}
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') applyFilters()
              }}
              placeholder={s.searchPlaceholder}
              aria-label={s.searchAria}
              autoComplete="off"
            />
          </div>

          <label className="inline-flex h-10 cursor-pointer select-none items-center gap-2 text-xs text-ink">
            <input
              type="checkbox"
              checked={includeZeroDraft}
              onChange={(e) => setIncludeZeroDraft(e.target.checked)}
              className="size-4 accent-brand"
            />
            {s.includeZero}
          </label>

          <Button icon={<Search className="size-4" />} onClick={applyFilters}>
            {s.apply}
          </Button>
          <Button
            variant="secondary"
            icon={<Printer className="size-4" />}
            onClick={handlePrint}
            disabled={!report || loading}
          >
            {s.printAction}
          </Button>
          <Button
            variant="secondary"
            size="icon"
            aria-label={t.common.refresh}
            title={t.common.refresh}
            onClick={() => void reportState.reload()}
            loading={reportState.loading && report !== null}
          >
            {reportState.loading && report !== null ? undefined : <RefreshCw className="size-4" />}
          </Button>
        </div>
      </Card>

      {/* Stats ------------------------------------------------------------ */}
      <div className="grid grid-cols-2 gap-3 xl:gap-4">
        <StatCard
          label={s.stats.totalQty}
          countValue={report?.totals.totalQty ?? 0}
          formatCount={(n) => formatQty(n, lang)}
          icon={<Package className="size-4" />}
          tone="brand"
          loading={loading}
          hint={fill(s.stats.totalQtyHint, {
            count: formatNumber(report?.rows.length ?? 0, 0, 0, lang),
          })}
        />
        <StatCard
          label={s.stats.totalValue}
          countValue={report?.totals.totalValueUsdCents ?? 0}
          formatCount={(n) => formatMoney(n, 'USD', lang)}
          icon={<Wallet className="size-4" />}
          tone="success"
          loading={loading}
          hint={fill(s.stats.totalValueHint, { method: methodLabel })}
        />
      </div>

      {/* Report table ----------------------------------------------------- */}
      <Card className="overflow-hidden">
        <div className="border-b border-line px-4 pb-4 pt-4 sm:px-4">
          <CardHeader
            title={s.title}
            subtitle={s.subtitle}
            icon={<Layers className="size-4" />}
            action={
              <Badge tone="neutral" className="num whitespace-nowrap">
                {loading || !report
                  ? '…'
                  : fill(s.stats.totalQtyHint, {
                      count: formatNumber(report.rows.length, 0, 0, lang),
                    })}
              </Badge>
            }
          />
        </div>

        {fatal ? (
          <EmptyState
            icon={<TriangleAlert className="size-4" />}
            title={s.loadFailed}
            description={reportState.error ?? undefined}
            action={
              <Button
                variant="secondary"
                icon={<RefreshCw className="size-4" />}
                onClick={() => void reportState.reload()}
              >
                {t.common.retry}
              </Button>
            }
          />
        ) : loading ? (
          <ValuationTableSkeleton />
        ) : !report || report.rows.length === 0 ? (
          <EmptyState
            icon={<PackageSearch className="size-4" />}
            title={s.emptyTitle}
            description={s.emptyDescription}
            action={
              hasFilters ? (
                <Button variant="secondary" onClick={clearFilters}>
                  {s.clearFilters}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[900px] text-start text-xs">
              <thead className="border-b border-line bg-surface-2/60">
                <tr>
                  {report.method === 'fifo' ? (
                    <th scope="col" className="w-10 px-2 py-3">
                      <span className="sr-only">{s.table.expand}</span>
                    </th>
                  ) : null}
                  <th scope="col" className="px-4 py-3 text-start text-xs font-medium text-muted">{s.table.sku}</th>
                  <th scope="col" className="px-4 py-3 text-start text-xs font-medium text-muted">{s.table.product}</th>
                  <th scope="col" className="px-4 py-3 text-start text-xs font-medium text-muted">{s.table.category}</th>
                  <th scope="col" className="px-4 py-3 text-start text-xs font-medium text-muted">{s.table.unit}</th>
                  <th scope="col" className="px-4 py-3 text-end text-xs font-medium text-muted">{s.table.onHand}</th>
                  <th scope="col" className="px-4 py-3 text-end text-xs font-medium text-muted">{s.table.unitCost}</th>
                  <th scope="col" className="px-4 py-3 text-end text-xs font-medium text-muted">{s.table.totalValue}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {report.rows.map((row) => {
                  const isOpen = expanded.has(row.productId)
                  const name = displayName(row, lang, row.sku || DASH)
                  const colSpan = report.method === 'fifo' ? 8 : 7
                  return (
                    <Fragment key={row.productId}>
                      <tr className="transition-colors hover:bg-surface-2/40">
                        {report.method === 'fifo' ? (
                          <td className="px-2 py-3">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-expanded={isOpen}
                              aria-label={
                                isOpen
                                  ? fill(s.table.collapseAria, { name })
                                  : fill(s.table.expandAria, { name })
                              }
                              title={isOpen ? s.table.collapse : s.table.expand}
                              className="text-muted hover:bg-surface-2 hover:text-ink"
                              onClick={() => toggleRow(row.productId)}
                              disabled={row.layers.length === 0}
                            >
                              {isOpen ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
                            </Button>
                          </td>
                        ) : null}
                        <td className="num whitespace-nowrap px-4 py-3 text-xs text-muted">
                          <span dir="ltr">{row.sku || s.table.noSku}</span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs font-medium text-ink">{name}</td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">{categoryLabel(row, lang)}</td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">{unitLabel(row.unit, lang)}</td>
                        <td className="num whitespace-nowrap px-4 py-3 text-end text-xs text-ink">{formatQty(row.onHandQty, lang)}</td>
                        <td className="num whitespace-nowrap px-4 py-3 text-end text-xs text-muted">{formatMoney(row.unitCostUsdCents, 'USD', lang)}</td>
                        <td className="num whitespace-nowrap px-4 py-3 text-end text-xs font-semibold text-ink">{formatMoney(row.totalValueUsdCents, 'USD', lang)}</td>
                      </tr>
                      {report.method === 'fifo' && isOpen ? (
                        <tr className="bg-surface-2/30">
                          <td colSpan={colSpan} className="px-4 py-3">
                            <LayerTable layers={row.layers} lang={lang} s={s} />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  )
                })}
              </tbody>
              <tfoot className="border-t border-line bg-surface-2/60">
                <tr>
                  <td
                    colSpan={report.method === 'fifo' ? 5 : 4}
                    className="px-4 py-3 text-xs font-semibold text-ink"
                  >
                    {s.table.totals}
                  </td>
                  <td className="num whitespace-nowrap px-4 py-3 text-end text-xs font-semibold text-ink">
                    {formatQty(report.totals.totalQty, lang)}
                  </td>
                  <td className="px-4 py-3" />
                  <td className="num whitespace-nowrap px-4 py-3 text-end text-xs font-semibold text-ink">
                    {formatMoney(report.totals.totalValueUsdCents, 'USD', lang)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}

        <p className="border-t border-line px-4 py-3 text-xs text-muted">
          {s.note}
        </p>
      </Card>
    </div>
  )
}

function LayerTable({
  layers,
  lang,
  s,
}: {
  layers: ValuationLayerDto[]
  lang: Lang
  s: ValuationStrings
}): ReactNode {
  if (layers.length === 0) {
    return <p className="text-xs text-muted">{s.layers.none}</p>
  }
  const th = 'whitespace-nowrap px-3 py-2 text-start text-xs font-medium text-muted'
  const thEnd = 'whitespace-nowrap px-3 py-2 text-end text-xs font-medium text-muted'
  return (
    <div className="space-y-2">
      <p className="text-xs font-semibold text-ink">{s.layers.title}</p>
      <div className="thin-scroll overflow-x-auto rounded-control border border-line bg-surface">
        <table className="w-full min-w-[760px] text-start text-xs">
          <thead className="border-b border-line bg-surface-2/60">
            <tr>
              <th scope="col" className={th}>{s.layers.date}</th>
              <th scope="col" className={th}>{s.layers.source}</th>
              <th scope="col" className={th}>{s.layers.ref}</th>
              <th scope="col" className={thEnd}>{s.layers.qty}</th>
              <th scope="col" className={thEnd}>{s.layers.remaining}</th>
              <th scope="col" className={thEnd}>{s.layers.unitCost}</th>
              <th scope="col" className={thEnd}>{s.layers.remainingValue}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {layers.map((layer, index) => (
              <tr key={`${layer.date}-${layer.source}-${index}`} className="transition-colors hover:bg-surface-2/40">
                <td className="num whitespace-nowrap px-3 py-2 text-xs text-muted">
                  {formatBusinessDate(layer.date, lang) || layer.date || DASH}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-xs text-ink">
                  <Badge tone="neutral" className="px-2 py-1 text-xs">
                    {s.layers.sources[layer.source]}
                  </Badge>
                </td>
                <td className="num max-w-[220px] truncate whitespace-nowrap px-3 py-2 text-xs text-muted" title={layer.ref ?? undefined}>
                  <span dir="ltr">{layer.ref ?? DASH}</span>
                </td>
                <td className="num whitespace-nowrap px-3 py-2 text-end text-xs text-muted">{formatQty(layer.qty, lang)}</td>
                <td className="num whitespace-nowrap px-3 py-2 text-end text-xs font-semibold text-ink">{formatQty(layer.remainingQty, lang)}</td>
                <td className="num whitespace-nowrap px-3 py-2 text-end text-xs text-muted">{formatMoney(layer.unitCostUsdCents, 'USD', lang)}</td>
                <td className="num whitespace-nowrap px-3 py-2 text-end text-xs font-semibold text-ink">{formatMoney(layer.remainingValueUsdCents, 'USD', lang)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function ValuationTableSkeleton() {
  return (
    <div className="space-y-2 p-4">
      {Array.from({ length: 6 }).map((_, index) => (
        <div key={index} className="flex items-center gap-3">
          <Skeleton className="h-4 w-16" />
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-4 w-16" />
          <Skeleton className="h-4 w-20" />
        </div>
      ))}
    </div>
  )
}

export default InventoryValuationView

/**
 * Detailed inventory statement (v4.1) — per-product opening/in/out/closing
 * quantities, cost values, expandable movement ledger and printable HTML.
 *
 * Screen markup follows the 4.0.2 detailed reports kit; print markup follows
 * the FOREST MIST inline-style pattern used by `components/accounting/print.ts`
 * and is handed to `printDocumentHtml` from `lib/printHtml.ts`.
 */
import { Fragment, useState, type ReactNode } from 'react'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  BadgeDollarSign,
  ChevronDown,
  ChevronUp,
  Package,
  RefreshCw,
  TriangleAlert,
  Wallet,
} from 'lucide-react'
import type { ProductUnit } from '../../../shared/types'
import {
  reportsApi,
  type InventoryStatementDto,
  type InventoryStatementMovementsDto,
  type InventoryStatementRowDto,
} from '../../lib/api'
import { UNIT_LABELS } from '../../lib/constants'
import {
  formatBusinessDate,
  formatMoney,
  formatNumber,
  formatQty,
} from '../../lib/format'
import { escapeHtml } from '../../lib/printHtml'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import reportsStrings from '../../i18n/v2/reports'
import { Badge, Button, Card, Skeleton, StatCard } from '../kit'

export type DetailedStrings = (typeof reportsStrings)['ar']['detailed']

const DASH = '—'
const FONT = "'Segoe UI', Tahoma, Arial, sans-serif"
const KNOWN_UNITS: readonly string[] = ['piece', 'dozen', 'set', 'pack', 'kg', 'carton']

const TH = 'whitespace-nowrap px-4 py-2.5 text-start text-[11px] font-medium text-muted'
const TH_END = 'whitespace-nowrap px-4 py-2.5 text-end text-[11px] font-medium text-muted'
const TD_MUTED = 'num whitespace-nowrap px-4 py-2.5 text-[12.5px] text-muted'
const TD_END = 'num whitespace-nowrap px-4 py-2.5 text-end text-[12.5px] text-ink'
const TD_END_MUTED = 'num whitespace-nowrap px-4 py-2.5 text-end text-[12.5px] text-muted'
const TD_END_STRONG =
  'num whitespace-nowrap px-4 py-2.5 text-end text-[12.5px] font-semibold text-ink'

/** Product/category name with cross-language fallback. */
function displayName(
  named: { nameAr: string | null; nameEn: string | null },
  lang: Lang,
  fallback = DASH,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary?.trim() || secondary?.trim() || fallback
}

function categoryLabel(row: InventoryStatementRowDto, lang: Lang): string {
  return displayName(
    { nameAr: row.categoryNameAr, nameEn: row.categoryNameEn },
    lang,
    DASH,
  )
}

function unitLabel(unit: string, lang: Lang): string {
  if (KNOWN_UNITS.includes(unit)) return tr(UNIT_LABELS[unit as ProductUnit], lang)
  return unit || DASH
}

const MOVEMENT_KINDS = [
  'sale',
  'return',
  'purchase',
  'adjustment',
  'damage',
  'opening',
  'other',
] as const

/** Localized movement type from normalized `kind`, falling back to `rawType`. */
export function movementTypeLabel(
  kind: string,
  rawType: string | null | undefined,
  s: DetailedStrings,
): string {
  if ((MOVEMENT_KINDS as readonly string[]).includes(kind)) {
    return s.inventory.movementTypes[kind as (typeof MOVEMENT_KINDS)[number]]
  }
  return rawType?.trim() || kind?.trim() || s.inventory.movementTypes.other
}

/** Document reference: receipt/purchase number, `#id`, or dash. */
export function movementRefLabel(row: {
  refNo: string | null
  referenceId: number | null
}): string {
  if (row.refNo && row.refNo.trim()) return row.refNo.trim()
  if (typeof row.referenceId === 'number') return `#${row.referenceId}`
  return DASH
}

/** Combined description / party / note line, falling back to reason. */
export function movementDescription(row: {
  description: string | null
  partyName: string | null
  note: string | null
  reason: string | null
}): string {
  const parts = [row.description, row.partyName, row.note]
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
  if (parts.length > 0) return parts.join(' · ')
  return row.reason?.trim() || DASH
}

interface MovementEntry {
  status: 'loading' | 'ready' | 'error'
  data?: InventoryStatementMovementsDto
}

export interface InventoryStatementViewProps {
  report: InventoryStatementDto
  lang: Lang
  s: DetailedStrings
}

export function InventoryStatementView({ report, lang, s }: InventoryStatementViewProps) {
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  const [movements, setMovements] = useState<Record<number, MovementEntry>>({})

  const money = (cents: number): string => formatMoney(cents, 'USD', lang)

  async function loadMovements(productId: number): Promise<void> {
    setMovements((prev) => ({
      ...prev,
      [productId]: { status: 'loading', data: prev[productId]?.data },
    }))
    try {
      const data = await reportsApi.inventoryStatementMovements({
        productId,
        from: report.from,
        to: report.to,
      })
      setMovements((prev) => ({ ...prev, [productId]: { status: 'ready', data } }))
    } catch {
      setMovements((prev) => ({ ...prev, [productId]: { status: 'error' } }))
    }
  }

  function toggle(productId: number): void {
    const next = new Set(expanded)
    if (next.has(productId)) {
      next.delete(productId)
      setExpanded(next)
      return
    }
    next.add(productId)
    setExpanded(next)
    const entry = movements[productId]
    if (!entry || entry.status === 'error') void loadMovements(productId)
  }

  const cards = [
    {
      label: s.skuCount,
      value: formatNumber(report.rows.length, 0, 0, lang),
      icon: <Package className="size-5" />,
      tone: 'brand' as const,
    },
    {
      label: `${s.inventory.columns.openingValue} (USD)`,
      value: money(report.totals.openingValueUsdCents),
      icon: <Wallet className="size-5" />,
      tone: 'info' as const,
    },
    {
      label: `${s.inventory.columns.inQty}`,
      value: formatQty(report.totals.inQty, lang),
      icon: <ArrowDownToLine className="size-5" />,
      tone: 'info' as const,
    },
    {
      label: `${s.inventory.columns.outQty}`,
      value: formatQty(report.totals.outQty, lang),
      icon: <ArrowUpFromLine className="size-5" />,
      tone: 'warning' as const,
    },
    {
      label: `${s.inventory.columns.closingValue} (USD)`,
      value: money(report.totals.closingValueUsdCents),
      icon: <BadgeDollarSign className="size-5" />,
      tone: 'success' as const,
    },
  ]

  function renderLedger(row: InventoryStatementRowDto): ReactNode {
    const entry = movements[row.productId]
    if (!entry || entry.status === 'loading') {
      return (
        <div role="status" className="space-y-2 py-1">
          <span className="sr-only">{s.inventory.loadingMovements}</span>
          <p className="text-[11.5px] text-muted">{s.inventory.loadingMovements}</p>
          {[0, 1, 2].map((index) => (
            <Skeleton key={index} className="h-7" />
          ))}
        </div>
      )
    }
    if (entry.status === 'error' || !entry.data) {
      return (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger-soft px-3 py-2.5 text-[12px] text-danger"
        >
          <span className="flex items-center gap-2">
            <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
            {s.inventory.movementsError}
          </span>
          <Button
            size="sm"
            variant="secondary"
            icon={<RefreshCw className="size-3.5" />}
            onClick={() => void loadMovements(row.productId)}
          >
            {s.retry}
          </Button>
        </div>
      )
    }

    const data = entry.data
    const openingValue =
      typeof row.openingValueUsdCents === 'number'
        ? formatMoney(row.openingValueUsdCents, 'USD', lang)
        : DASH

    return (
      <div className="space-y-2">
        <p className="text-[12px] font-semibold text-ink">{s.inventory.title}</p>
        <div className="thin-scroll overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full min-w-[980px] text-start text-[12px]">
            <thead className="border-b border-line bg-surface-2/60">
              <tr>
                <th scope="col" className={TH}>
                  {s.inventory.movementColumns.date}
                </th>
                <th scope="col" className={TH}>
                  {s.inventory.movementColumns.type}
                </th>
                <th scope="col" className={TH}>
                  {s.inventory.movementColumns.document}
                </th>
                <th scope="col" className={TH}>
                  {s.inventory.movementColumns.description}
                </th>
                <th scope="col" className={TH_END}>
                  {s.inventory.movementColumns.inQty}
                </th>
                <th scope="col" className={TH_END}>
                  {s.inventory.movementColumns.outQty}
                </th>
                <th scope="col" className={TH_END}>
                  {s.inventory.movementColumns.runningQty}
                </th>
                <th scope="col" className={TH_END}>
                  {s.inventory.movementColumns.unitCost}
                </th>
                <th scope="col" className={TH_END}>
                  {s.inventory.movementColumns.value}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {/* Opening balance line */}
              <tr className="bg-surface-2/30">
                <td className={TD_MUTED}>{DASH}</td>
                <td className="whitespace-nowrap px-4 py-2.5 text-[12px] font-medium text-ink">
                  {s.inventory.openingBalance}
                </td>
                <td className={TD_MUTED}>{DASH}</td>
                <td className={TD_MUTED}>{DASH}</td>
                <td className={TD_END_MUTED}>{DASH}</td>
                <td className={TD_END_MUTED}>{DASH}</td>
                <td className={TD_END_STRONG}>{formatQty(data.openingQty, lang)}</td>
                <td className={TD_END_MUTED}>{DASH}</td>
                <td className={TD_END_MUTED}>{openingValue}</td>
              </tr>
              {data.rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={9}
                    className="px-4 py-4 text-center text-[12px] text-muted"
                  >
                    {s.inventory.noMovements}
                  </td>
                </tr>
              ) : (
                data.rows.map((move) => {
                  const isIn = move.direction === 'in'
                  const qty = formatQty(Math.abs(move.qtyDelta), lang)
                  return (
                    <tr key={move.id} className="transition-colors hover:bg-surface-2/40">
                      <td className={TD_MUTED}>
                        {formatBusinessDate(move.date, lang) || move.date || DASH}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-[12px] text-ink">
                        {movementTypeLabel(move.kind, move.rawType, s)}
                      </td>
                      <td className="num whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                        <span dir="ltr">{movementRefLabel(move)}</span>
                      </td>
                      <td className="max-w-[320px] px-4 py-2.5 text-[12px] text-muted">
                        <span className="block truncate" title={movementDescription(move)}>
                          {movementDescription(move)}
                        </span>
                      </td>
                      <td className={TD_END_MUTED}>{isIn ? qty : DASH}</td>
                      <td className={TD_END_MUTED}>{isIn ? DASH : qty}</td>
                      <td className={TD_END}>{formatQty(move.runningQty, lang)}</td>
                      <td className={TD_END_MUTED}>
                        {typeof move.unitCostUsdCents === 'number'
                          ? formatMoney(move.unitCostUsdCents, 'USD', lang)
                          : DASH}
                      </td>
                      <td className={TD_END_MUTED}>
                        {typeof move.valueUsdCents === 'number'
                          ? formatMoney(move.valueUsdCents, 'USD', lang)
                          : DASH}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
            <tfoot className="border-t border-line bg-surface-2/60">
              <tr>
                <td
                  colSpan={4}
                  className="px-4 py-2.5 text-[12px] font-semibold text-ink"
                >
                  {s.inventory.movementsTotals}
                </td>
                <td className={TD_END_STRONG}>{formatQty(data.totals.inQty, lang)}</td>
                <td className={TD_END_STRONG}>{formatQty(data.totals.outQty, lang)}</td>
                <td className={TD_END_STRONG}>{formatQty(data.totals.closingQty, lang)}</td>
                <td className={TD_END_MUTED}>{DASH}</td>
                <td className={TD_END_MUTED}>{DASH}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="stagger-children grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {cards.map((card) => (
          <StatCard
            key={card.label}
            label={card.label}
            value={card.value}
            icon={card.icon}
            tone={card.tone}
          />
        ))}
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-[12px] text-muted">
          <span>
            {fill(s.inventory.filtersSummary, {
              from: formatBusinessDate(report.from, lang),
              to: formatBusinessDate(report.to, lang),
            })}
          </span>
          <span className="num flex items-center gap-2">
            <Badge tone="neutral">
              {fill(s.inventory.productsCount, {
                count: formatNumber(report.rows.length, 0, 0, lang),
              })}
            </Badge>
          </span>
        </div>

        {report.rows.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className="text-[13px] font-medium text-ink">{s.inventory.emptyTitle}</p>
            <p className="mt-1 text-[12px] text-muted">{s.inventory.emptyDesc}</p>
          </div>
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[1320px] text-start text-[12.5px]">
              <thead className="border-b border-line bg-surface-2/60">
                <tr>
                  <th scope="col" className={TH}>
                    <span className="sr-only">{s.inventory.expand}</span>
                  </th>
                  <th scope="col" className={TH}>
                    {s.inventory.columns.sku}
                  </th>
                  <th scope="col" className={TH}>
                    {s.inventory.columns.product}
                  </th>
                  <th scope="col" className={TH}>
                    {s.inventory.columns.category}
                  </th>
                  <th scope="col" className={TH}>
                    {s.inventory.columns.unit}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.inventory.columns.openingQty}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.inventory.columns.inQty}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.inventory.columns.outQty}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.inventory.columns.closingQty}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.inventory.columns.unitCost}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.inventory.columns.openingValue}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.inventory.columns.closingValue}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {report.rows.map((row) => {
                  const isOpen = expanded.has(row.productId)
                  const name = displayName(row, lang, row.sku || DASH)
                  return (
                    <Fragment key={row.productId}>
                      <tr className="transition-colors hover:bg-surface-2/40">
                        <td className="px-2 py-2.5">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-expanded={isOpen}
                            aria-label={
                              isOpen
                                ? fill(s.inventory.collapseAria, { name })
                                : fill(s.inventory.expandAria, { name })
                            }
                            title={isOpen ? s.inventory.collapse : s.inventory.expand}
                            className="text-muted hover:bg-surface-2 hover:text-ink"
                            onClick={() => toggle(row.productId)}
                          >
                            {isOpen ? (
                              <ChevronUp className="size-4" />
                            ) : (
                              <ChevronDown className="size-4" />
                            )}
                          </Button>
                        </td>
                        <td className={TD_MUTED}>
                          <span dir="ltr">{row.sku || DASH}</span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] font-medium text-ink">
                          {name}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                          {categoryLabel(row, lang)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                          {unitLabel(row.unit, lang)}
                        </td>
                        <td className={TD_END_MUTED}>{formatQty(row.openingQty, lang)}</td>
                        <td className={TD_END_MUTED}>{formatQty(row.inQty, lang)}</td>
                        <td className={TD_END_MUTED}>{formatQty(row.outQty, lang)}</td>
                        <td className={TD_END_STRONG}>{formatQty(row.closingQty, lang)}</td>
                        <td className={TD_END_MUTED}>{money(row.costUsdCents)}</td>
                        <td className={TD_END_MUTED}>{money(row.openingValueUsdCents)}</td>
                        <td className={TD_END_STRONG}>{money(row.closingValueUsdCents)}</td>
                      </tr>
                      {isOpen ? (
                        <tr className="bg-surface-2/30">
                          <td colSpan={12} className="px-4 py-3">
                            {renderLedger(row)}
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
                    colSpan={5}
                    className="px-4 py-2.5 text-[12.5px] font-semibold text-ink"
                  >
                    {s.inventory.totals}
                  </td>
                  <td className={TD_END_STRONG}>{formatQty(report.totals.openingQty, lang)}</td>
                  <td className={TD_END_STRONG}>{formatQty(report.totals.inQty, lang)}</td>
                  <td className={TD_END_STRONG}>{formatQty(report.totals.outQty, lang)}</td>
                  <td className={TD_END_STRONG}>{formatQty(report.totals.closingQty, lang)}</td>
                  <td className={TD_END_MUTED}>{DASH}</td>
                  <td className={TD_END_STRONG}>
                    {money(report.totals.openingValueUsdCents)}
                  </td>
                  <td className={TD_END_STRONG}>
                    {money(report.totals.closingValueUsdCents)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        <p className="border-t border-line px-4 py-2.5 text-[11px] text-muted">
          {s.inventory.valuationNote}
        </p>
      </Card>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Printable HTML (FOREST MIST, inline styles only)                          */
/* -------------------------------------------------------------------------- */

const C = {
  navy: '#001b2e',
  deep: '#1d3f58',
  mid: '#537692',
  light: '#b3cde4',
  tint: '#eef3f9',
  white: '#ffffff',
  success: '#0f6b4a',
  danger: '#b42318',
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

function ptable(
  headers: Array<{ label: string; align?: 'start' | 'end' | 'center' }>,
  rows: string[],
): string {
  return (
    `<table style="width:100%;border-collapse:collapse;margin-top:4px;table-layout:auto;">` +
    `<thead><tr>${headers.map((h) => pth(h.label, h.align ?? 'start')).join('')}</tr></thead>` +
    `<tbody>${rows.join('')}</tbody></table>`
  )
}

function sectionBar(label: string, right?: string): string {
  return (
    `<div style="margin-top:12px;display:flex;justify-content:space-between;align-items:center;gap:10px;background:${C.tint};border:1px solid ${C.light};border-top:2px solid ${C.deep};padding:5px 9px;page-break-after:avoid;">` +
    `<span style="font-size:11.5px;font-weight:700;color:${C.deep};">${escapeHtml(label)}</span>` +
    (right
      ? `<span style="font-size:10px;font-weight:600;color:${C.mid};">${escapeHtml(right)}</span>`
      : '') +
    `</div>`
  )
}

function printedAtText(lang: Lang, date: Date): string {
  try {
    return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date)
  } catch {
    return date.toLocaleString()
  }
}

export interface InventoryStatementPrintOptions {
  report: InventoryStatementDto
  movementsByProduct: Map<number, InventoryStatementMovementsDto>
  lang: Lang
  s: DetailedStrings
  shopName: string
  categoryName?: string | null
  search?: string
  includeZero?: boolean
  generatedAt?: Date
}

/** Build the complete printable HTML fragment for the inventory statement. */
export function buildInventoryStatementPrintHtml(
  options: InventoryStatementPrintOptions,
): string {
  const { report, movementsByProduct, lang, s, categoryName, search, includeZero } = options
  const inv = s.inventory
  const p = inv.print
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const shop = options.shopName.trim() || 'Barhomnz'
  const moneyCell = (cents: number): string =>
    escapeHtml(formatMoney(cents, 'USD', lang))
  const dateCell = (iso: string): string => {
    const text = formatBusinessDate(iso, lang)
    return escapeHtml(text || iso || DASH)
  }

  const filters: string[] = []
  filters.push(`${p.period}: ${dateCell(report.from)} — ${dateCell(report.to)}`)
  if (categoryName && categoryName.trim()) {
    filters.push(fill(p.categoryFilter, { name: categoryName.trim() }))
  }
  if (search && search.trim()) {
    filters.push(fill(p.searchFilter, { query: search.trim() }))
  }
  if (includeZero) filters.push(p.includeZero)

  /* Summary table */
  const summaryRows: string[] = report.rows.map((row) => {
    return (
      `<tr>` +
      ptd(escapeHtml(row.sku || DASH), { nowrap: true }) +
      ptd(escapeHtml(displayName(row, lang, row.sku || DASH))) +
      ptd(escapeHtml(categoryLabel(row, lang))) +
      ptd(escapeHtml(unitLabel(row.unit, lang)), { nowrap: true }) +
      ptd(escapeHtml(formatQty(row.openingQty, lang)), { align: 'end', nowrap: true }) +
      ptd(escapeHtml(formatQty(row.inQty, lang)), { align: 'end', nowrap: true }) +
      ptd(escapeHtml(formatQty(row.outQty, lang)), { align: 'end', nowrap: true }) +
      ptd(escapeHtml(formatQty(row.closingQty, lang)), {
        align: 'end',
        nowrap: true,
        bold: true,
      }) +
      ptd(moneyCell(row.costUsdCents), { align: 'end', nowrap: true }) +
      ptd(moneyCell(row.openingValueUsdCents), { align: 'end', nowrap: true }) +
      ptd(moneyCell(row.closingValueUsdCents), { align: 'end', nowrap: true, bold: true }) +
      `</tr>`
    )
  })
  if (summaryRows.length === 0) {
    summaryRows.push(
      `<tr>${ptd(escapeHtml(inv.emptyTitle), { colSpan: 11, align: 'center', muted: true })}</tr>`,
    )
  }
  const t = report.totals
  summaryRows.push(
    `<tr>` +
      ptd(escapeHtml(p.totals), { bold: true, bg: C.tint, colSpan: 4 }) +
      ptd(escapeHtml(formatQty(t.openingQty, lang)), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      ptd(escapeHtml(formatQty(t.inQty, lang)), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      ptd(escapeHtml(formatQty(t.outQty, lang)), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      ptd(escapeHtml(formatQty(t.closingQty, lang)), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      ptd(DASH, { align: 'end', bg: C.tint, muted: true }) +
      ptd(moneyCell(t.openingValueUsdCents), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      ptd(moneyCell(t.closingValueUsdCents), {
        align: 'end',
        bold: true,
        bg: C.tint,
        nowrap: true,
      }) +
      `</tr>`,
  )

  const summaryTable = ptable(
    [
      { label: p.sku },
      { label: p.product },
      { label: p.category },
      { label: p.unit },
      { label: p.openingQty, align: 'end' },
      { label: p.inQty, align: 'end' },
      { label: p.outQty, align: 'end' },
      { label: p.closingQty, align: 'end' },
      { label: p.unitCost, align: 'end' },
      { label: p.openingValue, align: 'end' },
      { label: p.closingValue, align: 'end' },
    ],
    summaryRows,
  )

  /* Movement detail per product */
  const details: string[] = []
  for (const row of report.rows) {
    const mv = movementsByProduct.get(row.productId)
    const name = displayName(row, lang, row.sku || DASH)
    const openQty = mv ? mv.openingQty : row.openingQty
    const ledgerRows: string[] = []

    ledgerRows.push(
      `<tr>` +
        ptd(DASH, { muted: true }) +
        ptd(escapeHtml(p.openingBalance), { bold: true }) +
        ptd(DASH, { muted: true }) +
        ptd(DASH, { muted: true }) +
        ptd(DASH, { align: 'end', muted: true }) +
        ptd(DASH, { align: 'end', muted: true }) +
        ptd(escapeHtml(formatQty(openQty, lang)), { align: 'end', bold: true, nowrap: true }) +
        ptd(DASH, { align: 'end', muted: true }) +
        ptd(moneyCell(row.openingValueUsdCents), { align: 'end', nowrap: true }) +
        `</tr>`,
    )

    if (mv && mv.rows.length > 0) {
      for (const move of mv.rows) {
        const isIn = move.direction === 'in'
        const qty = escapeHtml(formatQty(Math.abs(move.qtyDelta), lang))
        ledgerRows.push(
          `<tr>` +
            ptd(dateCell(move.date), { nowrap: true, muted: true }) +
            ptd(escapeHtml(movementTypeLabel(move.kind, move.rawType, s)), { nowrap: true }) +
            ptd(escapeHtml(movementRefLabel(move)), { nowrap: true, muted: true }) +
            ptd(escapeHtml(movementDescription(move))) +
            ptd(isIn ? qty : DASH, { align: 'end', nowrap: true }) +
            ptd(isIn ? DASH : qty, { align: 'end', nowrap: true }) +
            ptd(escapeHtml(formatQty(move.runningQty, lang)), {
              align: 'end',
              nowrap: true,
              bold: true,
            }) +
            ptd(
              typeof move.unitCostUsdCents === 'number'
                ? moneyCell(move.unitCostUsdCents)
                : DASH,
              { align: 'end', nowrap: true },
            ) +
            ptd(
              typeof move.valueUsdCents === 'number' ? moneyCell(move.valueUsdCents) : DASH,
              { align: 'end', nowrap: true },
            ) +
            `</tr>`,
        )
      }
    } else {
      ledgerRows.push(
        `<tr>${ptd(escapeHtml(p.noMovements), { colSpan: 9, align: 'center', muted: true })}</tr>`,
      )
    }

    const inTotal = mv ? mv.totals.inQty : row.inQty
    const outTotal = mv ? mv.totals.outQty : row.outQty
    const closingTotal = mv ? mv.totals.closingQty : row.closingQty
    ledgerRows.push(
      `<tr>` +
        ptd(escapeHtml(inv.movementsTotals), { bold: true, bg: C.tint, colSpan: 4 }) +
        ptd(escapeHtml(formatQty(inTotal, lang)), {
          align: 'end',
          bold: true,
          bg: C.tint,
          nowrap: true,
        }) +
        ptd(escapeHtml(formatQty(outTotal, lang)), {
          align: 'end',
          bold: true,
          bg: C.tint,
          nowrap: true,
        }) +
        ptd(escapeHtml(formatQty(closingTotal, lang)), {
          align: 'end',
          bold: true,
          bg: C.tint,
          nowrap: true,
        }) +
        ptd(DASH, { align: 'end', bg: C.tint, muted: true }) +
        ptd(DASH, { align: 'end', bg: C.tint, muted: true }) +
        `</tr>`,
    )

    const summaryLine = fill(p.itemSummary, {
      opening: formatQty(row.openingQty, lang),
      inQty: formatQty(row.inQty, lang),
      outQty: formatQty(row.outQty, lang),
      closing: formatQty(row.closingQty, lang),
    })

    details.push(
      `<div style="margin-top:10px;">` +
        sectionBar(`${name} · ${row.sku || DASH}`, summaryLine) +
        ptable(
          [
            { label: p.date },
            { label: p.type },
            { label: p.document },
            { label: p.description },
            { label: p.inQty, align: 'end' },
            { label: p.outQty, align: 'end' },
            { label: p.runningQty, align: 'end' },
            { label: p.unitCost, align: 'end' },
            { label: p.value, align: 'end' },
          ],
          ledgerRows,
        ) +
        `</div>`,
    )
  }

  const generated = printedAtText(lang, options.generatedAt ?? new Date())

  return (
    `<div dir="${dir}" lang="${lang}" style="font-family:${FONT};color:${C.navy};background:${C.white};padding:2px;line-height:1.45;">` +
    `<div style="display:flex;justify-content:space-between;align-items:flex-end;gap:16px;border-bottom:3px solid ${C.navy};padding-bottom:8px;">` +
    `<div style="min-width:0;">` +
    `<div style="font-size:18px;font-weight:800;color:${C.navy};">${escapeHtml(shop)}</div>` +
    `<div style="font-size:10.5px;color:${C.mid};margin-top:2px;">${escapeHtml(p.title)}</div>` +
    `</div>` +
    `<div style="text-align:end;min-width:0;">` +
    `<div style="font-size:15px;font-weight:700;color:${C.deep};">${escapeHtml(p.title)}</div>` +
    `<div style="font-size:10.5px;color:${C.mid};margin-top:2px;">${escapeHtml(fill(inv.filtersSummary, { from: formatBusinessDate(report.from, lang), to: formatBusinessDate(report.to, lang) }))}</div>` +
    `</div>` +
    `</div>` +
    `<div style="margin-top:7px;display:flex;flex-wrap:wrap;gap:6px 14px;font-size:10px;color:${C.deep};">` +
    `<span>${escapeHtml(p.filters)}:</span>` +
    filters
      .map(
        (item) =>
          `<span style="border:1px solid ${C.light};background:${C.tint};padding:2px 7px;">${escapeHtml(item)}</span>`,
      )
      .join('') +
    `</div>` +
    sectionBar(
      p.summaryTitle,
      fill(p.itemCount, { count: formatNumber(report.rows.length, 0, 0, lang) }),
    ) +
    summaryTable +
    (details.length > 0
      ? `<div style="margin-top:14px;">${sectionBar(p.movementsTitle)}${details.join('')}</div>`
      : '') +
    `<p style="margin-top:10px;font-size:9.5px;color:${C.mid};">${escapeHtml(inv.valuationNote)}</p>` +
    `<div style="margin-top:10px;border-top:1px solid ${C.light};padding-top:5px;display:flex;justify-content:space-between;gap:12px;font-size:9.5px;color:${C.mid};">` +
    `<span>${escapeHtml(p.printedAt)} ${escapeHtml(generated)}</span>` +
    `<span>${escapeHtml(shop)} · Barhomnz</span>` +
    `</div>` +
    `</div>`
  )
}

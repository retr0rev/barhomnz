/**
 * Supplier price comparison tab: for every product purchased at least once,
 * shows the best (lowest) base-unit cost, the latest paid price and an
 * expandable per-supplier breakdown.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Award,
  ChevronDown,
  ChevronUp,
  History,
  PackageSearch,
  RefreshCw,
  Scale,
  Search,
  TriangleAlert,
} from 'lucide-react'
import {
  supplierPricesApi,
  type SupplierPriceRowDto,
  type SupplierPriceSupplierDto,
} from '../../lib/api'
import { UNIT_LABELS } from '../../lib/constants'
import { formatDate, formatMoney, formatNumber, formatQty } from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import purchasesStrings from '../../i18n/v2/purchases'
import { Badge, Button, Card, EmptyState, Input, Skeleton } from '../kit'
import { displayName, errorMessage } from './helpers'

function supplierFor(
  row: SupplierPriceRowDto,
  supplierId: number | null,
): SupplierPriceSupplierDto | null {
  if (supplierId === null) return null
  return row.suppliers.find((entry) => entry.supplierId === supplierId) ?? null
}

export function PriceComparisonTab({ active = true }: { active?: boolean }) {
  const { lang } = useI18n()
  const strings = tr(purchasesStrings, lang)
  const s = strings.prices

  const [rows, setRows] = useState<SupplierPriceRowDto[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setRows(await supplierPricesApi.list())
    } catch (err) {
      setError(errorMessage(err) || s.loadErrorDescription)
    } finally {
      setLoading(false)
    }
  }, [s.loadErrorDescription])

  useEffect(() => {
    if (!active) return
    void load()
  }, [active, load])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return rows
    return rows.filter((row) => {
      const haystack = `${row.nameAr ?? ''} ${row.nameEn ?? ''} ${row.sku}`.toLowerCase()
      return haystack.includes(q)
    })
  }, [rows, query])

  function toggleExpanded(productId: number) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(productId)) next.delete(productId)
      else next.add(productId)
      return next
    })
  }

  return (
    <Card className="mt-4 overflow-hidden">
      <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-[16px] font-semibold text-ink">{s.title}</h2>
            <Badge tone="neutral" className="num">
              {loading ? '…' : fill(s.countLabel, { count: formatNumber(filtered.length, 0, 0, lang) })}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              leading={<Search className="size-4" />}
              wrapperClassName="w-full sm:w-[270px]"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={s.searchPlaceholder}
              aria-label={s.searchAria}
              autoComplete="off"
            />
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw className="size-4" />}
              loading={loading}
              onClick={() => void load()}
              title={s.refresh}
            >
              {s.refresh}
            </Button>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="space-y-3 p-4 sm:p-5" role="status" aria-label={s.loading}>
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="rounded-2xl border border-line p-4">
              <div className="flex items-center justify-between gap-3">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-7 w-24 rounded-lg" />
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <Skeleton className="h-20 rounded-xl" />
                <Skeleton className="h-20 rounded-xl" />
              </div>
            </div>
          ))}
        </div>
      ) : error !== null ? (
        <EmptyState
          icon={<TriangleAlert className="size-6" />}
          title={s.loadErrorTitle}
          description={error}
          action={
            <Button
              variant="secondary"
              icon={<RefreshCw className="size-4" />}
              onClick={() => void load()}
            >
              {strings.common.retry}
            </Button>
          }
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<Scale className="size-6" />}
          title={s.emptyTitle}
          description={s.emptyDescription}
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<PackageSearch className="size-6" />}
          title={s.noMatchTitle}
          description={s.noMatchDescription}
          action={
            <Button variant="secondary" onClick={() => setQuery('')}>
              {s.clearSearch}
            </Button>
          }
        />
      ) : (
        <ul className="space-y-3 p-4 sm:p-5">
          {filtered.map((row) => {
            const name = displayName(row, lang, row.sku)
            const baseUnitLabel = UNIT_LABELS[row.baseUnit]?.[lang] ?? row.baseUnit
            const isOpen = expanded.has(row.productId)
            const min = row.minBaseUnitCostUsdCents
            const best =
              supplierFor(row, row.bestSupplierId) ??
              (min !== null
                ? row.suppliers.find((entry) => entry.baseUnitCostUsdCents === min) ?? null
                : null)
            const latest =
              supplierFor(row, row.latestSupplierId) ??
              row.suppliers.reduce<SupplierPriceSupplierDto | null>(
                (newest, entry) =>
                  newest === null || Date.parse(entry.receivedAt) > Date.parse(newest.receivedAt)
                    ? entry
                    : newest,
                null,
              )
            const latestCost = row.latestBaseUnitCostUsdCents
            const perBase = fill(s.perUnit, { unit: baseUnitLabel })

            let deltaBadge: ReactNode = null
            if (min !== null && latestCost !== null) {
              if (latestCost > min) {
                const diff = latestCost - min
                const percent =
                  min > 0
                    ? `${formatNumber((diff / min) * 100, 0, 0, lang)}%`
                    : formatNumber(0, 0, 0, lang)
                deltaBadge = (
                  <Badge tone="warning">
                    {fill(s.aboveBest, {
                      amount: formatMoney(diff, 'USD', lang),
                      percent,
                    })}
                  </Badge>
                )
              } else {
                deltaBadge = <Badge tone="success">{s.equalBest}</Badge>
              }
            }

            return (
              <li key={row.productId} className="rounded-2xl border border-line bg-surface-2/30 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3
                        className="max-w-full truncate text-[13.5px] font-semibold leading-6 text-ink"
                        title={name}
                      >
                        {name}
                      </h3>
                      {row.sku ? (
                        <span
                          dir="ltr"
                          className="num inline-flex items-center rounded-lg bg-surface px-2 py-0.5 text-[10.5px] font-medium leading-4 text-muted ring-1 ring-inset ring-line"
                        >
                          {row.sku}
                        </span>
                      ) : null}
                      {deltaBadge}
                    </div>
                    <p className="num mt-1 text-[11.5px] leading-5 text-muted">
                      {s.onHand}: {formatQty(row.onHand, lang)} {baseUnitLabel}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={
                      isOpen ? (
                        <ChevronUp className="size-4" />
                      ) : (
                        <ChevronDown className="size-4" />
                      )
                    }
                    aria-expanded={isOpen}
                    onClick={() => toggleExpanded(row.productId)}
                    className="shrink-0 text-muted hover:text-ink"
                  >
                    {isOpen ? s.hideSuppliers : s.showSuppliers}
                  </Button>
                </div>

                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <div className="rounded-xl border border-line bg-surface p-3">
                    <p className="flex items-center gap-1.5 text-[10.5px] font-medium leading-4 text-muted">
                      <Award className="size-3.5 shrink-0 text-brand" aria-hidden="true" />
                      {s.bestPrice}
                    </p>
                    <div className="mt-1 flex flex-wrap items-baseline gap-1.5">
                      <span
                        dir="ltr"
                        className="num text-[16px] font-semibold leading-6 text-brand"
                      >
                        {min === null ? s.noPrice : formatMoney(min, 'USD', lang)}
                      </span>
                      {min !== null ? (
                        <span className="text-[11px] leading-4 text-muted">{perBase}</span>
                      ) : null}
                    </div>
                    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[11.5px] leading-5 text-ink">
                      <span className="truncate" title={best?.supplierName ?? ''}>
                        {best?.supplierName || s.noPrice}
                      </span>
                      {best ? (
                        <Badge tone="brand" className="px-2 py-0 text-[10.5px] leading-4">
                          {s.bestBadge}
                        </Badge>
                      ) : null}
                    </p>
                  </div>

                  <div className="rounded-xl border border-line bg-surface p-3">
                    <p className="flex items-center gap-1.5 text-[10.5px] font-medium leading-4 text-muted">
                      <History className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                      {s.latestPrice}
                    </p>
                    <div className="mt-1 flex flex-wrap items-baseline gap-1.5">
                      <span dir="ltr" className="num text-[16px] font-semibold leading-6 text-ink">
                        {latestCost === null ? s.noPrice : formatMoney(latestCost, 'USD', lang)}
                      </span>
                      {latestCost !== null ? (
                        <span className="text-[11px] leading-4 text-muted">{perBase}</span>
                      ) : null}
                    </div>
                    <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[11.5px] leading-5 text-muted">
                      <span className="truncate text-ink" title={latest?.supplierName ?? ''}>
                        {latest?.supplierName || s.noPrice}
                      </span>
                      {latest?.receivedAt ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="num">{formatDate(latest.receivedAt, 'medium', lang)}</span>
                        </>
                      ) : null}
                    </p>
                  </div>
                </div>

                {isOpen ? (
                  <div className="thin-scroll mt-3 overflow-x-auto rounded-xl border border-line bg-surface">
                    <table className="w-full min-w-[620px] text-start">
                      <thead>
                        <tr className="bg-surface-2 text-[10.5px] text-muted">
                          <th scope="col" className="px-3 py-2.5 text-start font-medium">
                            {s.colSupplier}
                          </th>
                          <th scope="col" className="px-3 py-2.5 text-start font-medium">
                            {s.colDate}
                          </th>
                          <th scope="col" className="px-3 py-2.5 text-start font-medium">
                            {s.colUnit}
                          </th>
                          <th scope="col" className="px-3 py-2.5 text-end font-medium">
                            {s.colUnitCost}
                          </th>
                          <th scope="col" className="px-3 py-2.5 text-end font-medium">
                            {s.colBaseCost}
                          </th>
                          <th scope="col" className="px-3 py-2.5 text-end font-medium">
                            {s.colQty}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {row.suppliers.map((supplier) => {
                          const isBest =
                            min !== null && supplier.baseUnitCostUsdCents === min
                          const unitLabel = UNIT_LABELS[supplier.unit]?.[lang] ?? supplier.unit
                          return (
                            <tr
                              key={`${supplier.supplierId}-${supplier.purchaseId}`}
                              className={`border-t border-line/60 align-middle ${
                                isBest ? 'bg-brand-soft/60' : ''
                              }`}
                            >
                              <td className="px-3 py-2.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className="max-w-[170px] truncate text-[12px] font-medium leading-5 text-ink"
                                    title={supplier.supplierName}
                                  >
                                    {supplier.supplierName || '—'}
                                  </span>
                                  {isBest ? (
                                    <Badge tone="brand" className="px-2 py-0 text-[10.5px] leading-4">
                                      {s.bestBadge}
                                    </Badge>
                                  ) : null}
                                </div>
                                <p className="num mt-0.5 text-[10px] leading-4 text-muted">
                                  {fill(s.lastPurchaseRef, { id: supplier.purchaseId })}
                                </p>
                              </td>
                              <td className="num whitespace-nowrap px-3 py-2.5 text-[11.5px] text-ink">
                                {formatDate(supplier.receivedAt, 'medium', lang)}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2.5 text-[11.5px] text-ink">
                                {unitLabel}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2.5 text-end">
                                <span dir="ltr" className="num text-[11.5px] text-ink">
                                  {formatMoney(supplier.unitCostUsdCents, 'USD', lang)}
                                </span>
                                <span className="ms-1 text-[10px] text-muted">/ {unitLabel}</span>
                              </td>
                              <td className="whitespace-nowrap px-3 py-2.5 text-end">
                                <span
                                  dir="ltr"
                                  className={`num text-[11.5px] font-semibold ${
                                    isBest ? 'text-brand' : 'text-ink'
                                  }`}
                                >
                                  {formatMoney(supplier.baseUnitCostUsdCents, 'USD', lang)}
                                </span>
                                <span className="ms-1 text-[10px] text-muted">/ {baseUnitLabel}</span>
                              </td>
                              <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[11.5px] text-muted">
                                {formatQty(supplier.qty, lang)} {unitLabel}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}

import {
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import type { CurrencyCode } from '../../shared/types'
import {
  formatCompactMoney,
  formatDateFromISO,
  formatMoney,
  formatNumber,
} from '../lib/format'
import { convertUsdBaseToCurrencyMinor, type RateInput } from '../lib/rates'
import { cn } from '../lib/cn'
import type { Lang } from '../i18n/en'

export interface DayPoint {
  date: string
  revenue: number
  profit: number
  orders: number
}

export interface SalesChartLabels {
  sales: string
  profit: string
  orders: string
  empty: string
  ariaLabel: string
}

const DEFAULT_LABELS: Record<Lang, SalesChartLabels> = {
  ar: {
    sales: 'المبيعات',
    profit: 'صافي الربح',
    orders: 'الطلبات',
    empty: 'لا توجد بيانات في هذه الفترة بعد',
    ariaLabel: 'مخطط المبيعات والأرباح',
  },
  en: {
    sales: 'Sales',
    profit: 'Net profit',
    orders: 'Orders',
    empty: 'No data for this period yet',
    ariaLabel: 'Sales and profit chart',
  },
}

const W = 720
const H = 250
const PAD_L = 56
const PAD_R = 16
const PAD_T = 20
const PAD_B = 42

/** Keep the value axis readable even when every plotted value is tiny or zero. */
export function salesChartAxisMax(dataMaxMinor: number): number {
  const safe = Number.isFinite(dataMaxMinor) ? Math.max(0, dataMaxMinor) : 0
  return Math.max(100, safe)
}

/** Zero-activity days are still "no data": don't draw a meaningless empty plot. */
export function salesChartHasActivity(data: DayPoint[]): boolean {
  return data.some((day) => day.revenue !== 0 || day.profit !== 0 || day.orders > 0)
}

interface ChartHover {
  index: number
  leftPercent: number
}

function smoothPath(points: { x: number; y: number }[]): string {
  if (points.length === 0) return ''
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`
  let d = `M ${points[0].x} ${points[0].y}`
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i - 1] ?? points[i]
    const p1 = points[i]
    const p2 = points[i + 1]
    const p3 = points[i + 2] ?? p2
    const c1x = p1.x + (p2.x - p0.x) / 6
    const c1y = p1.y + (p2.y - p0.y) / 6
    const c2x = p2.x - (p3.x - p1.x) / 6
    const c2y = p2.y - (p3.y - p1.y) / 6
    d += ` C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2.x} ${p2.y}`
  }
  return d
}

/**
 * Revenue/profit line chart. `data` values are USD cents (the accounting
 * base), converted for display into `currency` using `rate` (`{ unitsPerUsd }`
 * or decimal string). Pass `lang` for localized labels/date axes; pages may
 * override individual labels via `labels`.
 */
export function SalesChart({
  data,
  currency = 'USD',
  rate = null,
  lang = 'ar',
  height = 250,
  showProfit = true,
  className,
  labels,
}: {
  data: DayPoint[]
  currency?: CurrencyCode
  rate?: RateInput
  lang?: Lang
  height?: number
  showProfit?: boolean
  className?: string
  labels?: Partial<SalesChartLabels>
}) {
  const [hover, setHover] = useState<ChartHover | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const rtl = lang === 'ar'
  const text = { ...DEFAULT_LABELS[lang], ...labels }
  const hasActivity = salesChartHasActivity(data)

  const conv = (v: number) => {
    if (currency === 'USD') return v
    try {
      return convertUsdBaseToCurrencyMinor(v, currency, rate)
    } catch {
      return 0
    }
  }

  const { revPts, profitPts, revPath, revArea, profitPath, ticksY, ticksX } = useMemo(() => {
    const n = data.length
    const plotW = W - PAD_L - PAD_R
    const plotH = H - PAD_T - PAD_B
    const observedMax = data.reduce(
      (max, d) => Math.max(max, conv(d.revenue), showProfit ? conv(d.profit) : 0),
      0,
    )
    const maxRaw = salesChartAxisMax(observedMax)
    const maxV = maxRaw * 1.15
    const x = (i: number) => {
      if (n <= 1) return PAD_L + plotW / 2
      const ratio = i / (n - 1)
      return rtl ? W - PAD_R - ratio * plotW : PAD_L + ratio * plotW
    }
    const y = (v: number) => PAD_T + plotH - (Math.max(0, v) / maxV) * plotH
    const revPoints = data.map((d, i) => ({ x: x(i), y: y(conv(d.revenue)) }))
    const profitPoints = data.map((d, i) => ({ x: x(i), y: y(conv(d.profit)) }))
    const rPath = smoothPath(revPoints)
    const pPath = smoothPath(profitPoints)
    const area =
      revPoints.length > 0
        ? `${rPath} L ${revPoints[revPoints.length - 1].x} ${PAD_T + plotH} L ${
            revPoints[0].x
          } ${PAD_T + plotH} Z`
        : ''
    const yTicks = [0, 0.25, 0.5, 0.75, 1].map(t => ({
      y: PAD_T + plotH - t * plotH,
      value: maxV * t,
    }))
    const tickEvery = Math.max(1, Math.ceil(n / 7))
    const xTicks = data
      .map((d, i) => ({ i, d }))
      .filter(({ i }) => i % tickEvery === 0 || i === n - 1)
      .map(({ i, d }) => ({ i, x: x(i), d }))
    return {
      revPts: revPoints,
      profitPts: profitPoints,
      revPath: rPath,
      revArea: area,
      profitPath: pPath,
      ticksY: yTicks,
      ticksX: xTicks,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, currency, rate, showProfit, rtl])

  if (data.length === 0 || !hasActivity) {
    return (
      <div
        role="status"
        className={cn(
          'flex items-center justify-center rounded-control border border-dashed border-line bg-surface-2/40 px-4 text-center text-xs text-muted',
          className,
        )}
        style={{ height: Math.min(height, 160) }}
      >
        {text.empty}
      </div>
    )
  }

  const placeHover = (index: number, rect: DOMRect) => {
    const scale = Math.min(rect.width / W, rect.height / H)
    if (!Number.isFinite(scale) || scale <= 0) {
      setHover({ index, leftPercent: 50 })
      return
    }
    const offset = (rect.width - W * scale) / 2
    const point = revPts[index]
    if (!point) return
    const left = offset + point.x * scale
    setHover({ index, leftPercent: rect.width > 0 ? (left / rect.width) * 100 : 50 })
  }

  const onPointer = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const scale = Math.min(rect.width / W, rect.height / H)
    if (!Number.isFinite(scale) || scale <= 0) return
    const offsetX = (rect.width - W * scale) / 2
    const offsetY = (rect.height - H * scale) / 2
    const vbX = (e.clientX - rect.left - offsetX) / scale
    const vbY = (e.clientY - rect.top - offsetY) / scale
    const plotW = W - PAD_L - PAD_R
    if (vbX < PAD_L || vbX > W - PAD_R || vbY < PAD_T || vbY > H - PAD_B) {
      setHover(null)
      return
    }
    const ratio = rtl ? (W - PAD_R - vbX) / plotW : (vbX - PAD_L) / plotW
    const idx = Math.round(ratio * Math.max(1, data.length - 1))
    placeHover(Math.max(0, Math.min(data.length - 1, idx)), rect)
  }

  const onKeyDown = (e: KeyboardEvent<SVGSVGElement>) => {
    const next = rtl ? 'ArrowLeft' : 'ArrowRight'
    const previous = rtl ? 'ArrowRight' : 'ArrowLeft'
    let index = hover?.index ?? data.length - 1
    if (e.key === next) index += 1
    else if (e.key === previous) index -= 1
    else if (e.key === 'Home') index = 0
    else if (e.key === 'End') index = data.length - 1
    else if (e.key === 'Escape') {
      setHover(null)
      return
    } else return
    e.preventDefault()
    const clamped = Math.max(0, Math.min(data.length - 1, index))
    const rect = svgRef.current?.getBoundingClientRect()
    if (rect) placeHover(clamped, rect)
    else setHover({ index: clamped, leftPercent: 50 })
  }

  const hoverIndex = hover?.index ?? null
  const hoverData = hoverIndex !== null ? data[hoverIndex] : null
  const animKey = `${data[0]?.date ?? 'none'}:${data[data.length - 1]?.date ?? 'none'}:${
    data.length
  }:${currency}:${lang}`

  return (
    <div className={cn('relative w-full', className)}>
      <div className="mb-1 flex items-center justify-end gap-4 text-xs text-muted">
        <span className="flex items-center gap-2">
          <span
            className="h-2 w-4 rounded-full"
            style={{ backgroundColor: 'var(--chart-1)' }}
          />
          {text.sales}
        </span>
        {showProfit ? (
          <span className="flex items-center gap-2">
            <span
              className="h-0.5 w-4 border-t-2 border-dashed"
              style={{ borderColor: 'var(--chart-2)' }}
            />
            {text.profit}
          </span>
        ) : null}
      </div>
      <div className="relative w-full" style={{ height }}>
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          className="h-full w-full touch-pan-y overflow-visible rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
          preserveAspectRatio="xMidYMid meet"
          onPointerDown={onPointer}
          onPointerMove={onPointer}
          onPointerLeave={(e) => {
            if (e.pointerType !== 'touch') setHover(null)
          }}
          onFocus={(e) => {
            if (!e.currentTarget.matches(':focus-visible')) return
            const rect = svgRef.current?.getBoundingClientRect()
            if (!rect) return
            if (hover === null) placeHover(data.length - 1, rect)
          }}
          onBlur={() => setHover(null)}
          onKeyDown={onKeyDown}
          tabIndex={0}
          role="group"
          aria-label={text.ariaLabel}
        >
          {ticksY.map((t, i) => (
            <g key={i}>
              <line
                x1={PAD_L}
                x2={W - PAD_R}
                y1={t.y}
                y2={t.y}
                stroke="var(--line)"
                strokeDasharray={i === 0 ? undefined : '3 5'}
                strokeWidth="1"
              />
              <text
                x={PAD_L - 8}
                y={t.y + 3.5}
                textAnchor="end"
                fontSize="12"
                fill="var(--muted)"
                style={{ direction: 'ltr', fontVariantNumeric: 'tabular-nums' }}
              >
                {Math.abs(conv(t.value)) < 100_000
                  ? formatMoney(Math.round(conv(t.value)), currency, lang)
                  : formatCompactMoney(conv(t.value), currency, lang)}
              </text>
            </g>
          ))}
          <g key={animKey}>
              <path d={revArea} fill="var(--chart-1)" fillOpacity={0.08} />
              <path
                key={`line-${animKey}`}
                d={revPath}
                fill="none"
                stroke="var(--chart-1)"
                strokeWidth="2.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
                pathLength={1}
                className="chart-line-draw"
              />
              {showProfit ? (
                <path
                  key={`profit-${animKey}`}
                  d={profitPath}
                  fill="none"
                  stroke="var(--chart-2)"
                  strokeWidth="1.9"
                  strokeDasharray="5 5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                  className="chart-area-fade"
                />
              ) : null}
              {hoverIndex !== null && revPts[hoverIndex] ? (
                <g>
                  <line
                    x1={revPts[hoverIndex].x}
                    x2={revPts[hoverIndex].x}
                    y1={PAD_T}
                    y2={H - PAD_B}
                    stroke="var(--muted)"
                    strokeDasharray="3 4"
                    strokeWidth="1"
                  />
                  <circle
                    cx={revPts[hoverIndex].x}
                    cy={revPts[hoverIndex].y}
                    r="5"
                    fill="var(--surface)"
                    stroke="var(--chart-1)"
                    strokeWidth="2.5"
                  />
                  {showProfit && profitPts[hoverIndex] ? (
                    <circle
                      cx={revPts[hoverIndex].x}
                      cy={profitPts[hoverIndex].y}
                      r="4"
                      fill="var(--surface)"
                      stroke="var(--chart-2)"
                      strokeWidth="2"
                    />
                  ) : null}
                </g>
              ) : null}
              {ticksX.map(t => (
                <g key={t.i}>
                  <text
                    x={t.x}
                    y={H - 22}
                    textAnchor="middle"
                    fontSize="12"
                    fill="var(--muted)"
                  >
                    {formatDateFromISO(t.d.date, lang)}
                  </text>
                </g>
              ))}
            </g>
        </svg>
        {hoverData && hover ? (
          <div
            dir={rtl ? 'rtl' : 'ltr'}
            className="pointer-events-none absolute top-1 z-10 min-w-[150px] -translate-x-1/2 rounded-control border border-line bg-surface px-3 py-2 text-xs shadow-overlay"
            style={{
              left: `${Math.min(88, Math.max(12, hover.leftPercent))}%`,
            }}
          >
            <div className="mb-1 font-medium text-ink">
              {formatDateFromISO(hoverData.date, lang)}
            </div>
            <div className="flex items-center justify-between gap-4 text-muted">
              <span>{text.sales}</span>
              <span className="num font-medium text-ink">
                {formatMoney(conv(hoverData.revenue), currency, lang)}
              </span>
            </div>
            {showProfit ? (
              <div className="flex items-center justify-between gap-4 text-muted">
                <span>{text.profit}</span>
                <span className="num font-medium text-accent">
                  {formatMoney(conv(hoverData.profit), currency, lang)}
                </span>
              </div>
            ) : null}
            <div className="mt-1 flex items-center justify-between gap-4 border-t border-line pt-1 text-muted">
              <span>{text.orders}</span>
              <span className="num font-medium text-ink">
                {formatNumber(hoverData.orders, 0, 0, lang)}
              </span>
            </div>
          </div>
        ) : null}
      </div>
      <ul className="sr-only" aria-label={text.ariaLabel}>
        {data.map((day) => (
          <li key={day.date}>
            {formatDateFromISO(day.date, lang)}: {text.sales}{' '}
            {formatMoney(conv(day.revenue), currency, lang)}
            {showProfit
              ? `, ${text.profit} ${formatMoney(conv(day.profit), currency, lang)}`
              : ''}
            , {text.orders} {formatNumber(day.orders, 0, 0, lang)}
          </li>
        ))}
      </ul>
    </div>
  )
}

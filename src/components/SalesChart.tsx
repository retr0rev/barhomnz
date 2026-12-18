import { useId, useMemo, useState, type MouseEvent } from 'react'
import type { CurrencyCode } from '../../shared/types'
import {
  formatCompactMoney,
  formatDateFromISO,
  formatMoney,
  formatNumber,
  formatWeekdayShort,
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
  const gradId = useId().replace(/:/g, '')
  const [hover, setHover] = useState<number | null>(null)
  const rtl = lang === 'ar'
  const text = { ...DEFAULT_LABELS[lang], ...labels }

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
    const maxRaw = Math.max(
      1,
      ...data.map(d => Math.max(conv(d.revenue), showProfit ? conv(d.profit) : 0)),
    )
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

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    if (data.length === 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    const vbX = ((e.clientX - rect.left) / rect.width) * W
    const plotW = W - PAD_L - PAD_R
    const ratio = rtl ? (W - PAD_R - vbX) / plotW : (vbX - PAD_L) / plotW
    const idx = Math.round(ratio * Math.max(1, data.length - 1))
    setHover(Math.max(0, Math.min(data.length - 1, idx)))
  }

  const hoverData = hover !== null ? data[hover] : null
  const hoverX = hover !== null ? revPts[hover]?.x : undefined
  const animKey = `${data[0]?.date ?? 'none'}:${data[data.length - 1]?.date ?? 'none'}:${
    data.length
  }:${currency}`

  return (
    <div className={cn('relative w-full', className)}>
      <div className="mb-1 flex items-center justify-end gap-4 text-[11px] text-muted">
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-4 rounded-full bg-brand" />
          {text.sales}
        </span>
        {showProfit ? (
          <span className="flex items-center gap-1.5">
            <span className="h-0.5 w-4 border-t-2 border-dashed border-accent" />
            {text.profit}
          </span>
        ) : null}
      </div>
      <div className="relative w-full" style={{ height }}>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-full w-full overflow-visible"
          preserveAspectRatio="none"
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
          role="img"
          aria-label={text.ariaLabel}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" style={{ stopColor: 'var(--brand)', stopOpacity: 0.22 }} />
              <stop offset="100%" style={{ stopColor: 'var(--brand)', stopOpacity: 0 }} />
            </linearGradient>
          </defs>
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
                fontSize="10"
                fill="var(--muted)"
                style={{ direction: 'ltr', fontVariantNumeric: 'tabular-nums' }}
              >
                {Math.abs(conv(t.value)) < 100_000
                  ? formatMoney(Math.round(conv(t.value)), currency, lang)
                  : formatCompactMoney(conv(t.value), currency, lang)}
              </text>
            </g>
          ))}
          {data.length > 0 ? (
            <g key={animKey}>
              <path d={revArea} fill={`url(#${gradId})`} className="chart-area-fade" />
              <path
                key={`line-${animKey}`}
                d={revPath}
                fill="none"
                stroke="var(--brand)"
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
                  stroke="var(--accent)"
                  strokeWidth="1.9"
                  strokeDasharray="5 5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                  className="chart-area-fade"
                />
              ) : null}
              {hover !== null && revPts[hover] ? (
                <g>
                  <line
                    x1={hoverX}
                    x2={hoverX}
                    y1={PAD_T}
                    y2={H - PAD_B}
                    stroke="var(--muted)"
                    strokeDasharray="3 4"
                    strokeWidth="1"
                  />
                  <circle
                    cx={hoverX}
                    cy={revPts[hover].y}
                    r="5"
                    fill="var(--surface)"
                    stroke="var(--brand)"
                    strokeWidth="2.5"
                  />
                  {showProfit && profitPts[hover] ? (
                    <circle
                      cx={hoverX}
                      cy={profitPts[hover].y}
                      r="4"
                      fill="var(--surface)"
                      stroke="var(--accent)"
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
                    fontSize="10.5"
                    fill="var(--muted)"
                  >
                    {formatDateFromISO(t.d.date, lang)}
                  </text>
                  {data.length <= 31 ? (
                    <text
                      x={t.x}
                      y={H - 8}
                      textAnchor="middle"
                      fontSize="9"
                      fill="var(--muted)"
                      opacity="0.7"
                    >
                      {formatWeekdayShort(t.d.date, lang)}
                    </text>
                  ) : null}
                </g>
              ))}
            </g>
          ) : null}
        </svg>
        {hoverData && hoverX !== undefined ? (
          <div
            dir={rtl ? 'rtl' : 'ltr'}
            className="pointer-events-none absolute top-1 z-10 min-w-[150px] -translate-x-1/2 rounded-xl border border-line bg-surface/95 px-3 py-2 text-[11px] shadow-lift backdrop-blur"
            style={{
              left: `${Math.min(88, Math.max(12, (hoverX / W) * 100))}%`,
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
      {data.length === 0 ? (
        <div className="absolute inset-0 flex items-center justify-center text-[12px] text-muted">
          {text.empty}
        </div>
      ) : null}
    </div>
  )
}

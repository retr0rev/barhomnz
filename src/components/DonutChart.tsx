import { PIE_COLORS } from '../lib/constants'
import { formatShare } from '../lib/format'
import { cn } from '../lib/cn'
import type { Lang } from '../i18n/en'

export interface DonutSlice {
  label: string
  value: number
  color?: string
}

export function DonutChart({
  slices,
  centerLabel,
  centerValue,
  formatValue,
  size = 154,
  thickness = 18,
  className,
  lang = 'ar',
  emptyLabel,
  ariaLabel,
}: {
  slices: DonutSlice[]
  centerLabel?: string
  centerValue?: string
  formatValue: (value: number) => string
  size?: number
  thickness?: number
  className?: string
  lang?: Lang
  emptyLabel?: string
  ariaLabel?: string
}) {
  const positive = slices.filter(s => s.value > 0)
  const total = positive.reduce((sum, s) => sum + s.value, 0)
  const r = (size - thickness) / 2
  const c = 2 * Math.PI * r
  let offset = 0

  const empty =
    emptyLabel ??
    (lang === 'en' ? 'No payments in this period.' : 'لا توجد مدفوعات في هذه الفترة.')
  const label = ariaLabel ?? (lang === 'en' ? 'Payment method breakdown' : 'توزيع طرق الدفع')
  const animKey = positive.map(s => `${s.label}:${s.value}`).join('|')

  return (
    <div className={cn('flex flex-wrap items-center gap-5', className)}>
      <div className="relative shrink-0" style={{ width: size, height: size }} role="img" aria-label={label}>
        <svg
          key={animKey}
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="chart-donut-sweep"
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke="var(--surface-2)"
            strokeWidth={thickness}
          />
          {total > 0 ? (
            <g transform={`rotate(-90 ${size / 2} ${size / 2})`}>
              {positive.map((s, i) => {
                const frac = s.value / total
                const dash = Math.max(0, frac * c - 2.5)
                const seg = (
                  <circle
                    key={`${s.label}-${i}`}
                    cx={size / 2}
                    cy={size / 2}
                    r={r}
                    fill="none"
                    stroke={s.color ?? PIE_COLORS[i % PIE_COLORS.length]}
                    strokeWidth={thickness}
                    strokeDasharray={`${dash} ${c - dash}`}
                    strokeDashoffset={-offset * c}
                    strokeLinecap="round"
                  />
                )
                offset += frac
                return seg
              })}
            </g>
          ) : null}
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          {centerLabel ? <span className="text-[10.5px] text-muted">{centerLabel}</span> : null}
          {centerValue ? (
            <span className="num font-display text-[16px] font-semibold leading-6 text-ink">
              {centerValue}
            </span>
          ) : null}
        </div>
      </div>
      <div className="min-w-[150px] flex-1 space-y-2.5">
        {positive.length === 0 ? (
          <p className="text-[12px] text-muted">{empty}</p>
        ) : (
          positive.map((s, i) => {
            const pct = total > 0 ? s.value / total : 0
            return (
              <div key={`${s.label}-${i}`} className="flex items-center gap-2.5 text-[12px]">
                <span
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ background: s.color ?? PIE_COLORS[i % PIE_COLORS.length] }}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-ink">{s.label}</span>
                    <span className="num text-[11px] text-muted">{formatShare(pct, lang)}</span>
                  </div>
                  <div className="num text-[11px] text-muted">{formatValue(s.value)}</div>
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

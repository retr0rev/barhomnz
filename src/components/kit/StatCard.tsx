import type { ReactNode } from 'react'
import { cn } from '../../lib/cn'
import { useCountUp } from '../../lib/hooks'

export type StatTone = 'brand' | 'accent' | 'info' | 'success' | 'danger' | 'warning'

const TONE_ICON: Record<StatTone, string> = {
  brand: 'bg-accent-soft text-accent',
  accent: 'bg-accent-soft text-accent',
  info: 'bg-surface-2 text-muted',
  success: 'bg-surface-2 text-muted',
  danger: 'bg-surface-2 text-muted',
  warning: 'bg-surface-2 text-muted',
}

export function StatCard({
  label,
  value,
  icon,
  tone = 'brand',
  hint,
  className,
  loading,
  countValue,
  formatCount,
}: {
  label: string
  value?: ReactNode
  icon: ReactNode
  tone?: StatTone
  hint?: ReactNode
  className?: string
  loading?: boolean
  /** Optional numeric value to animate with `useCountUp`. */
  countValue?: number
  /** Formatter applied to the animated count (defaults to `String`). */
  formatCount?: (value: number) => string
}) {
  const animated = useCountUp(countValue ?? 0)
  const shown =
    countValue !== undefined
      ? (formatCount ?? ((n: number) => String(n)))(animated)
      : value

  return (
    <div
      className={cn(
        'relative overflow-hidden rounded-card border border-line bg-surface p-4',
        className,
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted">{label}</p>
          {loading ? (
            <div className="skeleton mt-2 h-8 w-24" />
          ) : (
            <p className="num mt-1 break-words font-display text-2xl font-semibold text-ink">
              {shown}
            </p>
          )}
        </div>
        <div
          className={cn(
            'flex size-10 shrink-0 items-center justify-center rounded-control',
            TONE_ICON[tone],
          )}
        >
          {icon}
        </div>
      </div>
      {hint ? <div className="mt-2 text-xs text-muted">{hint}</div> : null}
    </div>
  )
}


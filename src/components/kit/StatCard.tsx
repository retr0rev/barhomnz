import type { ReactNode } from 'react'
import { cn } from '../../lib/cn'
import { useCountUp } from '../../lib/hooks'

export type StatTone = 'brand' | 'accent' | 'info' | 'success' | 'danger' | 'warning'

export function StatCard({
  label,
  value,
  icon,
  hint,
  className,
  loading,
  countValue,
  formatCount,
}: {
  label: string
  value?: ReactNode
  icon: ReactNode
  /** @deprecated Kept for call-site compatibility; metrics use one ink tone. */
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
        'relative overflow-hidden rounded-card border border-line bg-surface p-4 transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:-translate-y-0.5',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 text-muted">
        <span aria-hidden="true" className="shrink-0 [&>svg]:size-4">
          {icon}
        </span>
        <p className="truncate text-xs font-medium">{label}</p>
      </div>
      {loading ? (
        <div className="skeleton mt-3 h-8 w-24" />
      ) : (
        <p className="num mt-2 break-words font-display text-2xl font-semibold leading-8 text-ink">
          {shown}
        </p>
      )}
      {hint ? <div className="mt-1 text-xs text-muted">{hint}</div> : null}
    </div>
  )
}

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
        'relative overflow-hidden rounded-card border border-line bg-surface p-5 transition-colors duration-150 ease-[var(--motion-ease-creamy)] hover:border-line-strong',
        className,
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-2 text-muted">
        <p className="truncate text-xs font-medium">{label}</p>
        <span aria-hidden="true" className="shrink-0 opacity-60 [&>svg]:size-3.5">
          {icon}
        </span>
      </div>
      {loading ? (
        <div className="skeleton mt-3 h-8 w-24" />
      ) : (
        <p className="num mt-2.5 break-words font-display text-2xl font-semibold leading-8 tracking-tight text-ink">
          {shown}
        </p>
      )}
      {hint ? <div className="mt-1.5 text-xs text-muted">{hint}</div> : null}
    </div>
  )
}

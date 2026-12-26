import type { ReactNode } from 'react'
import { cn } from '../../lib/cn'

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  compact,
}: {
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
  className?: string
  compact?: boolean
}) {
  if (compact) {
    return (
      <div
        className={cn(
          'flex flex-wrap items-center justify-center gap-x-3 gap-y-2 px-4 py-4 text-center',
          className,
        )}
      >
        {icon ? (
          <span aria-hidden="true" className="shrink-0 text-muted [&>svg]:size-4">
            {icon}
          </span>
        ) : null}
        <div className="min-w-0">
          <h3 className="font-display text-sm font-semibold text-ink">{title}</h3>
          {description ? (
            <p className="mt-0.5 max-w-md text-xs text-muted">{description}</p>
          ) : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
    )
  }

  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center text-center',
        'px-6 py-8',
        className,
      )}
    >
      {icon ? (
        <span aria-hidden="true" className="mb-3 text-muted [&>svg]:size-5">
          {icon}
        </span>
      ) : null}
      <h3 className="font-display text-base font-semibold text-ink">{title}</h3>
      {description ? (
        <p className="mt-2 max-w-sm text-sm text-muted">{description}</p>
      ) : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  )
}

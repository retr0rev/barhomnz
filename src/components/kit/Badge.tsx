import type { HTMLAttributes } from 'react'
import { cn } from '../../lib/cn'

/**
 * Semantic tones only: neutral, accent, success, warning, danger.
 * `brand` / `info` are kept as deprecated aliases (accent / neutral).
 */
export type BadgeTone =
  | 'neutral'
  | 'accent'
  | 'success'
  | 'warning'
  | 'danger'
  | 'brand'
  | 'info'

const CANONICAL: Record<BadgeTone, 'neutral' | 'accent' | 'success' | 'warning' | 'danger'> = {
  neutral: 'neutral',
  accent: 'accent',
  success: 'success',
  warning: 'warning',
  danger: 'danger',
  brand: 'accent',
  info: 'neutral',
}

const TONES: Record<'neutral' | 'accent' | 'success' | 'warning' | 'danger', string> = {
  neutral: 'border-line bg-surface-2 text-muted',
  accent: 'border-accent/15 bg-accent-soft text-accent',
  success: 'border-success/15 bg-success-soft text-success',
  warning: 'border-warning/15 bg-warning-soft text-warning',
  danger: 'border-danger/15 bg-danger-soft text-danger',
}

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone
  dot?: boolean
}

export function Badge({ tone = 'neutral', dot, className, children, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-control border px-2 text-xs font-medium',
        TONES[CANONICAL[tone]],
        className,
      )}
      {...props}
    >
      {dot ? <span className="size-1.5 rounded-full bg-current" /> : null}
      {children}
    </span>
  )
}


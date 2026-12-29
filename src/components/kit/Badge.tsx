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
  neutral: 'bg-surface-2 text-muted',
  accent: 'bg-accent-soft text-accent',
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  danger: 'bg-danger-soft text-danger',
}

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone
  /** @deprecated Kept for call-site compatibility; decorative dots are omitted. */
  dot?: boolean
}

export function Badge({ tone = 'neutral', dot: _dot, className, children, ...props }: BadgeProps) {
  void _dot
  return (
    <span
      className={cn(
        'inline-flex h-5 items-center gap-1 whitespace-nowrap rounded-[5px] px-2 text-xs font-medium leading-none',
        TONES[CANONICAL[tone]],
        className,
      )}
      {...props}
    >
      {children}
    </span>
  )
}


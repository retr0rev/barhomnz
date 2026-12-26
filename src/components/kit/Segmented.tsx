import type { ReactNode } from 'react'
import { cn } from '../../lib/cn'

export interface SegmentOption<T extends string | number> {
  value: T
  label: ReactNode
  icon?: ReactNode
  title?: string
}

export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  className,
  size = 'md',
  fullWidth,
}: {
  options: SegmentOption<T>[]
  value: T
  onChange: (value: T) => void
  className?: string
  size?: 'sm' | 'md'
  fullWidth?: boolean
}) {
  return (
    <div
      role="group"
      className={cn(
        'inline-flex items-center gap-1 rounded-control border border-line bg-surface-2 p-1',
        fullWidth && 'flex w-full',
        className,
      )}
    >
      {options.map(opt => {
        const active = opt.value === value
        return (
          <button
            key={String(opt.value)}
            type="button"
            title={opt.title}
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              // Coarse pointers (touch POS terminals) get 44×44px minimum targets;
              // mouse/keyboard desktops keep the compact 24px/32px sizing.
              'inline-flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-control border font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg pointer-coarse:min-h-11 pointer-coarse:min-w-11',
              size === 'sm' ? 'h-6 px-2 text-xs' : 'h-8 px-3 text-xs',
              active
                ? 'border-line bg-surface text-ink'
                : 'border-transparent text-muted hover:bg-surface/60 hover:text-ink',
            )}
          >
            {opt.icon}
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

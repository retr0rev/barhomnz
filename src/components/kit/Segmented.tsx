import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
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
  const groupRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const hasMeasuredRef = useRef(false)
  const [thumb, setThumb] = useState<{ left: number; width: number; animate: boolean } | null>(null)

  const measure = useCallback(
    (animate: boolean) => {
      const container = groupRef.current
      const activeEl = itemRefs.current.get(String(value))
      if (!container || !activeEl) {
        setThumb(null)
        return
      }
      const left = activeEl.offsetLeft
      const width = activeEl.offsetWidth
      if (width <= 0) {
        setThumb(null)
        return
      }
      setThumb({ left, width, animate })
    },
    [value],
  )

  useLayoutEffect(() => {
    measure(hasMeasuredRef.current)
    hasMeasuredRef.current = true
  }, [measure, options.length, size, fullWidth])

  useLayoutEffect(() => {
    const container = groupRef.current
    if (!container || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measure(false))
    observer.observe(container)
    return () => observer.disconnect()
  }, [measure])

  return (
    <div
      ref={groupRef}
      role="group"
      className={cn(
        'relative inline-flex items-center gap-0.5 rounded-control border border-line bg-surface-2 p-0.5',
        fullWidth && 'flex w-full',
        className,
      )}
    >
      {thumb ? (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-y-0.5 start-0 rounded-[4px] border border-line bg-surface',
            thumb.animate &&
              'transition-[transform,width] duration-200 ease-[var(--motion-ease-creamy)]',
          )}
          style={{
            left: 0,
            right: 'auto',
            width: `${thumb.width}px`,
            transform: `translate3d(${thumb.left}px, 0, 0)`,
          }}
        />
      ) : null}
      {options.map((opt) => {
        const key = String(opt.value)
        const active = opt.value === value
        return (
          <button
            key={key}
            ref={(node) => {
              if (node) itemRefs.current.set(key, node)
              else itemRefs.current.delete(key)
            }}
            type="button"
            title={opt.title}
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              // Coarse pointers (touch POS terminals) get 44x44px minimum targets;
              // mouse/keyboard desktops keep crisp 28px/32px sizing.
              'relative z-10 inline-flex flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[4px] border font-medium transition-[color,transform] duration-150 ease-[var(--motion-ease-creamy)] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-bg pointer-coarse:min-h-11 pointer-coarse:min-w-11',
              size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3 text-xs',
              active
                ? thumb
                  ? 'border-transparent font-semibold text-ink'
                  : 'border-line bg-surface font-semibold text-ink'
                : 'border-transparent text-muted hover:text-ink',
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

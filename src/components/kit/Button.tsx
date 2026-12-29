import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'
import { cn } from '../../lib/cn'

/**
 * Three visual variants only: primary, secondary, danger.
 * `ghost`, `accent`, `soft` and `outline` are kept as deprecated aliases so
 * older call sites keep compiling; they resolve to the closest canonical
 * variant. New code should use primary / secondary / danger.
 */
export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'danger'
  | 'ghost'
  | 'accent'
  | 'soft'
  | 'outline'
export type ButtonSize = 'sm' | 'md' | 'lg' | 'icon' | 'icon-sm'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  loading?: boolean
  icon?: ReactNode
  iconEnd?: ReactNode
}

const VARIANTS: Record<ButtonVariant, string> = {
  primary:
    'border border-transparent bg-accent text-accent-ink hover:bg-accent-hover',
  secondary:
    'border border-line bg-surface text-ink hover:border-line-strong hover:bg-surface-2',
  danger: 'border border-transparent bg-danger text-danger-ink hover:bg-danger-hover',
  // Deprecated legacy aliases kept only so screens that have not been migrated
  // yet keep their previous appearance (e.g. buttons placed on dark heroes).
  accent:
    'border border-transparent bg-accent text-accent-ink hover:bg-accent-hover',
  soft: 'border border-transparent bg-accent-soft text-accent hover:bg-accent/10',
  outline:
    'border border-line-strong bg-surface text-ink hover:border-accent hover:bg-surface-2',
  ghost: 'border border-transparent bg-transparent text-ink hover:bg-surface-2',
}

const SIZES: Record<ButtonSize, string> = {
  sm: 'h-8 gap-2 px-3 text-xs',
  md: 'h-10 gap-2 px-4 text-sm',
  lg: 'h-12 gap-2 px-4 text-base',
  icon: 'size-10 p-0',
  'icon-sm': 'size-8 p-0',
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'primary',
    size = 'md',
    loading = false,
    icon,
    iconEnd,
    className,
    children,
    disabled,
    type = 'button',
    ...props
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(
        // Fine pointers keep compact desktop sizing; touchscreens get at least
        // a 44x44px target without altering desktop proportions.
        'inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap rounded-control font-medium transition-[transform,background-color,border-color,color,opacity] duration-150 ease-[var(--motion-ease-creamy)] active:scale-[0.975] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:pointer-events-none disabled:border-line disabled:bg-surface-2 disabled:text-muted pointer-coarse:min-h-11 pointer-coarse:min-w-11',
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
      {...props}
    >
      {loading ? <LoaderCircle className="size-4 shrink-0 animate-spin" /> : icon}
      {children}
      {iconEnd}
    </button>
  )
})

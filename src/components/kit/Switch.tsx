import { cn } from '../../lib/cn'

export function Switch({
  checked,
  onChange,
  disabled,
  loading,
  label,
  id,
  className,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  loading?: boolean
  label?: string
  id?: string
  className?: string
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      dir="ltr"
      aria-checked={checked}
      aria-label={label}
      aria-busy={loading || undefined}
      disabled={disabled || loading}
      onClick={() => onChange(!checked)}
      className={cn(
        'group relative inline-flex h-6 w-11 shrink-0 items-center rounded-full p-1 transition-colors duration-200 ease-[var(--motion-ease-creamy)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-accent' : 'bg-line-strong',
        className,
      )}
    >
      <span
        className={cn(
          'inline-block size-4 rounded-full bg-switch-thumb transition-transform duration-200 ease-[var(--motion-ease-spring)] group-active:scale-90',
          checked ? 'translate-x-5' : 'translate-x-0',
        )}
      />
    </button>
  )
}

import { forwardRef, type InputHTMLAttributes, type ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'
import { cn } from '../../lib/cn'
import { inputBase, inputInvalid } from './styles'

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean
  loading?: boolean
  leading?: ReactNode
  trailing?: ReactNode
  wrapperClassName?: string
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { invalid, loading, leading, trailing, className, wrapperClassName, disabled, ...props },
  ref,
) {
  const trailingSlot = loading ? (
    <LoaderCircle className="pointer-events-none size-4 animate-spin" aria-hidden="true" />
  ) : (
    trailing
  )

  if (leading || trailingSlot) {
    return (
      <div className={cn('relative', wrapperClassName)}>
        {leading ? (
          <span className="pointer-events-none absolute inset-y-0 start-2 flex items-center text-muted">
            {leading}
          </span>
        ) : null}
        <input
          ref={ref}
          disabled={disabled || loading}
          aria-invalid={invalid || undefined}
          aria-busy={loading || undefined}
          className={cn(
            inputBase,
            'h-10 px-3',
            leading && 'ps-8',
            trailingSlot && 'pe-8',
            invalid && inputInvalid,
            className,
          )}
          {...props}
        />
        {trailingSlot ? (
          <span className="absolute inset-y-0 end-2 flex items-center text-muted">
            {trailingSlot}
          </span>
        ) : null}
      </div>
    )
  }
  return (
    <input
      ref={ref}
      disabled={disabled || loading}
      aria-invalid={invalid || undefined}
      aria-busy={loading || undefined}
      className={cn(inputBase, 'h-10 px-3', invalid && inputInvalid, className)}
      {...props}
    />
  )
})

// Compatibility re-exports (Raseed-style single-module import).
export { Textarea } from './Textarea'
export { Select } from './Select'


import { forwardRef, type SelectHTMLAttributes } from 'react'
import { ChevronDown, LoaderCircle } from 'lucide-react'
import { cn } from '../../lib/cn'
import { inputBase, inputInvalid } from './styles'

export const Select = forwardRef<
  HTMLSelectElement,
  SelectHTMLAttributes<HTMLSelectElement> & {
    invalid?: boolean
    loading?: boolean
    wrapperClassName?: string
  }
>(function Select(
  { invalid, loading, className, wrapperClassName, children, disabled, ...props },
  ref,
) {
  return (
    <div className={cn('relative', wrapperClassName)}>
      <select
        ref={ref}
        disabled={disabled || loading}
        aria-invalid={invalid || undefined}
        aria-busy={loading || undefined}
        className={cn(
          inputBase,
          'h-10 appearance-none ps-3 pe-8',
          invalid && inputInvalid,
          className,
        )}
        {...props}
      >
        {children}
      </select>
      {loading ? (
        <LoaderCircle className="pointer-events-none absolute inset-y-0 end-2 my-auto size-4 animate-spin text-muted" />
      ) : (
        <ChevronDown className="pointer-events-none absolute inset-y-0 end-2 my-auto size-4 text-muted" />
      )}
    </div>
  )
})


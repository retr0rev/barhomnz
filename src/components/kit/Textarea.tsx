import { forwardRef, type TextareaHTMLAttributes } from 'react'
import { LoaderCircle } from 'lucide-react'
import { cn } from '../../lib/cn'
import { inputBase, inputInvalid } from './styles'

export const Textarea = forwardRef<
  HTMLTextAreaElement,
  TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean; loading?: boolean }
>(function Textarea({ invalid, loading, className, disabled, ...props }, ref) {
  return (
    <div className="relative">
      <textarea
        ref={ref}
        disabled={disabled || loading}
        aria-invalid={invalid || undefined}
        aria-busy={loading || undefined}
        className={cn(
          inputBase,
          'min-h-24 resize-y px-3 py-2',
          loading && 'pe-8',
          invalid && inputInvalid,
          className,
        )}
        {...props}
      />
      {loading ? (
        <LoaderCircle className="pointer-events-none absolute end-2 top-2 size-4 animate-spin text-muted" />
      ) : null}
    </div>
  )
})


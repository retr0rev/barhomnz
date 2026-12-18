import { forwardRef, type InputHTMLAttributes, type ReactNode } from 'react'
import { cn } from '../../lib/cn'
import { inputBase, inputInvalid } from './styles'

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean
  leading?: ReactNode
  trailing?: ReactNode
  wrapperClassName?: string
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { invalid, leading, trailing, className, wrapperClassName, ...props },
  ref,
) {
  if (leading || trailing) {
    return (
      <div className={cn('relative', wrapperClassName)}>
        {leading ? (
          <span className="pointer-events-none absolute inset-y-0 start-3 flex items-center text-muted">
            {leading}
          </span>
        ) : null}
        <input
          ref={ref}
          className={cn(
            inputBase,
            'h-10 px-3.5',
            leading && 'ps-9',
            trailing && 'pe-9',
            invalid && inputInvalid,
            className,
          )}
          {...props}
        />
        {trailing ? (
          <span className="absolute inset-y-0 end-3 flex items-center text-muted">
            {trailing}
          </span>
        ) : null}
      </div>
    )
  }
  return (
    <input
      ref={ref}
      className={cn(inputBase, 'h-10 px-3.5', invalid && inputInvalid, className)}
      {...props}
    />
  )
})

// Compatibility re-exports (Raseed-style single-module import).
export { Textarea } from './Textarea'
export { Select } from './Select'

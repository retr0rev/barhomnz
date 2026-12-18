import { forwardRef, type TextareaHTMLAttributes } from 'react'
import { cn } from '../../lib/cn'
import { inputBase, inputInvalid } from './styles'

export const Textarea = forwardRef<
  HTMLTextAreaElement,
  TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }
>(function Textarea({ invalid, className, ...props }, ref) {
  return (
    <textarea
      ref={ref}
      className={cn(
        inputBase,
        'min-h-24 resize-y px-3.5 py-2.5 leading-6',
        invalid && inputInvalid,
        className,
      )}
      {...props}
    />
  )
})

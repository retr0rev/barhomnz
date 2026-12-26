import { cn } from '../lib/cn'

/**
 * Official Barhomnz app mark (`public/brand/logo.svg`): Tide primary-blue
 * gradient shelves with a teal accent bar. Rounded to 28% like the Raseed mark.
 */
export function BrandMark({
  size = 40,
  className,
  alt = '',
}: {
  size?: number
  className?: string
  alt?: string
}) {
  return (
    <img
      src="/brand/logo.svg"
      width={size}
      height={size}
      alt={alt}
      draggable={false}
      className={cn('shrink-0 select-none rounded-[28%]', className)}
    />
  )
}

export default BrandMark

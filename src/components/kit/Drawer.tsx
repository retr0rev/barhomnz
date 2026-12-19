import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { cn } from '../../lib/cn'
import { Button } from './Button'
import { FOCUSABLE, trapTabKey } from './Modal'

export interface DrawerProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
  widthClass?: string
  bodyClassName?: string
  dismissible?: boolean
  closeLabel?: string
}

export function Drawer({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  widthClass = 'max-w-[500px]',
  bodyClassName,
  dismissible = true,
  closeLabel = 'إغلاق',
}: DrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    if (!open) return
    const previous = document.activeElement as HTMLElement | null
    const raf = requestAnimationFrame(() => {
      const panel = panelRef.current
      if (!panel) return
      const first =
        panel.querySelector<HTMLElement>('[data-autofocus]') ??
        panel.querySelector<HTMLElement>(FOCUSABLE) ??
        panel
      first.focus({ preventScroll: true })
    })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dismissible) {
        e.stopPropagation()
        closeRef.current()
        return
      }
      trapTabKey(e, panelRef.current)
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('keydown', onKey, true)
      previous?.focus?.({ preventScroll: true })
    }
  }, [open, dismissible])

  if (!open) return null

  return createPortal(
    <div className="fixed inset-0 z-50">
      <div
        className="absolute inset-0 animate-fade-in bg-[#001b2e]/45 backdrop-blur-[2px] dark:bg-black/60"
        onClick={dismissible ? onClose : undefined}
        aria-hidden="true"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
        className={cn(
          'absolute inset-y-0 left-0 flex w-full animate-slide-in-left flex-col border-e border-line bg-surface text-ink shadow-lift outline-none',
          widthClass,
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-5">
          <div className="min-w-0">
            {title ? (
              <h2 id={titleId} className="font-display text-[18px] font-semibold leading-7 text-ink">
                {title}
              </h2>
            ) : null}
            {description ? (
              <p className="mt-0.5 text-[12.5px] text-muted">{description}</p>
            ) : null}
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={closeLabel}
            onClick={onClose}
            className="-me-1 shrink-0 text-muted"
            disabled={!dismissible}
          >
            <X className="size-4" />
          </Button>
        </div>
        <div className={cn('thin-scroll min-h-0 flex-1 overflow-y-auto p-5', bodyClassName)}>
          {children}
        </div>
        {footer ? (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-4">
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}

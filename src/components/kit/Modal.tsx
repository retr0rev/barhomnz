import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { cn } from '../../lib/cn'
import { Button } from './Button'

export const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Shared Tab focus trap for modal/drawer panels. */
export function trapTabKey(e: KeyboardEvent, panel: HTMLElement | null): void {
  if (e.key !== 'Tab' || !panel) return
  const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    el => el.offsetParent !== null || el === document.activeElement,
  )
  if (nodes.length === 0) {
    e.preventDefault()
    return
  }
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  const active = document.activeElement
  if (e.shiftKey) {
    if (active === first || !panel.contains(active)) {
      e.preventDefault()
      last.focus()
    }
  } else if (active === last) {
    e.preventDefault()
    first.focus()
  }
}

const SIZES: Record<string, string> = {
  sm: 'max-w-md',
  md: 'max-w-xl',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
  '2xl': 'max-w-5xl',
  '3xl': 'max-w-6xl',
}

export interface ModalProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
  size?: keyof typeof SIZES
  dismissible?: boolean
  className?: string
  bodyClassName?: string
  footerClassName?: string
  hideClose?: boolean
  icon?: ReactNode
  closeLabel?: string
}

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
  dismissible = true,
  className,
  bodyClassName,
  footerClassName,
  hideClose,
  icon,
  closeLabel = 'إغلاق',
}: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const descriptionId = useId()
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const dismissibleRef = useRef(dismissible)
  dismissibleRef.current = dismissible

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

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (dismissibleRef.current) {
          e.stopPropagation()
          onCloseRef.current()
        }
        return
      }
      trapTabKey(e, panelRef.current)
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('keydown', onKeyDown, true)
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
    // Focus capture/restoration belongs to the open lifecycle only. A submit
    // in progress toggles `dismissible`; rerunning this effect then moved
    // keyboard focus back to the page behind the still-open dialog.
  }, [open])

  if (!open) return null

  const dismissBackdrop = () => {
    if (dismissibleRef.current) onCloseRef.current()
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6">
      <div
        className="absolute inset-0 animate-fade-in bg-overlay"
        onClick={dismissBackdrop}
        aria-hidden="true"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        className={cn(
          'relative z-10 flex max-h-[92vh] w-full animate-scale-in flex-col overflow-hidden rounded-card border border-line bg-surface text-ink shadow-overlay outline-none',
          SIZES[size] ?? SIZES.md,
          className,
        )}
      >
        {title || description || !hideClose ? (
          <div className="flex items-start justify-between gap-4 border-b border-line px-4 py-4 sm:px-6 sm:py-6">
            <div className="flex min-w-0 items-start gap-3">
              {icon ? (
                <div className="flex size-10 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent">
                  {icon}
                </div>
              ) : null}
              <div className="min-w-0">
                {title ? (
                  <h2 id={titleId} className="font-display text-base font-semibold text-ink">
                    {title}
                  </h2>
                ) : null}
                {description ? (
                  <p id={descriptionId} className="mt-1 text-xs text-muted">{description}</p>
                ) : null}
              </div>
            </div>
            {!hideClose ? (
              <Button
                variant="secondary"
                size="icon-sm"
                aria-label={closeLabel}
                onClick={onClose}
                className="shrink-0 text-muted"
                disabled={!dismissible}
              >
                <X className="size-4" />
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className={cn('thin-scroll min-h-0 flex-1 overflow-y-auto p-4 sm:p-6', bodyClassName)}>
          {children}
        </div>
        {footer ? (
          <div
            className={cn(
              'flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-2 px-4 py-4 sm:px-6',
              footerClassName,
            )}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}

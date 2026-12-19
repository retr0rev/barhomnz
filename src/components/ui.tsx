/**
 * Shared UI primitives: icons, badges and buttons.
 *
 * Kept dependency-free (inline SVG, Tailwind classes) so the shell stays
 * light. Tokens come from `tailwind.config.js`: `bg-card`, `border-border`,
 * `text-ink`, `primary`. Logical spacing utilities (`ps-`/`pe-`) keep the
 * layout mirrored under `dir="rtl"`.
 */
import { useEffect, type ButtonHTMLAttributes, type ReactNode, type SVGProps } from 'react'

export type IconName =
  | 'pos'
  | 'inventory'
  | 'purchases'
  | 'expenses'
  | 'suppliers'
  | 'reports'
  | 'settings'
  | 'search'
  | 'barcode'
  | 'globe'
  | 'plus'
  | 'minus'
  | 'trash'
  | 'close'
  | 'chevron-left'
  | 'chevron-right'

const ICON_PATHS: Record<IconName, ReactNode> = {
  pos: (
    <>
      <path d="M6 8h12l-1 12H7L6 8Z" />
      <path d="M9 8a3 3 0 0 1 6 0" />
    </>
  ),
  inventory: (
    <>
      <path d="M3 7h18" />
      <path d="M5 7v13h14V7" />
      <path d="M9 12h6" />
    </>
  ),
  purchases: (
    <>
      <path d="M3 6h11v10H3z" />
      <path d="M14 9h4l3 3v4h-7" />
      <circle cx="7" cy="18" r="1.6" />
      <circle cx="17.5" cy="18" r="1.6" />
    </>
  ),
  expenses: (
    <>
      <path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" />
      <path d="M4 10h16" />
      <path d="M15 15h3" />
      <path d="M8 7h.01" />
    </>
  ),
  suppliers: (
    <>
      <circle cx="9" cy="8" r="3" />
      <path d="M3 20a6 6 0 0 1 12 0" />
      <path d="M16 5.5a3 3 0 0 1 0 5.5" />
      <path d="M18 14.5a5 5 0 0 1 3 5.5" />
    </>
  ),
  reports: (
    <>
      <path d="M4 20V11" />
      <path d="M10 20V4" />
      <path d="M16 20v-6" />
      <path d="M22 20H2" />
    </>
  ),
  settings: (
    <>
      <path d="M4 7h16" />
      <path d="M4 17h16" />
      <circle cx="9" cy="7" r="2.2" />
      <circle cx="15" cy="17" r="2.2" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-3.6-3.6" />
    </>
  ),
  barcode: (
    <>
      <path d="M4 6v12" />
      <path d="M8 6v12" />
      <path d="M12 6v12" />
      <path d="M16 6v12" />
      <path d="M20 6v12" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3c2.8 3.2 2.8 14.8 0 18" />
      <path d="M12 3c-2.8 3.2-2.8 14.8 0 18" />
    </>
  ),
  plus: (
    <>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </>
  ),
  minus: <path d="M5 12h14" />,
  trash: (
    <>
      <path d="M4 7h16" />
      <path d="M9 7V5h6v2" />
      <path d="M6 7l1 13h10l1-13" />
    </>
  ),
  close: (
    <>
      <path d="m6 6 12 12" />
      <path d="M18 6 6 18" />
    </>
  ),
  'chevron-left': <path d="m15 6-6 6 6 6" />,
  'chevron-right': <path d="m9 6 6 6-6 6" />,
}

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: IconName
}

export function Icon({ name, className = 'h-5 w-5', ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      {...rest}
    >
      {ICON_PATHS[name]}
    </svg>
  )
}

export type BadgeTone = 'success' | 'warning' | 'danger' | 'neutral'

const BADGE_TONES: Record<BadgeTone, string> = {
  success: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20',
  warning: 'bg-amber-50 text-amber-800 ring-amber-600/20',
  danger: 'bg-rose-50 text-rose-700 ring-rose-600/20',
  neutral: 'bg-slate-100 text-slate-600 ring-slate-500/20',
}

export interface BadgeProps {
  tone?: BadgeTone
  className?: string
  /** Small leading dot — pairs with stock/payment state text. */
  dot?: boolean
  children: ReactNode
}

const BADGE_DOTS: Record<BadgeTone, string> = {
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-rose-500',
  neutral: 'bg-slate-400',
}

export function Badge({ tone = 'neutral', className = '', dot = false, children }: BadgeProps) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset tabular-nums ${BADGE_TONES[tone]} ${className}`}
    >
      {dot ? <span className={`h-1.5 w-1.5 rounded-full ${BADGE_DOTS[tone]}`} aria-hidden="true" /> : null}
      {children}
    </span>
  )
}

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dangerGhost'

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    'bg-primary text-white shadow-sm hover:bg-brand-strong active:bg-brand-strong disabled:bg-slate-200 disabled:text-slate-500 disabled:shadow-none',
  secondary:
    'border border-border bg-card text-ink shadow-[0_1px_1px_rgba(15,23,42,0.03)] hover:border-slate-300 hover:bg-slate-50 active:bg-slate-100 disabled:bg-slate-50 disabled:text-slate-400',
  ghost:
    'text-slate-600 hover:bg-slate-100 hover:text-ink active:bg-slate-200 disabled:text-slate-300 disabled:hover:bg-transparent',
  danger: 'bg-rose-600 text-white shadow-sm hover:bg-rose-700 active:bg-rose-800 disabled:bg-rose-300',
  // Destructive but inline (table rows, receipt history): stays quiet until hovered.
  dangerGhost:
    'text-rose-600 hover:bg-rose-50 hover:text-rose-700 active:bg-rose-100 disabled:text-rose-300 disabled:hover:bg-transparent',
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
}

export function Button({ variant = 'primary', className = '', type = 'button', ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed ${BUTTON_VARIANTS[variant]} ${className}`}
      {...rest}
    />
  )
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  'aria-label': string
}

export function IconButton({ className = '', type = 'button', ...rest }: IconButtonProps) {
  return (
    <button
      type={type}
      className={`inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-40 ${className}`}
      {...rest}
    />
  )
}

/**
 * Close-on-Escape for a dialog/drawer: one shared `keydown` listener on
 * `document` while `active` is true. Dialogs keep their own backdrop-click
 * handling; this only adds the keyboard path (Task 16 a11y). Call it
 * unconditionally from the component and gate on `active` so the hook order
 * stays stable while the dialog mounts and unmounts.
 */
export function useEscapeKey(active: boolean, handler: () => void): void {
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handler()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [active, handler])
}

/* ------------------------------------------------------------------ */
/* Layout primitives                                                   */
/* ------------------------------------------------------------------ */

/** One quiet surface: border + the single card elevation. */
export function Card({ className = '', children }: { className?: string; children: ReactNode }) {
  return (
    <section className={`rounded-xl border border-border bg-card shadow-card ${className}`}>
      {children}
    </section>
  )
}

export interface PageHeaderProps {
  title: string
  subtitle?: string
  /** Primary action(s), aligned to the end edge in both directions. */
  actions?: ReactNode
  className?: string
}

/**
 * The one page title treatment. Every screen opens with it so the app has
 * a single, predictable hierarchy: 20px title, one quiet line of context,
 * actions on the far edge.
 */
export function PageHeader({ title, subtitle, actions, className = '' }: PageHeaderProps) {
  return (
    <header className={`flex flex-wrap items-start justify-between gap-3 ${className}`}>
      <div className="min-w-0">
        <h1 className="text-xl font-semibold leading-7 text-ink">{title}</h1>
        {subtitle ? <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  )
}

export interface EmptyStateProps {
  icon?: IconName
  title: string
  hint?: string
  action?: ReactNode
  className?: string
}

/** Empty screens are an invitation, not a mood: icon, sentence, one action. */
export function EmptyState({ icon = 'inventory', title, hint, action, className = '' }: EmptyStateProps) {
  return (
    <div className={`flex flex-col items-center justify-center px-6 py-14 text-center ${className}`}>
      <span className="grid h-11 w-11 place-items-center rounded-xl bg-slate-100 text-slate-400">
        <Icon name={icon} className="h-5 w-5" />
      </span>
      <p className="mt-3 text-sm font-semibold text-ink">{title}</p>
      {hint ? <p className="mt-1 max-w-sm text-sm leading-relaxed text-slate-500">{hint}</p> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  )
}

export interface SegmentedOption<T extends string> {
  value: T
  label: string
}

export interface SegmentedProps<T extends string> {
  options: ReadonlyArray<SegmentedOption<T>>
  value: T
  onChange: (value: T) => void
  disabled?: boolean
  /** Accessible group name (e.g. "Payment method"). */
  label: string
  className?: string
}

/**
 * Segmented control for mutually exclusive choices (payment method,
 * currency, status filters). One quiet track, the selected option lifted
 * with a card surface instead of a saturated block.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  disabled = false,
  label,
  className = '',
}: SegmentedProps<T>) {
  return (
    <div
      role="group"
      aria-label={label}
      className={`flex gap-1 rounded-lg bg-slate-100 p-1 ${className}`}
    >
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={`min-h-8 flex-1 rounded-md px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-60 ${
              active
                ? 'bg-card text-ink shadow-sm ring-1 ring-slate-900/5'
                : 'text-slate-600 hover:text-ink'
            }`}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/** Keyboard hint chip. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-md border border-border bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-slate-500">
      {children}
    </kbd>
  )
}

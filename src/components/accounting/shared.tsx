/**
 * Shared helpers for the accounting suite tabs: an async data hook that keeps
 * the raw error so each tab can map API error codes to localized messages,
 * date/period helpers, localized account-name helpers and small presentational
 * pieces reused across the seven tabs.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DependencyList,
  type ReactNode,
} from 'react'
import { CircleAlert, RefreshCw, TriangleAlert } from 'lucide-react'
import { ApiRequestError, type AccountType, type ChequeStatus } from '../../lib/api'
import { formatMoney, parseMoneyInput } from '../../lib/format'
import type { CurrencyCode } from '../../../shared/types'
import type { Lang } from '../../i18n/en'
import { fill } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Skeleton,
  type BadgeTone,
} from '../kit'

export type AccountingStrings = (typeof accountingStrings)['ar']

/* -------------------------------------------------------------------------- */
/*  Async data hook                                                            */
/* -------------------------------------------------------------------------- */

export interface AsyncDataState<T> {
  data: T | null
  loading: boolean
  error: unknown
  reload: () => Promise<void>
  setData: (data: T) => void
}

/**
 * Small loader with stale-response protection that preserves the original
 * error object (unlike `useLoad`, which stringifies it) so callers can map
 * server codes to localized messages.
 */
export function useAsyncData<T>(
  loader: () => Promise<T>,
  deps: DependencyList,
): AsyncDataState<T> {
  const [state, setState] = useState<{
    data: T | null
    loading: boolean
    error: unknown
  }>({ data: null, loading: true, error: null })
  const version = useRef(0)
  const loaderRef = useRef(loader)
  loaderRef.current = loader

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reload = useCallback(async () => {
    const v = ++version.current
    setState((prev) => ({ ...prev, loading: true, error: null }))
    try {
      const data = await loaderRef.current()
      if (v === version.current) setState({ data, loading: false, error: null })
    } catch (err) {
      if (v === version.current) {
        setState((prev) => ({ ...prev, loading: false, error: err }))
      }
    }
  }, deps)

  useEffect(() => {
    void reload()
    return () => {
      version.current++
    }
  }, [reload])

  const setData = useCallback((data: T) => {
    setState({ data, loading: false, error: null })
  }, [])

  return { ...state, reload, setData }
}

/* -------------------------------------------------------------------------- */
/*  Error mapping                                                              */
/* -------------------------------------------------------------------------- */

export function accountingErrorText(
  err: unknown,
  s: AccountingStrings,
  fallback?: string,
): string {
  if (err instanceof ApiRequestError) {
    const map = s.errors.codes as Record<string, string | undefined>
    const mapped = Object.prototype.hasOwnProperty.call(map, err.code) ? map[err.code] : undefined
    if (mapped) return mapped
    return err.message || fallback || s.errors.generic
  }
  if (err instanceof Error && err.message) return err.message
  return fallback || s.errors.generic
}

/* -------------------------------------------------------------------------- */
/*  Formatting / naming helpers                                                */
/* -------------------------------------------------------------------------- */

/** Localized name from an `{ nameAr, nameEn }` pair with fallback. */
export function localizedPair(
  pair: { nameAr?: string | null; nameEn?: string | null },
  lang: Lang,
  fallback = '',
): string {
  const ar = pair.nameAr?.trim() ?? ''
  const en = pair.nameEn?.trim() ?? ''
  return (lang === 'ar' ? ar || en : en || ar) || fallback
}

export function formatUsd(cents: number, lang: Lang): string {
  return formatMoney(cents, 'USD', lang)
}

/** Group/header accounts cannot receive journal lines or be edited in the tree. */
export function isGroupAccount(account: { isGroup?: boolean | null }): boolean {
  return account.isGroup === true
}

export function sourceTypeLabel(sourceType: string | null, s: AccountingStrings): string {
  if (!sourceType) return s.sourceTypes.manual
  const map = s.sourceTypes as Record<string, string>
  return Object.prototype.hasOwnProperty.call(map, sourceType) ? map[sourceType] : sourceType
}

export function partyTypeText(type: string | null | undefined, s: AccountingStrings): string {
  if (!type) return ''
  const map = s.partyTypes as Record<string, string>
  return Object.prototype.hasOwnProperty.call(map, type) ? map[type] : type
}

/** Party cell text for a journal line: "Customer: Name" or just the name. */
export function linePartyText(
  line: { partyType: string | null; partyName: string | null },
  s: AccountingStrings,
): string {
  const label = partyTypeText(line.partyType, s)
  const name = line.partyName?.trim() ?? ''
  if (label && name) return fill(s.journalDetail.partyPrefix, { type: label, name })
  return name || label
}

/* -------------------------------------------------------------------------- */
/*  Date helpers (local calendar dates as YYYY-MM-DD)                          */
/* -------------------------------------------------------------------------- */

export function todayIso(now: Date = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function firstOfMonthIso(now: Date = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  return `${year}-${month}-01`
}

export function currentPeriodValue(now: Date = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  return `${year}-${month}`
}

/** `YYYY-MM-DD` and a real calendar date. */
export function isIsoDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim())
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day)
  return (
    date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
  )
}

/** `YYYY-MM` real month. */
export function isIsoPeriod(text: string): boolean {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(text.trim())
  return match !== null
}

/* -------------------------------------------------------------------------- */
/*  Input parsing                                                              */
/* -------------------------------------------------------------------------- */

/** Major-unit USD text → integer cents (blank = 0, invalid/negative = null). */
export function parseUsdCentsText(text: string): number | null {
  const raw = (text ?? '').trim()
  if (!raw) return 0
  const cents = parseMoneyInput(raw, 'USD')
  if (!Number.isFinite(cents) || !Number.isSafeInteger(cents) || cents < 0) return null
  return cents
}

/** Major-unit text in `currency` → integer minor units (blank = 0, invalid = null). */
export function parseCurrencyMinorText(text: string, currency: CurrencyCode): number | null {
  const raw = (text ?? '').trim()
  if (!raw) return 0
  const minor = parseMoneyInput(raw, currency)
  if (!Number.isFinite(minor) || !Number.isSafeInteger(minor) || minor < 0) return null
  return minor
}

/* -------------------------------------------------------------------------- */
/*  Badge tones                                                                */
/* -------------------------------------------------------------------------- */

export const ACCOUNT_TYPE_TONE: Record<AccountType, BadgeTone> = {
  asset: 'info',
  liability: 'warning',
  equity: 'accent',
  revenue: 'success',
  expense: 'danger',
}

export const CHEQUE_STATUS_TONE: Record<ChequeStatus, BadgeTone> = {
  pending: 'info',
  deposited: 'brand',
  cleared: 'success',
  bounced: 'danger',
  cancelled: 'neutral',
}

/* -------------------------------------------------------------------------- */
/*  Small presentational pieces                                                */
/* -------------------------------------------------------------------------- */

export function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <div className="mb-3 flex items-center gap-2.5">
      <h3 className="font-display text-[13px] font-semibold text-ink">{children}</h3>
      <span className="h-px flex-1 bg-line" aria-hidden="true" />
    </div>
  )
}

export function InlineAlert({
  tone,
  icon,
  children,
  action,
  className,
}: {
  tone: 'danger' | 'warning' | 'success' | 'info'
  icon?: ReactNode
  children: ReactNode
  action?: ReactNode
  className?: string
}) {
  const tones: Record<'danger' | 'warning' | 'success' | 'info', string> = {
    danger: 'border-danger/30 bg-danger-soft text-danger',
    warning: 'border-warning/30 bg-warning-soft text-warning',
    success: 'border-success/30 bg-success-soft text-success',
    info: 'border-line bg-surface-2/60 text-ink',
  }
  return (
    <div
      role={tone === 'danger' || tone === 'warning' ? 'alert' : 'status'}
      className={
        'flex flex-wrap items-start justify-between gap-2.5 rounded-2xl border px-3.5 py-3 text-[12.5px] leading-6 ' +
        tones[tone] +
        (className ? ` ${className}` : '')
      }
    >
      <span className="flex min-w-0 flex-1 items-start gap-2">
        {icon ? <span className="mt-0.5 shrink-0">{icon}</span> : null}
        <span className="min-w-0">{children}</span>
      </span>
      {action ? <span className="shrink-0">{action}</span> : null}
    </div>
  )
}

export function LoadErrorCard({
  title,
  description,
  retryLabel,
  onRetry,
}: {
  title: string
  description?: string
  retryLabel: string
  onRetry: () => void
}) {
  return (
    <Card>
      <EmptyState
        icon={<TriangleAlert className="size-6" />}
        title={title}
        description={description}
        action={
          <Button
            variant="secondary"
            icon={<RefreshCw className="size-4" />}
            onClick={onRetry}
          >
            {retryLabel}
          </Button>
        }
      />
    </Card>
  )
}

export function RefreshErrorBanner({
  message,
  retryLabel,
  onRetry,
}: {
  message: string
  retryLabel: string
  onRetry: () => void
}) {
  return (
    <div
      role="alert"
      className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-2.5 text-[12px] text-danger"
    >
      <span className="inline-flex items-center gap-1.5">
        <CircleAlert className="size-4 shrink-0" />
        {message}
      </span>
      <Button
        variant="ghost"
        size="sm"
        icon={<RefreshCw className="size-3.5" />}
        onClick={onRetry}
        className="h-8 text-danger hover:bg-danger-soft"
      >
        {retryLabel}
      </Button>
    </div>
  )
}

export function TableSkeleton({ rows = 4, cols = 6 }: { rows?: number; cols?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, r) => (
        <tr key={r} className="border-t border-line/70">
          {Array.from({ length: cols }, (_, c) => (
            <td key={c} className="px-3 py-4">
              <Skeleton className={c === 0 ? 'h-4 w-28' : 'h-4 w-20'} />
            </td>
          ))}
        </tr>
      ))}
    </>
  )
}

export function TypeBadge({
  type,
  s,
}: {
  type: AccountType
  s: AccountingStrings
}) {
  return <Badge tone={ACCOUNT_TYPE_TONE[type]}>{s.accountTypes[type]}</Badge>
}

/** Small status pill used on the printable/report headers. */
export function BalancedBadge({
  balanced,
  s,
}: {
  balanced: boolean
  s: AccountingStrings
}) {
  return (
    <Badge tone={balanced ? 'success' : 'danger'} dot>
      {balanced ? s.reports.shared.balanced : s.reports.shared.unbalanced}
    </Badge>
  )
}

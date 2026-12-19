/**
 * Stocktakes page (v3, Feature 3 UI).
 *
 * Three views on one route:
 * - list: every session with status, progress, category and creator, plus
 *   summary stat cards and the "new stocktake" modal.
 * - counting: barcode/SKU scan box (auto-focused, accepts hardware scanners),
 *   searchable items table with − / input / + / set-0 / clear controls, and
 *   review / cancel actions. Blind sessions never render expected quantities
 *   or variances while counting.
 * - result (completed / cancelled): read-only summary, totals and variance
 *   table (completed) or the counted snapshot (cancelled).
 *
 * All stocktake mutations are serialized through one promise queue so each
 * full-detail response reflects every earlier write and can be applied
 * directly without stale-response races.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  CalendarDays,
  CheckCircle2,
  CircleAlert,
  CircleSlash,
  ClipboardCheck,
  ClipboardList,
  ClipboardPlus,
  Eraser,
  Eye,
  EyeOff,
  FolderOpen,
  Minus,
  Plus,
  RefreshCw,
  ScanBarcode,
  Search,
  TrendingUp,
  TriangleAlert,
  UserRound,
  Warehouse,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  ApiRequestError,
  newClientRequestId,
  stocktakesApi,
  type CategorySummary,
  type StocktakeDetailDto,
  type StocktakeItemDto,
  type StocktakeStatus,
  type StocktakeSummaryDto,
} from '../lib/api'
import { cn } from '../lib/cn'
import { UNIT_LABELS } from '../lib/constants'
import {
  formatDateTime,
  formatNumber,
  formatProductCount,
  formatQty,
  formatSignedMoney,
  normalizeDigits,
} from '../lib/format'
import { CategoryIcon } from '../lib/icons'
import { navigate } from '../lib/router'
import { useAppStore } from '../store/useAppStore'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import stocktakesStrings from '../i18n/v2/stocktakes'
import { Badge, type BadgeTone } from '../components/kit/Badge'
import { Button } from '../components/kit/Button'
import { Card } from '../components/kit/Card'
import { ConfirmDialog } from '../components/kit/ConfirmDialog'
import { EmptyState } from '../components/kit/EmptyState'
import { Field } from '../components/kit/Field'
import { Input } from '../components/kit/Input'
import { Modal } from '../components/kit/Modal'
import { PageHeader } from '../components/kit/PageHeader'
import { Segmented } from '../components/kit/Segmented'
import { Select } from '../components/kit/Select'
import { Skeleton } from '../components/kit/Skeleton'
import { StatCard } from '../components/kit/StatCard'
import { Switch } from '../components/kit/Switch'
import { Textarea } from '../components/kit/Textarea'

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

type Lang = 'ar' | 'en'
type StocktakesText = (typeof stocktakesStrings)['ar']
type ItemFilter = 'all' | 'uncounted' | 'counted'
type ResultFilter = 'all' | 'diff'

const STATUS_TONE: Record<StocktakeStatus, BadgeTone> = {
  counting: 'info',
  completed: 'success',
  cancelled: 'neutral',
}

const NOTE_MAX = 500

function localizedName(
  pair: { nameAr?: string | null; nameEn?: string | null },
  lang: Lang,
  fallback = '',
): string {
  const ar = pair.nameAr?.trim() ?? ''
  const en = pair.nameEn?.trim() ?? ''
  return (lang === 'ar' ? ar || en : en || ar) || fallback
}

function categoryLabel(
  pair: { nameAr: string | null; nameEn: string | null },
  lang: Lang,
  fallback = '',
): string {
  const ar = pair.nameAr?.trim() ?? ''
  const en = pair.nameEn?.trim() ?? ''
  return (lang === 'ar' ? ar || en : en || ar) || fallback
}

function categoryNameOf(
  session: StocktakeSummaryDto,
  lang: Lang,
  fallback: string,
): string {
  return categoryLabel(
    { nameAr: session.categoryName, nameEn: session.categoryNameEn },
    lang,
    fallback,
  )
}

/** Tint derived from the category colour stored in the database. */
function categorySoft(color: string | null | undefined, percent = 14): string {
  return `color-mix(in srgb, ${color || 'var(--brand)'} ${percent}%, transparent)`
}

/** Category colour that stays legible on both light and dark surfaces. */
function categoryInk(color: string | null | undefined): string {
  return color ? `color-mix(in srgb, ${color} 72%, var(--ink))` : 'var(--brand)'
}

function percentOf(counted: number, total: number): number {
  if (!Number.isFinite(counted) || !Number.isFinite(total) || total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((counted / total) * 100)))
}

function parseNonNegInt(raw: string): number | null {
  const text = normalizeDigits(raw ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

/** Signed quantity text with an explicit `+` for positive values. */
function signedQty(value: number, lang: Lang): string {
  const safe = Number.isFinite(value) ? value : 0
  const text = formatNumber(Math.abs(safe), 0, 0, lang)
  if (safe > 0) return `+${text}`
  if (safe < 0) return `-${text}`
  return text
}

function varianceTone(value: number | null): string {
  if (value === null || value === 0) return 'text-muted'
  return value > 0 ? 'text-success' : 'text-danger'
}

function dateTimeText(value: string | null, lang: Lang): string {
  if (!value) return '—'
  return formatDateTime(value, lang) || '—'
}

function apiErrorText(
  err: unknown,
  s: StocktakesText,
  fallback?: string,
): string {
  if (err instanceof ApiRequestError) {
    switch (err.code) {
      case 'STOCKTAKE_NOT_FOUND':
        return s.errors.stocktakeNotFound
      case 'STOCKTAKE_NOT_OPEN':
        return s.errors.stocktakeNotOpen
      case 'PRODUCT_NOT_FOUND':
        return s.errors.productNotFound
      case 'ITEM_NOT_FOUND':
        return s.errors.itemNotFound
      case 'CATEGORY_NOT_FOUND':
        return s.errors.categoryNotFound
      case 'VALIDATION_ERROR':
        return s.errors.validation
      case 'FORBIDDEN':
        return s.errors.forbidden
      case 'NETWORK_ERROR':
        return s.errors.network
      default:
        return err.message || fallback || s.errors.generic
    }
  }
  if (err instanceof Error && err.message) return err.message
  return fallback || s.errors.generic
}

/* -------------------------------------------------------------------------- */
/*  Small presentational pieces                                                */
/* -------------------------------------------------------------------------- */

function StatusBadge({ status, s }: { status: StocktakeStatus; s: StocktakesText }) {
  return (
    <Badge tone={STATUS_TONE[status]} dot>
      {s.status[status]}
    </Badge>
  )
}

function BlindBadge({ s }: { s: StocktakesText }) {
  return (
    <Badge tone="accent" className="gap-1">
      <EyeOff className="size-3" />
      {s.list.blindBadge}
    </Badge>
  )
}

function ProgressBar({ percent, className }: { percent: number; className?: string }) {
  const safe = Number.isFinite(percent)
    ? Math.max(0, Math.min(100, Math.round(percent)))
    : 0
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={safe}
      className={cn('h-2 w-full overflow-hidden rounded-full bg-surface-2', className)}
    >
      <div
        className="h-full rounded-full bg-brand transition-[width] duration-300"
        style={{ width: `${safe}%` }}
      />
    </div>
  )
}

function InlineAlert({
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
      className={cn(
        'flex flex-wrap items-start justify-between gap-2.5 rounded-2xl border px-3.5 py-3 text-[12.5px] leading-6',
        tones[tone],
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 items-start gap-2">
        {icon ? <span className="mt-0.5 shrink-0">{icon}</span> : null}
        <span className="min-w-0">{children}</span>
      </span>
      {action ? <span className="shrink-0">{action}</span> : null}
    </div>
  )
}

function SummaryTile({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-[104px] rounded-xl border border-line bg-surface px-3 py-1.5 text-center">
      <p className="whitespace-nowrap text-[10.5px] text-muted">{label}</p>
      <p className="mt-0.5 whitespace-nowrap font-display text-[15px] font-semibold leading-6">
        {value}
      </p>
    </div>
  )
}

function ProductIdentity({ item, lang }: { item: StocktakeItemDto; lang: Lang }) {
  const name = localizedName(item, lang, item.sku)
  return (
    <div className="flex items-center gap-3">
      <span
        className="flex size-10 shrink-0 items-center justify-center rounded-[13px]"
        style={{
          backgroundColor: categorySoft(item.categoryColor, 14),
          color: categoryInk(item.categoryColor),
        }}
        aria-hidden="true"
      >
        <CategoryIcon name={item.categoryIcon} className="size-[19px]" />
      </span>
      <div className="min-w-0">
        <p
          className="max-w-[280px] truncate text-[13px] font-medium text-ink"
          title={name}
        >
          {name}
        </p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-4 text-muted">
          <span dir="ltr" className="num">
            {item.sku}
          </span>
          <span className="opacity-50" aria-hidden="true">
            ·
          </span>
          <span>{tr(UNIT_LABELS[item.unit], lang)}</span>
        </p>
        {item.note ? (
          <p
            className="mt-0.5 max-w-[280px] truncate text-[10.5px] text-muted"
            title={item.note}
          >
            {item.note}
          </p>
        ) : null}
      </div>
    </div>
  )
}

function ListSkeleton() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 xl:gap-4">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-[108px] rounded-[20px]" />
        ))}
      </div>
      <Card className="p-4 sm:p-5">
        <Skeleton className="h-5 w-40" />
        <div className="mt-4 space-y-2.5">
          {[0, 1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-14 rounded-xl" />
          ))}
        </div>
      </Card>
    </div>
  )
}

function DetailSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-48 rounded-[20px]" />
      <Skeleton className="h-32 rounded-[20px]" />
      <Skeleton className="h-80 rounded-[20px]" />
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Create session modal                                                       */
/* -------------------------------------------------------------------------- */

function CreateSessionModal({
  open,
  onClose,
  onCreated,
  categories,
  s,
  lang,
}: {
  open: boolean
  onClose: () => void
  onCreated: (detail: StocktakeDetailDto) => void
  categories: CategorySummary[]
  s: StocktakesText
  lang: Lang
}) {
  const [name, setName] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [blind, setBlind] = useState(true)
  const [note, setNote] = useState('')
  const [nameError, setNameError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  // Stable per-modal-mount idempotency key: retries replay the same session.
  const [reqId] = useState(() => newClientRequestId())
  const nameRef = useRef<HTMLInputElement>(null)

  const sortedCategories = useMemo(
    () =>
      [...categories].sort((a, b) =>
        categoryLabel(a, lang, `#${a.id}`).localeCompare(
          categoryLabel(b, lang, `#${b.id}`),
          lang === 'ar' ? 'ar' : 'en',
        ),
      ),
    [categories, lang],
  )

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (creating) return
    const trimmed = name.trim()
    if (!trimmed) {
      setNameError(s.create.nameRequired)
      nameRef.current?.focus()
      return
    }
    if (trimmed.length > 120) {
      setNameError(s.create.nameTooLong)
      nameRef.current?.focus()
      return
    }
    setNameError(null)
    setError(null)
    setCreating(true)
    let created: StocktakeDetailDto | null = null
    try {
      created = await stocktakesApi.create({
        clientRequestId: reqId,
        name: trimmed,
        categoryId: categoryId ? Number(categoryId) : undefined,
        blindCount: blind,
        note: note.trim() || undefined,
      })
    } catch (err) {
      setError(apiErrorText(err, s, s.create.failed))
    } finally {
      setCreating(false)
    }
    if (created) onCreated(created)
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!creating) onClose()
      }}
      size="lg"
      title={s.create.title}
      description={s.create.description}
      icon={<ClipboardPlus className="size-5" />}
      dismissible={!creating}
      closeLabel={s.create.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={creating}>
            {s.create.cancel}
          </Button>
          <Button
            type="submit"
            form="stocktake-create-form"
            loading={creating}
            icon={<Plus className="size-4" />}
          >
            {s.create.submit}
          </Button>
        </>
      }
    >
      <form
        id="stocktake-create-form"
        onSubmit={handleSubmit}
        className="space-y-4"
        noValidate
      >
        {error ? (
          <InlineAlert tone="danger" icon={<CircleAlert className="size-4" />}>
            {error}
          </InlineAlert>
        ) : null}
        <Field
          label={s.create.name}
          required
          error={nameError}
          htmlFor="stocktake-name"
        >
          <Input
            id="stocktake-name"
            ref={nameRef}
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              if (nameError) setNameError(null)
            }}
            placeholder={s.create.namePlaceholder}
            maxLength={120}
            invalid={!!nameError}
            disabled={creating}
            autoComplete="off"
            data-autofocus
          />
        </Field>
        <Field
          label={s.create.category}
          hint={s.create.categoryHint}
          htmlFor="stocktake-category"
        >
          <Select
            id="stocktake-category"
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
            disabled={creating}
          >
            <option value="">{s.create.allCategories}</option>
            {sortedCategories.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {categoryLabel(c, lang, `#${c.id}`)}
              </option>
            ))}
          </Select>
        </Field>
        <div className="flex items-start justify-between gap-4 rounded-2xl border border-line bg-surface-2/50 p-4">
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
              <EyeOff className="size-4 shrink-0 text-brand" />
              {s.create.blindTitle}
            </p>
            <p className="mt-1 text-[11.5px] leading-5 text-muted">{s.create.blindHint}</p>
          </div>
          <Switch
            id="stocktake-blind"
            checked={blind}
            onChange={setBlind}
            disabled={creating}
            label={s.create.blindTitle}
          />
        </div>
        <Field
          label={s.create.note}
          htmlFor="stocktake-note"
          hint={fill(s.create.noteCounter, { count: note.length, max: NOTE_MAX })}
        >
          <Textarea
            id="stocktake-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={s.create.notePlaceholder}
            maxLength={NOTE_MAX}
            disabled={creating}
            rows={3}
          />
        </Field>
      </form>
    </Modal>
  )
}

/* -------------------------------------------------------------------------- */
/*  Review & approve modal                                                     */
/* -------------------------------------------------------------------------- */

function ReviewModal({
  open,
  onClose,
  session,
  items,
  s,
  lang,
  completing,
  error,
  onConfirm,
}: {
  open: boolean
  onClose: () => void
  session: StocktakeSummaryDto
  items: StocktakeItemDto[]
  s: StocktakesText
  lang: Lang
  completing: boolean
  error: string | null
  onConfirm: () => void
}) {
  const blind = session.blindCount
  const locale = lang === 'ar' ? 'ar' : 'en'
  const counted = items
    .filter((item) => item.countedQty !== null)
    .sort((a, b) =>
      localizedName(a, lang, a.sku).localeCompare(localizedName(b, lang, b.sku), locale),
    )
  const uncounted = items.length - counted.length
  const differenceCount = counted.filter((item) => (item.variance ?? 0) !== 0).length
  const totalVariance = counted.reduce(
    (sum, item) => sum + (item.varianceValueUsdCents ?? 0),
    0,
  )

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!completing) onClose()
      }}
      size="xl"
      title={s.review.title}
      description={s.review.description}
      icon={<ClipboardCheck className="size-5" />}
      dismissible={!completing}
      closeLabel={s.review.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={completing}>
            {s.review.close}
          </Button>
          <Button
            icon={<CheckCircle2 className="size-4" />}
            loading={completing}
            disabled={counted.length === 0}
            onClick={onConfirm}
          >
            {s.review.confirm}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2/50 px-4 py-3">
          <div className="min-w-0">
            <p
              className="truncate font-display text-[15px] font-semibold text-ink"
              title={session.name}
            >
              {session.name}
            </p>
            <p className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
              <span>{categoryNameOf(session, lang, s.list.noCategory)}</span>
              {session.blindCount ? <BlindBadge s={s} /> : null}
            </p>
          </div>
          <div className="flex flex-wrap items-stretch gap-2">
            <SummaryTile
              label={s.review.countedItems}
              value={
                <span className="num text-ink">
                  {formatNumber(counted.length, 0, 0, lang)}
                </span>
              }
            />
            <SummaryTile
              label={s.review.uncountedItems}
              value={
                <span className="num text-muted">
                  {formatNumber(uncounted, 0, 0, lang)}
                </span>
              }
            />
            {!blind ? (
              <SummaryTile
                label={s.review.netVariance}
                value={
                  <span
                    className={cn(
                      'num',
                      varianceTone(totalVariance === 0 ? null : totalVariance),
                    )}
                  >
                    {formatSignedMoney(totalVariance, 'USD', lang)}
                  </span>
                }
              />
            ) : null}
          </div>
        </div>

        {blind ? (
          <InlineAlert tone="info" icon={<EyeOff className="size-4" />}>
            {s.review.blindNotice}
          </InlineAlert>
        ) : null}

        {error ? (
          <InlineAlert tone="danger" icon={<CircleAlert className="size-4" />}>
            {error}
          </InlineAlert>
        ) : null}

        {counted.length === 0 ? (
          <InlineAlert tone="warning" icon={<TriangleAlert className="size-4" />}>
            {s.review.noCounted}
          </InlineAlert>
        ) : (
          <>
            {!blind && differenceCount === 0 ? (
              <InlineAlert tone="info" icon={<CheckCircle2 className="size-4" />}>
                {s.review.noChanges}
              </InlineAlert>
            ) : null}
            <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
              <table className="w-full min-w-[560px] text-start">
                <thead>
                  <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                    <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                      {s.review.thProduct}
                    </th>
                    {!blind ? (
                      <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                        {s.review.thExpected}
                      </th>
                    ) : null}
                    <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                      {s.review.thCounted}
                    </th>
                    {!blind ? (
                      <>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                          {s.review.thVariance}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-end font-medium">
                          {s.review.thVarianceValue}
                        </th>
                      </>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {counted.map((item) => {
                    const name = localizedName(item, lang, item.sku)
                    const variance = item.variance
                    return (
                      <tr key={item.id} className="border-t border-line/70">
                        <td className="px-3.5 py-2.5 align-middle">
                          <p
                            className="max-w-[280px] truncate text-[12.5px] font-medium text-ink"
                            title={name}
                          >
                            {name}
                          </p>
                          <p className="num mt-0.5 text-[10.5px] text-muted" dir="ltr">
                            {item.sku}
                          </p>
                        </td>
                        {!blind ? (
                          <td className="num px-3.5 py-2.5 text-center align-middle text-[13px] text-ink">
                            {formatQty(item.expectedQty, lang)}
                          </td>
                        ) : null}
                        <td className="px-3.5 py-2.5 text-center align-middle">
                          <span className="num inline-flex min-w-9 items-center justify-center rounded-lg bg-brand-soft px-2 py-0.5 text-[12.5px] font-semibold text-brand">
                            {formatQty(item.countedQty ?? 0, lang)}
                          </span>
                        </td>
                        {!blind ? (
                          <>
                            <td
                              className={cn(
                                'num px-3.5 py-2.5 text-center align-middle text-[13px] font-semibold',
                                varianceTone(variance),
                              )}
                              dir="ltr"
                            >
                              {variance === null ? '—' : signedQty(variance, lang)}
                            </td>
                            <td
                              className={cn(
                                'num px-3.5 py-2.5 text-end align-middle text-[12.5px] font-medium',
                                varianceTone(variance),
                              )}
                              dir="ltr"
                            >
                              {variance === null
                                ? '—'
                                : formatSignedMoney(
                                    item.varianceValueUsdCents ?? 0,
                                    'USD',
                                    lang,
                                  )}
                            </td>
                          </>
                        ) : null}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}

        {uncounted > 0 ? (
          <p className="rounded-2xl border border-line bg-surface-2/40 px-3.5 py-2.5 text-[12px] leading-6 text-muted">
            {fill(s.review.uncountedNote, {
              count: formatProductCount(uncounted, lang),
            })}
          </p>
        ) : null}
      </div>
    </Modal>
  )
}

/* -------------------------------------------------------------------------- */
/*  Page                                                                       */
/* -------------------------------------------------------------------------- */

export function StocktakesPage() {
  const { lang } = useI18n()
  const s = tr(stocktakesStrings, lang)
  const categories = useAppStore((st) => st.categories)
  const bumpData = useAppStore((st) => st.bumpData)

  /* ----------------------------- list state ----------------------------- */
  const [sessions, setSessions] = useState<StocktakeSummaryDto[] | null>(null)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<unknown>(null)
  const listSeq = useRef(0)

  const loadList = useCallback(async () => {
    const seq = ++listSeq.current
    setListLoading(true)
    setListError(null)
    try {
      const rows = await stocktakesApi.list()
      if (seq !== listSeq.current) return
      setSessions(rows)
    } catch (err) {
      if (seq !== listSeq.current) return
      setListError(err)
    } finally {
      if (seq === listSeq.current) setListLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadList()
    return () => {
      listSeq.current++
    }
  }, [loadList])

  /* ---------------------------- detail state ---------------------------- */
  const [activeId, setActiveId] = useState<number | null>(null)
  const [detail, setDetail] = useState<StocktakeDetailDto | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<unknown>(null)
  const detailLoadSeq = useRef(0)
  /** Bumped whenever the viewed session changes; stale mutation responses are ignored. */
  const viewGenRef = useRef(0)
  /** Serializes stocktake mutations so responses apply in write order. */
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())

  function runSerial<T>(task: () => Promise<T>): Promise<T> {
    const run = queueRef.current.then(task, task)
    queueRef.current = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const loadDetail = useCallback(async (id: number) => {
    const seq = ++detailLoadSeq.current
    setDetailLoading(true)
    setDetailError(null)
    try {
      const res = await stocktakesApi.get(id)
      if (seq !== detailLoadSeq.current) return
      setDetail(res)
      setDetailError(null)
      setDetailLoading(false)
    } catch (err) {
      if (seq !== detailLoadSeq.current) return
      setDetailError(err)
      setDetailLoading(false)
    }
  }, [])

  /* --------------------------- counting UI state ------------------------ */
  const [itemQuery, setItemQuery] = useState('')
  const [itemFilter, setItemFilter] = useState<ItemFilter>('all')
  const [completedFilter, setCompletedFilter] = useState<ResultFilter>('all')
  const [drafts, setDrafts] = useState<Record<number, string>>({})
  const [pendingItems, setPendingItems] = useState<Record<number, boolean>>({})
  const pendingRef = useRef<Set<number>>(new Set())
  const escapeDraftRef = useRef<number | null>(null)
  const [scanCode, setScanCode] = useState('')
  const scanCodeRef = useRef('')
  const [scanning, setScanning] = useState(false)
  const scanInputRef = useRef<HTMLInputElement>(null)

  /* ------------------------------ modals -------------------------------- */
  const [createOpen, setCreateOpen] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [completing, setCompleting] = useState(false)
  const [completeError, setCompleteError] = useState<string | null>(null)
  const [completeReqId, setCompleteReqId] = useState(() => newClientRequestId())
  const [cancelOpen, setCancelOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  /* ---------------------------- shared helpers -------------------------- */
  function clearDraftsFor(id: number) {
    setDrafts((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  function clearAllDrafts() {
    setDrafts({})
  }

  function setItemPending(id: number, on: boolean) {
    if (on) pendingRef.current.add(id)
    else pendingRef.current.delete(id)
    setPendingItems((prev) => {
      const next = { ...prev }
      if (on) next[id] = true
      else delete next[id]
      return next
    })
  }

  function resetDetailUi() {
    viewGenRef.current += 1
    detailLoadSeq.current += 1
    pendingRef.current.clear()
    escapeDraftRef.current = null
    scanCodeRef.current = ''
    setItemQuery('')
    setItemFilter('all')
    clearAllDrafts()
    setPendingItems({})
    setScanCode('')
    setScanning(false)
    setReviewOpen(false)
    setCompleting(false)
    setCompleteError(null)
    setCompleteReqId(newClientRequestId())
    setCancelOpen(false)
    setCancelling(false)
    setCompletedFilter('all')
  }

  function openSession(id: number) {
    resetDetailUi()
    setActiveId(id)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    void loadDetail(id)
  }

  function backToList() {
    resetDetailUi()
    setActiveId(null)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(false)
    void loadList()
  }

  function handleCreated(created: StocktakeDetailDto) {
    setCreateOpen(false)
    toast.success(s.create.createdToast)
    resetDetailUi()
    setSessions((prev) => [
      created.session,
      ...(prev ?? []).filter((row) => row.id !== created.session.id),
    ])
    setActiveId(created.session.id)
    setDetail(created)
    setDetailError(null)
    setDetailLoading(false)
    void loadList()
  }

  /* --------------------------- error handling --------------------------- */
  function handleMutationError(err: unknown, sessionId: number, fallback: string) {
    if (err instanceof ApiRequestError) {
      if (err.code === 'STOCKTAKE_NOT_OPEN') {
        toast.error(s.errors.stocktakeNotOpen)
        void loadDetail(sessionId)
        void loadList()
        return
      }
      if (err.code === 'STOCKTAKE_NOT_FOUND') {
        toast.error(s.errors.stocktakeNotFound)
        backToList()
        return
      }
    }
    toast.error(apiErrorText(err, s, fallback))
  }

  /* ------------------------------ scanning ------------------------------ */
  function focusScan() {
    requestAnimationFrame(() => {
      const el = scanInputRef.current
      if (el && !el.disabled) el.focus({ preventScroll: true })
    })
  }

  useEffect(() => {
    if (activeId === null || detail?.session.status !== 'counting') return
    const timer = window.setTimeout(() => {
      if (reviewOpen || cancelOpen || createOpen) return
      const el = scanInputRef.current
      if (el && !el.disabled) el.focus({ preventScroll: true })
    }, 80)
    return () => window.clearTimeout(timer)
  }, [activeId, detail?.session.id, detail?.session.status, reviewOpen, cancelOpen, createOpen])

  async function handleScanSubmit(e: FormEvent) {
    e.preventDefault()
    if (scanning) return
    const session = detail?.session
    if (!session || session.status !== 'counting') return
    const code = scanCodeRef.current.trim()
    if (!code) {
      focusScan()
      return
    }
    const gen = viewGenRef.current
    let selectForCorrection = false
    setScanning(true)
    try {
      const res = await runSerial(() => stocktakesApi.scan(session.id, code))
      if (gen !== viewGenRef.current) return
      const { scanned, ...nextDetail } = res
      setDetail(nextDetail)
      scanCodeRef.current = ''
      setScanCode('')
      if (scanned) {
        const name = localizedName(
          { nameAr: scanned.nameAr, nameEn: scanned.nameEn },
          lang,
          scanned.sku,
        )
        toast.success(
          fill(s.scan.success, {
            name,
            qty: formatNumber(scanned.countedQty, 0, 0, lang),
          }),
        )
      } else {
        toast.success(s.scan.recorded)
      }
    } catch (err) {
      if (gen !== viewGenRef.current) return
      if (err instanceof ApiRequestError && err.code === 'PRODUCT_NOT_FOUND') {
        selectForCorrection = true
        toast.error(s.scan.notFound)
        requestAnimationFrame(() => {
          const el = scanInputRef.current
          if (el) {
            el.focus()
            el.select()
          }
        })
      } else {
        handleMutationError(err, session.id, s.errors.generic)
      }
    } finally {
      setScanning(false)
      if (gen === viewGenRef.current && !selectForCorrection) focusScan()
    }
  }

  /* --------------------------- item counting ---------------------------- */
  async function patchItem(item: StocktakeItemDto, countedQty: number | null) {
    const session = detail?.session
    if (!session || session.status !== 'counting') return
    if (pendingRef.current.has(item.id)) return
    const gen = viewGenRef.current
    setItemPending(item.id, true)
    try {
      const res = await runSerial(() =>
        stocktakesApi.setItem(session.id, item.id, { countedQty }),
      )
      if (gen !== viewGenRef.current) return
      setDetail(res)
      clearDraftsFor(item.id)
    } catch (err) {
      if (gen !== viewGenRef.current) return
      clearDraftsFor(item.id)
      handleMutationError(err, session.id, s.items.updateFailed)
    } finally {
      setItemPending(item.id, false)
    }
  }

  function commitDraft(item: StocktakeItemDto) {
    if (escapeDraftRef.current === item.id) {
      escapeDraftRef.current = null
      return
    }
    const raw = drafts[item.id]
    if (raw === undefined) return
    const trimmed = raw.trim()
    if (trimmed === '') {
      // Blank reverts to the last saved count; "Clear" is the explicit unset.
      clearDraftsFor(item.id)
      return
    }
    const parsed = parseNonNegInt(raw)
    if (parsed === null) {
      toast.error(s.items.invalidQty)
      clearDraftsFor(item.id)
      return
    }
    if (parsed === item.countedQty) {
      clearDraftsFor(item.id)
      return
    }
    if (pendingRef.current.has(item.id)) return
    void patchItem(item, parsed)
  }

  /* --------------------------- complete / cancel ------------------------ */
  function openReview() {
    setCompleteReqId(newClientRequestId())
    setCompleteError(null)
    setReviewOpen(true)
  }

  async function confirmComplete() {
    const session = detail?.session
    if (!session || completing || session.countedCount === 0) return
    const gen = viewGenRef.current
    setCompleting(true)
    setCompleteError(null)
    try {
      const res = await runSerial(() =>
        stocktakesApi.complete(session.id, completeReqId),
      )
      if (gen !== viewGenRef.current) return
      resetDetailUi()
      setDetail({ session: res.session, items: res.items })
      setDetailError(null)
      toast.success(s.review.completedToast)
      bumpData()
      void loadList()
    } catch (err) {
      if (gen !== viewGenRef.current) return
      if (
        err instanceof ApiRequestError &&
        (err.code === 'STOCKTAKE_NOT_OPEN' || err.code === 'STOCKTAKE_NOT_FOUND')
      ) {
        setReviewOpen(false)
        setCompleting(false)
        handleMutationError(err, session.id, s.review.approveFailed)
        return
      }
      const message = apiErrorText(err, s, s.review.approveFailed)
      setCompleteError(message)
      setCompleting(false)
      toast.error(message)
    }
  }

  async function confirmCancel() {
    const session = detail?.session
    if (!session || cancelling) return
    const gen = viewGenRef.current
    setCancelling(true)
    try {
      const res = await runSerial(() => stocktakesApi.cancel(session.id))
      if (gen !== viewGenRef.current) return
      resetDetailUi()
      setDetail(res)
      setDetailError(null)
      toast.success(s.cancelDialog.cancelledToast)
      void loadList()
    } catch (err) {
      if (gen !== viewGenRef.current) return
      setCancelling(false)
      if (
        err instanceof ApiRequestError &&
        (err.code === 'STOCKTAKE_NOT_OPEN' || err.code === 'STOCKTAKE_NOT_FOUND')
      ) {
        setCancelOpen(false)
        handleMutationError(err, session.id, s.cancelDialog.failed)
        return
      }
      toast.error(apiErrorText(err, s, s.cancelDialog.failed))
    }
  }

  /* ------------------------------ derived ------------------------------- */
  const stats = useMemo(() => {
    const rows = sessions ?? []
    let counting = 0
    let completed = 0
    for (const row of rows) {
      if (row.status === 'counting') counting += 1
      else if (row.status === 'completed') completed += 1
    }
    return { total: rows.length, counting, completed }
  }, [sessions])

  const filteredItems = useMemo(() => {
    const items = detail?.items ?? []
    const q = itemQuery.trim().toLowerCase()
    return items.filter((item) => {
      if (itemFilter === 'counted' && item.countedQty === null) return false
      if (itemFilter === 'uncounted' && item.countedQty !== null) return false
      if (!q) return true
      const haystack = [item.nameAr ?? '', item.nameEn ?? '', item.sku]
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [detail?.items, itemFilter, itemQuery])

  const showListSkeleton = sessions === null && listLoading
  const listErrorText = listError !== null ? apiErrorText(listError, s) : null
  const detailErrorText = detailError !== null ? apiErrorText(detailError, s) : null
  const pendingCount = Object.keys(pendingItems).length
  const detailBusy = scanning || completing || cancelling || pendingCount > 0

  const session = detail?.session ?? null
  const blindActive = session !== null && session.blindCount && session.status === 'counting'
  const countedItems = useMemo(
    () => (detail ? detail.items.filter((item) => item.countedQty !== null) : []),
    [detail],
  )
  const uncountedCount = detail ? detail.items.length - countedItems.length : 0
  const differenceCount = countedItems.filter((item) => (item.variance ?? 0) !== 0).length
  const totalVarianceValue = countedItems.reduce(
    (sum, item) => sum + (item.varianceValueUsdCents ?? 0),
    0,
  )

  /* ------------------------------- list view ---------------------------- */
  function renderList() {
    return (
      <>
        <PageHeader
          title={s.title}
          description={s.subtitle}
          actions={
            <>
              <Button
                icon={<Plus className="size-4" />}
                onClick={() => setCreateOpen(true)}
              >
                {s.newSession}
              </Button>
              <Button
                variant="secondary"
                icon={
                  <RefreshCw className={cn('size-4', listLoading && 'animate-spin')} />
                }
                onClick={() => void loadList()}
                disabled={listLoading}
              >
                {s.refresh}
              </Button>
            </>
          }
        />

        {listErrorText !== null && sessions !== null ? (
          <InlineAlert
            tone="danger"
            className="mb-4"
            icon={<CircleAlert className="size-4" />}
            action={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadList()}
                disabled={listLoading}
              >
                {s.retry}
              </Button>
            }
          >
            <strong className="font-semibold">{s.list.refreshErrorTitle}</strong> —{' '}
            {listErrorText} <span className="opacity-80">{s.list.refreshErrorHint}</span>
          </InlineAlert>
        ) : null}

        {showListSkeleton ? (
          <ListSkeleton />
        ) : sessions === null ? (
          <Card>
            <EmptyState
              icon={<TriangleAlert className="size-6" />}
              title={s.list.loadErrorTitle}
              description={listErrorText ?? undefined}
              action={
                <Button
                  variant="secondary"
                  icon={<RefreshCw className="size-4" />}
                  onClick={() => void loadList()}
                  disabled={listLoading}
                >
                  {s.retry}
                </Button>
              }
            />
          </Card>
        ) : (
          <>
            <div className="stagger-children grid grid-cols-1 gap-3 sm:grid-cols-3 xl:gap-4">
              <StatCard
                label={s.list.statsTotal}
                countValue={stats.total}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<ClipboardList className="size-5" />}
                tone="brand"
                loading={listLoading && sessions.length === 0}
                hint={s.list.statsTotalHint}
              />
              <StatCard
                label={s.list.statsCounting}
                countValue={stats.counting}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<ScanBarcode className="size-5" />}
                tone="info"
                loading={listLoading && sessions.length === 0}
                hint={s.list.statsCountingHint}
              />
              <StatCard
                label={s.list.statsCompleted}
                countValue={stats.completed}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<CheckCircle2 className="size-5" />}
                tone="success"
                loading={listLoading && sessions.length === 0}
                hint={s.list.statsCompletedHint}
              />
            </div>

            <Card className="mt-4 overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line px-4 py-4 sm:px-5">
                <div className="flex items-center gap-2">
                  <h2 className="font-display text-[16px] font-semibold text-ink">
                    {s.list.title}
                  </h2>
                  <Badge tone="neutral" className="num">
                    {formatNumber(sessions.length, 0, 0, lang)}
                  </Badge>
                </div>
              </div>

              {sessions.length === 0 ? (
                <EmptyState
                  icon={<ClipboardCheck className="size-6" />}
                  title={s.list.emptyTitle}
                  description={s.list.emptyDescription}
                  action={
                    <Button
                      icon={<Plus className="size-4" />}
                      onClick={() => setCreateOpen(true)}
                    >
                      {s.list.emptyCta}
                    </Button>
                  }
                />
              ) : (
                <div className="thin-scroll overflow-x-auto">
                  <table className="w-full min-w-[980px] text-start">
                    <thead>
                      <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                          {s.list.thSession}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                          {s.list.thCategory}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                          {s.list.thStatus}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                          {s.list.thProgress}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                          {s.list.thCreatedBy}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                          {s.list.thDate}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-end font-medium">
                          {s.list.thActions}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {sessions.map((row) => {
                        const percent = percentOf(row.countedCount, row.itemCount)
                        const catName = categoryNameOf(row, lang, s.list.noCategory)
                        return (
                          <tr
                            key={row.id}
                            tabIndex={0}
                            onClick={() => openSession(row.id)}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                openSession(row.id)
                              }
                            }}
                            className="cursor-pointer border-t border-line/70 transition-colors hover:bg-surface-2/60 focus-visible:bg-surface-2/70"
                          >
                            <td className="px-3.5 py-3 align-middle">
                              <div className="flex min-w-0 flex-col gap-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <p
                                    className="max-w-[260px] truncate text-[13px] font-semibold text-ink"
                                    title={row.name}
                                  >
                                    {row.name}
                                  </p>
                                  {row.blindCount ? <BlindBadge s={s} /> : null}
                                </div>
                                {row.note ? (
                                  <p
                                    className="max-w-[280px] truncate text-[11px] leading-4 text-muted"
                                    title={row.note}
                                  >
                                    {row.note}
                                  </p>
                                ) : null}
                              </div>
                            </td>
                            <td className="px-3.5 py-3 align-middle">
                              {row.categoryId !== null ? (
                                <Badge
                                  tone="neutral"
                                  className="max-w-[190px] bg-surface-2/70 font-medium text-ink"
                                >
                                  <span className="truncate">{catName}</span>
                                </Badge>
                              ) : (
                                <span className="text-[11.5px] text-muted">
                                  {s.list.noCategory}
                                </span>
                              )}
                            </td>
                            <td className="px-3.5 py-3 align-middle">
                              <StatusBadge status={row.status} s={s} />
                            </td>
                            <td className="px-3.5 py-3 align-middle">
                              <div className="w-[170px]">
                                <div className="flex items-center justify-between gap-2 text-[11.5px] text-muted">
                                  <span className="num">
                                    {fill(s.list.progressOf, {
                                      counted: formatNumber(row.countedCount, 0, 0, lang),
                                      total: formatNumber(row.itemCount, 0, 0, lang),
                                    })}
                                  </span>
                                  <span className="num font-medium text-ink">
                                    {percent}%
                                  </span>
                                </div>
                                <ProgressBar percent={percent} className="mt-1.5 h-1.5" />
                              </div>
                            </td>
                            <td className="px-3.5 py-3 align-middle">
                              <span className="text-[12.5px] text-ink">
                                {row.createdBy || (
                                  <span className="text-muted">
                                    {s.list.createdByUnknown}
                                  </span>
                                )}
                              </span>
                            </td>
                            <td className="px-3.5 py-3 align-middle">
                              <p className="num whitespace-nowrap text-[12px] text-ink">
                                {dateTimeText(row.createdAt, lang)}
                              </p>
                              {row.completedAt ? (
                                <p className="num mt-0.5 whitespace-nowrap text-[10.5px] text-muted">
                                  {fill(s.list.completedAtLabel, {
                                    date: dateTimeText(row.completedAt, lang),
                                  })}
                                </p>
                              ) : null}
                            </td>
                            <td className="px-3.5 py-3 text-end align-middle">
                              <Button
                                variant={row.status === 'counting' ? 'primary' : 'secondary'}
                                size="sm"
                                icon={
                                  row.status === 'counting' ? (
                                    <ScanBarcode className="size-4" />
                                  ) : (
                                    <Eye className="size-4" />
                                  )
                                }
                                aria-label={fill(s.list.openAria, { name: row.name })}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  openSession(row.id)
                                }}
                              >
                                {row.status === 'counting'
                                  ? s.list.continueAction
                                  : s.list.viewAction}
                              </Button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </>
        )}
      </>
    )
  }

  /* ------------------------------ detail view --------------------------- */
  function renderDetail() {
    if (activeId === null) return null
    const BackIcon = lang === 'ar' ? ArrowRight : ArrowLeft
    const topBar = (
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={backToList}
          icon={<BackIcon className="size-4" />}
          aria-label={s.detail.backAria}
        >
          {s.detail.back}
        </Button>
        <div className="flex flex-wrap items-center gap-2">
          {session?.status === 'completed' ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<Warehouse className="size-4" />}
              onClick={() => navigate('inventory')}
            >
              {s.completed.viewInventory}
            </Button>
          ) : null}
          {detail ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw className={cn('size-4', detailLoading && 'animate-spin')} />}
              onClick={() => void loadDetail(activeId)}
              disabled={detailLoading || detailBusy}
            >
              {s.refresh}
            </Button>
          ) : null}
        </div>
      </div>
    )

    if (!detail || !session) {
      return (
        <>
          {topBar}
          {detailLoading || detailError === null ? (
            <DetailSkeleton />
          ) : (
            <Card>
              <EmptyState
                icon={<TriangleAlert className="size-6" />}
                title={s.detail.notFoundTitle}
                description={detailErrorText ?? undefined}
                action={
                  <Button
                    variant="secondary"
                    icon={<RefreshCw className="size-4" />}
                    onClick={() => void loadDetail(activeId)}
                  >
                    {s.retry}
                  </Button>
                }
              />
            </Card>
          )}
        </>
      )
    }

    const percent = percentOf(session.countedCount, session.itemCount)
    const refreshAlert =
      detailErrorText !== null ? (
        <InlineAlert
          tone="danger"
          className="mb-4"
          icon={<CircleAlert className="size-4" />}
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadDetail(activeId)}
              disabled={detailLoading || detailBusy}
            >
              {s.retry}
            </Button>
          }
        >
          <strong className="font-semibold">{s.detail.refreshErrorTitle}</strong> —{' '}
          {detailErrorText}
        </InlineAlert>
      ) : null

    const sessionCard = (
      <Card className="p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-5">
          <div className="min-w-0 flex-1 basis-[320px]">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="min-w-0 break-words font-display text-[22px] font-semibold leading-8 tracking-[-0.01em] text-ink">
                {session.name}
              </h1>
              <StatusBadge status={session.status} s={s} />
              {session.blindCount ? <BlindBadge s={s} /> : null}
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[12px] text-muted">
              <span className="inline-flex items-center gap-1.5">
                <FolderOpen className="size-3.5 shrink-0" />
                {session.categoryId !== null
                  ? categoryNameOf(session, lang, s.list.noCategory)
                  : s.list.noCategory}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <UserRound className="size-3.5 shrink-0" />
                {s.detail.createdBy}:{' '}
                <span className="text-ink">
                  {session.createdBy || s.list.createdByUnknown}
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <CalendarDays className="size-3.5 shrink-0" />
                <span className="num">{dateTimeText(session.createdAt, lang)}</span>
              </span>
              {session.completedAt ? (
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="size-3.5 shrink-0" />
                  {s.detail.completedAt}:{' '}
                  <span className="num text-ink">
                    {dateTimeText(session.completedAt, lang)}
                  </span>
                </span>
              ) : null}
            </div>
            {session.note ? (
              <p className="mt-3 max-w-2xl rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5 text-[12.5px] leading-6 text-ink">
                <span className="font-medium text-muted">{s.detail.note}: </span>
                {session.note}
              </p>
            ) : null}
          </div>
          <div className="w-full rounded-2xl border border-line bg-surface-2/40 p-4 sm:w-[300px] sm:shrink-0">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-muted">
                {s.detail.progressTitle}
              </span>
              <span className="num font-display text-[19px] font-semibold leading-7 text-ink">
                {percent}%
              </span>
            </div>
            <ProgressBar percent={percent} className="mt-2.5" />
            <p className="num mt-2 text-[11.5px] leading-5 text-muted">
              {fill(s.detail.countedOf, {
                counted: formatNumber(session.countedCount, 0, 0, lang),
                total: formatNumber(session.itemCount, 0, 0, lang),
              })}
            </p>
          </div>
        </div>
      </Card>
    )

    /* --------------------------- counting view --------------------------- */
    if (session.status === 'counting') {
      return (
        <>
          {topBar}
          {refreshAlert}
          {sessionCard}

          <Card className="mt-4 border-brand/25 p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-brand-soft text-brand">
                  <ScanBarcode className="size-5" />
                </span>
                <div className="min-w-0">
                  <h2 className="font-display text-[15px] font-semibold text-ink">
                    {s.scan.title}
                  </h2>
                  <p className="text-[11.5px] leading-5 text-muted">{s.scan.hint}</p>
                </div>
              </div>
              {scanning ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-soft px-3 py-1 text-[11.5px] font-medium text-brand">
                  <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden="true" />
                  {s.scan.scanning}
                </span>
              ) : null}
            </div>
            <form onSubmit={handleScanSubmit} className="mt-3.5">
              <Input
                ref={scanInputRef}
                value={scanCode}
                onChange={(e) => {
                  scanCodeRef.current = e.target.value
                  setScanCode(e.target.value)
                }}
                placeholder={s.scan.placeholder}
                aria-label={s.scan.aria}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="done"
                dir="auto"
                leading={<ScanBarcode className="size-5" />}
                trailing={scanning ? <span className="size-4 animate-pulse rounded-full bg-brand" aria-hidden="true" /> : null}
                wrapperClassName="w-full"
                className="h-14 rounded-2xl ps-12 pe-11 text-[16px] font-medium"
              />
            </form>
          </Card>

          <Card className="mt-4 overflow-hidden">
            <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-2">
                  <h2 className="font-display text-[16px] font-semibold text-ink">
                    {s.items.title}
                  </h2>
                  <Badge tone="neutral" className="num">
                    {formatNumber(filteredItems.length, 0, 0, lang)} /{' '}
                    {formatNumber(detail.items.length, 0, 0, lang)}
                  </Badge>
                </div>
                {blindActive ? (
                  <span className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-surface-2/60 px-3 py-1.5 text-[11.5px] leading-5 text-muted">
                    <EyeOff className="size-3.5 shrink-0" />
                    {s.items.blindNotice}
                  </span>
                ) : null}
              </div>
              <div className="mt-3.5 flex flex-wrap items-center gap-2">
                <Input
                  leading={<Search className="size-4" />}
                  wrapperClassName="min-w-[220px] flex-1"
                  value={itemQuery}
                  onChange={(e) => setItemQuery(e.target.value)}
                  placeholder={s.items.searchPlaceholder}
                  aria-label={s.items.searchAria}
                  autoComplete="off"
                />
                <Segmented
                  value={itemFilter}
                  onChange={(v) => setItemFilter(v as ItemFilter)}
                  options={[
                    { value: 'all', label: s.items.filterAll },
                    { value: 'uncounted', label: s.items.filterUncounted },
                    { value: 'counted', label: s.items.filterCounted },
                  ]}
                />
              </div>
            </div>

            {detail.items.length === 0 ? (
              <EmptyState
                icon={<ClipboardCheck className="size-6" />}
                title={s.items.noItemsTitle}
                description={s.items.noItemsDescription}
              />
            ) : filteredItems.length === 0 ? (
              <EmptyState
                icon={<Search className="size-6" />}
                title={s.items.noMatchTitle}
                description={s.items.noMatchDescription}
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setItemQuery('')
                      setItemFilter('all')
                    }}
                  >
                    {s.items.clearFilters}
                  </Button>
                }
              />
            ) : (
              <div className="thin-scroll overflow-x-auto">
                <table
                  className={cn(
                    'w-full text-start',
                    blindActive ? 'min-w-[640px]' : 'min-w-[900px]',
                  )}
                >
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                        {s.items.thProduct}
                      </th>
                      {blindActive ? null : (
                        <th scope="col" className="w-[110px] whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                          {s.items.thExpected}
                        </th>
                      )}
                      <th scope="col" className="w-[110px] whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                        {s.items.thCounted}
                      </th>
                      {blindActive ? null : (
                        <th scope="col" className="w-[130px] whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                          {s.items.thVariance}
                        </th>
                      )}
                      <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-end font-medium">
                        {s.items.thActions}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredItems.map((item) => {
                      const name = localizedName(item, lang, item.sku)
                      const isCounted = item.countedQty !== null
                      const pending = pendingItems[item.id] === true
                      const draft = drafts[item.id]
                      const inputValue =
                        draft !== undefined
                          ? draft
                          : item.countedQty === null
                            ? ''
                            : String(item.countedQty)
                      return (
                        <tr
                          key={item.id}
                          className={cn(
                            'border-t border-line/70 transition-colors',
                            isCounted ? 'bg-brand-soft/30' : 'bg-transparent',
                            pending && 'opacity-70',
                          )}
                        >
                          <td className="px-3.5 py-3 align-middle">
                            <ProductIdentity item={item} lang={lang} />
                          </td>
                          {blindActive ? null : (
                            <td className="num px-3.5 py-3 text-center align-middle text-[13px] text-ink">
                              {formatQty(item.expectedQty, lang)}
                            </td>
                          )}
                          <td className="px-3.5 py-3 text-center align-middle">
                            {isCounted ? (
                              <span className="num inline-flex min-w-9 items-center justify-center rounded-lg bg-brand-soft px-2 py-1 text-[13px] font-semibold text-brand">
                                {formatQty(item.countedQty ?? 0, lang)}
                              </span>
                            ) : (
                              <span className="text-[11.5px] text-muted">
                                {s.items.notCounted}
                              </span>
                            )}
                          </td>
                          {blindActive ? null : (
                            <td className="px-3.5 py-3 text-center align-middle">
                              {item.variance === null ? (
                                <span className="text-[12px] text-muted">—</span>
                              ) : (
                                <>
                                  <p
                                    className={cn(
                                      'num text-[13px] font-semibold leading-5',
                                      varianceTone(item.variance),
                                    )}
                                    dir="ltr"
                                  >
                                    {signedQty(item.variance, lang)}
                                  </p>
                                  <p
                                    className={cn(
                                      'num mt-0.5 text-[10.5px] leading-4',
                                      varianceTone(item.variance),
                                    )}
                                    dir="ltr"
                                  >
                                    {formatSignedMoney(
                                      item.varianceValueUsdCents ?? 0,
                                      'USD',
                                      lang,
                                    )}
                                  </p>
                                </>
                              )}
                            </td>
                          )}
                          <td className="px-3.5 py-3 align-middle">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                variant="secondary"
                                size="icon-sm"
                                className="size-9 rounded-[10px]"
                                aria-label={fill(s.items.decAria, { name })}
                                disabled={
                                  pending ||
                                  item.countedQty === null ||
                                  (item.countedQty ?? 0) <= 0
                                }
                                onClick={() =>
                                  void patchItem(
                                    item,
                                    Math.max(0, (item.countedQty ?? 0) - 1),
                                  )
                                }
                              >
                                <Minus className="size-4" />
                              </Button>
                              <input
                                type="text"
                                inputMode="numeric"
                                dir="ltr"
                                value={inputValue}
                                placeholder="—"
                                disabled={pending}
                                aria-label={fill(s.items.qtyAria, { name })}
                                onChange={(e) =>
                                  setDrafts((prev) => ({
                                    ...prev,
                                    [item.id]: e.target.value,
                                  }))
                                }
                                onFocus={(e) => e.currentTarget.select()}
                                onBlur={() => commitDraft(item)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault()
                                    e.currentTarget.blur()
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault()
                                    escapeDraftRef.current = item.id
                                    clearDraftsFor(item.id)
                                    e.currentTarget.blur()
                                  }
                                }}
                                className="num h-9 w-16 rounded-[10px] border border-line bg-surface px-1.5 text-center text-[13px] font-semibold text-ink outline-none transition placeholder:text-muted/60 focus:border-brand/60 focus:ring-2 focus:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-60"
                              />
                              <Button
                                size="icon-sm"
                                className="size-9 rounded-[10px]"
                                aria-label={fill(s.items.incAria, { name })}
                                disabled={pending}
                                onClick={() =>
                                  void patchItem(item, (item.countedQty ?? 0) + 1)
                                }
                              >
                                <Plus className="size-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-9 px-2 text-[11.5px] text-muted hover:text-ink"
                                aria-label={fill(s.items.setZeroAria, { name })}
                                disabled={pending || item.countedQty === 0}
                                onClick={() => void patchItem(item, 0)}
                              >
                                {s.items.setZero}
                              </Button>
                              {isCounted ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-9 px-2 text-[11.5px] text-muted hover:bg-danger-soft hover:text-danger"
                                  aria-label={fill(s.items.clearAria, { name })}
                                  disabled={pending}
                                  onClick={() => void patchItem(item, null)}
                                  icon={<Eraser className="size-3.5" />}
                                >
                                  {s.items.clear}
                                </Button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-line bg-surface p-4 shadow-soft sm:px-5">
            <p className="min-w-0 flex-1 basis-[240px] text-[12px] leading-6 text-muted">
              {s.items.footerHint}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                icon={<XCircle className="size-4" />}
                className="border-danger/30 text-danger hover:bg-danger-soft hover:text-danger"
                disabled={detailBusy}
                onClick={() => setCancelOpen(true)}
              >
                {s.detail.cancelSession}
              </Button>
              <Button
                icon={<CheckCircle2 className="size-4" />}
                disabled={detailBusy}
                onClick={openReview}
              >
                {s.detail.reviewApprove}
              </Button>
            </div>
          </div>
        </>
      )
    }

    /* ----------------------- completed / cancelled view ------------------ */
    const locale = lang === 'ar' ? 'ar' : 'en'
    const byName = (a: StocktakeItemDto, b: StocktakeItemDto) =>
      localizedName(a, lang, a.sku).localeCompare(localizedName(b, lang, b.sku), locale)
    const completedSorted = [...countedItems].sort((a, b) => {
      const delta = Math.abs(b.variance ?? 0) - Math.abs(a.variance ?? 0)
      return delta !== 0 ? delta : byName(a, b)
    })
    const resultRows = completedSorted.filter(
      (item) => completedFilter === 'all' || (item.variance ?? 0) !== 0,
    )
    const cancelledSorted = [...countedItems].sort(byName)
    const uncountedNote =
      uncountedCount > 0 ? (
        <div className="border-t border-line bg-surface-2/40 px-4 py-3 text-[11.5px] leading-5 text-muted sm:px-5">
          {fill(s.completed.uncountedNote, {
            count: formatProductCount(uncountedCount, lang),
          })}
        </div>
      ) : null

    return (
      <>
        {topBar}
        {refreshAlert}
        <InlineAlert
          tone={session.status === 'completed' ? 'success' : 'info'}
          className="mb-4"
          icon={
            session.status === 'completed' ? (
              <CheckCircle2 className="size-4" />
            ) : (
              <CircleSlash className="size-4" />
            )
          }
        >
          {session.status === 'completed'
            ? s.completed.approvedBanner
            : s.completed.cancelledBanner}
        </InlineAlert>
        {sessionCard}

        {session.status === 'completed' ? (
          <>
            <div className="stagger-children mt-4 grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
              <StatCard
                label={s.completed.countedItems}
                countValue={countedItems.length}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<ClipboardCheck className="size-5" />}
                tone="brand"
              />
              <StatCard
                label={s.completed.differences}
                countValue={differenceCount}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<ArrowLeftRight className="size-5" />}
                tone={differenceCount > 0 ? 'warning' : 'success'}
              />
              <StatCard
                label={s.completed.netVariance}
                value={
                  <span
                    className={cn(
                      'num',
                      varianceTone(totalVarianceValue === 0 ? null : totalVarianceValue),
                    )}
                  >
                    {formatSignedMoney(totalVarianceValue, 'USD', lang)}
                  </span>
                }
                icon={<TrendingUp className="size-5" />}
                tone={
                  totalVarianceValue < 0
                    ? 'danger'
                    : totalVarianceValue > 0
                      ? 'success'
                      : 'info'
                }
              />
              <StatCard
                label={s.completed.uncountedItems}
                countValue={uncountedCount}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
                icon={<CircleSlash className="size-5" />}
                tone="info"
              />
            </div>

            <Card className="mt-4 overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line px-4 py-4 sm:px-5">
                <div className="flex items-center gap-2">
                  <h2 className="font-display text-[16px] font-semibold text-ink">
                    {s.completed.resultsTitle}
                  </h2>
                  <Badge tone="neutral" className="num">
                    {formatNumber(resultRows.length, 0, 0, lang)}
                  </Badge>
                </div>
                {countedItems.length > 0 ? (
                  <Segmented
                    value={completedFilter}
                    onChange={(v) => setCompletedFilter(v as ResultFilter)}
                    size="sm"
                    options={[
                      { value: 'all', label: s.completed.filterAll },
                      { value: 'diff', label: s.completed.filterDiff },
                    ]}
                  />
                ) : null}
              </div>

              {countedItems.length === 0 ? (
                <EmptyState
                  icon={<ClipboardCheck className="size-6" />}
                  title={s.completed.noCountedTitle}
                  description={s.completed.noCountedDescription}
                />
              ) : resultRows.length === 0 ? (
                <EmptyState
                  icon={<CheckCircle2 className="size-6" />}
                  title={s.completed.noDiffTitle}
                  description={s.completed.noDiffDescription}
                  compact
                />
              ) : (
                <div className="thin-scroll overflow-x-auto">
                  <table className="w-full min-w-[760px] text-start">
                    <thead>
                      <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                          {s.completed.thProduct}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                          {s.completed.thExpected}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                          {s.completed.thCounted}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                          {s.completed.thVariance}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-end font-medium">
                          {s.completed.thVarianceValue}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {resultRows.map((item) => (
                        <tr
                          key={item.id}
                          className="border-t border-line/70 transition-colors hover:bg-surface-2/40"
                        >
                          <td className="px-3.5 py-3 align-middle">
                            <ProductIdentity item={item} lang={lang} />
                          </td>
                          <td className="num px-3.5 py-3 text-center align-middle text-[13px] text-ink">
                            {formatQty(item.expectedQty, lang)}
                          </td>
                          <td className="px-3.5 py-3 text-center align-middle">
                            <span className="num inline-flex min-w-9 items-center justify-center rounded-lg bg-brand-soft px-2 py-1 text-[13px] font-semibold text-brand">
                              {formatQty(item.countedQty ?? 0, lang)}
                            </span>
                          </td>
                          <td
                            className={cn(
                              'num px-3.5 py-3 text-center align-middle text-[13px] font-semibold',
                              varianceTone(item.variance),
                            )}
                            dir="ltr"
                          >
                            {item.variance === null ? '—' : signedQty(item.variance, lang)}
                          </td>
                          <td
                            className={cn(
                              'num px-3.5 py-3 text-end align-middle text-[12.5px] font-medium',
                              varianceTone(item.variance),
                            )}
                            dir="ltr"
                          >
                            {item.variance === null
                              ? '—'
                              : formatSignedMoney(
                                  item.varianceValueUsdCents ?? 0,
                                  'USD',
                                  lang,
                                )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {uncountedNote}
            </Card>
          </>
        ) : (
          <Card className="mt-4 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line px-4 py-4 sm:px-5">
              <div className="flex items-center gap-2">
                <h2 className="font-display text-[16px] font-semibold text-ink">
                  {s.completed.cancelledCountedTitle}
                </h2>
                <Badge tone="neutral" className="num">
                  {formatNumber(cancelledSorted.length, 0, 0, lang)}
                </Badge>
              </div>
            </div>
            {cancelledSorted.length === 0 ? (
              <EmptyState
                icon={<ClipboardCheck className="size-6" />}
                title={s.completed.noCountedTitle}
                description={s.completed.noCountedDescription}
              />
            ) : (
              <div className="thin-scroll overflow-x-auto">
                <table className="w-full min-w-[420px] text-start">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                        {s.completed.thProduct}
                      </th>
                      <th scope="col" className="w-[140px] whitespace-nowrap px-3.5 py-2.5 text-center font-medium">
                        {s.completed.thCounted}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {cancelledSorted.map((item) => (
                      <tr key={item.id} className="border-t border-line/70">
                        <td className="px-3.5 py-3 align-middle">
                          <ProductIdentity item={item} lang={lang} />
                        </td>
                        <td className="px-3.5 py-3 text-center align-middle">
                          <span className="num inline-flex min-w-9 items-center justify-center rounded-lg bg-surface-2 px-2 py-1 text-[13px] font-semibold text-ink">
                            {formatQty(item.countedQty ?? 0, lang)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {uncountedNote}
          </Card>
        )}
      </>
    )
  }

  /* --------------------------------- render ----------------------------- */
  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1500px] view-enter">
        {activeId === null ? renderList() : renderDetail()}
      </div>

      {createOpen ? (
        <CreateSessionModal
          open
          onClose={() => setCreateOpen(false)}
          onCreated={handleCreated}
          categories={categories}
          s={s}
          lang={lang}
        />
      ) : null}

      {detail && session && session.status === 'counting' ? (
        <>
          <ReviewModal
            open={reviewOpen}
            onClose={() => {
              if (!completing) setReviewOpen(false)
            }}
            session={session}
            items={detail.items}
            s={s}
            lang={lang}
            completing={completing}
            error={completeError}
            onConfirm={() => void confirmComplete()}
          />
          <ConfirmDialog
            open={cancelOpen}
            title={s.cancelDialog.title}
            description={s.cancelDialog.description}
            confirmLabel={s.cancelDialog.confirm}
            cancelLabel={s.cancelDialog.dismiss}
            tone="danger"
            loading={cancelling}
            onConfirm={() => void confirmCancel()}
            onClose={() => {
              if (!cancelling) setCancelOpen(false)
            }}
          />
        </>
      ) : null}
    </div>
  )
}

export default StocktakesPage

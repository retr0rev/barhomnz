import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  Check,
  CircleDollarSign,
  Download,
  Eye,
  History,
  Mail,
  MapPin,
  MessageSquare,
  Pencil,
  Phone,
  ReceiptText,
  Search,
  Star,
  Trash2,
  TriangleAlert,
  UserPlus,
  Users,
  Wallet,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  ApiRequestError,
  customersApi,
  exportCsvUrl,
  newClientRequestId,
  salesApi,
  type CustomerDto,
  type CustomerInput,
  type DebtCollectMethod,
  type SaleDtoV2,
} from '../lib/api'
import {
  formatDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  getInitials,
  normalizeDigits,
  parseMoneyInput,
  toMajorInput,
} from '../lib/format'
import {
  SALE_PAYMENT_METHOD_LABELS,
  SALE_STATE_LABELS,
  SALE_STATE_TONES,
  type SaleState,
} from '../lib/constants'
import { useLoad } from '../lib/hooks'
import { navigate } from '../lib/router'
import { cn } from '../lib/cn'
import { saveUrl } from '../lib/download'
import { useAppStore } from '../store/useAppStore'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import customersStrings from '../i18n/v2/customers'
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Drawer,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  Select,
  Skeleton,
  StatCard,
  Textarea,
} from '../components/kit'

const AVATAR_TONES = [
  'bg-brand-soft text-brand',
  'bg-accent-soft text-accent',
  'bg-info-soft text-info',
  'bg-success-soft text-success',
  'bg-warning-soft text-warning',
  'bg-danger-soft text-danger',
]

/** Deterministic pastel tone across the 6 classes (id + name hash). */
function avatarToneClass(name: string, id: number): string {
  let hash = id * 2654435761
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length]
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return fallback
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const DEBT_METHODS: readonly DebtCollectMethod[] = ['cash', 'shamcash', 'card', 'wallet']

function csvStamp(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function CustomerAvatar({
  name,
  id,
  size = 'md',
}: {
  name: string
  id: number
  size?: 'md' | 'lg'
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full font-display font-semibold',
        size === 'lg' ? 'size-14 text-[17px]' : 'size-10 text-[13px]',
        avatarToneClass(name, id),
      )}
    >
      {getInitials(name)}
    </span>
  )
}

function ProfileRow({
  icon,
  label,
  children,
}: {
  icon: ReactNode
  label: string
  children: ReactNode
}) {
  return (
    <div className="flex items-start gap-2.5">
      <span
        className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-muted"
        aria-hidden="true"
      >
        {icon}
      </span>
      <div className="min-w-0">
        <p className="text-[11px] leading-4 text-muted">{label}</p>
        <div className="mt-0.5 break-words text-[12.5px] leading-5 text-ink">{children}</div>
      </div>
    </div>
  )
}

type MiniStatTone = 'brand' | 'info' | 'accent' | 'danger' | 'neutral'

const MINI_STAT_TONES: Record<MiniStatTone, string> = {
  brand: 'bg-brand-soft text-brand',
  info: 'bg-info-soft text-info',
  accent: 'bg-accent-soft text-accent',
  danger: 'bg-danger-soft text-danger',
  neutral: 'bg-surface text-muted',
}

function MiniStat({
  label,
  value,
  icon,
  tone,
}: {
  label: string
  value: ReactNode
  icon: ReactNode
  tone: MiniStatTone
}) {
  return (
    <div className="rounded-2xl border border-line bg-surface-2 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11.5px] font-medium leading-5 text-muted">{label}</p>
        <span
          className={cn(
            'flex size-7 shrink-0 items-center justify-center rounded-lg',
            MINI_STAT_TONES[tone],
          )}
          aria-hidden="true"
        >
          {icon}
        </span>
      </div>
      <p
        className={cn(
          'num mt-1.5 font-display text-[18px] font-semibold leading-7',
          tone === 'danger' ? 'text-danger' : 'text-ink',
        )}
      >
        {value}
      </p>
    </div>
  )
}

function CustomersTableSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="divide-y divide-line">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="flex items-center gap-4 px-5 py-4">
          <Skeleton className="size-10 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-3.5 w-36 max-w-full" />
            <Skeleton className="h-3 w-24 max-w-full" />
          </div>
          <Skeleton className="hidden h-3.5 w-10 shrink-0 sm:block" />
          <Skeleton className="hidden h-3.5 w-20 shrink-0 md:block" />
          <Skeleton className="hidden h-6 w-16 shrink-0 rounded-full lg:block" />
          <Skeleton className="hidden h-3.5 w-16 shrink-0 lg:block" />
          <Skeleton className="h-8 w-28 shrink-0" />
        </div>
      ))}
    </div>
  )
}

/** Recent sales for a customer: loaded fresh whenever the drawer opens for that customer. */
function CustomerRecentSales({ customerId }: { customerId: number }) {
  const { lang } = useI18n()
  const s = tr(customersStrings, lang)
  const { data, loading, error, reload } = useLoad<SaleDtoV2[]>(
    () => salesApi.list({ customerId, limit: 12 }),
    [customerId],
  )

  if (loading) {
    return (
      <div role="status" aria-label={s.drawer.recentLoadingAria} className="space-y-2">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="flex items-center gap-3 rounded-2xl border border-line bg-surface-2 px-3.5 py-3"
          >
            <Skeleton className="size-9 shrink-0 rounded-xl" />
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-3 w-28" />
              <Skeleton className="h-2.5 w-24" />
            </div>
            <Skeleton className="h-3.5 w-16 shrink-0" />
          </div>
        ))}
      </div>
    )
  }

  if (error) {
    return (
      <div className="rounded-2xl border border-dashed border-line bg-surface-2 px-4 py-5 text-center">
        <p className="text-[12px] leading-5 text-muted">
          {fill(s.drawer.recentError, { error })}
        </p>
        <Button variant="secondary" size="sm" className="mt-2.5" onClick={() => void reload()}>
          {s.drawer.retry}
        </Button>
      </div>
    )
  }

  const sales = data ?? []

  if (sales.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-line bg-surface-2 px-4 py-7 text-center">
        <ReceiptText className="mx-auto mb-2 size-5 text-muted" aria-hidden="true" />
        <p className="text-[12px] leading-5 text-muted">{s.drawer.recentEmpty}</p>
      </div>
    )
  }

  return (
    <div className="space-y-2">
      {sales.map((sale) => {
        const state: SaleState =
          sale.refundState ?? (sale.status === 'refunded' ? 'refunded' : 'completed')
        return (
          <div
            key={sale.id}
            className="flex items-center gap-3 rounded-2xl border border-line bg-surface-2 px-3.5 py-3"
          >
            <span
              className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand"
              aria-hidden="true"
            >
              <ReceiptText className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="bidi-ltr num text-[12px] font-medium text-ink">
                  {sale.receiptNo}
                </span>
                <Badge
                  tone={SALE_STATE_TONES[state]}
                  className="px-2 py-0 text-[10px] leading-5"
                >
                  {tr(SALE_STATE_LABELS[state], lang)}
                </Badge>
              </div>
              <p className="num mt-1 text-[11px] leading-4 text-muted">
                {formatDateTime(sale.createdAt, lang)}
              </p>
            </div>
            <span className="num shrink-0 text-[12.5px] font-semibold text-ink">
              {formatMoney(sale.totalDueMinor, sale.paymentCurrency, lang)}
            </span>
          </div>
        )
      })}
    </div>
  )
}

function CustomerFormModal({
  customer,
  onClose,
  onSaved,
}: {
  customer: CustomerDto | null
  onClose: () => void
  onSaved: () => void
}) {
  const { lang } = useI18n()
  const s = tr(customersStrings, lang)
  const isEdit = customer !== null
  const [name, setName] = useState(customer?.name ?? '')
  const [phone, setPhone] = useState(customer?.phone ?? '')
  const [email, setEmail] = useState(customer?.email ?? '')
  const [address, setAddress] = useState(customer?.address ?? '')
  const [notes, setNotes] = useState(customer?.notes ?? '')
  const [nameError, setNameError] = useState<string | null>(null)
  const [emailError, setEmailError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const formId = 'customer-form'

  const submit = async () => {
    if (saving) return
    const trimmedName = name.trim()
    if (!trimmedName) {
      setNameError(s.form.nameRequired)
      return
    }
    if (trimmedName.length > 120) {
      setNameError(s.form.nameTooLong)
      return
    }
    setNameError(null)
    const trimmedEmail = email.trim()
    if (trimmedEmail && !EMAIL_RE.test(trimmedEmail)) {
      setEmailError(s.form.emailInvalid)
      return
    }
    setEmailError(null)
    const input: CustomerInput = {
      name: trimmedName,
      phone: phone.trim() || null,
      email: trimmedEmail || null,
      address: address.trim() || null,
      notes: notes.trim() || null,
    }
    setSaving(true)
    try {
      if (customer) await customersApi.update(customer.id, input)
      else await customersApi.create(input)
      toast.success(isEdit ? s.form.updatedToast : s.form.createdToast)
      onSaved()
    } catch (e) {
      toast.error(errorMessage(e, s.form.saveFailed))
    } finally {
      setSaving(false)
    }
  }

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    void submit()
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      title={isEdit ? s.form.editTitle : s.form.createTitle}
      description={isEdit ? s.form.editDescription : s.form.createDescription}
      icon={isEdit ? <Pencil className="size-5" /> : <UserPlus className="size-5" />}
      dismissible={!saving}
      closeLabel={s.form.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {s.form.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            icon={<Check className="size-4" />}
            loading={saving}
          >
            {isEdit ? s.form.saveEdit : s.form.create}
          </Button>
        </>
      }
    >
      <form id={formId} noValidate onSubmit={handleSubmit} className="space-y-4">
        <Field label={s.form.nameLabel} required error={nameError} htmlFor="customer-name">
          <Input
            id="customer-name"
            data-autofocus
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              if (nameError && e.target.value.trim()) setNameError(null)
            }}
            placeholder={s.form.namePlaceholder}
            autoComplete="name"
            invalid={Boolean(nameError)}
            maxLength={120}
          />
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label={s.form.phoneLabel} htmlFor="customer-phone">
            <Input
              id="customer-phone"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder={s.form.phonePlaceholder}
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              dir="ltr"
              className="text-start"
              maxLength={40}
            />
          </Field>
          <Field
            label={s.form.emailLabel}
            htmlFor="customer-email"
            error={emailError}
          >
            <Input
              id="customer-email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value)
                if (emailError) setEmailError(null)
              }}
              placeholder={s.form.emailPlaceholder}
              type="email"
              inputMode="email"
              autoComplete="email"
              dir="ltr"
              className="text-start"
              maxLength={160}
              invalid={Boolean(emailError)}
            />
          </Field>
        </div>

        <Field label={s.form.addressLabel} htmlFor="customer-address">
          <Input
            id="customer-address"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={s.form.addressPlaceholder}
            autoComplete="street-address"
            maxLength={240}
          />
        </Field>

        <Field label={s.form.notesLabel} htmlFor="customer-notes" hint={s.form.notesHint}>
          <Textarea
            id="customer-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={s.form.notesPlaceholder}
            rows={3}
            maxLength={1000}
          />
        </Field>

        <p className="text-[11.5px] leading-5 text-muted">{s.form.optionalNote}</p>
      </form>
    </Modal>
  )
}

function CollectDebtModal({
  customer,
  onClose,
  onCollected,
}: {
  customer: CustomerDto
  onClose: () => void
  onCollected: () => void
}) {
  const { lang } = useI18n()
  const s = tr(customersStrings, lang)
  const debt = customer.creditBalanceUsdCents
  const [amount, setAmount] = useState(() => toMajorInput(debt, 'USD'))
  const [method, setMethod] = useState<DebtCollectMethod>('cash')
  const [note, setNote] = useState('')
  const [attempted, setAttempted] = useState(false)
  const [saving, setSaving] = useState(false)
  const formId = 'collect-debt-form'

  const parsed = parseMoneyInput(amount, 'USD')
  const amountError =
    !Number.isFinite(parsed) || parsed <= 0
      ? s.collect.amountInvalid
      : parsed > debt
        ? fill(s.collect.amountExceeds, { amount: formatMoney(debt, 'USD', lang) })
        : null
  const remaining = amountError === null ? debt - parsed : null

  const submit = async () => {
    if (saving) return
    setAttempted(true)
    if (amountError) return
    setSaving(true)
    try {
      await customersApi.collectDebt(customer.id, {
        clientRequestId: newClientRequestId(),
        amountUsdCents: parsed,
        method,
        note: note.trim() || null,
      })
      toast.success(s.collect.successToast)
      onCollected()
    } catch (e) {
      if (e instanceof ApiRequestError && e.code === 'NO_DEBT') {
        toast.error(s.collect.errors.noDebt)
      } else if (e instanceof ApiRequestError && e.code === 'DEBT_EXCEEDS_BALANCE') {
        toast.error(s.collect.errors.exceedsBalance)
      } else if (e instanceof ApiRequestError && e.code === 'CUSTOMER_NOT_FOUND') {
        toast.error(s.collect.errors.notFound)
      } else {
        toast.error(errorMessage(e, s.collect.failedToast))
      }
    } finally {
      setSaving(false)
    }
  }

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    void submit()
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      title={s.collect.title}
      description={s.collect.description}
      icon={<Wallet className="size-5" />}
      dismissible={!saving}
      closeLabel={s.collect.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {s.collect.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            icon={<Check className="size-4" />}
            loading={saving}
          >
            {s.collect.submit}
          </Button>
        </>
      }
    >
      <form id={formId} noValidate onSubmit={handleSubmit} className="space-y-5">
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2 px-4 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <CustomerAvatar name={customer.name} id={customer.id} />
            <div className="min-w-0">
              <p className="truncate text-[13.5px] font-medium text-ink">{customer.name}</p>
              <p className="mt-0.5 text-[11.5px] text-muted">{s.collect.debtLabel}</p>
            </div>
          </div>
          <span className="num shrink-0 font-display text-[19px] font-semibold text-danger">
            {formatMoney(debt, 'USD', lang)}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Field
              label={s.collect.amountLabel}
              required
              htmlFor="collect-amount"
              error={attempted ? amountError : null}
              hint={
                remaining !== null
                  ? fill(s.collect.remainingHint, {
                      amount: formatMoney(remaining, 'USD', lang),
                    })
                  : s.collect.remainingPlaceholder
              }
            >
              <Input
                id="collect-amount"
                data-autofocus
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder={s.collect.amountPlaceholder}
                inputMode="decimal"
                dir="ltr"
                className="num text-start"
                invalid={attempted && Boolean(amountError)}
                autoComplete="off"
              />
            </Field>
            {parsed !== debt ? (
              <button
                type="button"
                onClick={() => setAmount(toMajorInput(debt, 'USD'))}
                className="text-[11.5px] font-medium text-brand underline-offset-4 transition-colors hover:underline"
              >
                {s.collect.fullDebtLink}
              </button>
            ) : null}
          </div>

          <Field label={s.collect.methodLabel} required htmlFor="collect-method">
            <Select
              id="collect-method"
              value={method}
              onChange={(e) => setMethod(e.target.value as DebtCollectMethod)}
            >
              {DEBT_METHODS.map((m) => (
                <option key={m} value={m}>
                  {tr(SALE_PAYMENT_METHOD_LABELS[m], lang)}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field label={s.collect.noteLabel} htmlFor="collect-note">
          <Input
            id="collect-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={s.collect.notePlaceholder}
            maxLength={200}
          />
        </Field>
      </form>
    </Modal>
  )
}

export default function CustomersPage({ params }: { params?: Record<string, string> }) {
  const { lang } = useI18n()
  const s = tr(customersStrings, lang)
  const bumpData = useAppStore((state) => state.bumpData)
  const {
    data: customersData,
    loading,
    error,
    reload,
  } = useLoad<CustomerDto[]>(() => customersApi.list(), [])
  const customers = useMemo(() => customersData ?? [], [customersData])

  const [search, setSearch] = useState('')
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<CustomerDto | null>(null)
  const [viewId, setViewId] = useState<number | null>(null)
  const [collectCustomer, setCollectCustomer] = useState<CustomerDto | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CustomerDto | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [exporting, setExporting] = useState(false)

  // Deep link: #/customers?action=new — open the create modal, then clear the param.
  useEffect(() => {
    if (params?.action === 'new') {
      setEditing(null)
      setFormOpen(true)
      navigate('customers')
    }
  }, [params?.action])

  const filtered = useMemo(() => {
    const q = normalizeDigits(search.trim().toLowerCase())
    const digitsQ = q.replace(/\D+/g, '')
    const matches = (c: CustomerDto): boolean => {
      if (!q) return true
      const name = normalizeDigits(c.name.toLowerCase())
      const phone = normalizeDigits((c.phone ?? '').toLowerCase())
      const email = normalizeDigits((c.email ?? '').toLowerCase())
      if (name.includes(q) || phone.includes(q) || email.includes(q)) return true
      if (digitsQ && phone.replace(/\D+/g, '').includes(digitsQ)) return true
      return false
    }
    const collator = lang === 'ar' ? 'ar' : 'en'
    return customers
      .filter(matches)
      .sort((a, b) => a.name.localeCompare(b.name, collator) || a.id - b.id)
  }, [customers, search, lang])

  const stats = useMemo(() => {
    let totalSpent = 0
    let debt = 0
    let points = 0
    let debtors = 0
    for (const c of customers) {
      totalSpent += c.totalSpentUsdCents
      debt += c.creditBalanceUsdCents
      points += c.loyaltyPoints
      if (c.creditBalanceUsdCents > 0) debtors += 1
    }
    return { totalSpent, debt, points, debtors }
  }, [customers])

  const viewCustomer =
    viewId === null ? null : (customers.find((c) => c.id === viewId) ?? null)
  const initialLoading = loading && !customersData
  const hasSearch = search.trim().length > 0

  const openCreate = () => {
    setEditing(null)
    setFormOpen(true)
  }
  const openEdit = (customer: CustomerDto) => {
    setEditing(customer)
    setFormOpen(true)
  }
  const closeForm = () => {
    setFormOpen(false)
    setEditing(null)
  }
  const handleSaved = () => {
    closeForm()
    void reload()
    bumpData()
  }
  const handleCollected = () => {
    setCollectCustomer(null)
    void reload()
    bumpData()
  }

  const handleExport = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const saved = await saveUrl(
        exportCsvUrl('customers'),
        `customers-${csvStamp()}.csv`,
      )
      if (saved) toast.success(s.exportToast.success)
    } catch (e) {
      toast.error(s.exportToast.failed, {
        description: errorMessage(e, s.errors.generic),
      })
    } finally {
      setExporting(false)
    }
  }

  const handleDelete = async () => {
    const target = deleteTarget
    if (!target || deleting) return
    setDeleting(true)
    try {
      await customersApi.remove(target.id)
      toast.success(s.remove.successToast)
      if (viewId === target.id) setViewId(null)
      setDeleteTarget(null)
      void reload()
      bumpData()
    } catch (e) {
      if (e instanceof ApiRequestError && e.code === 'CUSTOMER_HAS_DEBT') {
        toast.error(s.remove.hasDebtError)
      } else {
        toast.error(errorMessage(e, s.remove.failedToast))
      }
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="thin-scroll view-enter h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1500px]">
        <PageHeader
          title={s.page.title}
          description={s.page.description}
          actions={
            <>
              <Button
                variant="secondary"
                icon={<Download className="size-4" />}
                onClick={() => void handleExport()}
                loading={exporting}
              >
                {s.page.exportCsv}
              </Button>
              <Button icon={<UserPlus className="size-4" />} onClick={openCreate}>
                {s.page.addCustomer}
              </Button>
            </>
          }
        />

        {error && !customersData ? (
          <Card>
            <EmptyState
              icon={<TriangleAlert className="size-6" />}
              title={s.loadError.title}
              description={error}
              action={
                <Button variant="secondary" onClick={() => void reload()} loading={loading}>
                  {s.loadError.retry}
                </Button>
              }
            />
          </Card>
        ) : (
          <div className="space-y-4">
            {error ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/30 bg-danger-soft px-4 py-3 text-[12.5px] leading-5 text-danger"
              >
                <p className="flex items-center gap-2">
                  <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
                  {fill(s.loadError.refreshBanner, { error })}
                </p>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void reload()}
                  loading={loading}
                >
                  {s.loadError.retry}
                </Button>
              </div>
            ) : null}

            <div className="stagger-children grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <StatCard
                label={s.stats.totalCustomers}
                icon={<Users className="size-5" />}
                tone="brand"
                hint={s.stats.totalCustomersHint}
                loading={initialLoading}
                countValue={customers.length}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
              />
              <StatCard
                label={s.stats.totalSpend}
                icon={<CircleDollarSign className="size-5" />}
                tone="info"
                hint={s.stats.totalSpendHint}
                loading={initialLoading}
                countValue={stats.totalSpent}
                formatCount={(n) => formatMoney(n, 'USD', lang)}
              />
              <StatCard
                label={s.stats.debts}
                icon={<Wallet className="size-5" />}
                tone={stats.debt > 0 ? 'danger' : 'success'}
                hint={
                  stats.debt > 0
                    ? fill(s.stats.debtsHint, {
                        count: formatNumber(stats.debtors, 0, 0, lang),
                      })
                    : s.stats.noDebtsHint
                }
                loading={initialLoading}
                countValue={stats.debt}
                formatCount={(n) => formatMoney(n, 'USD', lang)}
              />
              <StatCard
                label={s.stats.points}
                icon={<Star className="size-5" />}
                tone="accent"
                hint={s.stats.pointsHint}
                loading={initialLoading}
                countValue={stats.points}
                formatCount={(n) => formatNumber(n, 0, 0, lang)}
              />
            </div>

            <Card className="overflow-hidden">
              <div className="flex flex-col gap-3 border-b border-line px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
                <div className="w-full sm:max-w-sm">
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={s.toolbar.searchPlaceholder}
                    aria-label={s.toolbar.searchAria}
                    leading={<Search className="size-4" />}
                    trailing={
                      search ? (
                        <button
                          type="button"
                          onClick={() => setSearch('')}
                          aria-label={s.toolbar.clearSearch}
                          title={s.toolbar.clearSearch}
                          className="flex size-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-ink"
                        >
                          <X className="size-3.5" />
                        </button>
                      ) : undefined
                    }
                  />
                </div>

                {initialLoading ? (
                  <Skeleton className="h-4 w-28 shrink-0" />
                ) : (
                  <div className="flex shrink-0 items-center gap-2 text-[12px] text-muted">
                    <Users className="size-4 text-brand" aria-hidden="true" />
                    <span>
                      {hasSearch
                        ? fill(s.toolbar.results, {
                            shown: formatNumber(filtered.length, 0, 0, lang),
                            total: formatNumber(customers.length, 0, 0, lang),
                          })
                        : fill(s.toolbar.count, {
                            total: formatNumber(customers.length, 0, 0, lang),
                          })}
                    </span>
                  </div>
                )}
              </div>

              {initialLoading ? (
                <CustomersTableSkeleton label={s.table.loadingAria} />
              ) : customers.length === 0 ? (
                <EmptyState
                  icon={<Users className="size-6" />}
                  title={s.table.noCustomersTitle}
                  description={s.table.noCustomersDescription}
                  action={
                    <Button icon={<UserPlus className="size-4" />} onClick={openCreate}>
                      {s.table.noCustomersAction}
                    </Button>
                  }
                />
              ) : filtered.length === 0 ? (
                <EmptyState
                  icon={<Search className="size-6" />}
                  title={s.table.noMatchesTitle}
                  description={s.table.noMatchesDescription}
                  action={
                    <Button
                      variant="secondary"
                      icon={<X className="size-4" />}
                      onClick={() => setSearch('')}
                    >
                      {s.table.clearSearchAction}
                    </Button>
                  }
                />
              ) : (
                <div className="thin-scroll overflow-x-auto">
                  <table className="w-full min-w-[900px] border-collapse text-start">
                    <thead>
                      <tr className="border-b border-line bg-surface-2 text-[11.5px] font-medium text-muted">
                        <th scope="col" className="px-5 py-3 text-start font-medium">
                          {s.table.customer}
                        </th>
                        <th
                          scope="col"
                          className="whitespace-nowrap px-3.5 py-3 text-start font-medium"
                        >
                          {s.table.visits}
                        </th>
                        <th
                          scope="col"
                          className="whitespace-nowrap px-3.5 py-3 text-start font-medium"
                        >
                          {s.table.totalSpend}
                        </th>
                        <th
                          scope="col"
                          className="whitespace-nowrap px-3.5 py-3 text-start font-medium"
                        >
                          {s.table.loyaltyPoints}
                        </th>
                        <th
                          scope="col"
                          className="whitespace-nowrap px-3.5 py-3 text-start font-medium"
                        >
                          {s.table.debt}
                        </th>
                        <th
                          scope="col"
                          className="whitespace-nowrap px-5 py-3 text-end font-medium"
                        >
                          {s.table.actions}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {filtered.map((c) => (
                        <tr
                          key={c.id}
                          onClick={() => setViewId(c.id)}
                          className="cursor-pointer transition-colors hover:bg-surface-2"
                        >
                          <td className="px-5 py-3.5">
                            <div className="flex items-center gap-3">
                              <CustomerAvatar name={c.name} id={c.id} />
                              <div className="min-w-0">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setViewId(c.id)
                                  }}
                                  title={fill(s.table.viewNameTitle, { name: c.name })}
                                  className="block max-w-[240px] truncate rounded-md text-start text-[13.5px] font-medium leading-6 text-ink transition-colors hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  {c.name}
                                </button>
                                <p className="mt-0.5 flex items-center gap-1 text-[11.5px] leading-4 text-muted">
                                  {c.phone ? (
                                    <>
                                      <Phone className="size-3 shrink-0" aria-hidden="true" />
                                      <span className="bidi-ltr num">{c.phone}</span>
                                    </>
                                  ) : (
                                    <span>{s.table.noPhone}</span>
                                  )}
                                </p>
                              </div>
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3.5">
                            <span className="num text-[13px] text-ink">
                              {formatNumber(c.visits, 0, 0, lang)}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3.5">
                            <span className="num text-[13px] font-medium text-ink">
                              {formatMoney(c.totalSpentUsdCents, 'USD', lang)}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3.5">
                            {c.loyaltyPoints > 0 ? (
                              <Badge tone="accent">
                                <Star className="size-3 fill-current" aria-hidden="true" />
                                <span className="num">
                                  {formatNumber(c.loyaltyPoints, 0, 0, lang)}
                                </span>
                              </Badge>
                            ) : (
                              <span className="text-muted">—</span>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3.5">
                            {c.creditBalanceUsdCents > 0 ? (
                              <span className="num text-[13px] font-semibold text-danger">
                                {formatMoney(c.creditBalanceUsdCents, 'USD', lang)}
                              </span>
                            ) : (
                              <span className="text-muted">—</span>
                            )}
                          </td>
                          <td
                            className="whitespace-nowrap px-5 py-3.5"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="flex items-center justify-end gap-0.5">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                className="size-9 text-muted hover:text-brand"
                                title={s.table.viewTitle}
                                aria-label={fill(s.table.viewAria, { name: c.name })}
                                icon={<Eye className="size-4" />}
                                onClick={() => setViewId(c.id)}
                              />
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                className="size-9 text-muted hover:text-brand"
                                title={s.table.editTitle}
                                aria-label={fill(s.table.editAria, { name: c.name })}
                                icon={<Pencil className="size-4" />}
                                onClick={() => openEdit(c)}
                              />
                              {c.creditBalanceUsdCents > 0 ? (
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  className="size-9 text-accent hover:bg-accent-soft"
                                  title={s.table.collectTitle}
                                  aria-label={fill(s.table.collectAria, { name: c.name })}
                                  icon={<Wallet className="size-4" />}
                                  onClick={() => setCollectCustomer(c)}
                                />
                              ) : null}
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                className="size-9 text-danger hover:bg-danger-soft"
                                title={s.table.deleteTitle}
                                aria-label={fill(s.table.deleteAria, { name: c.name })}
                                icon={<Trash2 className="size-4" />}
                                onClick={() => setDeleteTarget(c)}
                              />
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </div>
        )}
      </div>

      <Drawer
        open={viewCustomer !== null}
        onClose={() => setViewId(null)}
        widthClass="max-w-[520px]"
        title={s.drawer.title}
        description={s.drawer.description}
        dismissible={!formOpen && collectCustomer === null && deleteTarget === null}
        closeLabel={s.form.cancel}
        footer={
          viewCustomer ? (
            <>
              <Button
                variant={viewCustomer.creditBalanceUsdCents > 0 ? 'secondary' : 'primary'}
                icon={<Pencil className="size-4" />}
                onClick={() => openEdit(viewCustomer)}
              >
                {s.drawer.editCustomer}
              </Button>
              {viewCustomer.creditBalanceUsdCents > 0 ? (
                <Button
                  icon={<Wallet className="size-4" />}
                  onClick={() => setCollectCustomer(viewCustomer)}
                >
                  {s.drawer.collectPayment}
                </Button>
              ) : null}
            </>
          ) : undefined
        }
      >
        {viewCustomer ? (
          <div className="space-y-5">
            <div className="rounded-[20px] border border-line bg-surface-2 p-4">
              <div className="flex items-start gap-3.5">
                <CustomerAvatar name={viewCustomer.name} id={viewCustomer.id} size="lg" />
                <div className="min-w-0 flex-1">
                  <p className="break-words font-display text-[19px] font-semibold leading-8 text-ink">
                    {viewCustomer.name}
                  </p>
                  <p className="mt-0.5 text-[11.5px] leading-5 text-muted">
                    {fill(s.drawer.customerSince, {
                      date: formatDate(viewCustomer.createdAt, 'medium', lang),
                    })}
                  </p>
                  {viewCustomer.creditBalanceUsdCents > 0 ? (
                    <Badge tone="danger" className="mt-2">
                      {fill(s.drawer.debtBadge, {
                        amount: formatMoney(viewCustomer.creditBalanceUsdCents, 'USD', lang),
                      })}
                    </Badge>
                  ) : null}
                </div>
              </div>

              <div className="mt-4 grid grid-cols-1 gap-3 border-t border-line pt-4 sm:grid-cols-2">
                <ProfileRow icon={<Phone className="size-3.5" />} label={s.drawer.phone}>
                  {viewCustomer.phone ? (
                    <span className="bidi-ltr num">{viewCustomer.phone}</span>
                  ) : (
                    <span className="text-muted">{s.drawer.notRecorded}</span>
                  )}
                </ProfileRow>
                <ProfileRow icon={<Mail className="size-3.5" />} label={s.drawer.email}>
                  {viewCustomer.email ? (
                    <span className="break-all bidi-ltr">{viewCustomer.email}</span>
                  ) : (
                    <span className="text-muted">{s.drawer.notRecorded}</span>
                  )}
                </ProfileRow>
                <div className="sm:col-span-2">
                  <ProfileRow icon={<MapPin className="size-3.5" />} label={s.drawer.address}>
                    {viewCustomer.address ? (
                      viewCustomer.address
                    ) : (
                      <span className="text-muted">{s.drawer.notRecorded}</span>
                    )}
                  </ProfileRow>
                </div>
                <div className="sm:col-span-2">
                  <ProfileRow
                    icon={<MessageSquare className="size-3.5" />}
                    label={s.drawer.notes}
                  >
                    {viewCustomer.notes ? (
                      <span className="whitespace-pre-line">{viewCustomer.notes}</span>
                    ) : (
                      <span className="text-muted">{s.drawer.noNotes}</span>
                    )}
                  </ProfileRow>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <MiniStat
                label={s.drawer.statTotalSpend}
                value={formatMoney(viewCustomer.totalSpentUsdCents, 'USD', lang)}
                icon={<CircleDollarSign className="size-4" />}
                tone="brand"
              />
              <MiniStat
                label={s.drawer.statVisits}
                value={formatNumber(viewCustomer.visits, 0, 0, lang)}
                icon={<History className="size-4" />}
                tone="info"
              />
              <MiniStat
                label={s.drawer.statPoints}
                value={formatNumber(viewCustomer.loyaltyPoints, 0, 0, lang)}
                icon={<Star className="size-4" />}
                tone="accent"
              />
              <MiniStat
                label={s.drawer.statDebt}
                value={formatMoney(viewCustomer.creditBalanceUsdCents, 'USD', lang)}
                icon={<Wallet className="size-4" />}
                tone={viewCustomer.creditBalanceUsdCents > 0 ? 'danger' : 'neutral'}
              />
            </div>

            <div>
              <div className="mb-2.5 flex items-center justify-between gap-2 px-1">
                <h3 className="flex items-center gap-2 font-display text-[14px] font-semibold text-ink">
                  <History className="size-4 text-brand" aria-hidden="true" />
                  {s.drawer.recentTitle}
                </h3>
                <span className="text-[11px] text-muted">{s.drawer.recentSubtitle}</span>
              </div>
              <CustomerRecentSales key={viewCustomer.id} customerId={viewCustomer.id} />
            </div>
          </div>
        ) : null}
      </Drawer>

      {formOpen ? (
        <CustomerFormModal
          key={editing ? `edit-${editing.id}` : 'new'}
          customer={editing}
          onClose={closeForm}
          onSaved={handleSaved}
        />
      ) : null}

      {collectCustomer ? (
        <CollectDebtModal
          key={collectCustomer.id}
          customer={collectCustomer}
          onClose={() => setCollectCustomer(null)}
          onCollected={handleCollected}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={s.remove.title}
        description={
          deleteTarget
            ? fill(s.remove.description, { name: deleteTarget.name })
            : undefined
        }
        confirmLabel={s.remove.confirmLabel}
        cancelLabel={s.form.cancel}
        loading={deleting}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      >
        {deleteTarget ? (
          <div className="space-y-2.5">
            <p>{s.remove.irreversible}</p>
            {deleteTarget.creditBalanceUsdCents > 0 ? (
              <p className="rounded-xl bg-danger-soft px-3.5 py-2.5 text-[12px] leading-5 text-danger">
                {fill(s.remove.debtWarning, {
                  amount: formatMoney(deleteTarget.creditBalanceUsdCents, 'USD', lang),
                })}
              </p>
            ) : null}
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  )
}

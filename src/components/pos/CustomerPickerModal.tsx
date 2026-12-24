/**
 * POS customer picker (Barhomnz 4.1).
 *
 * Searchable customer list backed by `customersApi.list({ query })` with an
 * inline quick-add form. Used from the POS cart panel and from the payment
 * modal (credit sales require a selected customer).
 */
import { useEffect, useState } from 'react'
import { CircleCheck, Plus, Search, TriangleAlert, Users, X } from 'lucide-react'
import { toast } from 'sonner'
import { ApiRequestError, customersApi, type CustomerDto } from '../../lib/api'
import { apiErrorText } from '../../lib/cartV2'
import { cn } from '../../lib/cn'
import { formatMoney } from '../../lib/format'
import { useDebouncedValue } from '../../lib/hooks'
import { customerDisplayBalance } from '../customers/balance'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import posStrings from '../../i18n/v2/pos'
import { Button } from '../kit/Button'
import { EmptyState } from '../kit/EmptyState'
import { Field } from '../kit/Field'
import { Input } from '../kit/Input'
import { Modal } from '../kit/Modal'
import { Skeleton } from '../kit/Skeleton'
import { Textarea } from '../kit/Textarea'

export interface CustomerPickerModalProps {
  open: boolean
  onClose: () => void
  selectedCustomerId?: number | null
  onSelect: (customer: CustomerDto) => void
}

interface QuickAddErrors {
  name?: string
}

export function CustomerPickerModal({
  open,
  onClose,
  selectedCustomerId = null,
  onSelect,
}: CustomerPickerModalProps) {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)
  const picker = s.customerPicker

  const [query, setQuery] = useState('')
  const debouncedQuery = useDebouncedValue(query, 250)
  const [rows, setRows] = useState<CustomerDto[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  const [quickAddOpen, setQuickAddOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createPhone, setCreatePhone] = useState('')
  const [createEmail, setCreateEmail] = useState('')
  const [createAddress, setCreateAddress] = useState('')
  const [createNotes, setCreateNotes] = useState('')
  const [createErrors, setCreateErrors] = useState<QuickAddErrors>({})
  const [createError, setCreateError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  // Reset the picker each time it opens.
  useEffect(() => {
    if (!open) return
    setQuery('')
    setRows([])
    setError(null)
    setLoading(false)
    setQuickAddOpen(false)
    setCreateName('')
    setCreatePhone('')
    setCreateEmail('')
    setCreateAddress('')
    setCreateNotes('')
    setCreateErrors({})
    setCreateError(null)
    setCreating(false)
  }, [open])

  // Load customers whenever the debounced query changes or a retry is asked.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    customersApi
      .list({ query: debouncedQuery })
      .then((list) => {
        if (cancelled) return
        setRows(Array.isArray(list) ? list : [])
        setLoading(false)
      })
      .catch((e) => {
        if (cancelled) return
        setError(apiErrorText(e, '') || picker.loadError)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, debouncedQuery, reloadKey])

  const submitQuickAdd = async () => {
    if (creating) return
    const trimmed = createName.trim()
    const nextErrors: QuickAddErrors = {}
    if (!trimmed) nextErrors.name = picker.nameRequired
    else if (trimmed.length > 120) nextErrors.name = picker.nameTooLong
    setCreateErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return

    setCreating(true)
    setCreateError(null)
    try {
      const created = await customersApi.create({
        name: trimmed,
        phone: createPhone.trim() || null,
        email: createEmail.trim() || null,
        address: createAddress.trim() || null,
        notes: createNotes.trim() || null,
      })
      toast.success(fill(picker.createdToast, { name: created.name }))
      onSelect(created)
    } catch (e) {
      const message =
        e instanceof ApiRequestError && e.message
          ? e.message
          : apiErrorText(e, picker.saveError)
      setCreateError(message)
      toast.error(message)
    } finally {
      setCreating(false)
    }
  }

  const trimmedQuery = query.trim()
  const loadingInitial = loading && rows.length === 0

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={picker.title}
      description={picker.description}
      icon={<Users className="size-4" />}
      size="md"
      dismissible={!creating}
      closeLabel={s.common.close}
      footer={
        quickAddOpen ? (
          <>
            <Button
              variant="secondary"
              disabled={creating}
              onClick={() => {
                setQuickAddOpen(false)
                setCreateError(null)
              }}
            >
              {picker.backToList}
            </Button>
            <Button
              onClick={() => void submitQuickAdd()}
              loading={creating}
              disabled={creating}
              icon={<Plus className="size-4" />}
            >
              {picker.quickAddSave}
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>
              {s.common.close}
            </Button>
            <Button
              variant="primary"
              icon={<Plus className="size-4" />}
              onClick={() => setQuickAddOpen(true)}
            >
              {picker.quickAdd}
            </Button>
          </>
        )
      }
    >
      {quickAddOpen ? (
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            void submitQuickAdd()
          }}
        >
          <p className="text-sm font-medium text-ink">{picker.quickAddTitle}</p>
          <Field label={picker.name} required error={createErrors.name}>
            <Input
              autoFocus
              data-autofocus
              value={createName}
              maxLength={160}
              onChange={(event) => {
                setCreateName(event.target.value)
                if (createErrors.name) setCreateErrors({})
              }}
              placeholder={picker.namePlaceholder}
              aria-label={picker.name}
              invalid={Boolean(createErrors.name)}
            />
          </Field>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={picker.phone}>
              <Input
                value={createPhone}
                maxLength={80}
                inputMode="tel"
                onChange={(event) => setCreatePhone(event.target.value)}
                placeholder={picker.phonePlaceholder}
                aria-label={picker.phone}
              />
            </Field>
            <Field label={picker.email}>
              <Input
                value={createEmail}
                maxLength={200}
                type="email"
                dir="ltr"
                onChange={(event) => setCreateEmail(event.target.value)}
                placeholder={picker.emailPlaceholder}
                aria-label={picker.email}
              />
            </Field>
          </div>
          <Field label={picker.address}>
            <Input
              value={createAddress}
              maxLength={300}
              onChange={(event) => setCreateAddress(event.target.value)}
              placeholder={picker.addressPlaceholder}
              aria-label={picker.address}
            />
          </Field>
          <Field label={picker.notes}>
            <Textarea
              value={createNotes}
              maxLength={1200}
              rows={2}
              onChange={(event) => setCreateNotes(event.target.value)}
              placeholder={picker.notesPlaceholder}
              aria-label={picker.notes}
            />
          </Field>
          {createError ? (
            <div
              role="alert"
              className="rounded-control bg-danger-soft px-4 py-3 text-xs text-danger"
            >
              {createError}
            </div>
          ) : null}
        </form>
      ) : (
        <div className="space-y-3">
          <Input
            autoFocus
            data-autofocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={picker.searchPlaceholder}
            aria-label={picker.searchAria}
            leading={<Search className="size-4" />}
            trailing={
              query ? (
                <button
                  type="button"
                  aria-label={picker.clearSearchAria}
                  title={picker.clearSearchAria}
                  onClick={() => setQuery('')}
                  className="flex size-8 items-center justify-center rounded-control text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-4" />
                </button>
              ) : undefined
            }
            className={cn(query && 'pe-10')}
          />

          {loadingInitial ? (
            <div className="space-y-2">
              {[0, 1, 2, 3].map((index) => (
                <Skeleton key={index} className="h-16 w-full rounded-card" />
              ))}
            </div>
          ) : error && rows.length === 0 ? (
            <EmptyState
              compact
              icon={<TriangleAlert className="size-4" />}
              title={picker.loadError}
              description={error}
              action={
                <Button
                  variant="secondary"
                  onClick={() => setReloadKey((value) => value + 1)}
                >
                  {picker.retry}
                </Button>
              }
            />
          ) : rows.length === 0 ? (
            <EmptyState
              compact
              icon={<Users className="size-4" />}
              title={trimmedQuery ? picker.noMatch : picker.empty}
              description={trimmedQuery ? picker.noMatchDesc : picker.emptyDesc}
              action={
                trimmedQuery ? (
                  <Button variant="secondary" size="sm" onClick={() => setQuery('')}>
                    {picker.clearSearchAria}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    icon={<Plus className="size-4" />}
                    onClick={() => setQuickAddOpen(true)}
                  >
                    {picker.quickAdd}
                  </Button>
                )
              }
            />
          ) : (
            <div className="thin-scroll max-h-[52vh] space-y-2 overflow-y-auto pe-1">
              {rows.map((customer) => {
                const selected = selectedCustomerId === customer.id
                const balance = customerDisplayBalance(customer).balanceUsdCents
                const limit =
                  typeof customer.creditLimitUsdCents === 'number' &&
                  customer.creditLimitUsdCents > 0
                    ? customer.creditLimitUsdCents
                    : null
                const termDays =
                  typeof customer.paymentTermDays === 'number' && customer.paymentTermDays > 0
                    ? customer.paymentTermDays
                    : 0
                const overLimit = limit !== null && balance > limit
                const contact = [customer.phone, customer.email, customer.address]
                  .map((value) => (value ?? '').trim())
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <button
                    key={customer.id}
                    type="button"
                    onClick={() => onSelect(customer)}
                    aria-label={fill(picker.pickAria, { name: customer.name })}
                    className={cn(
                      'flex w-full items-start justify-between gap-3 rounded-card border p-4 text-start transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg',
                      selected
                        ? 'border-accent bg-accent-soft'
                        : 'border-line bg-surface hover:border-line-strong hover:bg-surface-2',
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <span className="truncate text-sm font-semibold text-ink">
                          {customer.name}
                        </span>
                        {selected ? (
                          <CircleCheck className="size-4 shrink-0 text-accent" />
                        ) : null}
                      </div>
                      <p className="mt-1 truncate text-xs text-muted">
                        {contact || picker.noContact}
                      </p>
                    </div>
                    <div className="shrink-0 text-end">
                      <p
                        className={cn(
                          'num whitespace-nowrap text-sm font-semibold',
                          balance > 0 ? 'text-warning' : 'text-muted',
                        )}
                      >
                        {formatMoney(balance, 'USD', lang)}
                      </p>
                      <p className="text-xs text-muted">{picker.balanceLabel}</p>
                      <p
                        className={cn(
                          'num whitespace-nowrap text-xs',
                          overLimit ? 'font-semibold text-danger' : 'text-muted',
                        )}
                      >
                        {limit !== null
                          ? fill(picker.creditLimit, {
                              limit: formatMoney(limit, 'USD', lang),
                            })
                          : picker.noLimit}
                      </p>
                      {termDays > 0 ? (
                        <p className="whitespace-nowrap text-xs text-muted">
                          {fill(picker.paymentTerm, { days: termDays })}
                        </p>
                      ) : null}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}

export default CustomerPickerModal


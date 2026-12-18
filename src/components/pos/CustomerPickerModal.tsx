/**
 * Customer picker modal for the POS (Barhomnz 2.0).
 *
 * Search by name/phone, see loyalty points, debt and visits, quickly create
 * a customer (name + phone) or clear the selection (“sell without a
 * customer”).
 */
import { useState } from 'react'
import { Search, Star, UserPlus, UserRound, Wallet, X } from 'lucide-react'
import { toast } from 'sonner'
import { customersApi, type CustomerDto } from '../../lib/api'
import { apiErrorText } from '../../lib/cartV2'
import { useLoad } from '../../lib/hooks'
import { formatMoney, getInitials } from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import posStrings from '../../i18n/v2/pos'
import { Button } from '../kit/Button'
import { EmptyState } from '../kit/EmptyState'
import { Field } from '../kit/Field'
import { Input } from '../kit/Input'
import { Modal } from '../kit/Modal'
import { Skeleton } from '../kit/Skeleton'

export interface CustomerPickerModalProps {
  open: boolean
  onClose: () => void
  onSelect: (customer: CustomerDto | null) => void
  selectedId: number | null
}

function CustomerPickerInner({
  onClose,
  onSelect,
  selectedId,
}: {
  onClose: () => void
  onSelect: (customer: CustomerDto | null) => void
  selectedId: number | null
}) {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)
  const [query, setQuery] = useState('')
  const [showNew, setShowNew] = useState(false)
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { data, loading, error: loadError, reload } = useLoad(() => customersApi.list(), [])
  const customers = data ?? []
  const q = query.trim().toLowerCase()
  const filtered = q
    ? customers.filter((customer) =>
        `${customer.name} ${customer.phone ?? ''}`.toLowerCase().includes(q),
      )
    : customers

  const select = (customer: CustomerDto | null) => {
    onSelect(customer)
    onClose()
  }

  const createCustomer = async () => {
    if (!name.trim()) {
      setError(s.customer.nameRequired)
      return
    }
    setSaving(true)
    setError(null)
    try {
      const created = await customersApi.create({
        name: name.trim(),
        phone: phone.trim() || null,
      })
      toast.success(s.customer.addedToast)
      onSelect(created)
      onClose()
    } catch (e) {
      setError(apiErrorText(e, s.customer.createError))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <Input
          autoFocus
          data-autofocus
          leading={<Search className="size-4" />}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={s.customer.searchPlaceholder}
          aria-label={s.customer.searchAria}
          className="flex-1"
        />
        <Button
          variant={showNew ? 'soft' : 'secondary'}
          icon={showNew ? <X className="size-4" /> : <UserPlus className="size-4" />}
          aria-expanded={showNew}
          onClick={() => {
            setShowNew((value) => !value)
            setError(null)
          }}
        >
          {showNew ? s.common.cancel : s.customer.newCustomer}
        </Button>
      </div>

      {showNew ? (
        <div className="space-y-3 rounded-2xl border border-line bg-surface-2 p-4">
          <p className="text-[12.5px] font-medium text-ink">{s.customer.quickAddTitle}</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field
              label={s.customer.nameLabel}
              required
              error={error && !name.trim() ? error : null}
            >
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={s.customer.namePlaceholder}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void createCustomer()
                }}
              />
            </Field>
            <Field label={s.customer.phoneLabel}>
              <Input
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder={s.customer.phonePlaceholder}
                dir="ltr"
                className="text-start"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void createCustomer()
                }}
              />
            </Field>
          </div>
          {error && name.trim() ? (
            <p className="text-[11.5px] text-danger">{error}</p>
          ) : null}
          <Button
            onClick={() => void createCustomer()}
            loading={saving}
            icon={<UserPlus className="size-4" />}
          >
            {s.customer.saveAndSelect}
          </Button>
        </div>
      ) : null}

      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => select(null)}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-muted transition hover:bg-surface-2 hover:text-ink"
        >
          <X className="size-3.5" />
          {s.customer.noCustomer}
        </button>
        <span className="text-[11px] text-muted">
          {fill(s.customer.countLabel, { count: filtered.length })}
        </span>
      </div>

      <div className="thin-scroll max-h-[330px] space-y-1.5 overflow-y-auto pe-1">
        {loading ? (
          [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-16 w-full" />)
        ) : loadError ? (
          <EmptyState
            compact
            title={s.customer.loadErrorTitle}
            description={loadError}
            action={
              <Button size="sm" variant="secondary" onClick={() => void reload()}>
                {s.common.retry}
              </Button>
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            compact
            icon={<UserRound className="size-5" />}
            title={q ? s.customer.emptySearchTitle : s.customer.emptyNoneTitle}
            description={q ? s.customer.emptySearchDesc : s.customer.emptyNoneDesc}
            action={
              q ? (
                <Button size="sm" variant="secondary" onClick={() => setQuery('')}>
                  {s.pos.clearFilters}
                </Button>
              ) : (
                <Button
                  size="sm"
                  icon={<UserPlus className="size-4" />}
                  onClick={() => {
                    setShowNew(true)
                    setError(null)
                  }}
                >
                  {s.customer.newCustomer}
                </Button>
              )
            }
          />
        ) : (
          filtered.map((customer) => {
            const active = customer.id === selectedId
            return (
              <button
                key={customer.id}
                type="button"
                onClick={() => select(customer)}
                aria-pressed={active}
                className={`flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-start transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  active
                    ? 'border-brand/40 bg-brand-soft'
                    : 'border-line bg-surface hover:border-brand/25 hover:bg-surface-2'
                }`}
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-[12px] font-semibold text-brand">
                  {getInitials(customer.name)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium text-ink">
                    {customer.name}
                  </span>
                  <span className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
                    {customer.phone ? (
                      <span className="bidi-ltr">{customer.phone}</span>
                    ) : (
                      <span>{s.customer.noPhone}</span>
                    )}
                    <span>{fill(s.customer.visits, { count: customer.visits })}</span>
                  </span>
                </span>
                <span className="flex shrink-0 flex-col items-end gap-0.5 text-[11px]">
                  {customer.loyaltyPoints > 0 ? (
                    <span
                      className="inline-flex items-center gap-1 text-accent"
                      aria-label={fill(s.customer.pointsAria, { points: customer.loyaltyPoints })}
                    >
                      <Star className="size-3" />
                      <span className="num">{customer.loyaltyPoints}</span>
                    </span>
                  ) : null}
                  {customer.creditBalanceUsdCents > 0 ? (
                    <span
                      className="inline-flex items-center gap-1 text-danger"
                      aria-label={fill(s.customer.debtAria, {
                        amount: formatMoney(customer.creditBalanceUsdCents, 'USD', lang),
                      })}
                    >
                      <Wallet className="size-3" />
                      <span className="num">
                        {formatMoney(customer.creditBalanceUsdCents, 'USD', lang)}
                      </span>
                    </span>
                  ) : null}
                </span>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}

export function CustomerPickerModal({
  open,
  onClose,
  onSelect,
  selectedId,
}: CustomerPickerModalProps) {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)
  if (!open) return null
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={s.customer.title}
      description={s.customer.description}
      icon={<UserRound className="size-5" />}
      size="md"
    >
      <CustomerPickerInner onClose={onClose} onSelect={onSelect} selectedId={selectedId} />
    </Modal>
  )
}

export default CustomerPickerModal

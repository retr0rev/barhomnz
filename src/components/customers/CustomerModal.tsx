/**
 * Create/edit customer modal for the Customers page.
 *
 * Validates the local field limits (matching the shared `customerCreate` /
 * `customerUpdate` schemas), calls `customersApi.create` / `.update`, toasts
 * and reports the saved `CustomerDto` back to the page.
 */
import { useEffect, useId, useState } from 'react'
import { UserRound } from 'lucide-react'
import { toast } from 'sonner'
import {
  ApiRequestError,
  customersApi,
  suppliersApi,
  type CustomerDto,
  type SupplierDto,
} from '../../lib/api'
import { apiErrorText } from '../../lib/cartV2'
import { parseMoneyInput, toMajorInput } from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import customersStrings from '../../i18n/v2/customers'
import { Button } from '../kit/Button'
import { Field } from '../kit/Field'
import { Input } from '../kit/Input'
import { Modal } from '../kit/Modal'
import { Select } from '../kit/Select'
import { Textarea } from '../kit/Textarea'

export interface CustomerPrefill {
  name?: string
  phone?: string | null
  email?: string | null
  address?: string | null
  notes?: string | null
  linkedSupplierId?: number | null
}

export interface CustomerModalProps {
  open: boolean
  onClose: () => void
  /** Customer being edited, or `null` when creating a new one. */
  customer: CustomerDto | null
  /** Optional initial values for a new customer (e.g. imported from a supplier). */
  prefill?: CustomerPrefill | null
  onSaved: (customer: CustomerDto) => void
}

interface FieldErrors {
  name?: string
  phone?: string
  email?: string
  address?: string
  notes?: string
  creditLimit?: string
  paymentTermDays?: string
}

export function CustomerModal({
  open,
  onClose,
  customer,
  prefill = null,
  onSaved,
}: CustomerModalProps) {
  const { lang } = useI18n()
  const s = tr(customersStrings, lang)
  const formId = useId()

  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [address, setAddress] = useState('')
  const [notes, setNotes] = useState('')
  const [creditLimit, setCreditLimit] = useState('')
  const [paymentTermDays, setPaymentTermDays] = useState('0')
  const [linkedSupplierId, setLinkedSupplierId] = useState('')
  const [suppliers, setSuppliers] = useState<SupplierDto[]>([])
  const [errors, setErrors] = useState<FieldErrors>({})
  const [apiError, setApiError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const isEdit = customer !== null

  useEffect(() => {
    if (!open) return
    let alive = true
    void suppliersApi
      .list()
      .then((rows) => {
        if (alive) setSuppliers(rows)
      })
      .catch(() => {})
    const source: CustomerPrefill | CustomerDto | null = customer ?? prefill ?? null
    setName(source?.name ?? '')
    setPhone(source?.phone ?? '')
    setEmail(source?.email ?? '')
    setAddress(source?.address ?? '')
    setNotes(source?.notes ?? '')
    const initialSupplierId =
      customer?.linkedSupplierId ?? prefill?.linkedSupplierId ?? null
    setLinkedSupplierId(initialSupplierId ? String(initialSupplierId) : '')
    if (customer) {
      setCreditLimit(
        typeof customer.creditLimitUsdCents === 'number'
          ? toMajorInput(customer.creditLimitUsdCents, 'USD')
          : '',
      )
      setPaymentTermDays(String(customer.paymentTermDays ?? 0))
    } else {
      setCreditLimit('')
      setPaymentTermDays('0')
    }
    setErrors({})
    setApiError(null)
    setSubmitting(false)
    return () => {
      alive = false
    }
  }, [open, customer, prefill])

  const validate = (): { creditLimitUsdCents: number | null; paymentTermDays: number } | null => {
    const next: FieldErrors = {}
    const trimmedName = name.trim()
    if (!trimmedName) next.name = s.modal.nameRequired
    else if (trimmedName.length > 120) next.name = s.modal.nameTooLong
    if (phone.trim().length > 50) next.phone = fill(s.modal.maxLength, { max: 50 })
    if (email.trim().length > 160) next.email = fill(s.modal.maxLength, { max: 160 })
    if (address.trim().length > 240) next.address = fill(s.modal.maxLength, { max: 240 })
    if (notes.trim().length > 1000) next.notes = fill(s.modal.maxLength, { max: 1000 })

    const trimmedLimit = creditLimit.trim()
    let parsedLimit: number | null = null
    if (trimmedLimit !== '') {
      const cents = parseMoneyInput(trimmedLimit, 'USD')
      if (!Number.isFinite(cents) || !Number.isSafeInteger(cents) || cents < 0) {
        next.creditLimit = s.modal.creditLimitInvalid
      } else {
        parsedLimit = cents
      }
    }

    const trimmedTerm = paymentTermDays.trim()
    let parsedTerm = 0
    if (trimmedTerm !== '') {
      if (!/^\d+$/.test(trimmedTerm)) {
        next.paymentTermDays = s.modal.paymentTermDaysInvalid
      } else {
        const value = Number(trimmedTerm)
        if (!Number.isSafeInteger(value) || value < 0 || value > 365) {
          next.paymentTermDays = s.modal.paymentTermDaysInvalid
        } else {
          parsedTerm = value
        }
      }
    }

    setErrors(next)
    if (Object.keys(next).length > 0) return null
    return { creditLimitUsdCents: parsedLimit, paymentTermDays: parsedTerm }
  }

  const submit = async () => {
    if (submitting) return
    const validated = validate()
    if (!validated) return
    setSubmitting(true)
    setApiError(null)
    const input = {
      name: name.trim(),
      phone: phone.trim() ? phone.trim() : null,
      email: email.trim() ? email.trim() : null,
      address: address.trim() ? address.trim() : null,
      notes: notes.trim() ? notes.trim() : null,
      creditLimitUsdCents: validated.creditLimitUsdCents,
      paymentTermDays: validated.paymentTermDays,
      linkedSupplierId: linkedSupplierId ? Number(linkedSupplierId) : null,
    }
    try {
      const saved = customer
        ? await customersApi.update(customer.id, input)
        : await customersApi.create(input)
      toast.success(
        customer
          ? fill(s.modal.updatedToast, { name: saved.name })
          : fill(s.modal.createdToast, { name: saved.name }),
      )
      onSaved(saved)
    } catch (e) {
      const message =
        e instanceof ApiRequestError && e.message
          ? e.message
          : apiErrorText(e, s.modal.saveError)
      setApiError(message)
      toast.error(message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? s.modal.editTitle : s.modal.createTitle}
      description={isEdit ? s.modal.editDesc : s.modal.createDesc}
      icon={<UserRound className="size-4" />}
      size="md"
      dismissible={!submitting}
      closeLabel={s.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            {s.delete.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={submitting}
            disabled={submitting}
          >
            {isEdit ? s.modal.save : s.modal.create}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Field label={s.modal.name} required error={errors.name}>
          <Input
            autoFocus
            data-autofocus
            value={name}
            maxLength={160}
            onChange={(event) => {
              setName(event.target.value)
              if (errors.name) setErrors((prev) => ({ ...prev, name: undefined }))
            }}
            placeholder={s.modal.namePlaceholder}
            aria-label={s.modal.name}
            invalid={Boolean(errors.name)}
          />
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label={s.modal.phone} error={errors.phone}>
            <Input
              value={phone}
              maxLength={80}
              inputMode="tel"
              onChange={(event) => {
                setPhone(event.target.value)
                if (errors.phone) setErrors((prev) => ({ ...prev, phone: undefined }))
              }}
              placeholder={s.modal.phonePlaceholder}
              aria-label={s.modal.phone}
              invalid={Boolean(errors.phone)}
            />
          </Field>
          <Field label={s.modal.email} error={errors.email}>
            <Input
              value={email}
              maxLength={200}
              type="email"
              dir="ltr"
              onChange={(event) => {
                setEmail(event.target.value)
                if (errors.email) setErrors((prev) => ({ ...prev, email: undefined }))
              }}
              placeholder={s.modal.emailPlaceholder}
              aria-label={s.modal.email}
              invalid={Boolean(errors.email)}
            />
          </Field>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label={s.modal.creditLimit}
            error={errors.creditLimit}
            hint={s.modal.creditLimitHint}
            htmlFor="customer-credit-limit"
          >
            <Input
              id="customer-credit-limit"
              value={creditLimit}
              inputMode="decimal"
              dir="ltr"
              className="num"
              maxLength={20}
              onChange={(event) => {
                setCreditLimit(event.target.value)
                if (errors.creditLimit) setErrors((prev) => ({ ...prev, creditLimit: undefined }))
              }}
              placeholder={s.modal.creditLimitPlaceholder}
              aria-label={s.modal.creditLimit}
              invalid={Boolean(errors.creditLimit)}
            />
          </Field>
          <Field
            label={s.modal.paymentTermDays}
            error={errors.paymentTermDays}
            hint={s.modal.paymentTermDaysHint}
            htmlFor="customer-payment-term"
          >
            <Input
              id="customer-payment-term"
              value={paymentTermDays}
              inputMode="numeric"
              dir="ltr"
              className="num"
              maxLength={3}
              onChange={(event) => {
                setPaymentTermDays(event.target.value)
                if (errors.paymentTermDays) {
                  setErrors((prev) => ({ ...prev, paymentTermDays: undefined }))
                }
              }}
              placeholder={s.modal.paymentTermDaysPlaceholder}
              aria-label={s.modal.paymentTermDays}
              invalid={Boolean(errors.paymentTermDays)}
            />
          </Field>
        </div>

        <Field
          label={lang === 'ar' ? 'ربط بحساب مورد (للمقاصة)' : 'Linked Supplier (for Offset)'}
          hint={
            lang === 'ar'
              ? 'إذا كان هذا العميل مورداً أيضاً، تُخصم مبيعاته الآجلة من فواتير الشراء غير المدفوعة (المطابقة بالاسم تعمل تلقائياً أيضاً).'
              : 'When this customer is also a supplier, credit sales deduct from their unpaid purchase invoices (exact name match also works automatically).'
          }
          htmlFor="customer-linked-supplier"
        >
          <Select
            id="customer-linked-supplier"
            value={linkedSupplierId}
            onChange={(event) => setLinkedSupplierId(event.target.value)}
          >
            <option value="">
              {lang === 'ar' ? 'تلقائي حسب تطابق الاسم / غير مرتبط' : 'Auto by name match / Not linked'}
            </option>
            {suppliers.map((sup) => (
              <option key={sup.id} value={String(sup.id)}>
                {sup.name}
              </option>
            ))}
          </Select>
        </Field>

        <Field label={s.modal.address} error={errors.address}>
          <Input
            value={address}
            maxLength={300}
            onChange={(event) => {
              setAddress(event.target.value)
              if (errors.address) setErrors((prev) => ({ ...prev, address: undefined }))
            }}
            placeholder={s.modal.addressPlaceholder}
            aria-label={s.modal.address}
            invalid={Boolean(errors.address)}
          />
        </Field>

        <Field label={s.modal.notes} error={errors.notes}>
          <Textarea
            value={notes}
            maxLength={1200}
            rows={3}
            onChange={(event) => {
              setNotes(event.target.value)
              if (errors.notes) setErrors((prev) => ({ ...prev, notes: undefined }))
            }}
            placeholder={s.modal.notesPlaceholder}
            aria-label={s.modal.notes}
            invalid={Boolean(errors.notes)}
          />
        </Field>

        {apiError ? (
          <div
            role="alert"
            className="rounded-control bg-danger-soft px-4 py-3 text-xs text-danger"
          >
            {apiError}
          </div>
        ) : null}
      </form>
    </Modal>
  )
}

export default CustomerModal

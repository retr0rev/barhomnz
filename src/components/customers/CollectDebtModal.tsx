/**
 * Collect-debt modal for the Customers page.
 *
 * Records a payment received from a customer through the legacy-compatible
 * `customersApi.collectDebt` endpoint (which now also creates a receipt voucher
 * and posts the AR journal entry server-side). The amount is entered in USD
 * major units, validated against the displayed balance and sent in cents with a
 * `clientRequestId` for idempotent retries.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { HandCoins, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import {
  ApiRequestError,
  customersApi,
  newClientRequestId,
  type CustomerDto,
  type DebtCollectMethod,
} from '../../lib/api'
import { apiErrorText } from '../../lib/cartV2'
import { SALE_PAYMENT_METHOD_LABELS } from '../../lib/constants'
import { formatMoney, parseMoneyInput, toMajorInput } from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import customersStrings from '../../i18n/v2/customers'
import { Button } from '../kit/Button'
import { Field } from '../kit/Field'
import { Input } from '../kit/Input'
import { Modal } from '../kit/Modal'
import { Select } from '../kit/Select'
import { Textarea } from '../kit/Textarea'
import { customerDisplayBalance } from './balance'

const DEBT_METHODS: readonly DebtCollectMethod[] = ['cash', 'shamcash', 'card', 'wallet']

export interface CollectDebtModalProps {
  open: boolean
  customer: CustomerDto | null
  onClose: () => void
  onCollected: (customer: CustomerDto) => void
}

export function CollectDebtModal({
  open,
  customer,
  onClose,
  onCollected,
}: CollectDebtModalProps) {
  const { lang } = useI18n()
  const s = tr(customersStrings, lang)
  const formId = useId()

  const [amountText, setAmountText] = useState('')
  const [method, setMethod] = useState<DebtCollectMethod>('cash')
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const requestIdRef = useRef<string | null>(null)

  const display = customer ? customerDisplayBalance(customer) : null
  const currentBalance = display?.balanceUsdCents ?? 0
  const balanceText = formatMoney(currentBalance, 'USD', lang)

  useEffect(() => {
    if (!open) return
    const initial = customer ? customerDisplayBalance(customer).balanceUsdCents : 0
    setAmountText(initial > 0 ? toMajorInput(initial, 'USD') : '')
    setMethod('cash')
    setNote('')
    setError(null)
    setSubmitting(false)
    requestIdRef.current = null
  }, [open, customer])

  const trimmedAmount = amountText.trim()
  const parsedAmount = parseMoneyInput(amountText, 'USD')
  const amountFinite = Number.isFinite(parsedAmount)

  let amountError: string | null = null
  if (trimmedAmount !== '') {
    if (!amountFinite || parsedAmount <= 0) {
      amountError = s.collect.amountRequired
    } else if (currentBalance > 0 && parsedAmount > currentBalance) {
      amountError = fill(s.collect.amountExceeds, { balance: balanceText })
    }
  }

  // Empty input parses as zero, so require non-empty text explicitly.
  const amountValid =
    currentBalance > 0 &&
    trimmedAmount !== '' &&
    amountFinite &&
    parsedAmount > 0 &&
    parsedAmount <= currentBalance

  const submitDisabled = customer === null || currentBalance <= 0 || submitting || !amountValid

  const submit = async () => {
    if (!customer || submitting || !amountValid || currentBalance <= 0) return
    setSubmitting(true)
    setError(null)
    if (requestIdRef.current === null) requestIdRef.current = newClientRequestId()
    try {
      const updated = await customersApi.collectDebt(customer.id, {
        clientRequestId: requestIdRef.current,
        amountUsdCents: parsedAmount,
        method,
        note: note.trim() ? note.trim() : null,
      })
      requestIdRef.current = null
      toast.success(
        fill(s.collect.successToast, {
          amount: formatMoney(parsedAmount, 'USD', lang),
          name: customer.name,
        }),
      )
      onCollected(updated)
    } catch (e) {
      const code = e instanceof ApiRequestError ? e.code : ''
      let message: string
      if (code === 'DEBT_EXCEEDS_BALANCE') message = s.collect.errorExceeds
      else if (code === 'NO_DEBT') message = s.collect.errorNoDebt
      else if (code === 'CUSTOMER_NOT_FOUND') message = s.collect.errorCustomerNotFound
      else message = apiErrorText(e, s.collect.errorGeneric)
      // Definitive 4xx: nothing was posted, start a fresh intent next time.
      if (e instanceof ApiRequestError && e.status >= 400 && e.status < 500) {
        requestIdRef.current = null
      }
      setError(message)
      toast.error(message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open && customer !== null}
      onClose={onClose}
      title={s.collect.title}
      description={s.collect.description}
      icon={<HandCoins className="size-5" />}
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
            disabled={submitDisabled}
          >
            {s.collect.submit}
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
        {customer ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2 px-4 py-3">
            <div className="min-w-0">
              <p className="text-[11.5px] text-muted">{s.collect.customer}</p>
              <p className="truncate text-[14px] font-semibold text-ink">{customer.name}</p>
            </div>
            <div className="text-end">
              <p className="text-[11.5px] text-muted">{s.collect.currentBalance}</p>
              <p className="num font-display text-[18px] font-semibold text-ink">
                {balanceText}
              </p>
            </div>
          </div>
        ) : null}

        {currentBalance <= 0 ? (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-warning/25 bg-warning-soft px-3.5 py-2.5 text-[12px] text-warning"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0" />
            <span>{s.collect.noDebt}</span>
          </div>
        ) : null}

        <Field label={s.collect.amountLabel} hint={s.collect.amountHint} error={amountError}>
          <Input
            autoFocus
            data-autofocus
            inputMode="decimal"
            value={amountText}
            onChange={(event) => {
              setAmountText(event.target.value)
              if (error) setError(null)
            }}
            placeholder={s.collect.amountPlaceholder}
            aria-label={s.collect.amountLabel}
            trailing={<span className="text-[11px] font-medium text-muted">$</span>}
            className="num h-12 text-[18px] font-semibold"
            invalid={Boolean(amountError)}
            disabled={currentBalance <= 0}
          />
        </Field>

        {currentBalance > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setAmountText(toMajorInput(currentBalance, 'USD'))
                if (error) setError(null)
              }}
            >
              {s.collect.fullBalance}
            </Button>
            {amountValid ? (
              <span className="num text-[12px] font-medium text-success">
                {fill(s.collect.remainingHint, {
                  balance: formatMoney(currentBalance - parsedAmount, 'USD', lang),
                })}
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label={s.collect.methodLabel}>
            <Select
              value={method}
              onChange={(event) => setMethod(event.target.value as DebtCollectMethod)}
              aria-label={s.collect.methodLabel}
            >
              {DEBT_METHODS.map((code) => (
                <option key={code} value={code}>
                  {SALE_PAYMENT_METHOD_LABELS[code][lang]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={s.collect.noteLabel}>
            <Textarea
              value={note}
              maxLength={500}
              rows={1}
              onChange={(event) => setNote(event.target.value)}
              placeholder={s.collect.notePlaceholder}
              aria-label={s.collect.noteLabel}
              className="min-h-10"
            />
          </Field>
        </div>

        <p className="rounded-xl bg-surface-2 px-3.5 py-2.5 text-[11.5px] leading-5 text-muted">
          {s.collect.shiftHint}
        </p>

        {error ? (
          <div
            role="alert"
            className="rounded-xl bg-danger-soft px-3.5 py-2.5 text-[12px] text-danger"
          >
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  )
}

export default CollectDebtModal

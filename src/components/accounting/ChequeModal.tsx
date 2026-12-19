import { useState, type FormEvent } from 'react'
import { Banknote, Check, Pencil } from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type ChequeDirection,
  type ChequeDto,
  type ChequeInput,
} from '../../lib/api'
import { CURRENCIES, CURRENCY_META } from '../../lib/constants'
import { toMajorInput } from '../../lib/format'
import {
  convertCurrencyMinorToUsdCents,
  formatRateDisplay,
} from '../../lib/rates'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { useAppStore } from '../../store/useAppStore'
import { Button, Field, Input, Modal, Segmented, Select, Textarea } from '../kit'
import {
  accountingErrorText,
  InlineAlert,
  isIsoDate,
  parseCurrencyMinorText,
  parseUsdCentsText,
  SectionTitle,
} from './shared'

type PartyTypeValue = 'customer' | 'supplier' | 'other'

export function ChequeModal({
  mode,
  cheque,
  onClose,
  onSaved,
}: {
  mode: 'create' | 'edit'
  cheque: ChequeDto | null
  onClose: () => void
  onSaved: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const rates = useAppStore((state) => state.rates)
  const isEdit = mode === 'edit' && cheque !== null

  const [direction, setDirection] = useState<ChequeDirection>(
    cheque?.direction ?? 'incoming',
  )
  const [chequeNo, setChequeNo] = useState(cheque?.chequeNo ?? '')
  const [partyType, setPartyType] = useState<PartyTypeValue>(
    (cheque?.partyType as PartyTypeValue | undefined) ?? 'other',
  )
  const [partyName, setPartyName] = useState(cheque?.partyName ?? '')
  const [bankName, setBankName] = useState(cheque?.bankName ?? '')
  const [currency, setCurrency] = useState<'USD' | 'SYP'>(
    cheque?.currency === 'SYP' ? 'SYP' : 'USD',
  )
  const [amount, setAmount] = useState(() =>
    cheque && cheque.currency === currency && cheque.amountMinor > 0
      ? toMajorInput(cheque.amountMinor, cheque.currency)
      : '',
  )
  const [usdAmount, setUsdAmount] = useState(() =>
    cheque && cheque.currency !== 'USD' && cheque.amountUsdCents > 0
      ? toMajorInput(cheque.amountUsdCents, 'USD')
      : '',
  )
  const [usdManual, setUsdManual] = useState(false)
  const [issueDate, setIssueDate] = useState(cheque?.issueDate ?? '')
  const [dueDate, setDueDate] = useState(cheque?.dueDate ?? '')
  const [reference, setReference] = useState(cheque?.reference ?? '')
  const [notes, setNotes] = useState(cheque?.notes ?? '')
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)

  function clearError(...keys: string[]) {
    setErrors((prev) => {
      let changed = false
      const next = { ...prev }
      for (const key of keys) {
        if (next[key] !== undefined) {
          delete next[key]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  const rateFor = (code: 'USD' | 'SYP') => (code === 'SYP' ? (rates?.SYP ?? null) : null)
  const rate = rateFor(currency)
  const rateText = rate?.unitsPerUsd ?? ''

  function autoUsdText(amountText: string, curr: 'USD' | 'SYP'): string {
    const minor = parseCurrencyMinorText(amountText, curr)
    if (minor === null || minor <= 0) return ''
    if (curr === 'USD') return amountText.trim()
    const r = rateFor(curr)
    if (!r) return ''
    try {
      const cents = convertCurrencyMinorToUsdCents(minor, curr, r.unitsPerUsd)
      return Number.isSafeInteger(cents) && cents > 0 ? toMajorInput(cents, 'USD') : ''
    } catch {
      return ''
    }
  }

  function handleClose() {
    if (saving) return
    onClose()
  }

  function handleAmountChange(value: string) {
    setAmount(value)
    clearError('amount', 'usd')
    if (currency !== 'USD' && !usdManual) {
      setUsdAmount(autoUsdText(value, currency))
    }
  }

  function handleCurrencyChange(nextCurrency: 'USD' | 'SYP') {
    setCurrency(nextCurrency)
    setUsdManual(false)
    clearError('amount', 'usd')
    if (nextCurrency === 'USD') {
      setUsdAmount('')
    } else {
      setUsdAmount(autoUsdText(amount, nextCurrency))
    }
  }

  const usdFieldValue = currency === 'USD' ? amount : usdAmount
  const usdHint =
    currency === 'USD'
      ? s.chequeForm.usdAmountHintUsd
      : rateText
        ? `${fill(s.chequeForm.rateHint, {
            rate: formatRateDisplay(rateText, lang),
            currency,
          })} · ${s.chequeForm.usdAmountHintAuto}`
        : fill(s.chequeForm.usdMissingRate, { currency })

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const next: Record<string, string> = {}
    const trimmedNo = chequeNo.trim()
    if (!trimmedNo) next.chequeNo = s.chequeForm.errors.chequeNoRequired
    else if (trimmedNo.length > 80) next.chequeNo = s.chequeForm.errors.chequeNoTooLong

    const trimmedParty = partyName.trim()
    if (!trimmedParty) next.partyName = s.chequeForm.errors.partyNameRequired
    else if (trimmedParty.length > 160) {
      next.partyName = s.chequeForm.errors.partyNameTooLong
    }

    const trimmedBank = bankName.trim()
    if (trimmedBank.length > 120) next.bankName = s.chequeForm.errors.bankNameTooLong

    const trimmedRef = reference.trim()
    if (trimmedRef.length > 120) next.reference = s.chequeForm.errors.referenceTooLong

    const trimmedNotes = notes.trim()
    if (trimmedNotes.length > 500) next.notes = s.chequeForm.errors.notesTooLong

    const amountMinor = parseCurrencyMinorText(amount, currency)
    if (amountMinor === null || amountMinor <= 0) {
      next.amount = s.chequeForm.errors.amountInvalid
    }

    const usdText = currency === 'USD' ? amount : usdAmount
    const amountUsdCents = parseUsdCentsText(usdText)
    if (amountUsdCents === null || amountUsdCents <= 0) {
      next.usd = s.chequeForm.errors.usdInvalid
    } else if (
      currency === 'USD' &&
      amountMinor !== null &&
      amountMinor > 0 &&
      amountUsdCents !== amountMinor
    ) {
      next.usd = s.chequeForm.errors.usdMismatch
    }

    const trimmedDue = dueDate.trim()
    if (!trimmedDue) next.dueDate = s.chequeForm.errors.dueDateRequired
    else if (!isIsoDate(trimmedDue)) next.dueDate = s.chequeForm.errors.dateInvalid

    const trimmedIssue = issueDate.trim()
    if (trimmedIssue !== '') {
      if (!isIsoDate(trimmedIssue)) next.issueDate = s.chequeForm.errors.dateInvalid
      else if (!next.dueDate && isIsoDate(trimmedDue) && trimmedIssue > trimmedDue) {
        next.issueDate = s.chequeForm.errors.issueDateAfterDue
      }
    }

    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }

    const payload: ChequeInput = {
      chequeNo: trimmedNo,
      direction,
      partyType,
      partyName: trimmedParty,
      bankName: trimmedBank || null,
      currency,
      amountMinor: amountMinor as number,
      amountUsdCents: amountUsdCents as number,
      dueDate: trimmedDue,
      issueDate: trimmedIssue || null,
      reference: trimmedRef || null,
      notes: trimmedNotes || null,
    }

    setErrors({})
    setSaving(true)
    try {
      if (isEdit && cheque) {
        const saved = await accountingApi.cheques.update(cheque.id, payload)
        toast.success(fill(s.chequeForm.toasts.updated, { no: saved.chequeNo }))
      } else {
        const saved = await accountingApi.cheques.create(payload)
        toast.success(fill(s.chequeForm.toasts.created, { no: saved.chequeNo }))
      }
      onSaved()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'cheque-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="lg"
      dismissible={!saving}
      title={isEdit ? s.chequeForm.editTitle : s.chequeForm.createTitle}
      description={isEdit ? s.chequeForm.editDesc : s.chequeForm.createDesc}
      icon={
        isEdit ? <Pencil className="size-5" /> : <Banknote className="size-5" />
      }
      closeLabel={s.chequeForm.cancel}
      footer={
        <>
          <p className="me-auto hidden text-[11.5px] text-muted sm:block">
            {s.common.requiredNote}
          </p>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.chequeForm.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {isEdit ? s.chequeForm.saveEdit : s.chequeForm.saveCreate}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-5">
        <section>
          <SectionTitle>{s.chequeForm.direction}</SectionTitle>
          <div className="space-y-1.5">
            <Segmented<ChequeDirection>
              fullWidth
              value={direction}
              onChange={setDirection}
              options={[
                { value: 'incoming', label: s.chequeForm.directionIncoming },
                { value: 'outgoing', label: s.chequeForm.directionOutgoing },
              ]}
            />
          </div>
        </section>

        {isEdit && cheque && cheque.status !== 'pending' && cheque.status !== 'deposited' ? (
          <InlineAlert tone="warning">{s.cheques.editDisabledHint}</InlineAlert>
        ) : null}

        <section>
          <SectionTitle>{s.tabs.cheques}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={s.chequeForm.chequeNo}
              required
              error={errors.chequeNo}
              htmlFor="cheque-no"
            >
              <Input
                id="cheque-no"
                value={chequeNo}
                onChange={(e) => {
                  setChequeNo(e.target.value)
                  clearError('chequeNo')
                }}
                placeholder={s.chequeForm.chequeNoPlaceholder}
                invalid={!!errors.chequeNo}
                disabled={saving}
                maxLength={100}
                dir="ltr"
                className="num text-start"
                autoComplete="off"
                data-autofocus
              />
            </Field>
            <Field label={s.chequeForm.bankName} error={errors.bankName} htmlFor="cheque-bank">
              <Input
                id="cheque-bank"
                value={bankName}
                onChange={(e) => {
                  setBankName(e.target.value)
                  clearError('bankName')
                }}
                placeholder={s.chequeForm.bankNamePlaceholder}
                invalid={!!errors.bankName}
                disabled={saving}
                maxLength={140}
                autoComplete="off"
              />
            </Field>
            <Field label={s.chequeForm.partyType} htmlFor="cheque-party-type">
              <Select
                id="cheque-party-type"
                value={partyType}
                onChange={(e) => setPartyType(e.target.value as PartyTypeValue)}
                disabled={saving}
              >
                <option value="customer">{s.partyTypes.customer}</option>
                <option value="supplier">{s.partyTypes.supplier}</option>
                <option value="other">{s.partyTypes.other}</option>
              </Select>
            </Field>
            <Field
              label={s.chequeForm.partyName}
              required
              error={errors.partyName}
              htmlFor="cheque-party-name"
            >
              <Input
                id="cheque-party-name"
                value={partyName}
                onChange={(e) => {
                  setPartyName(e.target.value)
                  clearError('partyName')
                }}
                placeholder={s.chequeForm.partyNamePlaceholder}
                invalid={!!errors.partyName}
                disabled={saving}
                maxLength={180}
                autoComplete="off"
              />
            </Field>
          </div>
        </section>

        <section>
          <SectionTitle>{s.chequeForm.currency}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label={s.chequeForm.currency} htmlFor="cheque-currency">
              <Select
                id="cheque-currency"
                value={currency}
                onChange={(e) => handleCurrencyChange(e.target.value as 'USD' | 'SYP')}
                disabled={saving}
              >
                {CURRENCIES.map((code) => (
                  <option key={code} value={code}>
                    {code} — {lang === 'ar' ? CURRENCY_META[code].nameAr : CURRENCY_META[code].nameEn}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label={fill(s.chequeForm.amount, { currency })}
              required
              error={errors.amount}
              htmlFor="cheque-amount"
            >
              <Input
                id="cheque-amount"
                value={amount}
                onChange={(e) => handleAmountChange(e.target.value)}
                placeholder={s.chequeForm.amountPlaceholder}
                inputMode="decimal"
                dir="ltr"
                className="num text-start"
                leading={
                  <span className="text-[12px] font-medium text-muted">
                    {CURRENCY_META[currency].symbol}
                  </span>
                }
                invalid={!!errors.amount}
                disabled={saving}
                autoComplete="off"
              />
            </Field>
            <Field
              label={s.chequeForm.usdAmount}
              required
              error={errors.usd}
              hint={usdHint}
              htmlFor="cheque-usd"
            >
              <Input
                id="cheque-usd"
                value={usdFieldValue}
                onChange={(e) => {
                  setUsdAmount(e.target.value)
                  setUsdManual(true)
                  clearError('usd')
                }}
                placeholder={s.chequeForm.amountPlaceholder}
                inputMode="decimal"
                dir="ltr"
                className="num text-start"
                leading={<span className="text-[12px] font-medium text-muted">$</span>}
                invalid={!!errors.usd}
                disabled={currency === 'USD' || saving}
                autoComplete="off"
              />
            </Field>
          </div>
        </section>

        <section>
          <SectionTitle>{s.common.date}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={s.chequeForm.issueDate} error={errors.issueDate} htmlFor="cheque-issue-date">
              <Input
                id="cheque-issue-date"
                type="date"
                value={issueDate}
                onChange={(e) => {
                  setIssueDate(e.target.value)
                  clearError('issueDate')
                }}
                invalid={!!errors.issueDate}
                disabled={saving}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <Field
              label={s.chequeForm.dueDate}
              required
              error={errors.dueDate}
              htmlFor="cheque-due-date"
            >
              <Input
                id="cheque-due-date"
                type="date"
                value={dueDate}
                onChange={(e) => {
                  setDueDate(e.target.value)
                  clearError('dueDate')
                }}
                invalid={!!errors.dueDate}
                disabled={saving}
                dir="ltr"
                className="num text-start"
              />
            </Field>
          </div>
        </section>

        <section>
          <SectionTitle>{s.chequeForm.reference}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={s.chequeForm.reference}
              error={errors.reference}
              htmlFor="cheque-reference"
              className="sm:col-span-2"
            >
              <Input
                id="cheque-reference"
                value={reference}
                onChange={(e) => {
                  setReference(e.target.value)
                  clearError('reference')
                }}
                placeholder={s.chequeForm.referencePlaceholder}
                invalid={!!errors.reference}
                disabled={saving}
                maxLength={140}
                autoComplete="off"
              />
            </Field>
            <Field
              label={s.chequeForm.notes}
              error={errors.notes}
              htmlFor="cheque-notes"
              className="sm:col-span-2"
            >
              <Textarea
                id="cheque-notes"
                value={notes}
                onChange={(e) => {
                  setNotes(e.target.value)
                  clearError('notes')
                }}
                placeholder={s.chequeForm.notesPlaceholder}
                invalid={!!errors.notes}
                disabled={saving}
                rows={2}
                maxLength={520}
              />
            </Field>
          </div>
        </section>
      </form>
    </Modal>
  )
}

export default ChequeModal

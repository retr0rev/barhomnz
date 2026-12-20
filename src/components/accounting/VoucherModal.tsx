/**
 * Create receipt/payment voucher modal (Barhomnz 4.1).
 *
 * Validates date, party, contra account, method/currency/amount, shows a live
 * approximate USD equivalent from the store SYP rate and posts the voucher
 * through `accountingApi.vouchers.create`.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Check, Info, ReceiptText, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  customersApi,
  newClientRequestId,
  suppliersApi,
  type AccountDto,
  type AccountType,
  type CustomerDto,
  type SupplierDto,
  type VoucherInput,
  type VoucherKind,
  type VoucherMethod,
  type VoucherCurrency,
} from '../../lib/api'
import { convertCurrencyMinorToUsdCents } from '../../lib/rates'
import { costCentersApi, type CostCenterDto } from '../../lib/costBudgetApi'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import costCentersStrings from '../../i18n/v2/costCenters'
import { useAppStore } from '../../store/useAppStore'
import { Button, Field, Input, Modal, Select } from '../kit'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
  isGroupAccount,
  isIsoDate,
  localizedPair,
  parseCurrencyMinorText,
  SectionTitle,
  todayIso,
  useAsyncData,
} from './shared'

const ACCOUNT_TYPES: readonly AccountType[] = [
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
]

type PartyTypeValue = 'none' | 'customer' | 'supplier' | 'other'

const METHODS: readonly VoucherMethod[] = ['cash', 'shamcash', 'card', 'wallet']

export function VoucherModal({
  kind,
  initialKind,
  onClose,
  onSaved,
}: {
  kind?: VoucherKind
  initialKind?: VoucherKind
  onClose: () => void
  onSaved: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const cs = tr(costCentersStrings, lang)
  const rates = useAppStore((state) => state.rates)
  const today = todayIso()
  const effectiveKind: VoucherKind = kind ?? initialKind ?? 'receipt'
  const isReceipt = effectiveKind === 'receipt'

  const accountsState = useAsyncData<AccountDto[]>(
    () => accountingApi.accounts.list({ active: 'all' }),
    [],
  )
  const costCentersState = useAsyncData<CostCenterDto[]>(
    () => costCentersApi.list(),
    [],
  )
  const costCenters = useMemo(
    () => costCentersState.data ?? [],
    [costCentersState.data],
  )
  const leafAccounts = useMemo(
    () =>
      (accountsState.data ?? []).filter((a) => a.active && !isGroupAccount(a)),
    [accountsState.data],
  )
  const accountGroups = useMemo(
    () =>
      ACCOUNT_TYPES.map((type) => ({
        type,
        items: leafAccounts.filter((a) => a.type === type),
      })).filter((group) => group.items.length > 0),
    [leafAccounts],
  )

  const [voucherDate, setVoucherDate] = useState(today)
  const [partyType, setPartyType] = useState<PartyTypeValue>('none')
  const [partyId, setPartyId] = useState('')
  const [partyName, setPartyName] = useState('')
  const [contraAccountId, setContraAccountId] = useState('')
  const [costCenterId, setCostCenterId] = useState('')
  const [method, setMethod] = useState<VoucherMethod>('cash')
  const [currency, setCurrency] = useState<VoucherCurrency>('USD')
  const [amount, setAmount] = useState('')
  const [description, setDescription] = useState('')
  const [reference, setReference] = useState('')
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)

  const [customers, setCustomers] = useState<CustomerDto[]>([])
  const [suppliers, setSuppliers] = useState<SupplierDto[]>([])
  const [partiesLoading, setPartiesLoading] = useState(true)
  const [partiesError, setPartiesError] = useState(false)

  useEffect(() => {
    let alive = true
    setPartiesLoading(true)
    setPartiesError(false)
    Promise.all([customersApi.list(), suppliersApi.list()])
      .then(([customerRows, supplierRows]) => {
        if (!alive) return
        setCustomers(customerRows)
        setSuppliers(supplierRows)
        setPartiesLoading(false)
      })
      .catch(() => {
        if (!alive) return
        setPartiesError(true)
        setPartiesLoading(false)
      })
    return () => {
      alive = false
    }
  }, [])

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

  function defaultContraFor(nextType: PartyTypeValue): string {
    if (nextType === 'customer') {
      const ar = leafAccounts.find((a) => a.systemKey === 'ar')
      return ar ? String(ar.id) : ''
    }
    if (nextType === 'supplier') {
      const ap = leafAccounts.find((a) => a.systemKey === 'ap')
      return ap ? String(ap.id) : ''
    }
    return ''
  }

  // Once accounts finish loading, fill the default AR/AP contra for a party
  // type that was selected before the list arrived.
  useEffect(() => {
    if (!accountsState.data) return
    setContraAccountId((prev) => {
      if (prev !== '' && leafAccounts.some((a) => String(a.id) === prev)) return prev
      if (partyType === 'customer' || partyType === 'supplier') {
        return defaultContraFor(partyType)
      }
      return prev
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountsState.data, partyType])

  function handlePartyTypeChange(next: PartyTypeValue) {
    setPartyType(next)
    setPartyId('')
    setPartyName('')
    clearError('party', 'partyName', 'contra')
    setContraAccountId((prev) => {
      if (next === 'customer' || next === 'supplier') return defaultContraFor(next)
      if (next === 'other') {
        const num = Number(prev)
        const acc = leafAccounts.find((a) => a.id === num)
        return acc && acc.systemKey !== 'ar' && acc.systemKey !== 'ap' ? prev : ''
      }
      return ''
    })
  }

  const selectedContra = useMemo(() => {
    if (!contraAccountId) return null
    const num = Number(contraAccountId)
    return leafAccounts.find((a) => a.id === num) ?? null
  }, [contraAccountId, leafAccounts])

  const minorAmount = useMemo(() => parseCurrencyMinorText(amount, currency), [amount, currency])

  const usdPreviewCents = useMemo(() => {
    if (minorAmount === null || minorAmount <= 0) return null
    if (currency === 'USD') return minorAmount
    const rate = rates?.SYP
    if (!rate?.unitsPerUsd) return null
    try {
      const cents = convertCurrencyMinorToUsdCents(minorAmount, 'SYP', rate.unitsPerUsd)
      return Number.isSafeInteger(cents) && cents > 0 ? cents : null
    } catch {
      return null
    }
  }, [minorAmount, currency, rates])

  const isCashLike = method === 'cash' || method === 'shamcash'

  const contraName = selectedContra
    ? `${selectedContra.code} — ${localizedPair(selectedContra, lang)}`
    : '—'
  const paymentAccountLabel = s.vouchers.methodAccount[method]
  const expectedLinesText = fill(
    isReceipt ? s.voucherForm.linesPreviewReceipt : s.voucherForm.linesPreviewPayment,
    { paymentAccount: paymentAccountLabel, contraAccount: contraName },
  )

  function handleClose() {
    if (saving) return
    onClose()
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const next: Record<string, string> = {}

    const trimmedDate = voucherDate.trim()
    if (!trimmedDate) next.voucherDate = s.voucherForm.errors.dateRequired
    else if (!isIsoDate(trimmedDate)) next.voucherDate = s.voucherForm.errors.dateInvalid
    else if (trimmedDate > today) next.voucherDate = s.voucherForm.errors.dateFuture

    let partyIdNum: number | null = null
    const trimmedPartyName = partyName.trim()
    if (partyType === 'customer' || partyType === 'supplier') {
      const parsedParty = Number(partyId)
      if (partyId === '' || !Number.isSafeInteger(parsedParty) || parsedParty < 1) {
        next.party = s.voucherForm.errors.partyRequired
      } else {
        partyIdNum = parsedParty
      }
    } else if (partyType === 'other') {
      if (trimmedPartyName.length > 160) {
        next.partyName = s.voucherForm.errors.partyNameTooLong
      }
    }

    const contraNum = Number(contraAccountId)
    const contraOk =
      contraAccountId !== '' && Number.isSafeInteger(contraNum) && contraNum > 0
    if (!contraOk) {
      next.contraAccountId = s.voucherForm.errors.contraRequired
    } else if (selectedContra?.systemKey === 'ar' && partyType !== 'customer') {
      next.contraAccountId = s.voucherForm.contraMismatchCustomer
    } else if (selectedContra?.systemKey === 'ap' && partyType !== 'supplier') {
      next.contraAccountId = s.voucherForm.contraMismatchSupplier
    }

    if (minorAmount === null || minorAmount <= 0) {
      next.amount = s.voucherForm.errors.amountInvalid
    }

    const trimmedDesc = description.trim()
    if (!trimmedDesc) next.description = s.voucherForm.errors.descriptionRequired
    else if (trimmedDesc.length > 300) next.description = s.voucherForm.errors.descriptionTooLong

    const trimmedRef = reference.trim()
    if (trimmedRef.length > 200) next.reference = s.voucherForm.errors.referenceTooLong

    const trimmedNote = note.trim()
    if (trimmedNote.length > 1000) next.note = s.voucherForm.errors.noteTooLong

    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }

    setErrors({})
    setSaving(true)
    try {
      const input: VoucherInput = {
        kind: effectiveKind,
        voucherDate: trimmedDate,
        contraAccountId: contraNum,
        method,
        currency,
        amountMinor: minorAmount as number,
        reference: trimmedRef || null,
        description: trimmedDesc,
        note: trimmedNote || null,
        clientRequestId: newClientRequestId(),
      }
      if (partyType === 'customer' || partyType === 'supplier') {
        input.partyType = partyType
        input.partyId = partyIdNum
      } else if (partyType === 'other') {
        input.partyType = 'other'
        input.partyName = trimmedPartyName || null
      }
      if (costCenterId !== '') {
        const ccNum = Number(costCenterId)
        if (Number.isSafeInteger(ccNum) && ccNum > 0) input.costCenterId = ccNum
      }
      const saved = await accountingApi.vouchers.create(input)
      toast.success(fill(s.vouchers.toasts.created, { no: saved.voucherNo }))
      onSaved()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'voucher-form'
  const partyList: Array<{ id: number; name: string; phone: string | null }> =
    partyType === 'customer'
      ? customers
      : partyType === 'supplier'
        ? suppliers
        : []
  const accountsLoading = accountsState.loading && accountsState.data === null

  return (
    <Modal
      open
      onClose={handleClose}
      size="2xl"
      dismissible={!saving}
      title={isReceipt ? s.voucherForm.createReceiptTitle : s.voucherForm.createPaymentTitle}
      description={
        isReceipt ? s.voucherForm.createReceiptDesc : s.voucherForm.createPaymentDesc
      }
      icon={<ReceiptText className="size-5" />}
      closeLabel={s.voucherForm.cancel}
      footer={
        <>
          <p className="me-auto hidden text-[11.5px] text-muted sm:block">
            {s.common.requiredNote}
          </p>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.voucherForm.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {saving
              ? s.voucherForm.saving
              : isReceipt
                ? s.voucherForm.saveReceipt
                : s.voucherForm.savePayment}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-5">
        <section>
          <SectionTitle>{isReceipt ? s.vouchers.receiptTitle : s.vouchers.paymentTitle}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={s.voucherForm.voucherDate}
              required
              error={errors.voucherDate}
              hint={s.voucherForm.voucherDateHint}
              htmlFor="voucher-date"
            >
              <Input
                id="voucher-date"
                type="date"
                value={voucherDate}
                max={today}
                onChange={(e) => {
                  setVoucherDate(e.target.value)
                  clearError('voucherDate')
                }}
                invalid={!!errors.voucherDate}
                disabled={saving}
                dir="ltr"
                className="num text-start"
                data-autofocus
              />
            </Field>

            <Field label={s.voucherForm.partyType} htmlFor="voucher-party-type">
              <Select
                id="voucher-party-type"
                value={partyType}
                onChange={(e) => handlePartyTypeChange(e.target.value as PartyTypeValue)}
                disabled={saving}
              >
                <option value="none">{s.voucherForm.partyTypeNone}</option>
                <option value="customer">{s.partyTypes.customer}</option>
                <option value="supplier">{s.partyTypes.supplier}</option>
                <option value="other">{s.partyTypes.other}</option>
              </Select>
            </Field>

            {partyType === 'customer' || partyType === 'supplier' ? (
              <Field
                label={partyType === 'customer' ? s.voucherForm.customer : s.voucherForm.supplier}
                required
                error={errors.party}
                hint={
                  partiesError
                    ? s.reports.filters.partyLoadError
                    : !partiesLoading && partyList.length === 0
                      ? partyType === 'customer'
                        ? s.reports.filters.partyEmptyCustomers
                        : s.reports.filters.partyEmptySuppliers
                      : undefined
                }
                htmlFor="voucher-party-id"
              >
                <Select
                  id="voucher-party-id"
                  value={partyId}
                  onChange={(e) => {
                    setPartyId(e.target.value)
                    clearError('party')
                  }}
                  invalid={!!errors.party}
                  disabled={saving || partiesLoading || partyList.length === 0}
                >
                  {partiesLoading ? (
                    <option value="">{s.voucherForm.partyLoading}</option>
                  ) : partyList.length === 0 ? (
                    <option value="">{s.voucherForm.partyEmpty}</option>
                  ) : (
                    <>
                      <option value="">{s.voucherForm.partyPlaceholder}</option>
                      {partyList.map((p) => (
                        <option key={p.id} value={String(p.id)}>
                          {p.name}
                          {p.phone ? ` — ${p.phone}` : ''}
                        </option>
                      ))}
                    </>
                  )}
                </Select>
              </Field>
            ) : null}

            {partyType === 'other' ? (
              <Field
                label={s.voucherForm.partyOther}
                error={errors.partyName}
                htmlFor="voucher-party-name"
              >
                <Input
                  id="voucher-party-name"
                  value={partyName}
                  onChange={(e) => {
                    setPartyName(e.target.value)
                    clearError('partyName')
                  }}
                  placeholder={s.voucherForm.partyOtherPlaceholder}
                  invalid={!!errors.partyName}
                  disabled={saving}
                  maxLength={180}
                  autoComplete="off"
                />
              </Field>
            ) : null}

            <Field
              label={s.voucherForm.contraAccount}
              required
              error={errors.contraAccountId}
              hint={
                accountsLoading
                  ? s.voucherForm.contraLoading
                  : !accountsState.error && leafAccounts.length === 0
                    ? s.voucherForm.contraNoAccounts
                    : s.voucherForm.contraHint
              }
              htmlFor="voucher-contra"
              className="sm:col-span-2"
            >
              <Select
                id="voucher-contra"
                value={contraAccountId}
                onChange={(e) => {
                  setContraAccountId(e.target.value)
                  clearError('contraAccountId')
                }}
                invalid={!!errors.contraAccountId}
                disabled={saving || accountsLoading || leafAccounts.length === 0}
              >
                <option value="">
                  {accountsLoading ? s.voucherForm.contraLoading : s.voucherForm.contraPlaceholder}
                </option>
                {accountGroups.map((group) => (
                  <optgroup key={group.type} label={fill(s.openingForm.accountGroup, { type: s.accountTypes[group.type] })}>
                    {group.items.map((a) => (
                      <option key={a.id} value={String(a.id)}>
                        {a.code} — {localizedPair(a, lang)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </Select>
            </Field>

            <Field
              label={cs.fields.costCenter}
              htmlFor="voucher-cost-center"
              className="sm:col-span-2"
            >
              <Select
                id="voucher-cost-center"
                value={costCenterId}
                onChange={(e) => setCostCenterId(e.target.value)}
                disabled={saving}
              >
                <option value="">
                  {costCentersState.loading && costCenters.length === 0
                    ? cs.picker.loading
                    : cs.picker.none}
                </option>
                {costCenters.map((cc) => (
                  <option key={cc.id} value={String(cc.id)}>
                    {cc.code} — {localizedPair(cc, lang)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {accountsState.error ? (
            <InlineAlert
              tone="warning"
              className="mt-3"
              icon={<TriangleAlert className="size-4" />}
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void accountsState.reload()}
                  className="h-8"
                >
                  {s.common.retry}
                </Button>
              }
            >
              {accountingErrorText(accountsState.error, s)}
            </InlineAlert>
          ) : null}
        </section>

        <section>
          <SectionTitle>{s.voucherForm.method}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={s.voucherForm.method} htmlFor="voucher-method">
              <Select
                id="voucher-method"
                value={method}
                onChange={(e) => setMethod(e.target.value as VoucherMethod)}
                disabled={saving}
              >
                {METHODS.map((m) => (
                  <option key={m} value={m}>
                    {s.vouchers.methods[m]}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label={s.voucherForm.currency} htmlFor="voucher-currency">
              <Select
                id="voucher-currency"
                value={currency}
                onChange={(e) => {
                  setCurrency(e.target.value as VoucherCurrency)
                  clearError('amount')
                }}
                disabled={saving}
              >
                <option value="USD">{s.voucherForm.currencyUsd}</option>
                <option value="SYP">{s.voucherForm.currencySyp}</option>
              </Select>
            </Field>

            <Field
              label={fill(s.voucherForm.amount, { currency })}
              required
              error={errors.amount}
              htmlFor="voucher-amount"
            >
              <Input
                id="voucher-amount"
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value)
                  clearError('amount')
                }}
                placeholder={s.voucherForm.amountPlaceholder}
                inputMode="decimal"
                dir="ltr"
                className="num text-start"
                leading={
                  <span className="text-[12px] font-medium text-muted">
                    {currency === 'USD' ? '$' : 'SYP'}
                  </span>
                }
                invalid={!!errors.amount}
                disabled={saving}
                autoComplete="off"
              />
            </Field>

            <div className="flex flex-col justify-center rounded-2xl border border-line bg-surface-2/40 px-3.5 py-3">
              <p className="text-[11px] font-medium text-muted">{s.voucherForm.usdPreview}</p>
              {currency === 'USD' ? (
                <p className="num mt-1 text-[15px] font-semibold text-ink">
                  {minorAmount !== null && minorAmount > 0 ? formatUsd(minorAmount, lang) : '—'}
                </p>
              ) : usdPreviewCents !== null ? (
                <>
                  <p className="num mt-1 text-[15px] font-semibold text-ink">
                    {formatUsd(usdPreviewCents, lang)}
                  </p>
                  <p className="mt-1 text-[11px] leading-5 text-muted">
                    {s.voucherForm.usdPreviewNote}
                  </p>
                </>
              ) : (
                <p className="mt-1 text-[11.5px] leading-5 text-warning">
                  {s.voucherForm.usdMissingRate}
                </p>
              )}
            </div>

            {isCashLike ? (
              <div className="sm:col-span-2">
                <InlineAlert tone="info" icon={<Info className="size-4" />}>
                  <span className="block">{s.voucherForm.shiftHint}</span>
                  {!isReceipt ? (
                    <span className="mt-0.5 block text-[11.5px] text-muted">
                      {s.voucherForm.paymentDrawerHint}
                    </span>
                  ) : null}
                </InlineAlert>
              </div>
            ) : null}
          </div>
        </section>

        <section>
          <SectionTitle>{s.voucherForm.description}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={s.voucherForm.description}
              required
              error={errors.description}
              htmlFor="voucher-description"
              className="sm:col-span-2"
            >
              <Input
                id="voucher-description"
                value={description}
                onChange={(e) => {
                  setDescription(e.target.value)
                  clearError('description')
                }}
                placeholder={s.voucherForm.descriptionPlaceholder}
                invalid={!!errors.description}
                disabled={saving}
                maxLength={320}
                autoComplete="off"
              />
            </Field>
            <Field
              label={s.voucherForm.reference}
              error={errors.reference}
              htmlFor="voucher-reference"
            >
              <Input
                id="voucher-reference"
                value={reference}
                onChange={(e) => {
                  setReference(e.target.value)
                  clearError('reference')
                }}
                placeholder={s.voucherForm.referencePlaceholder}
                invalid={!!errors.reference}
                disabled={saving}
                maxLength={220}
                autoComplete="off"
              />
            </Field>
            <Field label={s.voucherForm.note} error={errors.note} htmlFor="voucher-note">
              <Input
                id="voucher-note"
                value={note}
                onChange={(e) => {
                  setNote(e.target.value)
                  clearError('note')
                }}
                placeholder={s.voucherForm.notePlaceholder}
                invalid={!!errors.note}
                disabled={saving}
                maxLength={1020}
                autoComplete="off"
              />
            </Field>
          </div>
        </section>

        <section className="rounded-2xl border border-line bg-surface-2/50 p-4">
          <p className="text-[11.5px] font-semibold text-ink">
            {s.voucherForm.linesPreviewTitle}
          </p>
          <p className="mt-1 text-[12.5px] leading-6 text-ink/80">{expectedLinesText}</p>
        </section>
      </form>
    </Modal>
  )
}

export default VoucherModal

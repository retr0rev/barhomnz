/**
 * Manual opening entry modal (Barhomnz 4.1).
 *
 * Modeled on `JournalEntryModal`: dynamic balanced lines (leaf active accounts
 * only), optional party tagging with directory selection for AR/AP lines, a
 * "balance difference on 3900" helper and party validation matching the server.
 */
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { BookOpenCheck, Check, Info, Plus, Scale, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  customersApi,
  suppliersApi,
  type AccountDto,
  type AccountType,
  type CustomerDto,
  type JournalLineInput,
  type OpeningEntryInput,
  type SupplierDto,
} from '../../lib/api'
import { toMajorInput } from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { Badge, Button, Field, Input, Modal, Select, Textarea } from '../kit'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
  isGroupAccount,
  isIsoDate,
  localizedPair,
  parseUsdCentsText,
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

type PartyTypeValue = '' | 'customer' | 'supplier' | 'other'

interface LineDraft {
  key: number
  accountId: string
  memo: string
  partyType: PartyTypeValue
  partyId: string
  partyName: string
  debit: string
  credit: string
}

function blankLine(key: number): LineDraft {
  return {
    key,
    accountId: '',
    memo: '',
    partyType: '',
    partyId: '',
    partyName: '',
    debit: '',
    credit: '',
  }
}

export function OpeningEntryModal({
  accounts,
  onClose,
  onSaved,
}: {
  accounts: AccountDto[]
  onClose: () => void
  onSaved: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const today = todayIso()

  const activeAccounts = useMemo(
    () => accounts.filter((a) => a.active && !isGroupAccount(a)),
    [accounts],
  )
  const accountById = useMemo(() => {
    const map = new Map<number, AccountDto>()
    for (const a of accounts) map.set(a.id, a)
    return map
  }, [accounts])
  const accountGroups = useMemo(
    () =>
      ACCOUNT_TYPES.map((type) => ({
        type,
        items: activeAccounts.filter((a) => a.type === type),
      })).filter((group) => group.items.length > 0),
    [activeAccounts],
  )
  const equityAccount = useMemo(
    () => activeAccounts.find((a) => a.systemKey === 'opening_equity') ?? null,
    [activeAccounts],
  )

  const directory = useAsyncData<{ customers: CustomerDto[]; suppliers: SupplierDto[] }>(
    async () => {
      const [customers, suppliers] = await Promise.all([
        customersApi.list(),
        suppliersApi.list(),
      ])
      return { customers, suppliers }
    },
    [],
  )
  const customers = directory.data?.customers ?? []
  const suppliers = directory.data?.suppliers ?? []
  const directoryLoading = directory.loading && directory.data === null

  const [entryDate, setEntryDate] = useState(today)
  const [description, setDescription] = useState(s.openingForm.descriptionPlaceholder)
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<LineDraft[]>(() => [blankLine(1), blankLine(2)])
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)
  const nextKey = useRef(3)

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

  function clearLineErrors(key: number) {
    const prefix = `line-${key}-`
    setErrors((prev) => {
      const entries = Object.entries(prev).filter(([k]) => !k.startsWith(prefix))
      if (entries.length === Object.keys(prev).length) return prev
      return Object.fromEntries(entries) as Record<string, string | undefined>
    })
  }

  function updateLine(key: number, patch: Partial<LineDraft>) {
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)))
    clearLineErrors(key)
    clearError('totals')
  }

  function handleDebitChange(key: number, value: string) {
    const prev = lines.find((l) => l.key === key)
    if (!prev) return
    updateLine(key, value.trim() !== '' ? { debit: value, credit: '' } : { debit: value })
  }

  function handleCreditChange(key: number, value: string) {
    const prev = lines.find((l) => l.key === key)
    if (!prev) return
    updateLine(key, value.trim() !== '' ? { credit: value, debit: '' } : { credit: value })
  }

  function handlePartyTypeChange(key: number, value: PartyTypeValue) {
    const prev = lines.find((l) => l.key === key)
    if (!prev) return
    updateLine(key, {
      partyType: value,
      partyId: '',
      partyName: value === '' ? '' : prev.partyName,
    })
  }

  function handlePartyDirectoryChange(key: number, value: string) {
    const line = lines.find((l) => l.key === key)
    if (!line) return
    if (!value) {
      updateLine(key, { partyId: '' })
      return
    }
    const list = line.partyType === 'customer' ? customers : suppliers
    const selected = list.find((p) => String(p.id) === value)
    updateLine(key, { partyId: value, partyName: selected?.name ?? line.partyName })
  }

  function handlePartyNameChange(key: number, value: string) {
    const line = lines.find((l) => l.key === key)
    if (!line) return
    // Manual edits detach the directory link so the typed free name is used.
    updateLine(key, { partyName: value, partyId: '' })
  }

  function addLine() {
    setLines((prev) => [...prev, blankLine(nextKey.current++)])
    clearError('totals')
  }

  function removeLine(key: number) {
    if (lines.length <= 2) return
    setLines((prev) => prev.filter((l) => l.key !== key))
    clearLineErrors(key)
    clearError('totals')
  }

  const totals = useMemo(() => {
    let debit = 0
    let credit = 0
    let invalid = false
    for (const line of lines) {
      const d = parseUsdCentsText(line.debit)
      const c = parseUsdCentsText(line.credit)
      if (d === null || c === null) invalid = true
      debit += d ?? 0
      credit += c ?? 0
    }
    return { debit, credit, invalid, difference: debit - credit }
  }, [lines])

  const balanced = !totals.invalid && totals.debit > 0 && totals.debit === totals.credit
  const canSubmit = balanced && !saving

  function handleBalanceDifference() {
    if (saving || totals.invalid) return
    if (!equityAccount) {
      toast.error(s.openingForm.balanceNoAccount)
      return
    }
    const equityIdStr = String(equityAccount.id)
    const existingIndex = lines.findIndex((l) => l.accountId === equityIdStr)
    const others =
      existingIndex >= 0 ? lines.filter((_, index) => index !== existingIndex) : lines
    let otherDebit = 0
    let otherCredit = 0
    for (const line of others) {
      const d = parseUsdCentsText(line.debit)
      const c = parseUsdCentsText(line.credit)
      if (d === null || c === null) return
      otherDebit += d
      otherCredit += c
    }
    const diff = otherDebit - otherCredit
    const amountText = diff === 0 ? '' : toMajorInput(Math.abs(diff), 'USD')
    if (existingIndex >= 0) {
      const targetKey = lines[existingIndex].key
      setLines((prev) =>
        prev.map((line, index) =>
          index === existingIndex
            ? {
                ...line,
                ...(diff === 0
                  ? { debit: '', credit: '' }
                  : diff < 0
                    ? { debit: amountText, credit: '' }
                    : { credit: amountText, debit: '' }),
              }
            : line,
        ),
      )
      clearLineErrors(targetKey)
    } else if (diff !== 0) {
      const newLine: LineDraft = {
        ...blankLine(nextKey.current++),
        accountId: equityIdStr,
        ...(diff < 0 ? { debit: amountText } : { credit: amountText }),
      }
      setLines((prev) => [...prev, newLine])
    }
    clearError('totals')
  }

  function handleClose() {
    if (saving) return
    onClose()
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const next: Record<string, string> = {}

    const trimmedDate = entryDate.trim()
    if (!trimmedDate) next.entryDate = s.openingForm.errors.dateRequired
    else if (!isIsoDate(trimmedDate)) next.entryDate = s.openingForm.errors.dateInvalid
    else if (trimmedDate > today) next.entryDate = s.openingForm.errors.dateFuture

    const trimmedDesc = description.trim()
    if (!trimmedDesc) next.description = s.openingForm.errors.descriptionRequired
    else if (trimmedDesc.length > 300) {
      next.description = s.openingForm.errors.descriptionTooLong
    }

    const trimmedNote = note.trim()
    if (trimmedNote.length > 1000) next.note = s.openingForm.errors.noteTooLong

    if (lines.length < 2) next.totals = s.openingForm.errors.linesMin

    const payloadLines: JournalLineInput[] = []
    lines.forEach((l) => {
      const accountNum = Number(l.accountId)
      const accountOk =
        l.accountId !== '' && Number.isSafeInteger(accountNum) && accountNum > 0
      const account = accountOk ? accountById.get(accountNum) ?? null : null
      if (!accountOk || !account) {
        next[`line-${l.key}-account`] = s.openingForm.errors.accountRequired
      } else if (isGroupAccount(account)) {
        next[`line-${l.key}-account`] = s.openingForm.errors.accountGroup
      } else if (!account.active) {
        next[`line-${l.key}-account`] = s.openingForm.errors.accountInactive
      }

      const d = parseUsdCentsText(l.debit)
      const c = parseUsdCentsText(l.credit)
      let debitCents = 0
      let creditCents = 0
      if (d === null || c === null) {
        next[`line-${l.key}-amount`] = s.openingForm.errors.amountInvalid
      } else {
        debitCents = d
        creditCents = c
        if (debitCents > 0 && creditCents > 0) {
          next[`line-${l.key}-amount`] = s.openingForm.errors.bothSides
        } else if (debitCents === 0 && creditCents === 0) {
          next[`line-${l.key}-amount`] =
            l.debit.trim() !== '' || l.credit.trim() !== ''
              ? s.openingForm.errors.amountInvalid
              : s.openingForm.errors.amountZero
        }
      }

      const memo = l.memo.trim()
      if (memo.length > 200) next[`line-${l.key}-memo`] = s.openingForm.errors.memoTooLong

      let partyType: 'customer' | 'supplier' | 'other' | null = null
      let partyName: string | null = null
      let partyIdNum: number | null = null
      if (l.partyType !== '') {
        partyType = l.partyType
        partyName = l.partyName.trim()
        if (!partyName) next[`line-${l.key}-partyName`] = s.openingForm.errors.partyRequired
        else if (partyName.length > 160) {
          next[`line-${l.key}-partyName`] = s.openingForm.errors.partyTooLong
        }
        if (partyType === 'customer' || partyType === 'supplier') {
          if (l.partyId !== '') {
            const parsedParty = Number(l.partyId)
            if (Number.isSafeInteger(parsedParty) && parsedParty > 0) {
              partyIdNum = parsedParty
            }
          }
        }
      } else if (l.partyName.trim() !== '') {
        partyType = 'other'
        partyName = l.partyName.trim()
        if (partyName.length > 160) {
          next[`line-${l.key}-partyName`] = s.openingForm.errors.partyTooLong
        }
      }

      if (account && account.systemKey === 'ar') {
        if (partyType !== 'customer') {
          next[`line-${l.key}-partyType`] = s.openingForm.errors.partyArCustomer
        }
        if (!partyName) {
          next[`line-${l.key}-partyName`] = s.openingForm.errors.partyRequired
        }
      } else if (account && account.systemKey === 'ap') {
        if (partyType !== 'supplier') {
          next[`line-${l.key}-partyType`] = s.openingForm.errors.partyApSupplier
        }
        if (!partyName) {
          next[`line-${l.key}-partyName`] = s.openingForm.errors.partyRequired
        }
      }

      if (accountOk && account) {
        payloadLines.push({
          accountId: accountNum,
          ...(debitCents > 0
            ? { debitUsdCents: debitCents }
            : { creditUsdCents: creditCents }),
          memo: memo || null,
          ...(partyType ? { partyType, partyName } : {}),
          ...(partyIdNum !== null ? { partyId: partyIdNum } : {}),
        })
      }
    })

    if (totals.invalid) next.totals = s.openingForm.errors.amountInvalid
    else if (totals.debit !== totals.credit) next.totals = s.openingForm.errors.unbalanced
    else if (totals.debit <= 0) next.totals = s.openingForm.errors.zeroTotal

    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }

    const payload: OpeningEntryInput = {
      entryDate: trimmedDate,
      description: trimmedDesc,
      note: trimmedNote || null,
      lines: payloadLines,
    }

    setErrors({})
    setSaving(true)
    try {
      const saved = await accountingApi.opening.create(payload)
      toast.success(fill(s.opening.toasts.created, { entryNo: saved.entryNo }))
      onSaved()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'opening-entry-form'
  const balanceButtonLabel = fill(s.openingForm.balanceDifference, {
    code: equityAccount?.code ?? '3900',
  })
  const balanceButtonTitle = equityAccount
    ? fill(s.openingForm.balanceDifferenceHint, { code: equityAccount.code })
    : s.openingForm.balanceNoAccount

  return (
    <Modal
      open
      onClose={handleClose}
      size="3xl"
      dismissible={!saving}
      title={s.openingForm.title}
      description={s.openingForm.intro}
      icon={<BookOpenCheck className="size-5" />}
      closeLabel={s.openingForm.cancel}
      footer={
        <>
          <div className="me-auto hidden items-center gap-2 text-[11.5px] text-muted sm:flex">
            {balanced ? (
              <Badge tone="success" dot>
                {s.openingForm.balanced}
              </Badge>
            ) : (
              <Badge tone={totals.debit > 0 ? 'danger' : 'neutral'} dot>
                {s.openingForm.unbalanced}
              </Badge>
            )}
            <span className="num">
              {s.openingForm.totals}: {formatUsd(totals.debit, lang)}
            </span>
          </div>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.openingForm.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={saving}
            disabled={!canSubmit}
            icon={<Check className="size-4" />}
          >
            {saving ? s.openingForm.saving : s.openingForm.save}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="space-y-5"
      >
        <section>
          <SectionTitle>{s.journalDetail.title}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={s.openingForm.entryDate}
              required
              error={errors.entryDate}
              hint={s.openingForm.entryDateHint}
              htmlFor="oe-entry-date"
            >
              <Input
                id="oe-entry-date"
                type="date"
                value={entryDate}
                max={today}
                onChange={(e) => {
                  setEntryDate(e.target.value)
                  clearError('entryDate')
                }}
                invalid={!!errors.entryDate}
                disabled={saving}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <Field
              label={s.openingForm.description}
              required
              error={errors.description}
              htmlFor="oe-description"
            >
              <Input
                id="oe-description"
                value={description}
                onChange={(e) => {
                  setDescription(e.target.value)
                  clearError('description')
                }}
                placeholder={s.openingForm.descriptionPlaceholder}
                invalid={!!errors.description}
                disabled={saving}
                maxLength={320}
                autoComplete="off"
                data-autofocus
              />
            </Field>
            <Field
              label={s.openingForm.note}
              error={errors.note}
              htmlFor="oe-note"
              className="sm:col-span-2"
            >
              <Textarea
                id="oe-note"
                value={note}
                onChange={(e) => {
                  setNote(e.target.value)
                  clearError('note')
                }}
                placeholder={s.openingForm.notePlaceholder}
                invalid={!!errors.note}
                disabled={saving}
                rows={2}
                maxLength={1020}
              />
            </Field>
          </div>
        </section>

        <section>
          <SectionTitle>{s.openingForm.linesTitle}</SectionTitle>
          <p className="mb-3 flex items-start gap-1.5 text-[11.5px] leading-5 text-muted">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <span>{s.openingForm.addHint}</span>
          </p>

          {activeAccounts.length === 0 ? (
            <InlineAlert tone="warning" className="mb-3">
              {s.openingForm.noAccounts}
            </InlineAlert>
          ) : null}

          <div className="space-y-3">
            {lines.map((line, index) => {
              const n = index + 1
              const accountError = errors[`line-${line.key}-account`]
              const amountError = errors[`line-${line.key}-amount`]
              const memoError = errors[`line-${line.key}-memo`]
              const partyTypeError = errors[`line-${line.key}-partyType`]
              const partyNameError = errors[`line-${line.key}-partyName`]
              const showDirectory =
                line.partyType === 'customer' || line.partyType === 'supplier'
              const partyList: Array<{ id: number; name: string }> =
                line.partyType === 'customer'
                  ? customers
                  : line.partyType === 'supplier'
                    ? suppliers
                    : []
              return (
                <div
                  key={line.key}
                  className="rounded-2xl border border-line bg-surface-2/40 p-3 sm:p-3.5"
                >
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-[12px] font-semibold text-ink">
                      <span className="num flex size-6 items-center justify-center rounded-lg bg-brand-soft text-[11px] font-semibold text-brand">
                        {n}
                      </span>
                      {fill(s.openingForm.lineLabel, { n })}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => removeLine(line.key)}
                      disabled={lines.length <= 2 || saving}
                      aria-label={fill(s.openingForm.removeLineAria, { n })}
                      title={
                        lines.length <= 2
                          ? s.openingForm.removeLineDisabledHint
                          : fill(s.openingForm.removeLineAria, { n })
                      }
                      className="text-danger hover:bg-danger-soft"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-12">
                    <Field
                      label={s.openingForm.account}
                      required
                      error={accountError}
                      htmlFor={`oe-line-${line.key}-account`}
                      className="sm:col-span-6"
                    >
                      <Select
                        id={`oe-line-${line.key}-account`}
                        value={line.accountId}
                        onChange={(e) => updateLine(line.key, { accountId: e.target.value })}
                        invalid={!!accountError}
                        disabled={saving}
                        aria-label={fill(s.openingForm.accountSelectAria, { n })}
                      >
                        <option value="">{s.openingForm.accountPlaceholder}</option>
                        {accountGroups.map((group) => (
                          <optgroup
                            key={group.type}
                            label={fill(s.openingForm.accountGroup, {
                              type: s.accountTypes[group.type],
                            })}
                          >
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
                      label={s.openingForm.debit}
                      error={amountError}
                      htmlFor={`oe-line-${line.key}-debit`}
                      className="sm:col-span-3"
                    >
                      <Input
                        id={`oe-line-${line.key}-debit`}
                        value={line.debit}
                        onChange={(e) => handleDebitChange(line.key, e.target.value)}
                        placeholder="0.00"
                        inputMode="decimal"
                        dir="ltr"
                        className="num text-start"
                        leading={
                          <span className="text-[12px] font-medium text-muted">$</span>
                        }
                        invalid={!!amountError}
                        disabled={saving}
                        aria-label={fill(s.openingForm.debitAria, { n })}
                        autoComplete="off"
                      />
                    </Field>

                    <Field
                      label={s.openingForm.credit}
                      htmlFor={`oe-line-${line.key}-credit`}
                      className="sm:col-span-3"
                    >
                      <Input
                        id={`oe-line-${line.key}-credit`}
                        value={line.credit}
                        onChange={(e) => handleCreditChange(line.key, e.target.value)}
                        placeholder="0.00"
                        inputMode="decimal"
                        dir="ltr"
                        className="num text-start"
                        leading={
                          <span className="text-[12px] font-medium text-muted">$</span>
                        }
                        invalid={!!amountError}
                        disabled={saving}
                        aria-label={fill(s.openingForm.creditAria, { n })}
                        autoComplete="off"
                      />
                    </Field>

                    {showDirectory ? (
                      <Field
                        label={s.openingForm.partyDirectory}
                        htmlFor={`oe-line-${line.key}-party-dir`}
                        hint={
                          directory.error
                            ? s.reports.filters.partyLoadError
                            : directoryLoading
                              ? s.openingForm.partyDirectoryLoading
                              : undefined
                        }
                        className="sm:col-span-6"
                      >
                        <Select
                          id={`oe-line-${line.key}-party-dir`}
                          value={line.partyId}
                          onChange={(e) =>
                            handlePartyDirectoryChange(line.key, e.target.value)
                          }
                          disabled={saving}
                        >
                          <option value="">
                            {directoryLoading
                              ? s.openingForm.partyDirectoryLoading
                              : s.openingForm.partyDirectoryNone}
                          </option>
                          {partyList.map((p) => (
                            <option key={p.id} value={String(p.id)}>
                              {p.name}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    ) : null}

                    <Field
                      label={s.openingForm.memo}
                      error={memoError}
                      htmlFor={`oe-line-${line.key}-memo`}
                      className={showDirectory ? 'sm:col-span-6' : 'sm:col-span-12'}
                    >
                      <Input
                        id={`oe-line-${line.key}-memo`}
                        value={line.memo}
                        onChange={(e) => updateLine(line.key, { memo: e.target.value })}
                        placeholder={s.openingForm.memoPlaceholder}
                        invalid={!!memoError}
                        disabled={saving}
                        maxLength={220}
                        autoComplete="off"
                      />
                    </Field>

                    <Field
                      label={s.openingForm.partyType}
                      error={partyTypeError}
                      htmlFor={`oe-line-${line.key}-party-type`}
                      className="sm:col-span-3"
                    >
                      <Select
                        id={`oe-line-${line.key}-party-type`}
                        value={line.partyType}
                        onChange={(e) =>
                          handlePartyTypeChange(line.key, e.target.value as PartyTypeValue)
                        }
                        invalid={!!partyTypeError}
                        disabled={saving}
                      >
                        <option value="">{s.openingForm.partyTypeNone}</option>
                        <option value="customer">{s.partyTypes.customer}</option>
                        <option value="supplier">{s.partyTypes.supplier}</option>
                        <option value="other">{s.partyTypes.other}</option>
                      </Select>
                    </Field>

                    <Field
                      label={s.openingForm.partyName}
                      error={partyNameError}
                      htmlFor={`oe-line-${line.key}-party-name`}
                      className="sm:col-span-9"
                    >
                      <Input
                        id={`oe-line-${line.key}-party-name`}
                        value={line.partyName}
                        onChange={(e) => handlePartyNameChange(line.key, e.target.value)}
                        placeholder={s.openingForm.partyNamePlaceholder}
                        invalid={!!partyNameError}
                        disabled={line.partyType === '' || saving}
                        maxLength={180}
                        autoComplete="off"
                      />
                    </Field>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <Button
              variant="secondary"
              size="sm"
              icon={<Plus className="size-4" />}
              onClick={addLine}
              disabled={saving}
            >
              {s.openingForm.addLine}
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              {!equityAccount ? (
                <span className="text-[11.5px] text-warning">
                  {s.openingForm.balanceNoAccount}
                </span>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                icon={<Scale className="size-4" />}
                onClick={handleBalanceDifference}
                disabled={
                  saving ||
                  totals.invalid ||
                  totals.difference === 0 ||
                  !equityAccount
                }
                title={balanceButtonTitle}
              >
                {balanceButtonLabel}
              </Button>
            </div>
          </div>
        </section>

        <section className="rounded-2xl border border-line bg-surface-2/50 p-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-line bg-surface px-3.5 py-2.5">
              <p className="text-[11.5px] text-muted">{s.openingForm.totals}</p>
              <p className="num mt-0.5 font-display text-[17px] font-semibold leading-7 text-ink">
                {formatUsd(totals.debit, lang)}
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface px-3.5 py-2.5">
              <p className="text-[11.5px] text-muted">{s.openingForm.totalsCredit}</p>
              <p className="num mt-0.5 font-display text-[17px] font-semibold leading-7 text-ink">
                {formatUsd(totals.credit, lang)}
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface px-3.5 py-2.5">
              <p className="text-[11.5px] text-muted">{s.openingForm.difference}</p>
              <p
                className={
                  'num mt-0.5 font-display text-[17px] font-semibold leading-7 ' +
                  (totals.difference === 0 ? 'text-muted' : 'text-danger')
                }
              >
                {formatUsd(totals.difference, lang)}
              </p>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11.5px] leading-5 text-muted">
              {s.openingForm.balanceHint}
            </p>
            <Badge tone={balanced ? 'success' : 'warning'} dot>
              {balanced ? s.openingForm.balanced : s.openingForm.unbalanced}
            </Badge>
          </div>

          {totals.invalid ? (
            <p className="mt-2 text-[11.5px] text-danger">
              {s.openingForm.errors.amountInvalid}
            </p>
          ) : null}
          {errors.totals ? (
            <p role="alert" className="mt-2 text-[11.5px] font-medium text-danger">
              {errors.totals}
            </p>
          ) : null}
        </section>
      </form>
    </Modal>
  )
}

export default OpeningEntryModal

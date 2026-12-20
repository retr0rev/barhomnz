import { useMemo, useRef, useState, type FormEvent } from 'react'
import { Check, Info, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type AccountDto,
  type AccountType,
  type JournalEntryInput,
  type JournalLineInput,
} from '../../lib/api'
import { costCentersApi, type CostCenterDto } from '../../lib/costBudgetApi'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import costCentersStrings from '../../i18n/v2/costCenters'
import { Badge, Button, Field, Input, Modal, Select, Textarea } from '../kit'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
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
  costCenterId: string
  memo: string
  partyType: PartyTypeValue
  partyName: string
  debit: string
  credit: string
}

function blankLine(key: number): LineDraft {
  return {
    key,
    accountId: '',
    costCenterId: '',
    memo: '',
    partyType: '',
    partyName: '',
    debit: '',
    credit: '',
  }
}

export function JournalEntryModal({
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
  const cs = tr(costCentersStrings, lang)
  const today = todayIso()

  const costCentersState = useAsyncData<CostCenterDto[]>(
    () => costCentersApi.list(),
    [],
  )
  const costCenters = useMemo(
    () => costCentersState.data ?? [],
    [costCentersState.data],
  )

  const activeAccounts = useMemo(
    () => accounts.filter((a) => a.active && a.isGroup !== true),
    [accounts],
  )
  const accountGroups = useMemo(
    () =>
      ACCOUNT_TYPES.map((t) => ({
        type: t,
        items: activeAccounts.filter((a) => a.type === t),
      })).filter((g) => g.items.length > 0),
    [activeAccounts],
  )

  const [entryDate, setEntryDate] = useState(today)
  const [description, setDescription] = useState('')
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
    updateLine(key, value === '' ? { partyType: value, partyName: '' } : { partyType: value })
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

  function handleClose() {
    if (saving) return
    onClose()
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const next: Record<string, string> = {}

    const trimmedDate = entryDate.trim()
    if (!trimmedDate) next.entryDate = s.journalForm.errors.dateRequired
    else if (!isIsoDate(trimmedDate)) next.entryDate = s.journalForm.errors.dateInvalid
    else if (trimmedDate > today) next.entryDate = s.journalForm.errors.dateFuture

    const trimmedDesc = description.trim()
    if (!trimmedDesc) next.description = s.journalForm.errors.descriptionRequired
    else if (trimmedDesc.length > 300) next.description = s.journalForm.errors.descriptionTooLong

    const trimmedNote = note.trim()
    if (trimmedNote.length > 1000) next.note = s.journalForm.errors.noteTooLong

    if (lines.length < 2) next.totals = s.journalForm.errors.linesMin

    const payloadLines: JournalLineInput[] = []
    lines.forEach((l) => {
      const accountNum = Number(l.accountId)
      const accountOk =
        l.accountId !== '' && Number.isSafeInteger(accountNum) && accountNum > 0
      if (!accountOk) next[`line-${l.key}-account`] = s.journalForm.errors.accountRequired

      const d = parseUsdCentsText(l.debit)
      const c = parseUsdCentsText(l.credit)
      let debitCents = 0
      let creditCents = 0
      if (d === null || c === null) {
        next[`line-${l.key}-amount`] = s.journalForm.errors.amountInvalid
      } else {
        debitCents = d
        creditCents = c
        if (debitCents > 0 && creditCents > 0) {
          next[`line-${l.key}-amount`] = s.journalForm.errors.bothSides
        } else if (debitCents === 0 && creditCents === 0) {
          next[`line-${l.key}-amount`] =
            l.debit.trim() !== '' || l.credit.trim() !== ''
              ? s.journalForm.errors.amountInvalid
              : s.journalForm.errors.amountZero
        }
      }

      const memo = l.memo.trim()
      if (memo.length > 200) next[`line-${l.key}-memo`] = s.journalForm.errors.memoTooLong

      const costCenterNum = Number(l.costCenterId)
      const costCenterId =
        l.costCenterId !== '' &&
        Number.isSafeInteger(costCenterNum) &&
        costCenterNum > 0
          ? costCenterNum
          : null

      let partyType: 'customer' | 'supplier' | 'other' | null = null
      let partyName: string | null = null
      if (l.partyType !== '') {
        partyType = l.partyType
        partyName = l.partyName.trim()
        if (!partyName) next[`line-${l.key}-partyName`] = s.journalForm.errors.partyRequired
        else if (partyName.length > 160) {
          next[`line-${l.key}-partyName`] = s.journalForm.errors.partyTooLong
        }
      } else if (l.partyName.trim() !== '') {
        partyType = 'other'
        partyName = l.partyName.trim()
        if (partyName.length > 160) {
          next[`line-${l.key}-partyName`] = s.journalForm.errors.partyTooLong
        }
      }

      if (accountOk) {
        payloadLines.push({
          accountId: accountNum,
          ...(debitCents > 0
            ? { debitUsdCents: debitCents }
            : { creditUsdCents: creditCents }),
          memo: memo || null,
          ...(costCenterId !== null ? { costCenterId } : {}),
          ...(partyType ? { partyType, partyName } : {}),
        })
      }
    })

    if (totals.invalid) next.totals = s.journalForm.errors.amountInvalid
    else if (totals.debit !== totals.credit) next.totals = s.journalForm.errors.unbalanced
    else if (totals.debit <= 0) next.totals = s.journalForm.errors.zeroTotal

    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }

    const payload: JournalEntryInput = {
      entryDate: trimmedDate,
      description: trimmedDesc,
      note: trimmedNote || null,
      lines: payloadLines,
    }

    setErrors({})
    setSaving(true)
    try {
      const saved = await accountingApi.journal.create(payload)
      toast.success(fill(s.journalForm.toasts.created, { entryNo: saved.entryNo }))
      onSaved()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'journal-entry-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="3xl"
      dismissible={!saving}
      title={s.journalForm.title}
      description={s.journalForm.intro}
      closeLabel={s.journalForm.cancel}
      footer={
        <>
          <div className="me-auto hidden items-center gap-2 text-[11.5px] text-muted sm:flex">
            {balanced ? (
              <Badge tone="success" dot>
                {s.journalForm.balanced}
              </Badge>
            ) : (
              <Badge tone={totals.debit > 0 ? 'danger' : 'neutral'} dot>
                {s.journalForm.unbalanced}
              </Badge>
            )}
            <span className="num">
              {s.journalForm.totals}: {formatUsd(totals.debit, lang)}
            </span>
          </div>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.journalForm.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={saving}
            disabled={!canSubmit}
            icon={<Check className="size-4" />}
          >
            {saving ? s.journalForm.saving : s.journalForm.save}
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
              label={s.journalForm.entryDate}
              required
              error={errors.entryDate}
              hint={s.journalForm.entryDateHint}
              htmlFor="je-entry-date"
            >
              <Input
                id="je-entry-date"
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
              label={s.journalForm.description}
              required
              error={errors.description}
              htmlFor="je-description"
            >
              <Input
                id="je-description"
                value={description}
                onChange={(e) => {
                  setDescription(e.target.value)
                  clearError('description')
                }}
                placeholder={s.journalForm.descriptionPlaceholder}
                invalid={!!errors.description}
                disabled={saving}
                maxLength={320}
                autoComplete="off"
                data-autofocus
              />
            </Field>
            <Field
              label={s.journalForm.note}
              error={errors.note}
              htmlFor="je-note"
              className="sm:col-span-2"
            >
              <Textarea
                id="je-note"
                value={note}
                onChange={(e) => {
                  setNote(e.target.value)
                  clearError('note')
                }}
                placeholder={s.journalForm.notePlaceholder}
                invalid={!!errors.note}
                disabled={saving}
                rows={2}
                maxLength={1020}
              />
            </Field>
          </div>
        </section>

        <section>
          <SectionTitle>{s.journalForm.linesTitle}</SectionTitle>
          <p className="mb-3 flex items-start gap-1.5 text-[11.5px] leading-5 text-muted">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <span>{s.journalForm.addHint}</span>
          </p>

          {activeAccounts.length === 0 ? (
            <InlineAlert tone="warning" className="mb-3">
              {s.journalForm.noAccounts}
            </InlineAlert>
          ) : null}

          <div className="space-y-3">
            {lines.map((line, index) => {
              const n = index + 1
              const accountError = errors[`line-${line.key}-account`]
              const amountError = errors[`line-${line.key}-amount`]
              const memoError = errors[`line-${line.key}-memo`]
              const partyError = errors[`line-${line.key}-partyName`]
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
                      {fill(s.journalForm.lineLabel, { n })}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => removeLine(line.key)}
                      disabled={lines.length <= 2 || saving}
                      aria-label={fill(s.journalForm.removeLineAria, { n })}
                      title={
                        lines.length <= 2
                          ? s.journalForm.removeLineDisabledHint
                          : fill(s.journalForm.removeLineAria, { n })
                      }
                      className="text-danger hover:bg-danger-soft"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-12">
                    <Field
                      label={s.journalForm.account}
                      required
                      error={accountError}
                      htmlFor={`je-line-${line.key}-account`}
                      className="sm:col-span-6"
                    >
                      <Select
                        id={`je-line-${line.key}-account`}
                        value={line.accountId}
                        onChange={(e) => updateLine(line.key, { accountId: e.target.value })}
                        invalid={!!accountError}
                        disabled={saving}
                        aria-label={fill(s.journalForm.accountSelectAria, { n })}
                      >
                        <option value="">{s.journalForm.accountPlaceholder}</option>
                        {accountGroups.map((group) => (
                          <optgroup
                            key={group.type}
                            label={fill(s.journalForm.accountGroup, {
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
                      label={s.journalForm.debit}
                      error={amountError}
                      htmlFor={`je-line-${line.key}-debit`}
                      className="sm:col-span-3"
                    >
                      <Input
                        id={`je-line-${line.key}-debit`}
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
                        aria-label={fill(s.journalForm.debitAria, { n })}
                        autoComplete="off"
                      />
                    </Field>

                    <Field
                      label={s.journalForm.credit}
                      htmlFor={`je-line-${line.key}-credit`}
                      className="sm:col-span-3"
                    >
                      <Input
                        id={`je-line-${line.key}-credit`}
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
                        aria-label={fill(s.journalForm.creditAria, { n })}
                        autoComplete="off"
                      />
                    </Field>

                    <Field
                      label={s.journalForm.memo}
                      error={memoError}
                      htmlFor={`je-line-${line.key}-memo`}
                      className="sm:col-span-3"
                    >
                      <Input
                        id={`je-line-${line.key}-memo`}
                        value={line.memo}
                        onChange={(e) => updateLine(line.key, { memo: e.target.value })}
                        placeholder={s.journalForm.memoPlaceholder}
                        invalid={!!memoError}
                        disabled={saving}
                        maxLength={220}
                        autoComplete="off"
                      />
                    </Field>

                    <Field
                      label={cs.fields.costCenter}
                      htmlFor={`je-line-${line.key}-cost-center`}
                      className="sm:col-span-3"
                    >
                      <Select
                        id={`je-line-${line.key}-cost-center`}
                        value={line.costCenterId}
                        onChange={(e) =>
                          updateLine(line.key, { costCenterId: e.target.value })
                        }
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

                    <Field
                      label={s.journalForm.partyType}
                      htmlFor={`je-line-${line.key}-party-type`}
                      className="sm:col-span-3"
                    >
                      <Select
                        id={`je-line-${line.key}-party-type`}
                        value={line.partyType}
                        onChange={(e) =>
                          handlePartyTypeChange(line.key, e.target.value as PartyTypeValue)
                        }
                        disabled={saving}
                      >
                        <option value="">{s.partyTypes.none}</option>
                        <option value="customer">{s.partyTypes.customer}</option>
                        <option value="supplier">{s.partyTypes.supplier}</option>
                        <option value="other">{s.partyTypes.other}</option>
                      </Select>
                    </Field>

                    <Field
                      label={s.journalForm.partyName}
                      error={partyError}
                      htmlFor={`je-line-${line.key}-party-name`}
                      className="sm:col-span-3"
                    >
                      <Input
                        id={`je-line-${line.key}-party-name`}
                        value={line.partyName}
                        onChange={(e) =>
                          updateLine(line.key, { partyName: e.target.value })
                        }
                        placeholder={s.journalForm.partyNamePlaceholder}
                        invalid={!!partyError}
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

          <div className="mt-3">
            <Button
              variant="secondary"
              size="sm"
              icon={<Plus className="size-4" />}
              onClick={addLine}
              disabled={saving}
            >
              {s.journalForm.addLine}
            </Button>
          </div>
        </section>

        <section className="rounded-2xl border border-line bg-surface-2/50 p-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-line bg-surface px-3.5 py-2.5">
              <p className="text-[11.5px] text-muted">{s.journalForm.totals}</p>
              <p className="num mt-0.5 font-display text-[17px] font-semibold leading-7 text-ink">
                {formatUsd(totals.debit, lang)}
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface px-3.5 py-2.5">
              <p className="text-[11.5px] text-muted">{s.journalForm.totalsCredit}</p>
              <p className="num mt-0.5 font-display text-[17px] font-semibold leading-7 text-ink">
                {formatUsd(totals.credit, lang)}
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface px-3.5 py-2.5">
              <p className="text-[11.5px] text-muted">{s.journalForm.difference}</p>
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
              {s.journalForm.balanceHint}
            </p>
            <Badge tone={balanced ? 'success' : 'warning'} dot>
              {balanced ? s.journalForm.balanced : s.journalForm.unbalanced}
            </Badge>
          </div>

          {totals.invalid ? (
            <p className="mt-2 text-[11.5px] text-danger">
              {s.journalForm.errors.amountInvalid}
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

export default JournalEntryModal

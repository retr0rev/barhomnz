import { useMemo, useState, type FormEvent } from 'react'
import { Building2, Check, Pencil } from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type AccountDto,
  type FixedAssetDto,
  type FixedAssetInput,
  type FixedAssetPatchInput,
} from '../../lib/api'
import { normalizeDigits, toMajorInput } from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { Button, Field, Input, Modal, Select, Textarea } from '../kit'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
  isIsoDate,
  localizedPair,
  parseUsdCentsText,
  SectionTitle,
  todayIso,
} from './shared'

export function AssetModal({
  mode,
  asset,
  accounts,
  accountsLoading,
  accountsError,
  onClose,
  onSaved,
}: {
  mode: 'create' | 'edit'
  asset: FixedAssetDto | null
  accounts: AccountDto[]
  accountsLoading: boolean
  accountsError: boolean
  onClose: () => void
  onSaved: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const today = todayIso()
  const isEdit = mode === 'edit' && asset !== null
  const locked = isEdit && asset.depreciations.length > 0

  const [nameAr, setNameAr] = useState(asset?.nameAr ?? '')
  const [nameEn, setNameEn] = useState(asset?.nameEn ?? '')
  const [code, setCode] = useState(asset?.code ?? '')
  const [category, setCategory] = useState(asset?.category ?? '')
  const [purchaseDate, setPurchaseDate] = useState(asset?.purchaseDate ?? today)
  const [cost, setCost] = useState(() =>
    asset && asset.costUsdCents > 0 ? toMajorInput(asset.costUsdCents, 'USD') : '',
  )
  const [salvage, setSalvage] = useState(() =>
    asset ? toMajorInput(asset.salvageUsdCents, 'USD') : '',
  )
  const [usefulLife, setUsefulLife] = useState(
    asset ? String(asset.usefulLifeMonths) : '',
  )
  const [fundingAccountId, setFundingAccountId] = useState(
    asset ? String(asset.fundingAccountId) : '',
  )
  const [notes, setNotes] = useState(asset?.notes ?? '')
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

  const fundingOptions = useMemo(() => {
    const activeAssetAccounts = accounts.filter((a) => a.active && a.type === 'asset')
    if (
      isEdit &&
      asset &&
      !activeAssetAccounts.some((a) => a.id === asset.fundingAccountId)
    ) {
      const current: AccountDto = {
        id: asset.fundingAccountId,
        code: asset.fundingAccountCode ?? String(asset.fundingAccountId),
        nameAr:
          asset.fundingAccountNameAr ?? asset.fundingAccountNameEn ?? `#${asset.fundingAccountId}`,
        nameEn:
          asset.fundingAccountNameEn ?? asset.fundingAccountNameAr ?? `#${asset.fundingAccountId}`,
        type: 'asset',
        parentId: null,
        systemKey: null,
        isSystem: false,
        active: false,
        note: null,
        debitUsdCents: 0,
        creditUsdCents: 0,
        balanceUsdCents: 0,
        createdAt: '',
        updatedAt: '',
      }
      return [current, ...activeAssetAccounts]
    }
    return activeAssetAccounts
  }, [accounts, isEdit, asset])

  const parsedCost = parseUsdCentsText(cost)
  const parsedSalvage = parseUsdCentsText(salvage)
  const parsedLifeRaw = normalizeDigits(usefulLife ?? '').trim()
  const parsedLife =
    /^\d+$/.test(parsedLifeRaw) && Number.isSafeInteger(Number(parsedLifeRaw))
      ? Number(parsedLifeRaw)
      : null
  const monthlyPreview =
    parsedCost !== null &&
    parsedCost > 0 &&
    parsedSalvage !== null &&
    parsedSalvage >= 0 &&
    parsedSalvage <= parsedCost &&
    parsedLife !== null &&
    parsedLife >= 1 &&
    parsedLife <= 1200
      ? Math.floor((parsedCost - parsedSalvage) / parsedLife)
      : null

  function handleClose() {
    if (saving) return
    onClose()
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const next: Record<string, string> = {}
    const trimmedAr = nameAr.trim()
    const trimmedEn = nameEn.trim()
    const trimmedCode = code.trim()
    const trimmedCategory = category.trim()
    const trimmedNotes = notes.trim()

    if (!trimmedAr) next.nameAr = s.assetForm.errors.nameArRequired
    else if (trimmedAr.length > 120) next.nameAr = s.assetForm.errors.nameTooLong
    if (!trimmedEn) next.nameEn = s.assetForm.errors.nameEnRequired
    else if (trimmedEn.length > 120) next.nameEn = s.assetForm.errors.nameTooLong
    if (trimmedCode.length > 40) next.code = s.assetForm.errors.codeTooLong
    if (trimmedCategory.length > 80) next.category = s.assetForm.errors.categoryTooLong
    if (trimmedNotes.length > 500) next.notes = s.assetForm.errors.notesTooLong

    let costCents = parsedCost ?? 0
    let salvageCents = parsedSalvage ?? 0
    let lifeMonths = parsedLife ?? 0
    let fundingId = Number(fundingAccountId)

    if (!locked) {
      const trimmedDate = purchaseDate.trim()
      if (!trimmedDate) next.purchaseDate = s.assetForm.errors.purchaseDateRequired
      else if (!isIsoDate(trimmedDate)) {
        next.purchaseDate = s.assetForm.errors.purchaseDateInvalid
      } else if (trimmedDate > today) {
        next.purchaseDate = s.assetForm.errors.purchaseDateFuture
      }

      if (!cost.trim() || parsedCost === null || parsedCost <= 0) {
        next.cost = s.assetForm.errors.costInvalid
      } else {
        costCents = parsedCost
      }

      if (parsedSalvage === null) {
        next.salvage = s.assetForm.errors.salvageInvalid
      } else {
        salvageCents = parsedSalvage
        if (next.cost === undefined && salvageCents > costCents) {
          next.salvage = s.assetForm.errors.salvageTooHigh
        }
      }

      if (parsedLife === null || parsedLife < 1 || parsedLife > 1200) {
        next.usefulLife = s.assetForm.errors.lifeInvalid
      } else {
        lifeMonths = parsedLife
      }

      if (
        fundingAccountId === '' ||
        !Number.isSafeInteger(fundingId) ||
        fundingId < 1
      ) {
        next.fundingAccountId = s.assetForm.errors.fundingRequired
      }
    }

    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }

    setErrors({})
    setSaving(true)
    try {
      if (isEdit && asset) {
        const patch: FixedAssetPatchInput = locked
          ? {
              nameAr: trimmedAr,
              nameEn: trimmedEn,
              category: trimmedCategory || null,
              notes: trimmedNotes || null,
            }
          : {
              code: trimmedCode || null,
              nameAr: trimmedAr,
              nameEn: trimmedEn,
              category: trimmedCategory || null,
              purchaseDate: purchaseDate.trim(),
              costUsdCents: costCents,
              salvageUsdCents: salvageCents,
              usefulLifeMonths: lifeMonths,
              fundingAccountId: fundingId,
              notes: trimmedNotes || null,
            }
        const saved = await accountingApi.fixedAssets.update(asset.id, patch)
        toast.success(
          fill(s.assetForm.toasts.updated, { name: localizedPair(saved, lang) }),
        )
      } else {
        const input: FixedAssetInput = {
          code: trimmedCode || null,
          nameAr: trimmedAr,
          nameEn: trimmedEn,
          category: trimmedCategory || null,
          purchaseDate: purchaseDate.trim(),
          costUsdCents: costCents,
          salvageUsdCents: salvageCents,
          usefulLifeMonths: lifeMonths,
          fundingAccountId: fundingId,
          notes: trimmedNotes || null,
        }
        const saved = await accountingApi.fixedAssets.create(input)
        toast.success(
          fill(s.assetForm.toasts.created, { name: localizedPair(saved, lang) }),
        )
      }
      onSaved()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'asset-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="lg"
      dismissible={!saving}
      title={isEdit ? s.assetForm.editTitle : s.assetForm.createTitle}
      description={isEdit ? s.assetForm.editDesc : s.assetForm.createDesc}
      icon={isEdit ? <Pencil className="size-5" /> : <Building2 className="size-5" />}
      closeLabel={s.assetForm.cancel}
      footer={
        <>
          <p className="me-auto hidden text-[11.5px] text-muted sm:block">
            {locked
              ? s.assets.lockedHint
              : monthlyPreview !== null && monthlyPreview > 0
                ? fill(s.assetForm.monthlyPreview, {
                    amount: formatUsd(monthlyPreview, lang),
                  })
                : s.common.requiredNote}
          </p>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.assetForm.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {isEdit ? s.assetForm.saveEdit : s.assetForm.saveCreate}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-5">
        {locked ? (
          <InlineAlert tone="warning">{s.assets.lockedHint}</InlineAlert>
        ) : null}

        <section>
          <SectionTitle>{s.assets.thAsset}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={s.assetForm.nameAr} required error={errors.nameAr} htmlFor="asset-name-ar">
              <Input
                id="asset-name-ar"
                value={nameAr}
                onChange={(e) => {
                  setNameAr(e.target.value)
                  clearError('nameAr')
                }}
                placeholder={s.assetForm.nameArPlaceholder}
                invalid={!!errors.nameAr}
                disabled={saving}
                dir="rtl"
                className="text-start"
                autoComplete="off"
                data-autofocus
              />
            </Field>
            <Field label={s.assetForm.nameEn} required error={errors.nameEn} htmlFor="asset-name-en">
              <Input
                id="asset-name-en"
                value={nameEn}
                onChange={(e) => {
                  setNameEn(e.target.value)
                  clearError('nameEn')
                }}
                placeholder={s.assetForm.nameEnPlaceholder}
                invalid={!!errors.nameEn}
                disabled={saving}
                dir="ltr"
                className="text-start"
                autoComplete="off"
              />
            </Field>
            <Field label={s.assetForm.code} error={errors.code} htmlFor="asset-code">
              <Input
                id="asset-code"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value)
                  clearError('code')
                }}
                placeholder={s.assetForm.codePlaceholder}
                invalid={!!errors.code}
                disabled={saving}
                maxLength={60}
                dir="ltr"
                className="num text-start"
                autoComplete="off"
              />
            </Field>
            <Field label={s.assetForm.category} error={errors.category} htmlFor="asset-category">
              <Input
                id="asset-category"
                value={category}
                onChange={(e) => {
                  setCategory(e.target.value)
                  clearError('category')
                }}
                placeholder={s.assetForm.categoryPlaceholder}
                invalid={!!errors.category}
                disabled={saving}
                maxLength={100}
                autoComplete="off"
              />
            </Field>
          </div>
        </section>

        <section>
          <SectionTitle>{s.assetForm.cost}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={s.assetForm.purchaseDate}
              required
              error={errors.purchaseDate}
              hint={s.assetForm.purchaseDateHint}
              htmlFor="asset-purchase-date"
            >
              <Input
                id="asset-purchase-date"
                type="date"
                value={purchaseDate}
                max={today}
                onChange={(e) => {
                  setPurchaseDate(e.target.value)
                  clearError('purchaseDate')
                }}
                invalid={!!errors.purchaseDate}
                disabled={locked || saving}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <Field
              label={s.assetForm.usefulLifeMonths}
              required
              error={errors.usefulLife}
              hint={s.assetForm.usefulLifeMonthsHint}
              htmlFor="asset-life"
            >
              <Input
                id="asset-life"
                value={usefulLife}
                onChange={(e) => {
                  setUsefulLife(e.target.value)
                  clearError('usefulLife')
                }}
                placeholder="60"
                inputMode="numeric"
                invalid={!!errors.usefulLife}
                disabled={locked || saving}
                dir="ltr"
                className="num text-start"
                autoComplete="off"
              />
            </Field>
            <Field
              label={s.assetForm.cost}
              required
              error={errors.cost}
              htmlFor="asset-cost"
            >
              <Input
                id="asset-cost"
                value={cost}
                onChange={(e) => {
                  setCost(e.target.value)
                  clearError('cost', 'salvage')
                }}
                placeholder="0.00"
                inputMode="decimal"
                dir="ltr"
                className="num text-start"
                leading={<span className="text-[12px] font-medium text-muted">$</span>}
                invalid={!!errors.cost}
                disabled={locked || saving}
                autoComplete="off"
              />
            </Field>
            <Field
              label={s.assetForm.salvage}
              error={errors.salvage}
              hint={s.assetForm.salvageHint}
              htmlFor="asset-salvage"
            >
              <Input
                id="asset-salvage"
                value={salvage}
                onChange={(e) => {
                  setSalvage(e.target.value)
                  clearError('salvage')
                }}
                placeholder="0.00"
                inputMode="decimal"
                dir="ltr"
                className="num text-start"
                leading={<span className="text-[12px] font-medium text-muted">$</span>}
                invalid={!!errors.salvage}
                disabled={locked || saving}
                autoComplete="off"
              />
            </Field>
            <Field
              label={s.assetForm.fundingAccount}
              required
              error={errors.fundingAccountId}
              hint={
                accountsError
                  ? s.assetForm.fundingUnavailable
                  : accountsLoading
                    ? s.assetForm.fundingAccountLoading
                    : s.assetForm.fundingAccountHint
              }
              htmlFor="asset-funding"
              className="sm:col-span-2"
            >
              <Select
                id="asset-funding"
                value={fundingAccountId}
                onChange={(e) => {
                  setFundingAccountId(e.target.value)
                  clearError('fundingAccountId')
                }}
                invalid={!!errors.fundingAccountId}
                disabled={locked || saving}
              >
                <option value="">{s.assetForm.fundingAccountPlaceholder}</option>
                {fundingOptions.map((a) => (
                  <option key={a.id} value={String(a.id)}>
                    {a.code} — {localizedPair(a, lang)}
                    {isEdit && a.id === asset?.fundingAccountId && !a.active
                      ? ` (${s.common.inactive})`
                      : ''}
                  </option>
                ))}
              </Select>
            </Field>
            {!locked && fundingOptions.length === 0 && !accountsLoading && !accountsError ? (
              <div className="sm:col-span-2">
                <InlineAlert tone="warning">{s.assetForm.fundingNoAccounts}</InlineAlert>
              </div>
            ) : null}
          </div>
        </section>

        <section>
          <Field label={s.assetForm.notes} error={errors.notes} htmlFor="asset-notes">
            <Textarea
              id="asset-notes"
              value={notes}
              onChange={(e) => {
                setNotes(e.target.value)
                clearError('notes')
              }}
              placeholder={s.assetForm.notesPlaceholder}
              invalid={!!errors.notes}
              disabled={saving}
              rows={2}
              maxLength={520}
            />
          </Field>
        </section>
      </form>
    </Modal>
  )
}

export default AssetModal

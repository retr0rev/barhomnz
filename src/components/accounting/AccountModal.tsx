import { useMemo, useState, type FormEvent } from 'react'
import { Check, Info, Lock, Pencil } from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type AccountDto,
  type AccountInput,
  type AccountPatchInput,
  type AccountType,
} from '../../lib/api'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { Button, Field, Input, Modal, Select, Switch, Textarea } from '../kit'
import { accountingErrorText, InlineAlert, localizedPair } from './shared'

const ACCOUNT_TYPES: readonly AccountType[] = [
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
]

export function AccountModal({
  mode,
  account,
  accounts,
  onClose,
  onSaved,
}: {
  mode: 'create' | 'edit'
  account: AccountDto | null
  accounts: AccountDto[]
  onClose: () => void
  onSaved: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)

  const isEdit = mode === 'edit' && account !== null
  const isGroup = isEdit && account.isGroup === true
  const isSystem = isEdit && (account.isSystem || isGroup)

  const [code, setCode] = useState(account?.code ?? '')
  const [nameAr, setNameAr] = useState(account?.nameAr ?? '')
  const [nameEn, setNameEn] = useState(account?.nameEn ?? '')
  const [type, setType] = useState<AccountType | ''>(account?.type ?? '')
  const [parentId, setParentId] = useState(
    account?.parentId != null ? String(account.parentId) : '',
  )
  const [note, setNote] = useState(account?.note ?? '')
  const [active, setActive] = useState(account?.active ?? true)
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

  /* Exclude the account itself and its descendants from the parent choices. */
  const parentOptions = useMemo(() => {
    if (!isEdit || !account) return accounts
    const excluded = new Set<number>([account.id])
    let grew = true
    while (grew) {
      grew = false
      for (const a of accounts) {
        if (a.parentId !== null && excluded.has(a.parentId) && !excluded.has(a.id)) {
          excluded.add(a.id)
          grew = true
        }
      }
    }
    return accounts.filter((a) => !excluded.has(a.id))
  }, [accounts, isEdit, account])

  const parentGroups = useMemo(
    () =>
      ACCOUNT_TYPES.map((t) => ({
        type: t,
        items: parentOptions.filter((a) => a.type === t),
      })).filter((g) => g.items.length > 0),
    [parentOptions],
  )

  function handleClose() {
    if (saving) return
    onClose()
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const next: Record<string, string> = {}
    const trimmedCode = code.trim()
    const trimmedAr = nameAr.trim()
    const trimmedEn = nameEn.trim()
    const trimmedNote = note.trim()

    if (!trimmedCode) next.code = s.accountForm.errors.codeRequired
    else if (trimmedCode.length > 20) next.code = s.accountForm.errors.codeTooLong
    if (!trimmedAr) next.nameAr = s.accountForm.errors.nameArRequired
    else if (trimmedAr.length > 120) next.nameAr = s.accountForm.errors.nameTooLong
    if (!trimmedEn) next.nameEn = s.accountForm.errors.nameEnRequired
    else if (trimmedEn.length > 120) next.nameEn = s.accountForm.errors.nameTooLong
    if (!isSystem && !type) next.type = s.accountForm.errors.typeRequired
    if (trimmedNote.length > 300) next.note = s.accountForm.errors.noteTooLong

    let parentNum: number | null = null
    if (parentId !== '') {
      const parsed = Number(parentId)
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        next.parentId = s.accountForm.errors.parentInvalid
      } else {
        parentNum = parsed
      }
    }
    if (isEdit && account && parentNum === account.id) {
      next.parentId = s.accountForm.errors.parentInvalid
    }

    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }

    setErrors({})
    setSaving(true)
    try {
      if (isEdit && account) {
        const patch: AccountPatchInput = isSystem
          ? {
              nameAr: trimmedAr,
              nameEn: trimmedEn,
              parentId: parentNum,
              note: trimmedNote || null,
            }
          : {
              code: trimmedCode,
              nameAr: trimmedAr,
              nameEn: trimmedEn,
              type: type as AccountType,
              parentId: parentNum,
              note: trimmedNote || null,
              active,
            }
        const saved = await accountingApi.accounts.update(account.id, patch)
        toast.success(
          fill(s.accountForm.toasts.updated, { name: localizedPair(saved, lang) }),
        )
      } else {
        const input: AccountInput = {
          code: trimmedCode,
          nameAr: trimmedAr,
          nameEn: trimmedEn,
          type: type as AccountType,
          parentId: parentNum,
          note: trimmedNote || null,
          active: true,
        }
        const saved = await accountingApi.accounts.create(input)
        toast.success(
          fill(s.accountForm.toasts.created, { name: localizedPair(saved, lang) }),
        )
      }
      onSaved()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'account-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="lg"
      dismissible={!saving}
      title={isEdit ? s.accountForm.editTitle : s.accountForm.createTitle}
      description={isEdit ? s.accountForm.editDesc : s.accountForm.createDesc}
      icon={
        isSystem ? (
          <Lock className="size-5" />
        ) : isEdit ? (
          <Pencil className="size-5" />
        ) : (
          <Info className="size-5" />
        )
      }
      closeLabel={s.accountForm.cancel}
      footer={
        <>
          <p className="me-auto hidden text-[11.5px] text-muted sm:block">
            {s.common.requiredNote}
          </p>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.accountForm.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {isEdit ? s.accountForm.saveEdit : s.accountForm.saveCreate}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        {isSystem ? (
          <InlineAlert tone="info" icon={<Lock className="size-4" />}>
            <span className="font-medium text-ink">
              {isGroup ? s.accountForm.groupTitle : s.accountForm.systemTitle}
            </span>
            <span className="block text-[12px] text-muted">
              {isGroup ? s.accountForm.groupHint : s.accountForm.systemHint}
            </span>
          </InlineAlert>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label={s.accountForm.code}
            required
            error={errors.code}
            hint={isSystem ? undefined : s.accountForm.codeHint}
            htmlFor="account-code"
          >
            <Input
              id="account-code"
              value={code}
              onChange={(e) => {
                setCode(e.target.value)
                clearError('code')
              }}
              placeholder={s.accountForm.codePlaceholder}
              invalid={!!errors.code}
              disabled={isSystem || saving}
              maxLength={40}
              dir="ltr"
              className="num text-start"
              autoComplete="off"
              data-autofocus={isSystem ? undefined : true}
            />
          </Field>

          <Field label={s.accountForm.type} required={!isSystem} error={errors.type} htmlFor="account-type">
            <Select
              id="account-type"
              value={type}
              onChange={(e) => {
                setType(e.target.value as AccountType | '')
                clearError('type')
              }}
              invalid={!!errors.type}
              disabled={isSystem || saving}
            >
              {isSystem ? null : (
                <option value="">{s.accountForm.typePlaceholder}</option>
              )}
              {ACCOUNT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {s.accountTypes[t]}
                </option>
              ))}
            </Select>
          </Field>

          <Field label={s.accountForm.nameAr} required error={errors.nameAr} htmlFor="account-name-ar">
            <Input
              id="account-name-ar"
              value={nameAr}
              onChange={(e) => {
                setNameAr(e.target.value)
                clearError('nameAr')
              }}
              placeholder={s.accountForm.nameArPlaceholder}
              invalid={!!errors.nameAr}
              disabled={saving}
              dir="rtl"
              className="text-start"
              autoComplete="off"
              data-autofocus={isSystem ? true : undefined}
            />
          </Field>

          <Field label={s.accountForm.nameEn} required error={errors.nameEn} htmlFor="account-name-en">
            <Input
              id="account-name-en"
              value={nameEn}
              onChange={(e) => {
                setNameEn(e.target.value)
                clearError('nameEn')
              }}
              placeholder={s.accountForm.nameEnPlaceholder}
              invalid={!!errors.nameEn}
              disabled={saving}
              dir="ltr"
              className="text-start"
              autoComplete="off"
            />
          </Field>

          <Field
            label={s.accountForm.parent}
            error={errors.parentId}
            hint={s.accountForm.parentHint}
            htmlFor="account-parent"
            className="sm:col-span-2"
          >
            <Select
              id="account-parent"
              value={parentId}
              onChange={(e) => {
                setParentId(e.target.value)
                clearError('parentId')
              }}
              invalid={!!errors.parentId}
              disabled={saving}
            >
              <option value="">{s.accountForm.parentNone}</option>
              {parentGroups.map((group) => (
                <optgroup key={group.type} label={s.accountTypes[group.type]}>
                  {group.items.map((a) => (
                    <option key={a.id} value={String(a.id)}>
                      {a.code} — {localizedPair(a, lang)}
                      {a.isGroup === true ? ` (${s.accountForm.parentGroupTag})` : ''}
                      {a.active ? '' : ` (${s.common.inactive})`}
                    </option>
                  ))}
                </optgroup>
              ))}
            </Select>
          </Field>

          <Field
            label={s.accountForm.note}
            error={errors.note}
            htmlFor="account-note"
            className="sm:col-span-2"
          >
            <Textarea
              id="account-note"
              value={note}
              onChange={(e) => {
                setNote(e.target.value)
                clearError('note')
              }}
              placeholder={s.accountForm.notePlaceholder}
              invalid={!!errors.note}
              disabled={saving}
              rows={3}
              maxLength={320}
            />
          </Field>
        </div>

        {isEdit ? (
          <div className="flex items-start justify-between gap-4 rounded-2xl border border-line bg-surface-2/50 px-4 py-3">
            <div className="min-w-0">
              <label
                htmlFor="account-active"
                className="text-[12.5px] font-medium text-ink"
              >
                {s.accountForm.active}
              </label>
              <p className="mt-0.5 text-[11.5px] leading-5 text-muted">
                {isSystem ? s.accountForm.activeReadonly : s.accountForm.activeHint}
              </p>
            </div>
            <Switch
              id="account-active"
              checked={isSystem ? true : active}
              onChange={(nextActive) => {
                if (!isSystem) setActive(nextActive)
              }}
              disabled={isSystem || saving}
              label={s.accountForm.active}
            />
          </div>
        ) : null}
      </form>
    </Modal>
  )
}

export default AccountModal

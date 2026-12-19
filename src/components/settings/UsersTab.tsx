/**
 * Settings → Users tab (owner only): staff accounts, roles, discount limits,
 * and manager approval PINs. All mutations go through `usersApi`.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Pencil, RefreshCw, UserPlus, Users } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Modal,
  Select,
  Skeleton,
  type BadgeTone,
} from '../kit'
import {
  ApiRequestError,
  usersApi,
  type UserCreateInput,
  type UserDto,
  type UserRole,
  type UserUpdateInput,
} from '../../lib/api'
import { useLoad } from '../../lib/hooks'
import { formatDate, normalizeDigits } from '../../lib/format'
import { ToggleRow } from './ToggleRow'
import { roleLabel, type SettingsStrings } from './shared'

const ROLES: readonly UserRole[] = ['owner', 'manager', 'cashier', 'stockkeeper']

const ROLE_TONE: Record<UserRole, BadgeTone> = {
  owner: 'brand',
  manager: 'info',
  cashier: 'neutral',
  stockkeeper: 'accent',
}

function userErrorMessage(error: unknown, s: SettingsStrings): string {
  if (error instanceof ApiRequestError) {
    switch (error.code) {
      case 'USERNAME_TAKEN':
        return s.users.errUsernameTaken
      case 'LAST_OWNER':
        return s.users.errLastOwner
      case 'VALIDATION_ERROR':
        return s.users.errValidation
      case 'USER_NOT_FOUND':
        return s.users.errUserNotFound
      case 'FORBIDDEN':
        return s.users.errForbidden
      case 'NETWORK_ERROR':
        return s.common.errNetwork
      default:
        return s.users.errGeneric
    }
  }
  return s.users.errGeneric
}

interface UserForm {
  username: string
  password: string
  role: UserRole
  active: boolean
  maxDiscountPercent: string
  approvalPin: string
  clearApprovalPin: boolean
}

type UserField = 'username' | 'password' | 'maxDiscountPercent' | 'approvalPin'
type UserErrors = Partial<Record<UserField, string>>

function formFromUser(user: UserDto | null): UserForm {
  return {
    username: user?.username ?? '',
    password: '',
    role: user?.role ?? 'cashier',
    active: user?.active ?? true,
    maxDiscountPercent: String(user?.maxDiscountPercent ?? 0),
    approvalPin: '',
    clearApprovalPin: false,
  }
}

function UserModal({
  open,
  user,
  isSelf,
  onClose,
  onSaved,
}: {
  open: boolean
  user: UserDto | null
  isSelf: boolean
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const [form, setForm] = useState<UserForm>(() => formFromUser(user))
  const [errors, setErrors] = useState<UserErrors>({})
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open) return
    setForm(formFromUser(user))
    setErrors({})
    setSubmitError(null)
    setSubmitting(false)
  }, [open, user])

  function clearError(field: UserField) {
    setErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  function handleClose() {
    if (submitting) return
    onClose()
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return

    const nextErrors: UserErrors = {}
    const username = form.username.trim()
    if (!user) {
      if (!username || username.length > 64) nextErrors.username = s.users.errUsername
    }
    const password = form.password
    if (!user) {
      if (password.length < 8 || password.length > 200) nextErrors.password = s.users.errPassword
    } else if (password.length > 0 && (password.length < 8 || password.length > 200)) {
      nextErrors.password = s.users.errPassword
    }

    const discountRaw = normalizeDigits(form.maxDiscountPercent).trim()
    const discount = Number(discountRaw)
    const discountValid =
      /^\d+$/.test(discountRaw) &&
      Number.isSafeInteger(discount) &&
      discount >= 0 &&
      discount <= 100
    if (!discountValid) nextErrors.maxDiscountPercent = s.users.errMaxDiscount

    const pin = form.approvalPin.trim()
    const clearingPin = Boolean(user && form.clearApprovalPin)
    if (!clearingPin && pin.length > 0 && !/^\d{4,8}$/.test(pin)) {
      nextErrors.approvalPin = s.users.errPin
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }
    if (!discountValid) return

    setErrors({})
    setSubmitError(null)
    setSubmitting(true)
    try {
      if (!user) {
        const payload: UserCreateInput = {
          username,
          password,
          role: form.role,
          maxDiscountPercent: discount,
        }
        if (pin.length > 0) payload.approvalPin = pin
        await usersApi.create(payload)
        toast.success(s.users.created)
      } else {
        const patch: UserUpdateInput = {
          role: form.role,
          active: isSelf ? true : form.active,
          maxDiscountPercent: discount,
        }
        if (password.length > 0) patch.password = password
        if (clearingPin) patch.approvalPin = null
        else if (pin.length > 0) patch.approvalPin = pin
        await usersApi.update(user.id, patch)
        toast.success(s.users.updated)
      }
      await onSaved()
    } catch (error) {
      const message = userErrorMessage(error, s)
      setSubmitError(message)
      toast.error(message)
    } finally {
      setSubmitting(false)
    }
  }

  const hasPin = Boolean(user?.hasApprovalPin)
  const pinDisabled = submitting || (hasPin && form.clearApprovalPin)
  const discountHint =
    form.role === 'owner' || form.role === 'manager'
      ? s.users.maxDiscountManagerHint
      : s.users.maxDiscountHint

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={user ? s.users.editTitle : s.users.createTitle}
      description={user ? s.users.editDesc : s.users.createDesc}
      size="md"
      dismissible={!submitting}
      icon={user ? <Pencil className="size-5" /> : <UserPlus className="size-5" />}
      closeLabel={s.common.close}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={submitting}>
            {s.common.cancel}
          </Button>
          <Button type="submit" form="user-form" loading={submitting}>
            {user ? s.users.save : s.users.create}
          </Button>
        </>
      }
    >
      <form
        id="user-form"
        onSubmit={(event) => void handleSubmit(event)}
        noValidate
        className="space-y-4"
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label={s.users.usernameLabel}
            required={!user}
            hint={user ? s.users.usernameLocked : undefined}
            htmlFor="user-username"
            error={errors.username}
            className="sm:col-span-2"
          >
            <Input
              id="user-username"
              dir="ltr"
              className="text-start"
              autoComplete="off"
              maxLength={64}
              value={form.username}
              disabled={Boolean(user) || submitting}
              onChange={(event) => {
                setForm((prev) => ({ ...prev, username: event.target.value }))
                clearError('username')
              }}
              invalid={Boolean(errors.username)}
              placeholder={s.users.usernamePlaceholder}
            />
          </Field>

          <Field
            label={user ? s.users.passwordNewLabel : s.users.passwordLabel}
            required={!user}
            hint={user ? s.users.passwordKeepHint : s.users.passwordHint}
            htmlFor="user-password"
            error={errors.password}
          >
            <Input
              id="user-password"
              type="password"
              dir="ltr"
              autoComplete="new-password"
              maxLength={200}
              value={form.password}
              disabled={submitting}
              onChange={(event) => {
                setForm((prev) => ({ ...prev, password: event.target.value }))
                clearError('password')
              }}
              invalid={Boolean(errors.password)}
              placeholder={s.users.passwordPlaceholder}
            />
          </Field>

          <Field
            label={s.users.roleLabel}
            hint={s.users.roleHint}
            htmlFor="user-role"
          >
            <Select
              id="user-role"
              value={form.role}
              disabled={submitting}
              onChange={(event) =>
                setForm((prev) => ({ ...prev, role: event.target.value as UserRole }))
              }
            >
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {s.users.roles[role]}
                </option>
              ))}
            </Select>
          </Field>

          <Field
            label={s.users.maxDiscountLabel}
            hint={discountHint}
            htmlFor="user-max-discount"
            error={errors.maxDiscountPercent}
          >
            <Input
              id="user-max-discount"
              inputMode="numeric"
              autoComplete="off"
              className="num"
              value={form.maxDiscountPercent}
              disabled={submitting}
              onChange={(event) => {
                setForm((prev) => ({ ...prev, maxDiscountPercent: event.target.value }))
                clearError('maxDiscountPercent')
              }}
              invalid={Boolean(errors.maxDiscountPercent)}
              placeholder={s.users.maxDiscountPlaceholder}
              trailing={<span className="text-[12px] text-muted">%</span>}
            />
          </Field>

          <Field
            label={s.users.pinLabel}
            hint={s.users.pinHint}
            htmlFor="user-approval-pin"
            error={errors.approvalPin}
          >
            <Input
              id="user-approval-pin"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              dir="ltr"
              className="num text-start tracking-[0.2em]"
              maxLength={8}
              value={form.approvalPin}
              disabled={pinDisabled}
              onChange={(event) => {
                const digits = normalizeDigits(event.target.value).replace(/\D/g, '').slice(0, 8)
                setForm((prev) => ({ ...prev, approvalPin: digits }))
                clearError('approvalPin')
              }}
              invalid={Boolean(errors.approvalPin)}
              placeholder={hasPin ? s.users.pinKeepPlaceholder : s.users.pinPlaceholder}
            />
          </Field>
        </div>

        {hasPin && user ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2/60 px-4 py-3">
            <Badge tone={form.clearApprovalPin ? 'neutral' : 'success'} dot>
              {form.clearApprovalPin ? s.users.pinClearNote : s.users.pinSetNote}
            </Badge>
            {form.clearApprovalPin ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={submitting}
                onClick={() => setForm((prev) => ({ ...prev, clearApprovalPin: false }))}
              >
                {s.users.pinClearUndo}
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                disabled={submitting}
                onClick={() => {
                  setForm((prev) => ({ ...prev, clearApprovalPin: true, approvalPin: '' }))
                  clearError('approvalPin')
                }}
              >
                {s.users.pinClear}
              </Button>
            )}
          </div>
        ) : null}

        {user ? (
          <ToggleRow
            label={s.users.activeLabel}
            hint={isSelf ? s.users.selfActiveHint : s.users.activeHint}
            checked={isSelf ? true : form.active}
            onChange={(next) => setForm((prev) => ({ ...prev, active: next }))}
            disabled={submitting || isSelf}
          />
        ) : null}

        {submitError ? (
          <p
            role="alert"
            className="rounded-xl bg-danger-soft px-3 py-2 text-[12.5px] leading-5 text-danger ring-1 ring-inset ring-danger/20"
          >
            {submitError}
          </p>
        ) : null}
      </form>
    </Modal>
  )
}

export function UsersTab({ currentUsername }: { currentUsername?: string | null }) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const users = useLoad(() => usersApi.list(), [])
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<UserDto | null>(null)

  function openCreate() {
    setEditing(null)
    setModalOpen(true)
  }

  function openEdit(user: UserDto) {
    setEditing(user)
    setModalOpen(true)
  }

  function closeModal() {
    setModalOpen(false)
    setEditing(null)
  }

  async function handleSaved() {
    closeModal()
    await users.reload()
  }

  const isSelf = (user: UserDto): boolean =>
    Boolean(currentUsername) &&
    user.username.toLowerCase() === (currentUsername ?? '').toLowerCase()

  const rows = users.data

  return (
    <>
      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.users.title}
          subtitle={s.users.subtitle}
          icon={<Users className="size-5" />}
          action={
            <div className="flex flex-wrap items-center justify-end gap-2">
              {rows ? (
                <Badge tone="neutral">{fill(s.users.count, { count: rows.length })}</Badge>
              ) : null}
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted"
                aria-label={s.users.refreshAria}
                title={s.users.refreshAria}
                loading={users.loading}
                onClick={() => void users.reload()}
              >
                <RefreshCw className="size-4" />
              </Button>
              <Button size="sm" icon={<UserPlus className="size-4" />} onClick={openCreate}>
                {s.users.add}
              </Button>
            </div>
          }
        />

        <div className="mt-5">
          {users.error ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-3 text-[12.5px] text-danger"
            >
              <span>{s.users.loadError}</span>
              <Button size="sm" variant="secondary" onClick={() => void users.reload()}>
                {s.users.retry}
              </Button>
            </div>
          ) : null}

          {users.loading && !rows ? (
            <div className="space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : rows && rows.length === 0 ? (
            <EmptyState
              compact
              icon={<Users className="size-6" />}
              title={s.users.emptyTitle}
              description={s.users.emptyDesc}
              action={
                <Button size="sm" icon={<UserPlus className="size-4" />} onClick={openCreate}>
                  {s.users.add}
                </Button>
              }
            />
          ) : rows ? (
            <div className="thin-scroll -mx-1 overflow-x-auto">
              <table className="w-full min-w-[780px] text-start text-[12.5px]">
                <thead>
                  <tr className="border-b border-line text-[11px] text-muted">
                    <th className="px-3 py-2.5 text-start font-medium">{s.users.colUser}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{s.users.colRole}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{s.users.colDiscount}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{s.users.colPin}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{s.users.colStatus}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{s.users.colCreated}</th>
                    <th className="px-3 py-2.5 text-end font-medium">{s.users.colActions}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((user) => (
                    <tr
                      key={user.id}
                      className="border-b border-line/70 last:border-b-0 hover:bg-surface-2/40"
                    >
                      <td className="px-3 py-3">
                        <span className="inline-flex flex-wrap items-center gap-2">
                          <span className="font-medium text-ink">{user.username}</span>
                          {isSelf(user) ? <Badge tone="brand">{s.users.you}</Badge> : null}
                        </span>
                      </td>
                      <td className="px-3 py-3">
                        <Badge tone={ROLE_TONE[user.role]}>{roleLabel(user.role, s)}</Badge>
                      </td>
                      <td className="num px-3 py-3 text-ink">{user.maxDiscountPercent}%</td>
                      <td className="px-3 py-3">
                        <Badge tone={user.hasApprovalPin ? 'success' : 'neutral'} dot>
                          {user.hasApprovalPin ? s.users.pinSet : s.users.pinUnset}
                        </Badge>
                      </td>
                      <td className="px-3 py-3">
                        <Badge tone={user.active ? 'success' : 'neutral'} dot>
                          {user.active ? s.users.active : s.users.inactive}
                        </Badge>
                      </td>
                      <td className="px-3 py-3 text-muted">
                        {user.createdAt ? formatDate(user.createdAt, 'medium', lang) : '—'}
                      </td>
                      <td className="px-3 py-3 text-end">
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<Pencil className="size-3.5" />}
                          aria-label={fill(s.users.editAria, { username: user.username })}
                          onClick={() => openEdit(user)}
                        >
                          {s.users.edit}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      </Card>

      <UserModal
        open={modalOpen}
        user={editing}
        isSelf={editing ? isSelf(editing) : false}
        onClose={closeModal}
        onSaved={handleSaved}
      />
    </>
  )
}

/**
 * Manager approval dialog (Feature 5): collects an owner/manager username
 * and approval PIN for actions the signed-in user cannot do alone
 * (discounts above their limit, refunds without `refunds_manage`).
 *
 * The parent performs the API call and passes `loading`; validation here is
 * only the non-empty username + 4..8 digit PIN check. The server verifies
 * the PIN.
 */
import { useEffect, useId, useState, type FormEvent } from 'react'
import { ShieldCheck } from 'lucide-react'
import { Modal } from './kit/Modal'
import { Button } from './kit/Button'
import { Field } from './kit/Field'
import { Input } from './kit/Input'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import approval from '../i18n/v2/approval'

export interface ManagerApprovalValue {
  username: string
  pin: string
}

export interface ManagerApprovalModalProps {
  open: boolean
  onClose: () => void
  title?: string
  description?: string
  onApproved: (approval: ManagerApprovalValue) => void
  loading?: boolean
}

const PIN_PATTERN = /^\d{4,8}$/

export function ManagerApprovalModal({
  open,
  onClose,
  title,
  description,
  onApproved,
  loading = false,
}: ManagerApprovalModalProps) {
  const { lang } = useI18n()
  const s = tr(approval, lang)
  const formId = useId()
  const usernameId = useId()
  const pinId = useId()

  const [username, setUsername] = useState('')
  const [pin, setPin] = useState('')
  const [errors, setErrors] = useState<{ username?: string; pin?: string }>({})

  // Start from a clean form every time the dialog opens.
  useEffect(() => {
    if (open) {
      setUsername('')
      setPin('')
      setErrors({})
    }
  }, [open])

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (loading) return
    const trimmed = username.trim()
    const nextErrors: { username?: string; pin?: string } = {}
    if (!trimmed) nextErrors.username = s.errors.usernameRequired
    if (!pin) nextErrors.pin = s.errors.pinRequired
    else if (!PIN_PATTERN.test(pin)) nextErrors.pin = s.errors.pinInvalid
    setErrors(nextErrors)
    if (nextErrors.username || nextErrors.pin) return
    onApproved({ username: trimmed, pin })
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title ?? s.title}
      description={description ?? s.description}
      size="sm"
      dismissible={!loading}
      icon={<ShieldCheck className="size-5" />}
      closeLabel={s.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={loading}>
            {s.cancel}
          </Button>
          <Button type="submit" form={formId} loading={loading}>
            {s.confirm}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="space-y-4" noValidate>
        <Field
          label={s.usernameLabel}
          htmlFor={usernameId}
          error={errors.username}
          required
        >
          <Input
            id={usernameId}
            data-autofocus
            value={username}
            onChange={(event) => {
              setUsername(event.target.value)
              if (errors.username) setErrors((prev) => ({ ...prev, username: undefined }))
            }}
            placeholder={s.usernamePlaceholder}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            invalid={!!errors.username}
            disabled={loading}
          />
        </Field>

        <Field label={s.pinLabel} htmlFor={pinId} error={errors.pin} hint={s.hint} required>
          <Input
            id={pinId}
            type="password"
            inputMode="numeric"
            pattern="\d{4,8}"
            maxLength={8}
            value={pin}
            onChange={(event) => {
              const digits = event.target.value.replace(/\D/g, '').slice(0, 8)
              setPin(digits)
              if (errors.pin) setErrors((prev) => ({ ...prev, pin: undefined }))
            }}
            placeholder={s.pinPlaceholder}
            autoComplete="off"
            invalid={!!errors.pin}
            disabled={loading}
            className="num tracking-[0.3em]"
          />
        </Field>
      </form>
    </Modal>
  )
}

export default ManagerApprovalModal

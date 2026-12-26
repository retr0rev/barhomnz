/**
 * Change-password card (Settings).
 *
 * Requires the current password, then posts to
 * `POST /api/auth/change-password`. The server bumps `password_version`,
 * which revokes every other existing session and re-issues this one — so
 * the owner stays signed in here while any other open window is logged
 * out. Client-side checks mirror the server's rules so the user gets the
 * message before a round trip.
 */
import { useState, type FormEvent } from 'react'
import { useI18n } from '../i18n'
import { AuthError, changePassword } from '../lib/auth'
import { Button } from './kit'

const INPUT_CLASS =
  'h-10 w-full rounded-control border border-line bg-surface px-3 text-sm text-ink outline-none transition-colors duration-150 placeholder:text-muted hover:border-line-strong focus:border-accent focus:ring-2 focus:ring-accent/25 disabled:cursor-not-allowed disabled:border-line disabled:bg-surface-2 disabled:text-muted disabled:opacity-60'

const MIN_LENGTH = 8

export function ChangePasswordCard() {
  const { t } = useI18n()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)

  function reset() {
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setError(null)
    setSaved(false)

    if (newPassword.length < MIN_LENGTH) {
      setError(t.auth.errShort)
      return
    }
    if (newPassword !== confirmPassword) {
      setError(t.auth.errMismatch)
      return
    }
    if (newPassword === currentPassword) {
      setError(t.auth.errSame)
      return
    }

    setSaving(true)
    try {
      await changePassword(currentPassword, newPassword)
      reset()
      setSaved(true)
    } catch (err) {
      if (err instanceof AuthError) {
        setError(
          err.code === 'INVALID_CREDENTIALS' ? t.auth.errCurrent : t.auth.errGeneric,
        )
      } else {
        setError(t.auth.errGeneric)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="rounded-card border border-line bg-surface p-4">
      <h2 className="text-base font-semibold text-ink">{t.auth.changePassword}</h2>
      <p className="mt-1 text-xs text-muted">{t.auth.changePasswordHint}</p>

      <form onSubmit={(event) => void handleSubmit(event)} className="mt-4 space-y-4">
        <div className="space-y-2">
          <label htmlFor="pw-current" className="block text-xs font-medium text-muted">
            {t.auth.currentPassword}
          </label>
          <input
            id="pw-current"
            type="password"
            autoComplete="current-password"
            dir="ltr"
            required
            value={currentPassword}
            disabled={saving}
            onChange={(event) => setCurrentPassword(event.target.value)}
            className={INPUT_CLASS}
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="pw-new" className="block text-xs font-medium text-muted">
            {t.auth.newPassword}
          </label>
          <input
            id="pw-new"
            type="password"
            autoComplete="new-password"
            dir="ltr"
            required
            minLength={MIN_LENGTH}
            value={newPassword}
            disabled={saving}
            onChange={(event) => setNewPassword(event.target.value)}
            className={INPUT_CLASS}
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="pw-confirm" className="block text-xs font-medium text-muted">
            {t.auth.confirmPassword}
          </label>
          <input
            id="pw-confirm"
            type="password"
            autoComplete="new-password"
            dir="ltr"
            required
            minLength={MIN_LENGTH}
            value={confirmPassword}
            disabled={saving}
            onChange={(event) => setConfirmPassword(event.target.value)}
            className={INPUT_CLASS}
          />
        </div>

        {error ? (
          <p role="alert" className="rounded-card bg-danger-soft px-3 py-2 text-sm text-danger ring-1 ring-inset ring-danger/20">
            {error}
          </p>
        ) : null}

        <div className="flex items-center gap-3 border-t border-line pt-3">
          <Button type="submit" disabled={saving}>
            {saving ? t.auth.saving : t.auth.savePassword}
          </Button>
          {saved ? (
            <span role="status" className="text-xs font-medium text-success">
              {t.auth.passwordChanged}
            </span>
          ) : null}
        </div>
      </form>
    </section>
  )
}

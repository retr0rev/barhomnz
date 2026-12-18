/**
 * Settings → Security tab: app-lock PIN management (enable / change / remove
 * via `POST /api/auth/pin/*`, lock the app now) and the owner password card
 * (reuses the existing `ChangePasswordCard`).
 */
import { useState } from 'react'
import { KeyRound, Lock, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Field,
  Input,
} from '../kit'
import { ChangePasswordCard } from '../ChangePasswordCard'
import { AuthError, removePin, setPin } from '../../lib/auth'
import { normalizeDigits } from '../../lib/format'
import { cn } from '../../lib/cn'
import type { SettingsStrings } from './shared'

const PIN_PATTERN = /^\d{4,8}$/

function digitsOnly(value: string): string {
  return normalizeDigits(value).replace(/\D/g, '').slice(0, 8)
}

function pinErrorText(error: unknown, s: SettingsStrings): string {
  if (error instanceof AuthError) {
    if (error.code === 'INVALID_CURRENT_PIN') return s.security.errInvalidCurrentPin
    if (error.code === 'INVALID_PIN') return s.security.errInvalidPin
  }
  return s.security.errPinGeneric
}

export function SecurityTab({
  pinEnabled,
  setPinEnabled,
  lock,
  unlock,
}: {
  pinEnabled: boolean
  setPinEnabled: (enabled: boolean) => void
  lock: () => void
  unlock: () => void
}) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const [currentPin, setCurrentPin] = useState('')
  const [newPin, setNewPin] = useState('')
  const [confirmPin, setConfirmPin] = useState('')
  const [pinError, setPinError] = useState<string | null>(null)
  const [pinBusy, setPinBusy] = useState<'set' | 'remove' | null>(null)

  function fail(message: string) {
    setPinError(message)
    toast.error(message)
  }

  function clearForm() {
    setCurrentPin('')
    setNewPin('')
    setConfirmPin('')
  }

  async function handleSetPin() {
    if (pinBusy) return
    setPinError(null)

    if (pinEnabled && !PIN_PATTERN.test(currentPin)) {
      fail(currentPin.length === 0 ? s.security.errCurrentPinRequired : s.security.errInvalidCurrentPin)
      return
    }
    if (!PIN_PATTERN.test(newPin)) {
      fail(s.security.errInvalidPin)
      return
    }
    if (newPin !== confirmPin) {
      fail(s.security.errPinMismatch)
      return
    }

    setPinBusy('set')
    try {
      await setPin(newPin, pinEnabled ? currentPin : undefined)
      setPinEnabled(true)
      clearForm()
      toast.success(pinEnabled ? s.security.pinChangedToast : s.security.pinEnabledToast)
    } catch (error) {
      fail(pinErrorText(error, s))
    } finally {
      setPinBusy(null)
    }
  }

  async function handleRemovePin() {
    if (pinBusy || !pinEnabled) return
    setPinError(null)

    if (!PIN_PATTERN.test(currentPin)) {
      fail(currentPin.length === 0 ? s.security.errCurrentPinRequired : s.security.errInvalidCurrentPin)
      return
    }

    setPinBusy('remove')
    try {
      await removePin(currentPin)
      setPinEnabled(false)
      unlock()
      clearForm()
      toast.success(s.security.pinRemovedToast)
    } catch (error) {
      fail(pinErrorText(error, s))
    } finally {
      setPinBusy(null)
    }
  }

  function handleLockNow() {
    if (!pinEnabled) return
    lock()
    toast.success(s.security.lockedToast)
  }

  return (
    <div className="space-y-4">
      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.security.pinTitle}
          subtitle={s.security.pinSubtitle}
          icon={<ShieldCheck className="size-5" />}
          action={
            <Badge tone={pinEnabled ? 'success' : 'neutral'} dot>
              {pinEnabled ? s.security.pinEnabled : s.security.pinDisabled}
            </Badge>
          }
        />
        <p className="mt-3 text-[12.5px] leading-6 text-muted">{s.security.pinDesc}</p>

        <div
          className={cn(
            'mt-5 grid grid-cols-1 gap-4',
            pinEnabled ? 'sm:grid-cols-3' : 'sm:grid-cols-2',
          )}
        >
          {pinEnabled ? (
            <Field label={s.security.currentPin} required htmlFor="pin-current">
              <Input
                id="pin-current"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={8}
                value={currentPin}
                disabled={pinBusy !== null}
                onChange={(event) => {
                  setCurrentPin(digitsOnly(event.target.value))
                  if (pinError) setPinError(null)
                }}
                placeholder="••••"
                className="num text-[16px] tracking-[0.3em]"
                aria-required="true"
              />
            </Field>
          ) : null}

          <Field
            label={pinEnabled ? s.security.newPin : s.security.choosePin}
            required
            hint={s.security.pinHint}
            htmlFor="pin-new"
          >
            <Input
              id="pin-new"
              type="password"
              inputMode="numeric"
              autoComplete="new-password"
              maxLength={8}
              value={newPin}
              disabled={pinBusy !== null}
              onChange={(event) => {
                setNewPin(digitsOnly(event.target.value))
                if (pinError) setPinError(null)
              }}
              placeholder="••••"
              className="num text-[16px] tracking-[0.3em]"
              aria-required="true"
            />
          </Field>

          <Field label={s.security.confirmPin} required htmlFor="pin-confirm">
            <Input
              id="pin-confirm"
              type="password"
              inputMode="numeric"
              autoComplete="new-password"
              maxLength={8}
              value={confirmPin}
              disabled={pinBusy !== null}
              onChange={(event) => {
                setConfirmPin(digitsOnly(event.target.value))
                if (pinError) setPinError(null)
              }}
              placeholder="••••"
              className="num text-[16px] tracking-[0.3em]"
              aria-required="true"
            />
          </Field>
        </div>

        {pinError ? (
          <p
            role="alert"
            className="mt-4 rounded-xl bg-danger-soft px-3 py-2 text-[12.5px] leading-5 text-danger ring-1 ring-inset ring-danger/20"
          >
            {pinError}
          </p>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => void handleSetPin()}
              loading={pinBusy === 'set'}
              icon={<KeyRound className="size-4" />}
              disabled={pinBusy !== null}
            >
              {pinEnabled ? s.security.changePin : s.security.enablePin}
            </Button>
            <Button
              variant="secondary"
              onClick={() => void handleRemovePin()}
              loading={pinBusy === 'remove'}
              disabled={!pinEnabled || pinBusy !== null}
            >
              {s.security.removePin}
            </Button>
          </div>
          <Button
            variant="outline"
            icon={<Lock className="size-4" />}
            disabled={!pinEnabled || pinBusy !== null}
            onClick={handleLockNow}
          >
            {s.security.lockNow}
          </Button>
        </div>
      </Card>

      <div className="flex items-start gap-2.5 rounded-2xl border border-line bg-surface-2/60 px-4 py-3 text-[11.5px] leading-6 text-muted">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-brand" />
        <span>{s.security.pinNote}</span>
      </div>

      {/* Owner password — reuse the existing card, stripped of its outer chrome. */}
      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.security.passwordTitle}
          subtitle={s.security.passwordSubtitle}
          icon={<KeyRound className="size-5" />}
        />
        <div className="mt-5 [&>section]:rounded-none [&>section]:border-0 [&>section]:bg-transparent [&>section]:p-0 [&>section]:shadow-none [&>section>h2]:hidden [&>section>p]:hidden">
          <ChangePasswordCard />
        </div>
      </Card>
    </div>
  )
}

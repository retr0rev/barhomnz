import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Delete, Globe, Lock, Moon, ShieldCheck, Sun } from 'lucide-react'
import { toast } from 'sonner'
import { verifyPin } from '../lib/auth'
import { useAppStore } from '../store/useAppStore'
import { BrandMark } from './BrandMark'
import { Button } from './kit/Button'
import { cn } from '../lib/cn'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import shell from '../i18n/v2/shell'

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', 'back'] as const

export function LockScreen() {
  const { lang, dir, toggleLang } = useI18n()
  const s = tr(shell, lang)
  const settings = useAppStore((state) => state.settings)
  const unlock = useAppStore((state) => state.unlock)
  const theme = useAppStore((state) => state.theme)
  const toggleTheme = useAppStore((state) => state.toggleTheme)
  const [pin, setPin] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [verifying, setVerifying] = useState(false)
  const [attempts, setAttempts] = useState(0)
  const [cooldown, setCooldown] = useState(0)
  const [shakeKey, setShakeKey] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const raf = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [])

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = window.setInterval(() => {
      setCooldown((current) => {
        if (current <= 1) {
          setAttempts(0)
          setError(null)
          return 0
        }
        return current - 1
      })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [cooldown])

  const storeName =
    (lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn
      : settings?.shopNameEn || settings?.shopNameAr) || s.lock.storeFallback

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (verifying || cooldown > 0) return
    if (pin.length < 4) {
      setError(s.lock.pinTooShort)
      setShakeKey((key) => key + 1)
      inputRef.current?.focus()
      return
    }
    setVerifying(true)
    setError(null)
    try {
      const ok = await verifyPin(pin)
      if (ok) {
        unlock()
        toast.success(s.lock.unlockedToast)
        setPin('')
        setAttempts(0)
      } else {
        const next = attempts + 1
        setAttempts(next)
        setPin('')
        setShakeKey((key) => key + 1)
        if (next >= 5) {
          setCooldown(30)
          setError(fill(s.lock.lockedOut, { seconds: 30 }))
        } else {
          setError(fill(s.lock.wrongPin, { n: 5 - next }))
        }
        inputRef.current?.focus()
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : s.login.errGeneric)
      setShakeKey((key) => key + 1)
    } finally {
      setVerifying(false)
    }
  }

  const press = (key: string) => {
    if (verifying || cooldown > 0) return
    setError(null)
    if (key === 'C') setPin('')
    else if (key === 'back') setPin((current) => current.slice(0, -1))
    else if (pin.length < 8) setPin((current) => current + key)
    inputRef.current?.focus()
  }

  const disabled = verifying || cooldown > 0

  return (
    <div className="flex min-h-screen w-full flex-col bg-bg text-ink" dir={dir}>
      <header className="flex items-center justify-between gap-4 p-4 sm:p-6">
        <div className="flex min-w-0 items-center gap-3">
          <BrandMark size={40} />
          <div className="min-w-0">
            <p className="truncate font-display text-lg font-semibold leading-6">
              {s.app.name}
            </p>
            <p className="truncate text-xs text-muted">{s.app.tagline}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={toggleLang}
            aria-label={s.lock.langToggleLabel}
            title={s.lock.langToggleLabel}
            className="flex h-10 items-center gap-2 rounded-control px-3 text-xs font-medium text-muted transition hover:bg-surface-2 hover:text-ink"
          >
            <Globe className="size-4" />
            {s.lock.langToggle}
          </button>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={s.lock.themeToggleAria}
            title={theme === 'dark' ? s.topbar.themeToLight : s.topbar.themeToDark}
            className="flex size-10 items-center justify-center rounded-control text-muted transition hover:bg-surface-2 hover:text-ink"
          >
            {theme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center overflow-y-auto p-4 sm:p-6">
        <div className="w-full max-w-[380px]">
          <div className="rounded-card border border-line bg-surface p-6">
            <div className="mb-5">
              <h1 className="font-display text-2xl font-semibold text-ink">
                {s.lock.welcomeBack}
              </h1>
              <p className="mt-1 text-sm text-muted">
                {fill(s.lock.enterPin, { store: storeName }).split(storeName).map((part, index, parts) =>
                  index < parts.length - 1 ? (
                    <span key={index}>
                      {part}
                      <span className="font-medium text-ink">{storeName}</span>
                    </span>
                  ) : (
                    <span key={index}>{part}</span>
                  ),
                )}
              </p>
            </div>

            <form onSubmit={submit} noValidate>
              <div className="relative">
                <input
                  ref={inputRef}
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={8}
                  value={pin}
                  disabled={disabled}
                  onChange={(event) => {
                    setPin(event.target.value.replace(/\D/g, '').slice(0, 8))
                    setError(null)
                  }}
                  aria-label={s.lock.pinAria}
                  className={cn(
                    'h-14 w-full rounded-card border bg-surface px-4 text-center text-2xl font-semibold text-ink transition placeholder:text-muted focus:border-brand/60 focus:ring-2 focus:ring-ring/25 disabled:opacity-60',
                    error ? 'border-danger/70' : 'border-line',
                  )}
                />
                <Lock className="pointer-events-none absolute inset-y-0 start-4 my-auto size-4 text-muted" />
              </div>
              <div className="mt-2 min-h-[22px] text-center text-xs text-danger">
                {error ? (
                  <span key={shakeKey} className="animate-shake inline-block">
                    {error}
                  </span>
                ) : cooldown > 0 ? (
                  fill(s.lock.cooldown, { seconds: cooldown })
                ) : null}
              </div>

              <div className="mt-3 grid grid-cols-3 gap-2">
                {KEYS.map((key) => (
                  <button
                    key={key}
                    type="button"
                    disabled={disabled}
                    onClick={() => press(key)}
                    aria-label={
                      key === 'C'
                        ? s.lock.clearAria
                        : key === 'back'
                          ? s.lock.backspaceAria
                          : fill(s.lock.digitAria, { d: key })
                    }
                    className={cn(
                      'flex h-12 items-center justify-center rounded-control border border-line bg-surface text-base font-medium text-ink transition hover:border-line-strong hover:bg-surface-2 disabled:opacity-40',
                      key === 'C' && 'text-xs text-muted',
                    )}
                  >
                    {key === 'back' ? (
                      <Delete className="size-4 text-muted" />
                    ) : key === 'C' ? (
                      s.lock.clearKey
                    ) : (
                      <span className="num">{key}</span>
                    )}
                  </button>
                ))}
              </div>

              <Button
                type="submit"
                size="lg"
                loading={verifying}
                disabled={disabled || pin.length < 4}
                className="mt-4 w-full"
                icon={<ShieldCheck className="size-4" />}
              >
                {s.lock.enterStore}
              </Button>
            </form>
          </div>

          <p className="mt-4 flex items-center justify-center gap-2 text-center text-xs text-muted">
            <Lock className="size-3.5 shrink-0" />
            {s.lock.pinProtectedNote}
          </p>
        </div>
      </main>
    </div>
  )
}

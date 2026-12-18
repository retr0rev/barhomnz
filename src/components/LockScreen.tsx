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
    <div className="flex h-screen w-screen overflow-hidden bg-bg text-ink" dir={dir}>
      <div className="hero-pattern relative hidden w-[46%] flex-col justify-between overflow-hidden p-10 text-white lg:flex">
        <div className="flex items-center gap-3">
          <BrandMark size={46} />
          <div>
            <div className="font-display text-[23px] font-bold leading-7">{s.app.name}</div>
            <div className="text-[11px] text-white/60">{s.app.tagline}</div>
          </div>
        </div>
        <div>
          <p className="text-[11px] font-medium tracking-[0.22em] text-white/55">
            {s.lock.heroEyebrow}
          </p>
          <h1 className="mt-4 max-w-md font-display text-[38px] font-semibold leading-[1.35]">
            {s.lock.heroTitleLine1}
            <br />
            {s.lock.heroTitleLine2}
          </h1>
          <p className="mt-4 max-w-sm text-[13.5px] leading-7 text-white/70">
            {s.lock.heroText}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {[s.lock.featureOffline, s.lock.featureCurrencies, s.lock.featureLocal].map((text) => (
            <span
              key={text}
              className="rounded-full border border-white/15 bg-white/[0.07] px-3 py-1 text-[11px] text-white/80"
            >
              {text}
            </span>
          ))}
        </div>
      </div>

      <div className="relative flex flex-1 items-center justify-center overflow-y-auto bg-bg p-6">
        <div className="absolute end-5 top-5 flex items-center gap-1">
          <button
            type="button"
            onClick={toggleLang}
            aria-label={s.lock.langToggleLabel}
            title={s.lock.langToggleLabel}
            className="flex h-10 items-center gap-1.5 rounded-xl px-2.5 text-[12px] font-medium text-muted transition hover:bg-surface-2 hover:text-ink"
          >
            <Globe className="size-[17px]" />
            {s.lock.langToggle}
          </button>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={s.lock.themeToggleAria}
            title={theme === 'dark' ? s.topbar.themeToLight : s.topbar.themeToDark}
            className="flex size-10 items-center justify-center rounded-xl text-muted transition hover:bg-surface-2 hover:text-ink"
          >
            {theme === 'dark' ? <Sun className="size-[18px]" /> : <Moon className="size-[18px]" />}
          </button>
        </div>

        <div className="w-full max-w-[360px]">
          <div className="mb-6 flex flex-col items-center text-center lg:items-start lg:text-start">
            <BrandMark size={52} className="mb-4" />
            <h2 className="font-display text-[25px] font-semibold leading-9 text-ink">
              {s.lock.welcomeBack}
            </h2>
            <p className="mt-1 text-[13px] leading-6 text-muted">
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
                placeholder="••••"
                className={cn(
                  'h-14 w-full rounded-2xl border bg-surface px-4 text-center text-[22px] font-semibold tracking-[0.5em] text-ink shadow-soft outline-none transition placeholder:text-muted/35 focus:border-brand/60 focus:ring-2 focus:ring-ring/25 disabled:opacity-60',
                  error ? 'border-danger/70' : 'border-line',
                )}
              />
              <Lock className="pointer-events-none absolute inset-y-0 start-4 my-auto size-[18px] text-muted/70" />
            </div>
            <div className="mt-2 min-h-[22px] text-center text-[12px] text-danger">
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
                    'flex h-12 items-center justify-center rounded-xl border border-line bg-surface text-[17px] font-medium text-ink shadow-sm transition hover:border-brand/30 hover:bg-surface-2 active:scale-[0.97] disabled:opacity-40',
                    key === 'C' && 'text-[12px] text-muted',
                  )}
                >
                  {key === 'back' ? (
                    <Delete className="size-5 text-muted" />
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
              icon={<ShieldCheck className="size-[18px]" />}
            >
              {s.lock.enterStore}
            </Button>
          </form>

          <p className="mt-5 flex items-center justify-center gap-1.5 text-center text-[11px] text-muted">
            <Lock className="size-3" />
            {s.lock.pinProtectedNote}
          </p>
          <p className="mt-2 text-center text-[10.5px] text-muted/60">Barhomnz</p>
        </div>
      </div>
    </div>
  )
}

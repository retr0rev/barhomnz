/**
 * Sign-in screen (Barhomnz 2.0): Raseed-style split layout with the brand
 * hero panel on one side and the login card on the other.
 */
import { useState, type FormEvent } from 'react'
import {
  Eye,
  EyeOff,
  Globe,
  LockKeyhole,
  Moon,
  ShieldCheck,
  Sun,
  User,
} from 'lucide-react'
import { AuthError, login, type SessionUser } from '../lib/auth'
import { useAppStore } from '../store/useAppStore'
import { BrandMark } from '../components/BrandMark'
import { Button } from '../components/kit/Button'
import { Field } from '../components/kit/Field'
import { Input } from '../components/kit/Input'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import shell from '../i18n/v2/shell'

export interface LoginPageProps {
  onSignedIn: (user: SessionUser) => void
}

export function LoginPage({ onSignedIn }: LoginPageProps) {
  const { lang, dir, toggleLang } = useI18n()
  const s = tr(shell, lang)
  const theme = useAppStore((state) => state.theme)
  const toggleTheme = useAppStore((state) => state.toggleTheme)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    setError(null)
    setSubmitting(true)
    try {
      const user = await login(username.trim(), password)
      setPassword('')
      onSignedIn(user)
    } catch (err) {
      if (err instanceof AuthError && err.code === 'INVALID_CREDENTIALS') {
        setError(s.login.errInvalid)
      } else {
        setError(s.login.errGeneric)
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="flex min-h-screen w-screen overflow-hidden bg-bg text-ink" dir={dir}>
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
            {s.login.heroEyebrow}
          </p>
          <h1 className="mt-4 max-w-md font-display text-[38px] font-semibold leading-[1.35]">
            {s.login.heroTitleLine1}
            <br />
            {s.login.heroTitleLine2}
          </h1>
          <p className="mt-4 max-w-sm text-[13.5px] leading-7 text-white/70">
            {s.login.heroText}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {[s.login.featureOffline, s.login.featureCurrencies, s.login.featureLocal].map(
            (text) => (
              <span
                key={text}
                className="rounded-full border border-white/15 bg-white/[0.07] px-3 py-1 text-[11px] text-white/80"
              >
                {text}
              </span>
            ),
          )}
        </div>
      </div>

      <div className="relative flex flex-1 items-center justify-center overflow-y-auto bg-bg p-6">
        <div className="absolute end-5 top-5 flex items-center gap-1">
          <button
            type="button"
            onClick={toggleLang}
            aria-label={s.login.langToggleLabel}
            title={s.login.langToggleLabel}
            className="flex h-10 items-center gap-1.5 rounded-xl px-2.5 text-[12px] font-medium text-muted transition hover:bg-surface-2 hover:text-ink"
          >
            <Globe className="size-[17px]" />
            {s.login.langToggle}
          </button>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={s.login.themeToggleLabel}
            title={s.login.themeToggle}
            className="flex size-10 items-center justify-center rounded-xl text-muted transition hover:bg-surface-2 hover:text-ink"
          >
            {theme === 'dark' ? <Sun className="size-[18px]" /> : <Moon className="size-[18px]" />}
          </button>
        </div>

        <div className="w-full max-w-[390px]">
          <div className="mb-6 flex flex-col items-center text-center lg:items-start lg:text-start">
            <BrandMark size={52} className="mb-4 lg:hidden" />
            <h1 className="font-display text-[26px] font-semibold leading-9 text-ink">
              {s.login.welcome}
            </h1>
            <p className="mt-1 text-[13px] leading-6 text-muted">{s.login.subtitle}</p>
          </div>

          <div className="rounded-[24px] border border-line bg-surface p-6 shadow-lift sm:p-7">
            <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4" noValidate>
              <Field label={s.login.username} htmlFor="login-username" required>
                <Input
                  id="login-username"
                  name="username"
                  autoComplete="username"
                  autoFocus
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder={s.login.usernamePlaceholder}
                  leading={<User className="size-4" />}
                  disabled={submitting}
                />
              </Field>

              <Field label={s.login.password} htmlFor="login-password" required>
                <Input
                  id="login-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder={s.login.passwordPlaceholder}
                  leading={<LockKeyhole className="size-4" />}
                  trailing={
                    <button
                      type="button"
                      onClick={() => setShowPassword((value) => !value)}
                      aria-label={
                        showPassword ? s.login.hidePassword : s.login.showPassword
                      }
                      title={showPassword ? s.login.hidePassword : s.login.showPassword}
                      className="pointer-events-auto text-muted transition hover:text-ink"
                    >
                      {showPassword ? (
                        <EyeOff className="size-4" />
                      ) : (
                        <Eye className="size-4" />
                      )}
                    </button>
                  }
                  disabled={submitting}
                />
              </Field>

              {error ? (
                <div
                  role="alert"
                  className="animate-shake rounded-xl border border-danger/25 bg-danger-soft px-3 py-2 text-[12px] leading-5 text-danger"
                >
                  {error}
                </div>
              ) : null}

              <Button
                type="submit"
                size="lg"
                loading={submitting}
                disabled={submitting || username.trim().length === 0 || password.length === 0}
                className="w-full"
                icon={<ShieldCheck className="size-[18px]" />}
              >
                {submitting ? s.login.signingIn : s.login.signIn}
              </Button>
            </form>
          </div>

          <p className="mt-5 flex items-center justify-center gap-1.5 text-center text-[11px] text-muted">
            <LockKeyhole className="size-3" />
            {s.login.localOnly}
          </p>
          <p className="mt-2 text-center text-[10.5px] text-muted/60">Barhomnz</p>
        </div>
      </div>
    </div>
  )
}

export default LoginPage

/**
 * Sign-in gate. Rendered instead of the app shell until a session
 * exists, so nothing (not even the POS shell) is visible to someone who
 * is not signed in. Uses logical CSS properties so it mirrors under
 * `dir="rtl"`, and the same tokens as the rest of the app.
 */
import { useState, type FormEvent } from 'react'
import { useI18n } from '../i18n'
import { AuthError, login, type SessionUser } from '../lib/auth'
import { Button, Icon } from '../components/ui'

interface LoginPageProps {
  onSignedIn: (user: SessionUser) => void
}

export function LoginPage({ onSignedIn }: LoginPageProps) {
  const { t, lang, toggleLang } = useI18n()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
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
        setError(t.auth.errInvalid)
      } else {
        setError(t.auth.errGeneric)
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-primary text-lg font-bold text-white shadow-[0_1px_2px_rgba(79,70,229,0.35),inset_0_1px_0_rgba(255,255,255,0.18)]">
              {t.app.name.charAt(0)}
            </div>
            <div className="min-w-0">
              <p className="truncate text-base font-semibold leading-tight text-ink">
                {t.app.name}
              </p>
              <p className="truncate text-xs leading-tight text-slate-500">{t.app.tagline}</p>
            </div>
          </div>
          <Button
            variant="ghost"
            onClick={toggleLang}
            aria-label={t.topbar.langToggleLabel}
            lang={lang === 'en' ? 'ar' : 'en'}
            className="px-2"
          >
            <Icon name="globe" className="h-4 w-4" />
            <span className="text-xs">{t.topbar.langToggle}</span>
          </Button>
        </div>

        <div className="rounded-xl border border-border bg-card p-6 shadow-raised">
          <h1 className="text-xl font-semibold text-ink">{t.auth.welcome}</h1>
          <p className="mt-1 text-sm text-slate-500">{t.auth.subtitle}</p>

          <form onSubmit={(event) => void handleSubmit(event)} className="mt-6 space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="login-username" className="block text-sm font-medium text-ink">
                {t.auth.username}
              </label>
              <input
                id="login-username"
                name="username"
                type="text"
                autoComplete="username"
                autoFocus
                required
                dir="auto"
                value={username}
                disabled={submitting}
                onChange={(event) => setUsername(event.target.value)}
                className="h-11 w-full rounded-lg border border-border bg-card px-3 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/24 disabled:bg-slate-50"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="login-password" className="block text-sm font-medium text-ink">
                {t.auth.password}
              </label>
              <input
                id="login-password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                dir="ltr"
                value={password}
                disabled={submitting}
                onChange={(event) => setPassword(event.target.value)}
                className="h-11 w-full rounded-lg border border-border bg-card px-3 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/24 disabled:bg-slate-50"
              />
            </div>

            {error ? (
              <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-inset ring-rose-600/20">
                {error}
              </p>
            ) : null}

            <Button
              type="submit"
              disabled={submitting || username.trim() === '' || password === ''}
              className="h-11 w-full"
            >
              {submitting ? t.auth.signingIn : t.auth.signIn}
            </Button>
          </form>
        </div>

        <p className="mt-5 text-center text-xs text-slate-500">{t.auth.localOnly}</p>
      </div>
    </div>
  )
}

import { LoaderCircle, RefreshCw, TriangleAlert } from 'lucide-react'
import { BrandMark } from './BrandMark'
import { Button } from './kit/Button'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import shell from '../i18n/v2/shell'

export function SplashScreen() {
  const { lang } = useI18n()
  const s = tr(shell, lang)
  return (
    <div className="hero-pattern flex h-screen w-screen flex-col items-center justify-center gap-4 text-sidebar-ink">
      <div className="animate-pop">
        <BrandMark size={68} />
      </div>
      <div className="text-center">
        <h1 className="font-display text-2xl font-semibold">{s.app.name}</h1>
        <p className="mt-1 text-xs text-sidebar-muted">{s.app.tagline}</p>
      </div>
      <div className="mt-3 flex items-center gap-2 text-xs text-sidebar-muted">
        <LoaderCircle className="size-4 animate-spin" />
        {s.splash.preparing}
      </div>
    </div>
  )
}

export function BootErrorScreen({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  const { lang } = useI18n()
  const s = tr(shell, lang)
  return (
    <div className="flex h-screen w-screen items-center justify-center bg-bg p-6">
      <div className="w-full max-w-md rounded-card border border-line bg-surface p-8 text-center">
        <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-card bg-danger-soft text-danger">
          <TriangleAlert className="size-4" />
        </div>
        <h1 className="font-display text-2xl font-semibold text-ink">
          {s.splash.bootErrorTitle}
        </h1>
        <p className="mt-2 text-xs text-muted">{s.splash.bootErrorText}</p>
        <pre className="thin-scroll mt-4 max-h-36 overflow-auto whitespace-pre-wrap rounded-control border border-line bg-surface-2 p-3 text-start text-xs text-danger">
          {message}
        </pre>
        <Button
          className="mt-4 w-full"
          onClick={onRetry}
          icon={<RefreshCw className="size-4" />}
        >
          {s.splash.retry}
        </Button>
      </div>
    </div>
  )
}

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
    <div className="hero-pattern flex h-screen w-screen flex-col items-center justify-center gap-5 text-white">
      <div className="animate-pop">
        <BrandMark size={68} />
      </div>
      <div className="text-center">
        <h1 className="font-display text-[32px] font-bold leading-10">{s.app.name}</h1>
        <p className="mt-1 text-[12.5px] text-white/65">{s.app.tagline}</p>
      </div>
      <div className="mt-3 flex items-center gap-2 text-[12px] text-white/70">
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
      <div className="w-full max-w-md rounded-[24px] border border-line bg-surface p-7 text-center shadow-lift">
        <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-2xl bg-danger-soft text-danger">
          <TriangleAlert className="size-6" />
        </div>
        <h1 className="font-display text-[20px] font-semibold text-ink">
          {s.splash.bootErrorTitle}
        </h1>
        <p className="mt-2 text-[12.5px] leading-6 text-muted">{s.splash.bootErrorText}</p>
        <pre className="thin-scroll mt-4 max-h-36 overflow-auto whitespace-pre-wrap rounded-xl border border-line bg-surface-2 p-3 text-start text-[11px] leading-5 text-danger">
          {message}
        </pre>
        <Button
          className="mt-5 w-full"
          onClick={onRetry}
          icon={<RefreshCw className="size-4" />}
        >
          {s.splash.retry}
        </Button>
      </div>
    </div>
  )
}

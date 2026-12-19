/**
 * Settings → Appearance tab: per-device display mode (light / dark / system)
 * and the curated theme picker. Every change applies instantly through the
 * app store (DOM + localStorage), with a live preview card per theme built
 * from its representative swatches.
 */
import { Check, Monitor, Moon, Palette, Sun } from 'lucide-react'
import { useI18n } from '../../i18n'
import { tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import { Card, CardHeader, Segmented, type SegmentOption } from '../kit'
import { cn } from '../../lib/cn'
import { THEME_IDS, THEME_META, type ThemeId, type ThemeMode } from '../../lib/themes'
import { useAppStore } from '../../store/useAppStore'
import type { SettingsStrings } from './shared'

/** Mini window mockup drawn from a theme's `[sidebar, surface, bg, brand, accent, ink]` swatches. */
function ThemePreview({ themeId }: { themeId: ThemeId }) {
  const [sidebar, surface, bg, brand, accent, ink] = THEME_META[themeId].swatches
  return (
    <div
      aria-hidden="true"
      className="relative h-[104px] overflow-hidden rounded-xl border p-2"
      style={{ backgroundColor: bg, borderColor: `${ink}1f` }}
    >
      <div className="mb-1.5 flex items-center gap-1">
        <span className="size-1.5 rounded-full" style={{ backgroundColor: accent }} />
        <span className="size-1.5 rounded-full" style={{ backgroundColor: ink, opacity: 0.45 }} />
        <span className="size-1.5 rounded-full" style={{ backgroundColor: ink, opacity: 0.2 }} />
      </div>
      <div className="flex h-[66px] gap-1.5">
        <div
          className="flex w-[24%] flex-col gap-1 rounded-lg p-1.5"
          style={{ backgroundColor: sidebar }}
        >
          <span
            className="h-1.5 w-full rounded-full"
            style={{ backgroundColor: accent, opacity: 0.9 }}
          />
          <span
            className="h-1 w-3/4 rounded-full"
            style={{ backgroundColor: '#ffffff', opacity: 0.35 }}
          />
          <span
            className="h-1 w-2/3 rounded-full"
            style={{ backgroundColor: '#ffffff', opacity: 0.2 }}
          />
        </div>
        <div
          className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-lg p-1.5"
          style={{ backgroundColor: surface }}
        >
          <div className="flex items-center justify-between gap-1">
            <span className="h-2 w-9 rounded-full" style={{ backgroundColor: brand }} />
            <span className="size-2 rounded-full" style={{ backgroundColor: accent }} />
          </div>
          <span
            className="h-1.5 w-4/5 rounded-full"
            style={{ backgroundColor: ink, opacity: 0.7 }}
          />
          <span
            className="h-1.5 w-3/5 rounded-full"
            style={{ backgroundColor: ink, opacity: 0.3 }}
          />
          <div className="mt-auto flex items-center gap-1">
            <span className="h-2 w-6 rounded-full" style={{ backgroundColor: accent }} />
            <span className="h-2 flex-1 rounded-full" style={{ backgroundColor: bg }} />
          </div>
        </div>
      </div>
    </div>
  )
}

export function AppearanceTab() {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const themeId = useAppStore((state) => state.themeId)
  const themeMode = useAppStore((state) => state.themeMode)
  const setThemeId = useAppStore((state) => state.setThemeId)
  const setThemeMode = useAppStore((state) => state.setThemeMode)

  const modeOptions: SegmentOption<ThemeMode>[] = [
    { value: 'light', label: s.appearance.modeLight, icon: <Sun className="size-4" /> },
    { value: 'dark', label: s.appearance.modeDark, icon: <Moon className="size-4" /> },
    { value: 'system', label: s.appearance.modeSystem, icon: <Monitor className="size-4" /> },
  ]

  return (
    <div className="space-y-4">
      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.appearance.modeTitle}
          subtitle={s.appearance.modeSubtitle}
          icon={<Sun className="size-5" />}
        />
        <div className="mt-4 w-full max-w-sm" role="group" aria-label={s.appearance.modeTitle}>
          <Segmented
            options={modeOptions}
            value={themeMode}
            onChange={(mode) => setThemeMode(mode)}
            fullWidth
          />
        </div>
      </Card>

      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.appearance.themesTitle}
          subtitle={s.appearance.themesSubtitle}
          icon={<Palette className="size-5" />}
        />
        <div
          role="radiogroup"
          aria-label={s.appearance.themesAria}
          className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3"
        >
          {THEME_IDS.map((id) => {
            const meta = THEME_META[id]
            const active = themeId === id
            const name = lang === 'ar' ? meta.nameAr : meta.nameEn
            const description = lang === 'ar' ? meta.descriptionAr : meta.descriptionEn
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setThemeId(id)}
                className={cn(
                  'group relative flex flex-col gap-3 rounded-2xl border bg-surface p-3 text-start transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                  active
                    ? 'border-brand shadow-soft ring-2 ring-brand/35'
                    : 'border-line hover:border-brand/40 hover:shadow-soft',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'absolute end-4 top-4 z-10 flex size-5 items-center justify-center rounded-full border shadow-sm transition',
                    active
                      ? 'border-brand bg-brand text-[color:var(--brand-ink)]'
                      : 'border-line bg-surface/90 text-transparent',
                  )}
                >
                  <Check className="size-3" strokeWidth={3} />
                </span>
                <ThemePreview themeId={id} />
                <span className="min-w-0 px-0.5 pb-0.5">
                  <span className="block font-display text-[13.5px] font-semibold leading-5 text-ink">
                    {name}
                  </span>
                  <span className="mt-0.5 block text-[11.5px] leading-5 text-muted">
                    {description}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      </Card>

      <div className="flex items-start gap-2.5 rounded-2xl border border-line bg-surface-2/60 px-4 py-3 text-[11.5px] leading-6 text-muted">
        <Palette className="mt-0.5 size-4 shrink-0 text-brand" />
        <span>{s.appearance.note}</span>
      </div>
    </div>
  )
}

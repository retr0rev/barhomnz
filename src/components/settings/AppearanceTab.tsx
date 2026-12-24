/**
 * Settings → Appearance tab: per-device display mode (light / dark / system)
 * and the single navy palette preview. Every change applies instantly through
 * the app store (DOM + localStorage).
 */
import { Monitor, Moon, Palette, Sun } from 'lucide-react'
import { useI18n } from '../../i18n'
import { tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import { Card, CardHeader, Segmented, type SegmentOption } from '../kit'
import { THEME_META, type ThemeId, type ThemeMode } from '../../lib/themes'
import { useAppStore } from '../../store/useAppStore'
import type { SettingsStrings } from './shared'

/** Mini window mockup drawn from the theme's `[sidebar, surface, bg, brand, accent, ink]` swatches. */
function ThemePreview({ themeId }: { themeId: ThemeId }) {
  const [sidebar, surface, bg, brand, accent, ink] = THEME_META[themeId].swatches
  return (
    <div
      aria-hidden="true"
      className="relative h-[104px] w-full max-w-xs shrink-0 overflow-hidden rounded-control border p-2"
      style={{ backgroundColor: bg, borderColor: `${ink}1f` }}
    >
      <div className="mb-2 flex items-center gap-1">
        <span className="size-1.5 rounded-full" style={{ backgroundColor: accent }} />
        <span className="size-1.5 rounded-full" style={{ backgroundColor: ink, opacity: 0.45 }} />
        <span className="size-1.5 rounded-full" style={{ backgroundColor: ink, opacity: 0.2 }} />
      </div>
      <div className="flex h-[66px] gap-2">
        <div
          className="flex w-1/4 flex-col gap-1 rounded-control p-2"
          style={{ backgroundColor: sidebar }}
        >
          <span
            className="h-1.5 w-full rounded-control"
            style={{ backgroundColor: accent, opacity: 0.9 }}
          />
          <span
            className="h-1 w-3/4 rounded-control"
            style={{ backgroundColor: '#ffffff', opacity: 0.35 }}
          />
          <span
            className="h-1 w-2/3 rounded-control"
            style={{ backgroundColor: '#ffffff', opacity: 0.2 }}
          />
        </div>
        <div
          className="flex min-w-0 flex-1 flex-col gap-2 rounded-control p-2"
          style={{ backgroundColor: surface }}
        >
          <div className="flex items-center justify-between gap-1">
            <span className="h-2 w-9 rounded-control" style={{ backgroundColor: brand }} />
            <span className="size-2 rounded-full" style={{ backgroundColor: accent }} />
          </div>
          <span
            className="h-1.5 w-4/5 rounded-control"
            style={{ backgroundColor: ink, opacity: 0.7 }}
          />
          <span
            className="h-1.5 w-3/5 rounded-control"
            style={{ backgroundColor: ink, opacity: 0.3 }}
          />
          <div className="mt-auto flex items-center gap-1">
            <span className="h-2 w-6 rounded-control" style={{ backgroundColor: accent }} />
            <span className="h-2 flex-1 rounded-control" style={{ backgroundColor: bg }} />
          </div>
        </div>
      </div>
    </div>
  )
}

export function AppearanceTab() {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const themeMode = useAppStore((state) => state.themeMode)
  const setThemeMode = useAppStore((state) => state.setThemeMode)

  const meta = THEME_META['forest-mist']
  const paletteName = lang === 'ar' ? meta.nameAr : meta.nameEn

  const modeOptions: SegmentOption<ThemeMode>[] = [
    { value: 'light', label: s.appearance.modeLight, icon: <Sun className="size-4" /> },
    { value: 'dark', label: s.appearance.modeDark, icon: <Moon className="size-4" /> },
    { value: 'system', label: s.appearance.modeSystem, icon: <Monitor className="size-4" /> },
  ]

  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-6">
        <CardHeader
          title={s.appearance.modeTitle}
          subtitle={s.appearance.modeSubtitle}
          icon={<Sun className="size-4" />}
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

      <Card className="p-4 sm:p-6">
        <CardHeader
          title={s.appearance.themesTitle}
          subtitle={s.appearance.themesSubtitle}
          icon={<Palette className="size-4" />}
        />
        <div className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-center">
          <ThemePreview themeId="forest-mist" />
          <div className="min-w-0">
            <p className="font-display text-base font-semibold text-ink">{paletteName}</p>
            <p className="mt-1 max-w-md text-sm text-muted">{s.appearance.paletteDescription}</p>
          </div>
        </div>
      </Card>

      <div className="flex items-start gap-3 rounded-card border border-line bg-surface-2 px-4 py-3 text-sm text-muted">
        <Palette className="mt-1 size-4 shrink-0 text-accent" />
        <span>{s.appearance.note}</span>
      </div>
    </div>
  )
}

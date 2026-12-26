/**
 * Settings → Appearance tab: per-device display mode (light / dark / system).
 * Every change applies instantly through the app store (DOM + localStorage).
 */
import { Monitor, Moon, Sun } from 'lucide-react'
import { useI18n } from '../../i18n'
import { tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import { Card, CardHeader, Segmented, type SegmentOption } from '../kit'
import type { ThemeMode } from '../../lib/themes'
import { useAppStore } from '../../store/useAppStore'
import type { SettingsStrings } from './shared'

export function AppearanceTab() {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  const themeMode = useAppStore((state) => state.themeMode)
  const setThemeMode = useAppStore((state) => state.setThemeMode)

  const modeOptions: SegmentOption<ThemeMode>[] = [
    { value: 'light', label: s.appearance.modeLight, icon: <Sun className="size-4" /> },
    { value: 'dark', label: s.appearance.modeDark, icon: <Moon className="size-4" /> },
    { value: 'system', label: s.appearance.modeSystem, icon: <Monitor className="size-4" /> },
  ]

  return (
    <Card className="p-4 sm:p-6">
      <CardHeader title={s.appearance.modeTitle} subtitle={s.appearance.modeSubtitle} />
      <div className="mt-4 w-full max-w-sm" role="group" aria-label={s.appearance.modeTitle}>
        <Segmented
          options={modeOptions}
          value={themeMode}
          onChange={(mode) => setThemeMode(mode)}
          fullWidth
        />
      </div>
      <p className="mt-4 text-xs text-muted">{s.appearance.note}</p>
    </Card>
  )
}

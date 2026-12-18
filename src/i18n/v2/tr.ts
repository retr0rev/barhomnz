/**
 * Tiny bilingual dictionary helper for the v2 per-area strings files.
 *
 * Usage:
 *   const ar = { title: 'لوحة التحكم' }
 *   const en: typeof ar = { title: 'Dashboard' }
 *   export default { ar, en }
 *
 *   const { lang } = useI18n()
 *   const s = tr(strings, lang)
 */
export type V2Lang = 'ar' | 'en'

export function tr<T>(pair: { ar: T; en: T }, lang: V2Lang): T {
  return pair[lang]
}

/** Replace `{key}` placeholders in a shell string template. */
export function fill(
  template: string,
  vars: Record<string, string | number>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in vars ? String(vars[key]) : match,
  )
}

export default tr

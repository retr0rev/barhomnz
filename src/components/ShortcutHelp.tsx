/**
 * `?` shortcut cheat sheet. Lists every global hotkey so the register stays
 * keyboard-first without guessing which keys are live.
 */
import { Keyboard } from 'lucide-react'
import { useI18n } from '../i18n'
import { Modal } from './kit'

const COPY = {
  ar: {
    title: 'اختصارات لوحة المفاتيح',
    description: 'كل الاختصارات العامة تعمل داخل التطبيق، بما فيها أثناء الكتابة في حقول الإدخال.',
    rows: [
      ['F2', 'فتح نقطة البيع'],
      ['F3', 'الانتقال إلى المنتجات'],
      ['F4', 'الانتقال إلى المبيعات'],
      ['F9', 'إتمام الدفع في نقطة البيع'],
      ['Ctrl + K', 'فتح لوحة الأوامر'],
      ['/', 'تركيز البحث في نقطة البيع'],
      ['Esc', 'إغلاق النافذة العلوية'],
      ['?', 'عرض هذه القائمة'],
    ],
    note: 'لا تُنفَّذ الاختصارات على الأقسام التي لا يملك حسابك صلاحية فتحها.',
  },
  en: {
    title: 'Keyboard shortcuts',
    description: 'Every global hotkey works across the app, including while an input is focused.',
    rows: [
      ['F2', 'Open the point of sale'],
      ['F3', 'Go to products'],
      ['F4', 'Go to sales'],
      ['F9', 'Complete payment in POS'],
      ['Ctrl + K', 'Open the command palette'],
      ['/', 'Focus POS search'],
      ['Esc', 'Close the top dialog'],
      ['?', 'Show this cheat sheet'],
    ],
    note: 'Shortcuts never run for sections your account is not allowed to open.',
  },
} as const

export function ShortcutHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { lang } = useI18n()
  const c = COPY[lang]
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={c.title}
      description={c.description}
      icon={<Keyboard className="size-4" />}
      size="sm"
      closeLabel={lang === 'ar' ? 'إغلاق' : 'Close'}
    >
      <ul className="divide-y divide-line overflow-hidden rounded-card border border-line">
        {c.rows.map(([keys, label]) => (
          <li key={keys} className="flex items-center justify-between gap-4 px-3 py-2.5 text-sm">
            <span className="min-w-0 text-ink">{label}</span>
            <kbd className="inline-flex h-6 shrink-0 items-center justify-center rounded-control border border-line bg-surface-2 px-2 font-sans text-xs font-semibold text-ink">
              {keys}
            </kbd>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-muted">{c.note}</p>
    </Modal>
  )
}

export default ShortcutHelp

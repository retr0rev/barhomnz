/**
 * Shared data constants for the v2 UI (no React/JSX in this module).
 *
 * Labels are bilingual `{ ar, en }` pairs so pages can resolve them with the
 * active language (`tr`/`useI18n`); IDs match the server contract.
 */
import {
  Banknote,
  CreditCard,
  ReceiptText,
  Smartphone,
  Star,
  Wallet,
  type LucideIcon,
} from 'lucide-react'
import type {
  CurrencyCode,
  ExpenseCategory,
  ProductUnit,
  PurchasePaymentStatus,
} from '../../shared/types'

export interface Bi {
  ar: string
  en: string
}

/** Currency data: symbols, names and chart/UI colors. */
export const CURRENCY_META: Record<
  CurrencyCode,
  { symbol: string; nameAr: string; nameEn: string; name: Bi; color: string }
> = {
  USD: {
    symbol: '$',
    nameAr: 'دولار أمريكي',
    nameEn: 'US Dollar',
    name: { ar: 'دولار أمريكي', en: 'US Dollar' },
    color: 'var(--chart-1)',
  },
  // Legacy-only entry: historical TL rows still format/display defensively;
  // Turkish Lira is not selectable for any new operation.
  TL: {
    symbol: '₺',
    nameAr: 'ليرة تركية',
    nameEn: 'Turkish Lira',
    name: { ar: 'ليرة تركية', en: 'Turkish Lira' },
    color: 'var(--muted)',
  },
  SYP: {
    symbol: 'ل.س',
    nameAr: 'ليرة سورية',
    nameEn: 'Syrian Pound',
    name: { ar: 'ليرة سورية', en: 'Syrian Pound' },
    color: 'var(--chart-3)',
  },
}

/** Active currencies for every UI selector/form/new write (TL retired). */
export type ActiveCurrencyCode = 'USD' | 'SYP'
export const CURRENCIES: readonly ActiveCurrencyCode[] = ['USD', 'SYP']

/* ------------------------------------------------------------------ */
/* Payments / sales                                                    */
/* ------------------------------------------------------------------ */

export type SalePaymentMethod =
  | 'cash'
  | 'shamcash'
  | 'card'
  | 'wallet'
  | 'credit'
  | 'points'

export type RefundMethod = 'cash' | 'shamcash' | 'card' | 'wallet' | 'credit'

export type SaleState = 'completed' | 'partially_refunded' | 'refunded'

export const SALE_PAYMENT_METHODS: readonly SalePaymentMethod[] = [
  'cash',
  'shamcash',
  'card',
  'wallet',
  'credit',
  'points',
]

export const SALE_PAYMENT_METHOD_LABELS: Record<SalePaymentMethod, Bi> = {
  cash: { ar: 'نقدي', en: 'Cash' },
  shamcash: { ar: 'شام كاش', en: 'ShamCash' },
  card: { ar: 'بطاقة', en: 'Card' },
  wallet: { ar: 'محفظة', en: 'Wallet' },
  credit: { ar: 'آجل', en: 'Credit' },
  points: { ar: 'نقاط الولاء', en: 'Loyalty points' },
}

export const PAYMENT_METHOD_LABELS = SALE_PAYMENT_METHOD_LABELS

export const PAYMENT_METHOD_SHORT_LABELS: Record<SalePaymentMethod, Bi> = {
  cash: { ar: 'نقدي', en: 'Cash' },
  shamcash: { ar: 'شام كاش', en: 'ShamCash' },
  card: { ar: 'بطاقة', en: 'Card' },
  wallet: { ar: 'محفظة', en: 'Wallet' },
  credit: { ar: 'آجل', en: 'Credit' },
  points: { ar: 'نقاط', en: 'Points' },
}

export const PAYMENT_ICONS: Record<SalePaymentMethod, LucideIcon> = {
  cash: Banknote,
  shamcash: Smartphone,
  card: CreditCard,
  wallet: Wallet,
  credit: ReceiptText,
  points: Star,
}

export const PAYMENT_COLORS: Record<SalePaymentMethod, string> = {
  cash: 'var(--chart-1)',
  shamcash: 'var(--chart-2)',
  card: 'var(--chart-3)',
  wallet: 'var(--chart-4)',
  credit: 'var(--chart-5)',
  points: 'var(--chart-6)',
}

export const REFUND_METHODS: readonly RefundMethod[] = [
  'cash',
  'shamcash',
  'card',
  'wallet',
  'credit',
]

export const REFUND_METHOD_LABELS: Record<RefundMethod, Bi> = {
  cash: { ar: 'نقدي', en: 'Cash' },
  shamcash: { ar: 'شام كاش', en: 'ShamCash' },
  card: { ar: 'بطاقة', en: 'Card' },
  wallet: { ar: 'محفظة', en: 'Wallet' },
  credit: { ar: 'رصيد المتجر', en: 'Store credit' },
}

export const SALE_STATES: readonly SaleState[] = [
  'completed',
  'partially_refunded',
  'refunded',
]

export const SALE_STATE_LABELS: Record<SaleState, Bi> = {
  completed: { ar: 'مكتملة', en: 'Completed' },
  partially_refunded: { ar: 'مرتجع جزئيًا', en: 'Partially refunded' },
  refunded: { ar: 'مرتجعة', en: 'Refunded' },
}

export const SALE_STATE_TONES: Record<SaleState, 'success' | 'warning' | 'danger'> = {
  completed: 'success',
  partially_refunded: 'warning',
  refunded: 'danger',
}

/* ------------------------------------------------------------------ */
/* Purchases / inventory                                               */
/* ------------------------------------------------------------------ */

export const PURCHASE_STATUS_LABELS: Record<PurchasePaymentStatus, Bi> = {
  unpaid: { ar: 'غير مدفوعة', en: 'Unpaid' },
  partial: { ar: 'مدفوعة جزئيًا', en: 'Partially paid' },
  paid: { ar: 'مدفوعة', en: 'Paid' },
}

export type PurchaseOrderStatus = 'ordered' | 'partial' | 'received' | 'cancelled'

export const PO_STATUSES: readonly PurchaseOrderStatus[] = [
  'ordered',
  'partial',
  'received',
  'cancelled',
]

export const PO_STATUS_LABELS: Record<PurchaseOrderStatus, Bi> = {
  ordered: { ar: 'مطلوب', en: 'Ordered' },
  partial: { ar: 'مستلم جزئيًا', en: 'Partially received' },
  received: { ar: 'مستلم', en: 'Received' },
  cancelled: { ar: 'ملغي', en: 'Cancelled' },
}

export const PO_STATUS_TONES: Record<
  PurchaseOrderStatus,
  'info' | 'warning' | 'success' | 'neutral'
> = {
  ordered: 'info',
  partial: 'warning',
  received: 'success',
  cancelled: 'neutral',
}

export type MovementKind =
  | 'sale'
  | 'return'
  | 'purchase'
  | 'adjustment'
  | 'damage'
  | 'opening'
  | 'other'

export const MOVEMENT_KINDS: readonly MovementKind[] = [
  'sale',
  'return',
  'purchase',
  'adjustment',
  'damage',
  'opening',
  'other',
]

export const MOVEMENT_KIND_LABELS: Record<MovementKind, Bi> = {
  sale: { ar: 'بيع', en: 'Sale' },
  return: { ar: 'استرجاع', en: 'Return' },
  purchase: { ar: 'شراء', en: 'Purchase' },
  adjustment: { ar: 'تسوية جرد', en: 'Stock adjustment' },
  damage: { ar: 'تالف', en: 'Damaged' },
  opening: { ar: 'رصيد افتتاحي', en: 'Opening stock' },
  other: { ar: 'أخرى', en: 'Other' },
}

export const MOVEMENT_KIND_TONES: Record<
  MovementKind,
  'success' | 'danger' | 'info' | 'warning' | 'neutral' | 'brand'
> = {
  sale: 'danger',
  return: 'success',
  purchase: 'info',
  adjustment: 'warning',
  damage: 'danger',
  opening: 'brand',
  other: 'neutral',
}

/** Adjustment modal kinds → server adjustment reasons. */
export const ADJUSTMENT_KINDS = ['adjustment', 'damage', 'opening', 'other'] as const
export type AdjustmentKind = (typeof ADJUSTMENT_KINDS)[number]

export const ADJUSTMENT_KIND_REASONS: Record<AdjustmentKind, string> = {
  adjustment: 'count_correction',
  damage: 'damage',
  opening: 'opening',
  other: 'other',
}

export const ADJUSTMENT_KIND_LABELS: Record<AdjustmentKind, Bi> = {
  adjustment: { ar: 'جرد فعلي', en: 'Stock count' },
  damage: { ar: 'تالف', en: 'Damaged' },
  opening: { ar: 'رصيد افتتاحي', en: 'Opening stock' },
  other: { ar: 'أخرى', en: 'Other' },
}

/* ------------------------------------------------------------------ */
/* Cash / currencies                                                   */
/* ------------------------------------------------------------------ */

/** Quick-tender suggestions in major units of each active currency. */
export const QUICK_CASH_MAJOR: Partial<Record<CurrencyCode, number[]>> = {
  USD: [5, 10, 20, 50, 100, 200],
  SYP: [10000, 25000, 50000, 100000, 200000, 500000],
}

const MINOR_SCALE: Partial<Record<CurrencyCode, number>> = { USD: 100, SYP: 1 }
const ROUND_STEP_MAJOR: Partial<Record<CurrencyCode, number>> = { USD: 10, SYP: 10000 }

/** Nice cash tender suggestions (in minor units), at or above the total. */
export function quickCashOptions(code: CurrencyCode, totalMinor: number): number[] {
  const scale = MINOR_SCALE[code] ?? 100
  const safeTotal = Number.isFinite(totalMinor) ? Math.max(0, Math.trunc(totalMinor)) : 0
  const candidates = (QUICK_CASH_MAJOR[code] ?? QUICK_CASH_MAJOR.USD ?? []).map(v => v * scale)
  const above = candidates.filter(v => v >= safeTotal).slice(0, 3)
  if (above.length > 0) return above
  const step = (ROUND_STEP_MAJOR[code] ?? 10) * scale
  const next = Math.ceil((safeTotal + 1) / step) * step
  return [next]
}

/* ------------------------------------------------------------------ */
/* Expenses                                                            */
/* ------------------------------------------------------------------ */

export const EXPENSE_CATEGORIES: readonly { id: ExpenseCategory; label: Bi }[] = [
  { id: 'rent', label: { ar: 'إيجار', en: 'Rent' } },
  { id: 'salaries', label: { ar: 'رواتب وأجور', en: 'Salaries & wages' } },
  { id: 'utilities', label: { ar: 'كهرباء وماء', en: 'Utilities' } },
  { id: 'transport', label: { ar: 'نقل وشحن', en: 'Transport & delivery' } },
  { id: 'maintenance', label: { ar: 'صيانة وإصلاحات', en: 'Maintenance & repairs' } },
  { id: 'supplies', label: { ar: 'مستلزمات ونظافة', en: 'Supplies & cleaning' } },
  { id: 'marketing', label: { ar: 'تسويق وإعلان', en: 'Marketing & advertising' } },
  { id: 'other', label: { ar: 'أخرى', en: 'Other' } },
]

export const EXPENSE_CATEGORY_IDS: readonly ExpenseCategory[] = EXPENSE_CATEGORIES.map(
  c => c.id,
)

export const EXPENSE_CATEGORY_LABELS: Record<ExpenseCategory, Bi> = EXPENSE_CATEGORIES.reduce(
  (acc, item) => {
    acc[item.id] = item.label
    return acc
  },
  {} as Record<ExpenseCategory, Bi>,
)

/* ------------------------------------------------------------------ */
/* Catalog: colors, icons, units                                       */
/* ------------------------------------------------------------------ */

/** 12 category swatches led by the Tide palette. */
export const CATEGORY_COLORS: readonly string[] = [
  '#1f5bd8',
  '#2ec4b6',
  '#0d1b2a',
  '#4a7c9b',
  '#7aa6c2',
  '#b9d4de',
  '#dce8ec',
  '#1749b0',
  '#22a99d',
  '#51697b',
  '#9fb6c6',
  '#e8f1f4',
]

/** The 30 lucide category icon names (see `src/lib/icons.tsx`). */
export const CATEGORY_ICON_NAMES: readonly string[] = [
  'coffee',
  'cup-soda',
  'croissant',
  'milk',
  'apple',
  'shopping-basket',
  'sparkles',
  'plug',
  'home',
  'package',
  'pill',
  'shirt',
  'gamepad-2',
  'book-open',
  'flower-2',
  'utensils',
  'baby',
  'paw-print',
  'car',
  'gift',
  'leaf',
  'wine',
  'sandwich',
  'ice-cream-bowl',
  'smartphone',
  'headphones',
  'laptop',
  'wrench',
  'paintbrush',
  'box',
]

export const PRODUCT_UNITS: readonly ProductUnit[] = [
  'piece',
  'dozen',
  'set',
  'pack',
  'kg',
  'carton',
]

export const UNIT_LABELS: Record<ProductUnit, Bi> = {
  piece: { ar: 'قطعة', en: 'Piece' },
  // Keep the shop's original Barhomnz unit names (1.5): دستة / طقم / سيريه / كرت.
  dozen: { ar: 'دستة', en: 'Dozen' },
  set: { ar: 'طقم', en: 'Set' },
  pack: { ar: 'سيريه', en: 'Pack' },
  kg: { ar: 'كيلوغرام', en: 'Kilogram' },
  carton: { ar: 'كرت', en: 'Carton' },
}

/** Base unit factor setting keys for secondary units. */
export const UNIT_FACTOR_SETTING_KEYS: Partial<Record<ProductUnit, string>> = {
  dozen: 'unit_factor_dozen',
  set: 'unit_factor_set',
  pack: 'unit_factor_pack',
  carton: 'unit_factor_carton',
}

export const PIE_COLORS: readonly string[] = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
]

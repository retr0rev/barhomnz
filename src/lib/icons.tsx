import {
  Apple,
  Baby,
  BookOpen,
  Box,
  Car,
  Coffee,
  Croissant,
  CupSoda,
  Flower2,
  Gamepad2,
  Gift,
  Headphones,
  Home,
  IceCreamBowl,
  Laptop,
  Leaf,
  Milk,
  Package,
  Paintbrush,
  PawPrint,
  Pill,
  Plug,
  Sandwich,
  Shirt,
  ShoppingBasket,
  Smartphone,
  Sparkles,
  Utensils,
  Wine,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import { CATEGORY_ICON_NAMES } from './constants'

const ICONS: Record<string, LucideIcon> = {
  coffee: Coffee,
  'cup-soda': CupSoda,
  croissant: Croissant,
  milk: Milk,
  apple: Apple,
  'shopping-basket': ShoppingBasket,
  sparkles: Sparkles,
  plug: Plug,
  home: Home,
  package: Package,
  pill: Pill,
  shirt: Shirt,
  'gamepad-2': Gamepad2,
  'book-open': BookOpen,
  'flower-2': Flower2,
  utensils: Utensils,
  baby: Baby,
  'paw-print': PawPrint,
  car: Car,
  gift: Gift,
  leaf: Leaf,
  wine: Wine,
  sandwich: Sandwich,
  'ice-cream-bowl': IceCreamBowl,
  smartphone: Smartphone,
  headphones: Headphones,
  laptop: Laptop,
  wrench: Wrench,
  paintbrush: Paintbrush,
  box: Box,
}

export interface CategoryIconOption {
  name: string
  /** Arabic label (compat with Raseed's `{ name, label }` shape). */
  label: string
  labelAr: string
  labelEn: string
}

const ICON_LABELS: { name: string; ar: string; en: string }[] = [
  { name: 'coffee', ar: 'قهوة', en: 'Coffee' },
  { name: 'cup-soda', ar: 'مشروب بارد', en: 'Cold drinks' },
  { name: 'croissant', ar: 'مخبوزات', en: 'Bakery' },
  { name: 'milk', ar: 'ألبان', en: 'Dairy' },
  { name: 'apple', ar: 'فواكه', en: 'Fruits' },
  { name: 'shopping-basket', ar: 'بقالة', en: 'Groceries' },
  { name: 'sparkles', ar: 'عناية', en: 'Personal care' },
  { name: 'plug', ar: 'إلكترونيات', en: 'Electronics' },
  { name: 'home', ar: 'منزل', en: 'Home' },
  { name: 'package', ar: 'عام', en: 'General' },
  { name: 'pill', ar: 'صحة', en: 'Health' },
  { name: 'shirt', ar: 'ملابس', en: 'Clothing' },
  { name: 'gamepad-2', ar: 'ألعاب', en: 'Toys & games' },
  { name: 'book-open', ar: 'كتب', en: 'Books' },
  { name: 'flower-2', ar: 'زهور', en: 'Flowers' },
  { name: 'utensils', ar: 'مطعم', en: 'Food' },
  { name: 'baby', ar: 'أطفال', en: 'Baby' },
  { name: 'paw-print', ar: 'حيوانات', en: 'Pets' },
  { name: 'car', ar: 'سيارات', en: 'Automotive' },
  { name: 'gift', ar: 'هدايا', en: 'Gifts' },
  { name: 'leaf', ar: 'طبيعي', en: 'Natural' },
  { name: 'wine', ar: 'مشروبات', en: 'Beverages' },
  { name: 'sandwich', ar: 'وجبات', en: 'Meals' },
  { name: 'ice-cream-bowl', ar: 'حلويات', en: 'Desserts' },
  { name: 'smartphone', ar: 'هواتف', en: 'Phones' },
  { name: 'headphones', ar: 'سماعات', en: 'Headphones' },
  { name: 'laptop', ar: 'حواسيب', en: 'Computers' },
  { name: 'wrench', ar: 'أدوات', en: 'Tools' },
  { name: 'paintbrush', ar: 'فنون', en: 'Art & crafts' },
  { name: 'box', ar: 'صناديق', en: 'Boxes' },
]

export const CATEGORY_ICON_OPTIONS: CategoryIconOption[] = ICON_LABELS.map(item => ({
  name: item.name,
  label: item.ar,
  labelAr: item.ar,
  labelEn: item.en,
}))

/** Localized label for a category icon option (`lang` defaults to Arabic). */
export function categoryIconLabel(name: string, lang: 'ar' | 'en' = 'ar'): string {
  const found = CATEGORY_ICON_OPTIONS.find(option => option.name === name)
  if (!found) return name
  return lang === 'en' ? found.labelEn : found.labelAr
}

export function CategoryIcon({
  name,
  className,
  strokeWidth = 1.75,
}: {
  name?: string | null
  className?: string
  strokeWidth?: number
}) {
  const Icon = ICONS[name ?? ''] ?? Package
  return <Icon className={className} strokeWidth={strokeWidth} aria-hidden="true" />
}

export function isKnownCategoryIcon(name: string | undefined): boolean {
  return !!name && CATEGORY_ICON_NAMES.includes(name)
}

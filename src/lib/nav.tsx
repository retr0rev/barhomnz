import {
  ChartNoAxesColumn,
  LayoutDashboard,
  Package,
  Receipt,
  ReceiptText,
  Settings,
  ShoppingCart,
  Truck,
  Wallet,
  Warehouse,
  type LucideIcon,
} from 'lucide-react'
import type { Route } from './router'
import type { Bi } from './constants'

export interface NavItem {
  route: Route
  /** Key under `shell.nav.items` in `src/i18n/v2/shell.ts`. */
  labelKey: string
  /** Arabic label (data fallback; English lives in shell strings). */
  label: string
  labelEn: string
  icon: LucideIcon
  shortcut?: string
  description: string
  descriptionEn: string
  keywords: string
}

export interface NavGroup {
  /** Key under `shell.nav.groups` in `src/i18n/v2/shell.ts`. */
  key: 'selling' | 'inventory' | 'management'
  /** Arabic group label (data fallback). */
  label: string
  labelEn: string
  items: NavItem[]
}

export const NAV_GROUPS: NavGroup[] = [
  {
    key: 'selling',
    label: 'البيع',
    labelEn: 'Selling',
    items: [
      {
        route: 'dashboard',
        labelKey: 'dashboard',
        label: 'لوحة التحكم',
        labelEn: 'Dashboard',
        icon: LayoutDashboard,
        description: 'نظرة عامة على أداء متجرك اليوم',
        descriptionEn: 'Overview of your store performance today',
        keywords: 'الرئيسية dashboard نظرة عامة home overview',
      },
      {
        route: 'pos',
        labelKey: 'pos',
        label: 'نقطة البيع',
        labelEn: 'Point of Sale',
        icon: ShoppingCart,
        shortcut: 'F2',
        description: 'ابدأ فاتورة بيع جديدة',
        descriptionEn: 'Start a new sale invoice',
        keywords: 'pos بيع كاشير فاتورة جديدة checkout sale cashier',
      },
      {
        route: 'sales',
        labelKey: 'sales',
        label: 'المبيعات',
        labelEn: 'Sales',
        icon: ReceiptText,
        shortcut: 'F4',
        description: 'سجل الفواتير والمرتجعات',
        descriptionEn: 'Invoice and refund history',
        keywords: 'فواتير مبيعات مرتجعات invoices refunds history',
      },
    ],
  },
  {
    key: 'inventory',
    label: 'المخزون',
    labelEn: 'Inventory',
    items: [
      {
        route: 'products',
        labelKey: 'products',
        label: 'المنتجات',
        labelEn: 'Products',
        icon: Package,
        shortcut: 'F3',
        description: 'إدارة المنتجات والأسعار والتصنيفات',
        descriptionEn: 'Manage products, prices and categories',
        keywords: 'منتجات أصناف أسعار تصنيفات barcode products catalog categories',
      },
      {
        route: 'inventory',
        labelKey: 'inventory',
        label: 'المخزون',
        labelEn: 'Inventory',
        icon: Warehouse,
        description: 'الكميات والحركات وتسويات الجرد',
        descriptionEn: 'Stock levels, movements and adjustments',
        keywords: 'مخزون جرد حركات تسوية تالف stock movements adjustments',
      },
      {
        route: 'purchases',
        labelKey: 'purchases',
        label: 'المشتريات',
        labelEn: 'Purchases',
        icon: Truck,
        description: 'أوامر الشراء والموردون',
        descriptionEn: 'Purchase orders, invoices and suppliers',
        keywords: 'مشتريات موردين أوامر شراء استلام purchases suppliers orders',
      },
    ],
  },
  {
    key: 'management',
    label: 'الإدارة',
    labelEn: 'Management',
    items: [
      {
        route: 'reports',
        labelKey: 'reports',
        label: 'التقارير',
        labelEn: 'Reports',
        icon: ChartNoAxesColumn,
        description: 'الأرباح والمبيعات والمصروفات',
        descriptionEn: 'Profit, sales and expenses',
        keywords: 'تقارير أرباح إيرادات مصروفات تحليلات reports profit revenue expenses',
      },
      {
        route: 'shifts',
        labelKey: 'shifts',
        label: 'الصندوق',
        labelEn: 'Shifts',
        icon: Wallet,
        description: 'الورديات والنقدية',
        descriptionEn: 'Shifts and cash drawer',
        keywords: 'صندوق وردية ورديات درج نقدي shifts cash drawer',
      },
      {
        route: 'expenses',
        labelKey: 'expenses',
        label: 'المصروفات',
        labelEn: 'Expenses',
        icon: Receipt,
        description: 'سجل المصروفات التشغيلية للوردية',
        descriptionEn: 'Record and review drawer operating expenses',
        keywords: 'مصروفات مصروف نفقات إيجار رواتب كهرباء expenses spending costs',
      },
      {
        route: 'settings',
        labelKey: 'settings',
        label: 'الإعدادات',
        labelEn: 'Settings',
        icon: Settings,
        description: 'المتجر والعملات والنسخ الاحتياطي',
        descriptionEn: 'Store, currencies, backup and security',
        keywords: 'إعدادات عملات أسعار صرف نسخ احتياطي أمان settings currencies backup security',
      },
    ],
  },
]

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap(group => group.items)

export function navItemFor(route: Route): NavItem | undefined {
  return NAV_ITEMS.find(item => item.route === route)
}

/** Localized nav labels resolved from the shell dictionary (or fallbacks). */
export interface NavLabelResolver {
  label: Bi
  description: Bi
}

export function navLabels(
  item: NavItem,
  resolve: (item: NavItem) => { label: Bi; description?: Bi },
): NavLabelResolver {
  const resolved = resolve(item)
  return {
    label: resolved.label,
    description: resolved.description ?? { ar: item.description, en: item.descriptionEn },
  }
}

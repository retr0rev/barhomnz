import {
  BadgePercent,
  BookOpenText,
  ChartNoAxesColumn,
  ClipboardCheck,
  LayoutDashboard,
  Package,
  Receipt,
  ReceiptText,
  Settings,
  ShoppingCart,
  Truck,
  Users,
  Wallet,
  Warehouse,
  type LucideIcon,
} from 'lucide-react'
import type { Route } from './router'
import type { Bi } from './constants'
import { canAccessRoute, type PermissionUser } from './permissions'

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
        route: 'customers',
        labelKey: 'customers',
        label: 'العملاء',
        labelEn: 'Customers',
        icon: Users,
        description: 'دليل العملاء والأرصدة والبيع الآجل',
        descriptionEn: 'Customer directory, balances and credit sales',
        keywords: 'عملاء زبائن دين آجل كشف حساب customers clients debt credit',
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
        route: 'stocktakes',
        labelKey: 'stocktakes',
        label: 'الجرد',
        labelEn: 'Stocktakes',
        icon: ClipboardCheck,
        description: 'جلسات الجرد بالباركود ومراجعة الفروقات',
        descriptionEn: 'Barcode count sessions and variance review',
        keywords: 'جرد جلسات جرد باركود فروقات مخزون stocktake count audit inventory',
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
        route: 'accounting',
        labelKey: 'accounting',
        label: 'المحاسبة',
        labelEn: 'Accounting',
        icon: BookOpenText,
        description: 'دليل الحسابات والقيود والتقارير المالية',
        descriptionEn: 'Chart of accounts, journals and financial reports',
        keywords:
          'محاسبة حسابات قيود دليل حسابات تقارير مالية ميزان مراجعة أرباح وخسائر ميزانية شيكات أصول ثابتة accounting accounts journal ledger trial balance cheques assets',
      },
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
        route: 'promotions',
        labelKey: 'promotions',
        label: 'العروض الترويجية',
        labelEn: 'Promotions',
        icon: BadgePercent,
        description: 'العروض الترويجية والخصومات التلقائية',
        descriptionEn: 'Promotions and automatic discounts',
        keywords: 'عروض ترويجية خصومات خصم عرض promotion promotions discount offer',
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

/** Whether `user` may see/open a nav item (route permission gating). */
export function canSeeNavItem(
  user: PermissionUser | null | undefined,
  item: Pick<NavItem, 'route'>,
): boolean {
  return canAccessRoute(user, item.route)
}

/** Nav items the user is allowed to open, in sidebar order. */
export function navItemsFor(user: PermissionUser | null | undefined): NavItem[] {
  return NAV_ITEMS.filter(item => canSeeNavItem(user, item))
}

/**
 * Sidebar groups filtered to the routes the user may open. Groups whose
 * items are all hidden are dropped so no empty heading is rendered.
 */
export function navGroupsFor(user: PermissionUser | null | undefined): NavGroup[] {
  return NAV_GROUPS.map(group => ({
    ...group,
    items: group.items.filter(item => canSeeNavItem(user, item)),
  })).filter(group => group.items.length > 0)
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

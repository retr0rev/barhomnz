/**
 * Arabic message catalog.
 *
 * Typed as `Messages` (the shape of `en`), so a missing or extra key fails
 * `tsc` before the parity unit test even runs.
 */
import type { Messages } from './en'

export const ar: Messages = {
  app: {
    name: 'برهومنز',
    tagline: 'نقطة البيع والمخزون',
  },
  nav: {
    pos: 'نقطة البيع',
    inventory: 'المخزون والتخزين',
    purchases: 'المشتريات',
    suppliers: 'الموردون',
    reports: 'التقارير',
    settings: 'الإعدادات',
    collapse: 'طيّ الشريط الجانبي',
    expand: 'توسيع الشريط الجانبي',
  },
  topbar: {
    searchPlaceholder: 'ابحث عن منتج أو رمز SKU…',
    barcode: 'الباركود',
    barcodeSoon: 'مسح الباركود سيتوفر في الإصدار القادم',
    shiftClosed: 'الوردية مغلقة',
    shiftOpen: 'الوردية مفتوحة',
    openShift: 'فتح الوردية',
    closeShift: 'إغلاق الوردية',
    shiftHint: 'فتح الوردية وإغلاقها يتوفران مع وحدة الورديات',
    langToggle: 'English',
    langToggleLabel: 'تغيير اللغة',
    ownerInitials: 'BH',
    ownerMenu: 'حساب المالك',
  },
  stock: {
    inStock: 'متوفر',
    lowStock: 'مخزون منخفض',
    outOfStock: 'غير متوفر',
  },
  pos: {
    title: 'نقطة البيع',
    categories: 'الفئات',
    allCategories: 'الكل',
    noProducts: 'لا توجد منتجات بعد.',
    noProductsHint: 'أضف منتجات من صفحة المخزون لبدء البيع.',
    noResults: 'لا توجد منتجات تطابق البحث.',
    onHand: 'المتوفر',
    add: 'إضافة إلى الفاتورة',
  },
  ticket: {
    title: 'الفاتورة',
    empty: 'الفاتورة فارغة.',
    emptyHint: 'اختر منتجاً للبدء.',
    items: 'عناصر',
    qty: 'الكمية',
    increment: 'زيادة الكمية',
    decrement: 'إنقاص الكمية',
    remove: 'إزالة',
    clear: 'مسح',
    subtotal: 'المجموع الفرعي',
    discount: 'الخصم',
    total: 'الإجمالي',
    checkout: 'إتمام البيع',
    checkoutSoon: 'يتوفر إتمام البيع عند إضافة الدفع في إصدار لاحق.',
  },
  units: {
    piece: 'قطعة',
    box: 'علبة',
    set: 'طقم',
  },
  comingSoon: 'قريباً',
  comingSoonHint: 'هذه الشاشة قيد الإنشاء.',
}

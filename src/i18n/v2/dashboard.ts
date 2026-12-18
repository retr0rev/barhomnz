/**
 * Dashboard page strings (Barhomnz 2.0).
 *
 * Both catalogs share one shape (`en` is type-checked against `ar`).
 * Templates containing `{name}` placeholders are filled with `fill()`.
 */

const ar = {
  title: 'لوحة التحكم',
  subtitle: 'نظرة سريعة على أداء متجرك',
  headerDescription: '{greeting}، {name}. هذه نظرة سريعة على أداء متجرك.',
  defaultCashier: 'مدير المتجر',
  greetings: {
    morning: 'صباح الخير',
    afternoon: 'طاب يومك',
    evening: 'مساء الخير',
  },
  viewCurrencyLabel: 'عرض القيم بـ',
  startSelling: 'ابدأ البيع',
  openPos: 'فتح نقطة البيع',
  viewSales: 'عرض المبيعات',
  retry: 'إعادة المحاولة',
  loadError: 'تعذّر تحميل لوحة التحكم',
  refreshError: 'تعذّر تحديث البيانات؛ تُعرض آخر نتيجة محمّلة.',
  missingRate: 'سعر الصرف غير متوفر لعملة {currency} اليوم؛ تُعرض القيم بالدولار الأمريكي.',
  hero: {
    todaySales: 'مبيعات اليوم',
    netAfterRefunds: 'صافي بعد المرتجعات',
    ordersUnit: 'طلب',
    avgOrder: 'متوسط الفاتورة',
    itemsSoldUnit: 'وحدة مباعة',
  },
  stats: {
    revenue: 'مبيعات اليوم',
    revenueHint: 'صافي المبيعات بعد خصم المرتجعات',
    profit: 'أرباح اليوم',
    profitHint: 'بعد تكلفة البضاعة والمصروفات',
    orders: 'طلبات اليوم',
    refundsHint: 'مرتجعات بقيمة {amount}',
    noRefunds: 'لا مرتجعات اليوم',
    avgOrder: 'متوسط الفاتورة',
    marginHint: 'هامش الربح {percent}',
  },
  chart: {
    title: 'أداء المبيعات',
    subtitle: 'المبيعات وصافي الربح خلال آخر 14 يومًا',
    reports: 'التقارير',
    sales: 'المبيعات',
    profit: 'صافي الربح',
    orders: 'الطلبات',
    empty: 'لا توجد بيانات في هذه الفترة بعد',
    ariaLabel: 'مخطط المبيعات والأرباح',
  },
  payments: {
    title: 'طرق الدفع اليوم',
    subtitle: 'توزيع تحصيلات اليوم',
    emptyTitle: 'لا مدفوعات اليوم',
    emptyDescription: 'ستظهر طرق الدفع هنا فور إتمام أول عملية بيع.',
    centerLabel: 'مبيعات اليوم',
  },
  topProducts: {
    title: 'الأكثر مبيعًا',
    subtitle: 'أفضل المنتجات هذا الشهر',
    empty: 'لا توجد مبيعات هذا الشهر',
    qty: '{qty} وحدة',
    unnamed: 'منتج بدون اسم',
  },
  lowStock: {
    title: 'تنبيهات المخزون',
    subtitle: 'منتجات تحتاج إلى إعادة تعبئة',
    all: 'الكل',
    low: 'منخفض: {count}',
    out: 'نفد: {count}',
    healthyTitle: 'المخزون بحالة جيدة',
    healthyDescription: 'لا توجد منتجات منخفضة المخزون حاليًا.',
    stockOf: '{stock} / {threshold}',
  },
  recentSales: {
    title: 'آخر الفواتير',
    subtitle: 'أحدث عمليات البيع',
    all: 'السجل',
    emptyTitle: 'لا توجد فواتير بعد',
    emptyDescription: 'ابدأ أول عملية بيع من نقطة البيع.',
  },
  footer: {
    baseNote:
      'جميع القيم محسوبة بالأساس بالدولار الأمريكي (USD) وتُحوَّل للعرض بسعر الصرف الحالي.',
  },
}

const en: typeof ar = {
  title: 'Dashboard',
  subtitle: 'A quick look at how your store is doing',
  headerDescription: '{greeting}, {name}. Here is a quick look at how your store is doing.',
  defaultCashier: 'Store manager',
  greetings: {
    morning: 'Good morning',
    afternoon: 'Good afternoon',
    evening: 'Good evening',
  },
  viewCurrencyLabel: 'View values in',
  startSelling: 'Start selling',
  openPos: 'Open point of sale',
  viewSales: 'View sales',
  retry: 'Try again',
  loadError: 'Could not load the dashboard',
  refreshError: 'Could not refresh the data; showing the last loaded result.',
  missingRate: 'No exchange rate is available for {currency} today; values are shown in US dollars.',
  hero: {
    todaySales: "Today's sales",
    netAfterRefunds: 'Net after refunds',
    ordersUnit: 'orders',
    avgOrder: 'Average order',
    itemsSoldUnit: 'units sold',
  },
  stats: {
    revenue: "Today's revenue",
    revenueHint: 'Net sales after refunds',
    profit: "Today's profit",
    profitHint: 'After cost of goods and expenses',
    orders: "Today's orders",
    refundsHint: 'Refunds of {amount}',
    noRefunds: 'No refunds today',
    avgOrder: 'Average order',
    marginHint: 'Profit margin {percent}',
  },
  chart: {
    title: 'Sales performance',
    subtitle: 'Sales and net profit over the last 14 days',
    reports: 'Reports',
    sales: 'Sales',
    profit: 'Net profit',
    orders: 'Orders',
    empty: 'No data for this period yet',
    ariaLabel: 'Sales and profit chart',
  },
  payments: {
    title: "Today's payment methods",
    subtitle: "Breakdown of today's collections",
    emptyTitle: 'No payments today',
    emptyDescription: 'Payment methods will appear here as soon as the first sale is completed.',
    centerLabel: "Today's sales",
  },
  topProducts: {
    title: 'Best sellers',
    subtitle: 'Top products this month',
    empty: 'No sales this month',
    qty: '{qty} units',
    unnamed: 'Unnamed product',
  },
  lowStock: {
    title: 'Stock alerts',
    subtitle: 'Products that need restocking',
    all: 'View all',
    low: 'Low: {count}',
    out: 'Out: {count}',
    healthyTitle: 'Stock levels look healthy',
    healthyDescription: 'No low-stock products right now.',
    stockOf: '{stock} / {threshold}',
  },
  recentSales: {
    title: 'Recent invoices',
    subtitle: 'Latest sales',
    all: 'History',
    emptyTitle: 'No invoices yet',
    emptyDescription: 'Start your first sale from the point of sale.',
  },
  footer: {
    baseNote:
      'All values are stored in US dollars (USD) and converted for display at the current exchange rate.',
  },
}

export default { ar, en }

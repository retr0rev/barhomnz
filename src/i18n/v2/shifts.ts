/**
 * Shifts / register page strings (C9).
 * Usage: `const s = tr(shiftsStrings, lang)`.
 * Templates use `{name}` placeholders filled with `fill(template, vars)`.
 */
const ar = {
  title: 'الصندوق',
  subtitle:
    'الورديات والنقدية — كل قيمة تُعرض بعملتها الأصلية (دولار أمريكي، ليرة سورية) والإجماليات بالدولار الأمريكي (العملة الأساس)',
  refresh: 'تحديث',
  retry: 'إعادة المحاولة',
  loadErrorTitle: 'تعذّر تحميل بيانات الصندوق',
  refreshErrorTitle: 'تعذّر تحديث البيانات',
  refreshErrorHint: 'تظهر آخر بيانات تم تحميلها؛ حاول التحديث مرة أخرى.',
  unknownUser: 'غير معروف',

  noOpenTitle: 'لا توجد وردية مفتوحة حالياً',
  noOpenDescription:
    'افتح وردية جديدة لربط المبيعات بالصندوق ومتابعة النقد المتوقع لكل عملة. يمكنك البيع دون فتح وردية، لكن الوردية تمنحك رقابة أدق على الدرج.',
  openingFloat: 'الرصيد الافتتاحي',
  openFloatHintUsd: 'النقدية الموجودة في الدرج بالدولار الأمريكي عند بدء الوردية.',
  openFloatHintSyp: 'النقدية الموجودة في الدرج بالليرة السورية عند بدء الوردية.',
  openShiftButton: 'فتح وردية جديدة',
  openErrorAlreadyOpen: 'توجد وردية مفتوحة بالفعل — تم تحديث البيانات لعرضها.',
  openErrorGeneric: 'تعذّر فتح الوردية. حاول مرة أخرى.',
  openSuccess: 'تم فتح الوردية بنجاح',
  invalidAmount: 'أدخل مبلغًا صحيحًا أكبر من أو يساوي صفر',

  heroOpenBadge: 'وردية مفتوحة',
  heroStartedBy: 'بدأت {relative} · بواسطة {by}',
  heroSalesLabel: 'إجمالي مبيعات الوردية',
  heroTileInvoices: 'عدد الفواتير',
  heroTileSales: 'إجمالي المبيعات',
  heroTileRefunds: 'المرتجعات',
  heroTileExpenses: 'المصروفات',
  refundsLabel: 'مرتجعات',
  expensesLabel: 'مصروفات',
  businessDateLabel: 'تاريخ العمل',
  closeShiftButton: 'إغلاق الوردية',

  invoicesNone: 'لا فواتير',
  invoicesOne: 'فاتورة واحدة',
  invoicesTwo: 'فاتورتان',
  invoicesFew: '{n} فواتير',
  invoicesMany: '{n} فاتورة',
  invoicesTemplate: '{n} فواتير',

  drawerNowTitle: 'النقد في الدرج الآن',
  drawerNowSubtitle:
    'النقد المتوقع في الدرج للوردية المفتوحة (بدون شام كاش) — USD و SYP والإجمالي التقريبي بالدولار',
  drawerNowCashLabel: 'النقد المتوقع في الدرج',
  drawerNowTotal: 'الإجمالي التقريبي (دولار أمريكي)',
  drawerNowRateHint: 'تحويل تقريبي بسعر صرف الليرة السورية الحالي',
  drawerNowMissingRate:
    'سعر صرف الليرة السورية غير متوفر — تعذّر حساب الإجمالي التقريبي بالدولار.',

  expectedTitle: 'النقد والشام كاش المتوقعان حسب العملة',
  expectedSubtitle: 'المتوقع في الدرج وشام كاش لكل عملة — كل قيمة بعملتها الأصلية',
  expectedCash: 'النقد المتوقع',
  expectedShamCash: 'شام كاش المتوقع',
  countedCashShort: 'النقد الفعلي',
  countedShamCashShort: 'شام كاش الفعلي',
  varianceCash: 'فرق النقدي',
  varianceShamCash: 'فرق شام كاش',

  explainTitle: 'كيف تُحسب التوقعات؟',
  explainSubtitle: 'لضمان دقة جرد الصندوق',
  explainCash:
    'النقد المتوقع = الرصيد الافتتاحي + المبيعات النقدية − المرتجعات النقدية − المصروفات النقدية، لكل عملة على حدة.',
  explainShamCash:
    'شام كاش المتوقع = مبيعات شام كاش − مرتجعات شام كاش − المصروفات بشام كاش، لكل عملة على حدة.',
  explainBuckets:
    'كل عملة (USD، SYP) تُحسب في درجها الخاص ولا تُحوَّل إلى عملة أخرى؛ إجماليات الوردية في الأعلى معروضة بالدولار الأمريكي.',
  explainClosed:
    'عند الإغلاق تُحفظ القيم النهائية ولا تتأثر بتغيّر أسعار الصرف لاحقًا. الفرق الموجب يعني زيادة في الدرج، والسالب يعني عجزًا يحتاج مراجعة.',

  historyTitle: 'سجل الورديات',
  historySubtitle:
    'آخر الورديات المفتوحة والمغلقة — الأحدث أولاً. المطابقة تجمع النقد وشام كاش لكل عملة: المتوقع / الفعلي / الفرق.',
  historyEmptyTitle: 'لا توجد ورديات بعد',
  historyEmptyDescription:
    'ستظهر هنا الورديات التي تفتحها وتغلقها مع تفاصيل النقدية لكل عملة.',
  colShift: 'الوردية',
  colOpened: 'فُتحت',
  colClosed: 'أُغلقت',
  colSales: 'الفواتير والمبيعات',
  colMatch: 'المطابقة',
  statusOpen: 'مفتوحة',
  statusClosed: 'مغلقة',
  expectedShort: 'متوقع',
  countedShort: 'فعلي',
  varianceShort: 'فرق',
  exact: 'مطابق',
  openInProgress: 'قيد العمل',
  dash: '—',

  closeModalTitle: 'إغلاق الوردية',
  closeDismiss: 'إغلاق',
  closeModalDescription: 'أدخل النقدية وشام كاش الفعليين الموجودين بعد الجرد لكل عملة',
  closeCashLabel: 'النقدية الفعلية (نقدي)',
  closeShamCashLabel: 'شام كاش الفعلي',
  closeExpectedHint: 'المتوقع: {expected}',
  closeNotesLabel: 'ملاحظات الإغلاق (اختياري)',
  closeNotesPlaceholder: 'مثال: فرق بسيط بسبب صرف الباقي، أو ملاحظة للمدير…',
  closeCancel: 'إلغاء',
  closeSubmit: 'إغلاق الوردية وحفظ الجرد',
  closeSuccess: 'تم إغلاق الوردية وحفظ الجرد',
  closeErrorGeneric: 'تعذّر إغلاق الوردية. حاول مرة أخرى.',
  closeErrorNotOpen: 'الوردية مغلقة بالفعل — تم تحديث البيانات.',
  closeErrorNotFound: 'لم يتم العثور على الوردية — تم تحديث البيانات.',
};

const en: typeof ar = {
  title: 'Register',
  subtitle:
    'Shifts and drawer — every amount is shown in its own currency (US Dollar, Syrian Pound); overall totals are in USD base',
  refresh: 'Refresh',
  retry: 'Retry',
  loadErrorTitle: 'Could not load register data',
  refreshErrorTitle: 'Could not refresh data',
  refreshErrorHint: 'Showing the last loaded data; try refreshing again.',
  unknownUser: 'Unknown',

  noOpenTitle: 'No shift is currently open',
  noOpenDescription:
    'Open a new shift to link sales to the register and track expected cash per currency. You can sell without an open shift, but a shift gives you tighter drawer control.',
  openingFloat: 'Opening float',
  openFloatHintUsd: 'Cash in the drawer in US dollars when the shift starts.',
  openFloatHintSyp: 'Cash in the drawer in Syrian pounds when the shift starts.',
  openShiftButton: 'Open new shift',
  openErrorAlreadyOpen: 'A shift is already open — data refreshed to show it.',
  openErrorGeneric: 'Could not open the shift. Try again.',
  openSuccess: 'Shift opened successfully',
  invalidAmount: 'Enter a valid amount greater than or equal to zero',

  heroOpenBadge: 'Open shift',
  heroStartedBy: 'Started {relative} · by {by}',
  heroSalesLabel: 'Shift total sales',
  heroTileInvoices: 'Invoices',
  heroTileSales: 'Total sales',
  heroTileRefunds: 'Refunds',
  heroTileExpenses: 'Expenses',
  refundsLabel: 'Refunds',
  expensesLabel: 'Expenses',
  businessDateLabel: 'Business date',
  closeShiftButton: 'Close shift',

  invoicesNone: 'No invoices',
  invoicesOne: '1 invoice',
  invoicesTwo: '2 invoices',
  invoicesFew: '{n} invoices',
  invoicesMany: '{n} invoices',
  invoicesTemplate: '{n} invoices',

  drawerNowTitle: 'Cash in drawer now',
  drawerNowSubtitle:
    'Expected drawer cash for the open shift (excluding ShamCash) — USD and SYP plus the approximate USD total',
  drawerNowCashLabel: 'Expected cash in drawer',
  drawerNowTotal: 'Approximate total (USD)',
  drawerNowRateHint: 'Approximate conversion at the current Syrian pound rate',
  drawerNowMissingRate:
    'SYP exchange rate is unavailable — could not compute the approximate USD total.',

  expectedTitle: 'Expected cash and ShamCash by currency',
  expectedSubtitle: 'Expected drawer cash and ShamCash per currency — each in its own currency',
  expectedCash: 'Expected cash',
  expectedShamCash: 'Expected ShamCash',
  countedCashShort: 'Counted cash',
  countedShamCashShort: 'Counted ShamCash',
  varianceCash: 'Cash variance',
  varianceShamCash: 'ShamCash variance',

  explainTitle: 'How are expectations calculated?',
  explainSubtitle: 'To keep the drawer count accurate',
  explainCash:
    'Expected cash = opening float + cash sales − cash refunds − cash expenses, per currency.',
  explainShamCash:
    'Expected ShamCash = ShamCash sales − ShamCash refunds − ShamCash expenses, per currency.',
  explainBuckets:
    'Each currency (USD, SYP) is tracked in its own drawer bucket and never converted into another currency; the shift totals above are shown in US dollars.',
  explainClosed:
    'On close the final values are stored and later exchange-rate changes do not affect them. A positive variance means extra cash in the drawer; a negative one means a shortage that needs review.',

  historyTitle: 'Shift history',
  historySubtitle:
    'Recent opened and closed shifts, newest first. Reconciliation sums cash and ShamCash per currency: expected / counted / variance.',
  historyEmptyTitle: 'No shifts yet',
  historyEmptyDescription:
    'Shifts you open and close will appear here with per-currency cash details.',
  colShift: 'Shift',
  colOpened: 'Opened',
  colClosed: 'Closed',
  colSales: 'Invoices & sales',
  colMatch: 'Reconciliation',
  statusOpen: 'Open',
  statusClosed: 'Closed',
  expectedShort: 'Expected',
  countedShort: 'Counted',
  varianceShort: 'Variance',
  exact: 'Exact',
  openInProgress: 'In progress',
  dash: '—',

  closeModalTitle: 'Close shift',
  closeDismiss: 'Close',
  closeModalDescription: 'Enter the counted cash and ShamCash for each currency after the count',
  closeCashLabel: 'Counted cash',
  closeShamCashLabel: 'Counted ShamCash',
  closeExpectedHint: 'Expected: {expected}',
  closeNotesLabel: 'Closing notes (optional)',
  closeNotesPlaceholder: 'e.g. small difference from making change, or a note for the manager…',
  closeCancel: 'Cancel',
  closeSubmit: 'Close shift & save count',
  closeSuccess: 'Shift closed and count saved',
  closeErrorGeneric: 'Could not close the shift. Try again.',
  closeErrorNotOpen: 'This shift is already closed — data refreshed.',
  closeErrorNotFound: 'Shift not found — data refreshed.',
};

export default { ar, en };

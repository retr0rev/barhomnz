/**
 * Quick Final-Total Sale Modal ("فاتورة سريعة بسعر إجمالي / من الدفتر").
 *
 * Designed for rapidly entering paper-notebook sales where item sale prices
 * vary per customer: pick products & quantities, type ONE final total price
 * directly, and save (or "Save & Next" to enter a stack of invoices quickly).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  CircleAlert,
  Minus,
  NotebookPen,
  Plus,
  Search,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import type { ProductUnit } from '../../../shared/types'

type ActiveCurrencyCode = 'USD' | 'SYP'
import {
  ApiRequestError,
  customersApi,
  fetchRates,
  newClientRequestId,
  productsApi,
  salesApi,
  type CustomerDto,
  type CustomerSupplierPurchasesDto,
  type FxRateV2,
  type ProductSummary,
  type SaleCreateInput,
  type SaleDtoV2,
} from '../../lib/api'
import { CURRENCIES, CURRENCY_META, UNIT_LABELS } from '../../lib/constants'
import { formatMoney, formatQty, parseMoneyInput } from '../../lib/format'
import {
  convertCurrencyMinorToUsdCents,
  convertUsdCentsToCurrencyMinor,
} from '../../lib/rates'
import {
  defaultProductUnit,
  maxQtyInUnit,
  productUnitFactor,
  productUnitOptions,
} from '../../lib/units'
import { useI18n } from '../../i18n'
import { Badge, Button, Field, Input, Modal, Segmented, Select } from '../kit'
import { SupplierOffsetPanel } from './SupplierOffsetPanel'

interface QuickLine {
  product: ProductSummary
  unit: ProductUnit
  qty: number
}

type QuickPaymentMethod = 'cash' | 'shamcash' | 'credit'

const COPY = {
  ar: {
    title: 'فاتورة سريعة بسعر إجمالي',
    description:
      'أضف الأصناف والكميات ثم أدخل السعر النهائي للفاتورة مباشرةً (مناسب لإدخال فواتير الدفتر بسرعة).',
    searchPlaceholder: 'ابحث بالاسم أو الرمز أو الباركود ثم اضغط Enter للإضافة...',
    emptyItems: 'لم تتم إضافة أصناف بعد — ابحث واختر صنفاً من الأعلى.',
    product: 'الصنف',
    unit: 'الوحدة',
    qty: 'الكمية',
    capital: 'رأس المال',
    totalCapital: 'إجمالي رأس المال',
    currency: 'العملة',
    finalTotal: 'السعر النهائي للفاتورة',
    finalTotalPlaceholder: 'مثال: 25 أو 3500',
    expectedProfit: 'الربح المتوقع',
    belowCostWarn: 'السعر النهائي يجب أن يكون أعلى من إجمالي رأس المال',
    paymentMethod: 'طريقة الدفع',
    cash: 'نقدي',
    shamcash: 'شام كاش',
    credit: 'ذمم / آجل',
    shamcashRef: 'رقم إيصال شام كاش',
    customer: 'الزبون',
    customerOptional: 'بدون زبون (اختياري)',
    customerRequired: 'اختر زبوناً للبيع الآجل',
    note: 'ملاحظة (اختياري)',
    notePlaceholder: 'مثال: دفتر - صفحة 14',
    saveAndNext: 'حفظ وإضافة التالية',
    saveClose: 'حفظ الفاتورة',
    cancel: 'إلغاء',
    savedCount: 'تم حفظ',
    invoices: 'فاتورة',
    stockLeft: 'المتوفر',
    outOfStock: 'نفذت الكمية',
    noRateErr: 'سعر الصرف لهذه العملة غير محدد لليوم. اضبط السعر من الإعدادات أو اختر الدولار.',
    noShiftErr: 'يجب فتح وردية قبل تسجيل المبيعات.',
    errEmpty: 'أضف صنفاً واحداً على الأقل.',
    errTotal: 'أدخل سعراً نهائياً صحيحاً أكبر من الصفر.',
    errTotalBelowCost: 'السعر النهائي يجب أن يكون أعلى من إجمالي رأس المال.',
    errShamcash: 'أدخل رقم إيصال شام كاش.',
    errCustomer: 'يرجى اختيار الزبون للبيع الآجل.',
    errStock: 'الكمية المطلوبة أكبر من المتوفر في المخزون.',
    errGeneric: 'تعذر حفظ الفاتورة. تحقق من البيانات وحاول مجدداً.',
    savedToast: 'تم حفظ الفاتورة السريعة',
  },
  en: {
    title: 'Quick Final-Total Sale',
    description:
      'Add items and quantities, then enter one final invoice total directly (ideal for rapid notebook entry).',
    searchPlaceholder: 'Search by name, SKU, or barcode and press Enter to add...',
    emptyItems: 'No items added yet — search and select a product above.',
    product: 'Product',
    unit: 'Unit',
    qty: 'Qty',
    capital: 'Cost',
    totalCapital: 'Total Capital Cost',
    currency: 'Currency',
    finalTotal: 'Final Invoice Total',
    finalTotalPlaceholder: 'e.g. 25 or 3500',
    expectedProfit: 'Expected Profit',
    belowCostWarn: 'Final total must be higher than total capital cost',
    paymentMethod: 'Payment Method',
    cash: 'Cash',
    shamcash: 'ShamCash',
    credit: 'Credit',
    shamcashRef: 'ShamCash Receipt #',
    customer: 'Customer',
    customerOptional: 'Walk-in (optional)',
    customerRequired: 'Select a customer for credit sale',
    note: 'Note (optional)',
    notePlaceholder: 'e.g. Notebook page 14',
    saveAndNext: 'Save & Next',
    saveClose: 'Save Sale',
    cancel: 'Cancel',
    savedCount: 'Saved',
    invoices: 'invoices',
    stockLeft: 'In stock',
    outOfStock: 'Out of stock',
    noRateErr: 'No exchange rate set for today in this currency. Set a rate or choose USD.',
    noShiftErr: 'An open shift is required before recording sales.',
    errEmpty: 'Add at least one item.',
    errTotal: 'Enter a valid final total greater than zero.',
    errTotalBelowCost: 'Final total must be strictly above total capital cost.',
    errShamcash: 'Enter the ShamCash receipt number.',
    errCustomer: 'Please select a customer for a credit sale.',
    errStock: 'Requested quantity exceeds available stock.',
    errGeneric: 'Could not save the sale. Check the fields and try again.',
    savedToast: 'Quick sale saved',
  },
} as const

function productLabel(product: ProductSummary, lang: 'ar' | 'en'): string {
  const primary = lang === 'ar' ? product.nameAr : product.nameEn
  const fallback = lang === 'ar' ? product.nameEn : product.nameAr
  return primary?.trim() || fallback?.trim() || product.sku
}

export function QuickTotalSaleModal({
  open,
  onClose,
  initialProducts,
  initialCurrency = 'USD',
  onSaved,
}: {
  open: boolean
  onClose: () => void
  /** Pass already-loaded products from POS to skip an extra fetch when available. */
  initialProducts?: ProductSummary[]
  initialCurrency?: ActiveCurrencyCode
  onSaved?: (sale: SaleDtoV2) => void
}) {
  const { lang } = useI18n()
  const c = COPY[lang]

  const [products, setProducts] = useState<ProductSummary[]>(initialProducts ?? [])
  const [customers, setCustomers] = useState<CustomerDto[]>([])
  const [sypRate, setSypRate] = useState<FxRateV2 | null>(null)
  const [search, setSearch] = useState('')
  const [lines, setLines] = useState<QuickLine[]>([])
  const [currency, setCurrency] = useState<ActiveCurrencyCode>(initialCurrency)
  const [finalTotalInput, setFinalTotalInput] = useState('')
  const [paymentMethod, setPaymentMethod] = useState<QuickPaymentMethod>('cash')
  const [shamcashReceiptNo, setShamcashReceiptNo] = useState('')
  const [customerId, setCustomerId] = useState('')
  const [supplierData, setSupplierData] = useState<CustomerSupplierPurchasesDto | null>(null)
  const [offsetEnabled, setOffsetEnabled] = useState(false)
  const [offsetPurchaseId, setOffsetPurchaseId] = useState<number | null>(null)
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedInSession, setSavedInSession] = useState(0)

  const searchInputRef = useRef<HTMLInputElement>(null)
  const finalTotalRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (initialProducts && initialProducts.length > 0) {
      setProducts(initialProducts)
    }
  }, [initialProducts])

  useEffect(() => {
    if (!open) return
    setError(null)
    setCurrency(initialCurrency)
    void Promise.all([
      initialProducts && initialProducts.length > 0
        ? Promise.resolve(initialProducts)
        : productsApi.list().catch(() => []),
      customersApi.list().catch(() => []),
      fetchRates().catch(() => null),
    ]).then(([prods, custs, fx]) => {
      if (prods.length > 0) setProducts(prods)
      setCustomers(custs)
      setSypRate(fx?.rates.SYP ?? null)
    })
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 60)
    return () => window.clearTimeout(timer)
  }, [open, initialCurrency, initialProducts])

  // Load unpaid supplier purchase invoices when a customer who is also a supplier is picked.
  useEffect(() => {
    if (!open || !customerId) {
      setSupplierData(null)
      setOffsetEnabled(false)
      setOffsetPurchaseId(null)
      return
    }
    let alive = true
    void customersApi
      .supplierPurchases(Number(customerId))
      .then((data) => {
        if (!alive) return
        setSupplierData(data)
        setOffsetPurchaseId(null)
        if (!data.supplierId || data.purchases.length === 0) {
          setOffsetEnabled(false)
        } else if (paymentMethod === 'credit') {
          setOffsetEnabled(true)
        }
      })
      .catch(() => {
        if (!alive) return
        setSupplierData(null)
        setOffsetEnabled(false)
        setOffsetPurchaseId(null)
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, customerId])

  const activeRate = useMemo(() => {
    if (currency === 'USD') return null
    return sypRate
  }, [currency, sypRate])

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase()
    const available = products.filter((p) => p.active !== false)
    if (!q) return available.filter((p) => p.onHand > 0).slice(0, 8)
    return available
      .filter((p) => {
        const hay = `${p.nameAr ?? ''} ${p.nameEn ?? ''} ${p.sku} ${p.barcode ?? ''}`.toLowerCase()
        return hay.includes(q)
      })
      .slice(0, 8)
  }, [products, search])

  const addProduct = (product: ProductSummary) => {
    if (product.onHand <= 0) {
      toast.error(c.outOfStock)
      return
    }
    setError(null)
    setLines((prev) => {
      const idx = prev.findIndex((l) => l.product.id === product.id)
      if (idx >= 0) {
        const current = prev[idx]
        const maxQty = maxQtyInUnit(product, current.unit)
        if (current.qty >= maxQty) {
          toast.error(c.errStock)
          return prev
        }
        return prev.map((item, i) => (i === idx ? { ...item, qty: item.qty + 1 } : item))
      }
      const unit = defaultProductUnit(product)
      return [...prev, { product, unit, qty: 1 }]
    })
    setSearch('')
    searchInputRef.current?.focus()
  }

  const updateLineQty = (productId: number, nextQty: number) => {
    setError(null)
    setLines((prev) =>
      prev
        .map((line) => {
          if (line.product.id !== productId) return line
          const maxQty = maxQtyInUnit(line.product, line.unit)
          const clamped = Math.max(0, Math.min(nextQty, maxQty))
          return { ...line, qty: clamped }
        })
        .filter((line) => line.qty > 0),
    )
  }

  const updateLineUnit = (productId: number, unit: ProductUnit) => {
    setError(null)
    setLines((prev) =>
      prev.map((line) => {
        if (line.product.id !== productId) return line
        const maxQty = Math.max(1, maxQtyInUnit(line.product, unit))
        return { ...line, unit, qty: Math.min(line.qty, maxQty) }
      }),
    )
  }

  const removeLine = (productId: number) => {
    setError(null)
    setLines((prev) => prev.filter((line) => line.product.id !== productId))
  }

  const costInCurrency = (usdCents: number): number | null => {
    if (currency === 'USD') return usdCents
    if (!activeRate) return null
    try {
      return convertUsdCentsToCurrencyMinor(usdCents, currency, activeRate.unitsPerUsd)
    } catch {
      return null
    }
  }

  const totalCostUsdCents = useMemo(
    () =>
      lines.reduce((sum, line) => {
        const factor = productUnitFactor(line.product, line.unit) ?? 1
        return sum + line.qty * factor * (line.product.costUsdCents ?? 0)
      }, 0),
    [lines],
  )

  const totalCostMinor = useMemo(
    () => costInCurrency(totalCostUsdCents),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [totalCostUsdCents, currency, activeRate],
  )

  const parsedFinalMinor = useMemo(() => {
    const raw = finalTotalInput.trim()
    if (!raw) return null
    const minor = parseMoneyInput(raw, currency)
    return Number.isSafeInteger(minor) && minor > 0 ? minor : null
  }, [finalTotalInput, currency])

  const parsedFinalUsdCents = useMemo(() => {
    if (parsedFinalMinor === null) return 0
    if (currency === 'USD') return parsedFinalMinor
    if (!activeRate) return 0
    try {
      return convertCurrencyMinorToUsdCents(parsedFinalMinor, currency, activeRate.unitsPerUsd)
    } catch {
      return 0
    }
  }, [parsedFinalMinor, currency, activeRate])

  const expectedProfitMinor =
    parsedFinalMinor !== null && totalCostMinor !== null
      ? parsedFinalMinor - totalCostMinor
      : null

  const isBelowCost =
    parsedFinalMinor !== null && totalCostMinor !== null && parsedFinalMinor <= totalCostMinor

  const resetForNext = () => {
    setLines([])
    setFinalTotalInput('')
    setShamcashReceiptNo('')
    setNote('')
    setError(null)
    window.setTimeout(() => searchInputRef.current?.focus(), 40)
  }

  const submitSale = async (keepOpen: boolean) => {
    if (submitting) return
    setError(null)

    if (lines.length === 0) {
      setError(c.errEmpty)
      return
    }
    if (currency !== 'USD' && !activeRate) {
      setError(c.noRateErr)
      return
    }
    if (parsedFinalMinor === null) {
      setError(c.errTotal)
      finalTotalRef.current?.focus()
      return
    }
    if (totalCostMinor !== null && parsedFinalMinor <= totalCostMinor) {
      setError(c.errTotalBelowCost)
      finalTotalRef.current?.focus()
      return
    }
    if (paymentMethod === 'shamcash' && shamcashReceiptNo.trim() === '') {
      setError(c.errShamcash)
      return
    }
    if (paymentMethod === 'credit' && !customerId) {
      setError(c.errCustomer)
      return
    }

    const payload: SaleCreateInput = {
      clientRequestId: newClientRequestId(),
      lines: lines.map((line) => ({
        productId: line.product.id,
        qty: line.qty,
        unit: line.unit,
      })),
      finalTotalMinor: parsedFinalMinor,
      paymentCurrency: currency,
      customerId: customerId ? Number(customerId) : null,
      note: note.trim() || null,
      ...(paymentMethod === 'credit'
        ? {
            payments: [{ method: 'credit', amountMinor: parsedFinalMinor }],
            ...(supplierData?.supplierId && supplierData.purchases.length > 0
              ? {
                  supplierOffset: offsetEnabled
                    ? {
                        enabled: true,
                        supplierId: supplierData.supplierId,
                        purchaseId: offsetPurchaseId,
                      }
                    : { enabled: false },
                }
              : {}),
          }
        : paymentMethod === 'shamcash'
          ? {
              paymentMethod: 'shamcash',
              shamcashReceiptNo: shamcashReceiptNo.trim(),
            }
          : {
              paymentMethod: 'cash',
              tenderedMinor: parsedFinalMinor,
            }),
    }

    setSubmitting(true)
    try {
      const saved = await salesApi.create(payload)
      setSavedInSession((count) => count + 1)
      // Decrement local product stock immediately so rapid back-to-back entries stay accurate.
      setProducts((prev) =>
        prev.map((prod) => {
          const soldBase = lines
            .filter((l) => l.product.id === prod.id)
            .reduce((sum, l) => sum + l.qty * (productUnitFactor(prod, l.unit) ?? 1), 0)
          return soldBase > 0 ? { ...prod, onHand: Math.max(0, prod.onHand - soldBase) } : prod
        }),
      )
      const appliedOffsets = saved.supplierOffsets ?? []
      if (appliedOffsets.length > 0) {
        const offsetTotal = appliedOffsets.reduce((sum, item) => sum + item.amountUsdCents, 0)
        const supName = appliedOffsets[0]?.supplierName ?? ''
        toast.success(
          lang === 'ar'
            ? `${c.savedToast} #${saved.receiptNo} — تم خصم ${formatMoney(offsetTotal, 'USD', lang)} من فواتير المورد ${supName}`
            : `${c.savedToast} #${saved.receiptNo} — deducted ${formatMoney(offsetTotal, 'USD', lang)} from supplier ${supName}`,
        )
      } else {
        toast.success(`${c.savedToast} #${saved.receiptNo}`)
      }
      onSaved?.(saved)
      if (keepOpen) {
        resetForNext()
        if (customerId) {
          void customersApi
            .supplierPurchases(Number(customerId))
            .then((refreshed) => {
              setSupplierData(refreshed)
              setOffsetPurchaseId(null)
              if (!refreshed.supplierId || refreshed.purchases.length === 0) {
                setOffsetEnabled(false)
              }
            })
            .catch(() => {})
        }
      } else {
        resetForNext()
        setSavedInSession(0)
        onClose()
      }
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (err.code === 'NO_OPEN_SHIFT') setError(c.noShiftErr)
        else if (err.code === 'PRICE_NOT_ABOVE_COST') setError(c.errTotalBelowCost)
        else if (err.code === 'INSUFFICIENT_STOCK') setError(c.errStock)
        else if (err.code === 'RATE_NOT_SET') setError(c.noRateErr)
        else if (err.code === 'SHAMCASH_NO_REQUIRED') setError(c.errShamcash)
        else if (err.code === 'CUSTOMER_REQUIRED') setError(c.errCustomer)
        else setError(err.message || c.errGeneric)
      } else {
        setError(c.errGeneric)
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (submitting) return
        setSavedInSession(0)
        onClose()
      }}
      size="xl"
      dismissible={!submitting}
      title={
        <span className="inline-flex items-center gap-2">
          <span>{c.title}</span>
          {savedInSession > 0 ? (
            <Badge tone="success">
              {c.savedCount} {savedInSession} {c.invoices}
            </Badge>
          ) : null}
        </span>
      }
      description={c.description}
      icon={<NotebookPen className="size-4" />}
      closeLabel={c.cancel}
      footer={
        <>
          {error ? (
            <p
              role="alert"
              className="me-auto inline-flex max-w-full items-center gap-2 text-xs font-medium text-danger"
            >
              <CircleAlert className="size-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </p>
          ) : null}
          <Button
            variant="secondary"
            onClick={() => {
              setSavedInSession(0)
              onClose()
            }}
            disabled={submitting}
          >
            {c.cancel}
          </Button>
          <Button
            variant="secondary"
            loading={submitting}
            disabled={submitting || lines.length === 0 || isBelowCost}
            icon={<Plus className="size-4" />}
            onClick={() => void submitSale(true)}
          >
            {c.saveAndNext}
          </Button>
          <Button
            loading={submitting}
            disabled={submitting || lines.length === 0 || isBelowCost}
            icon={<Check className="size-4" />}
            onClick={() => void submitSale(false)}
          >
            {c.saveClose}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {/* 1. Fast product search */}
        <div className="space-y-2">
          <Input
            ref={searchInputRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                const exact =
                  filteredProducts.find(
                    (p) =>
                      p.sku.toLowerCase() === search.trim().toLowerCase() ||
                      (p.barcode && p.barcode.toLowerCase() === search.trim().toLowerCase()),
                  ) ?? filteredProducts[0]
                if (exact) addProduct(exact)
              }
            }}
            leading={<Search className="size-4" />}
            placeholder={c.searchPlaceholder}
            autoComplete="off"
          />

          {filteredProducts.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {filteredProducts.map((product) => {
                const label = productLabel(product, lang)
                const out = product.onHand <= 0
                return (
                  <button
                    key={product.id}
                    type="button"
                    disabled={out}
                    onClick={() => addProduct(product)}
                    className="inline-flex items-center gap-2 rounded-control border border-line bg-surface-2/60 px-2.5 py-1.5 text-xs text-ink transition-colors hover:border-accent hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Plus className="size-3.5 text-accent" />
                    <span className="font-medium">{label}</span>
                    <span className="num text-muted">
                      ({formatMoney(product.costUsdCents ?? 0, 'USD', lang)} · {c.stockLeft}{' '}
                      {formatQty(product.onHand, lang)})
                    </span>
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>

        {/* 2. Selected lines table */}
        <div className="overflow-hidden rounded-card border border-line bg-surface">
          {lines.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm text-muted">{c.emptyItems}</div>
          ) : (
            <div className="max-h-56 overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="bg-surface-2/70 text-xs text-muted">
                  <tr>
                    <th className="px-3 py-2 text-start font-medium">{c.product}</th>
                    <th className="px-3 py-2 text-start font-medium">{c.unit}</th>
                    <th className="px-3 py-2 text-center font-medium">{c.qty}</th>
                    <th className="px-3 py-2 text-end font-medium">{c.capital}</th>
                    <th className="w-10 px-2 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {lines.map((line) => {
                    const options = productUnitOptions(line.product)
                    const factor = productUnitFactor(line.product, line.unit) ?? 1
                    const lineCostUsd = line.qty * factor * (line.product.costUsdCents ?? 0)
                    const lineCostMinor = costInCurrency(lineCostUsd)
                    const maxQty = maxQtyInUnit(line.product, line.unit)
                    return (
                      <tr key={line.product.id}>
                        <td className="px-3 py-2">
                          <div className="font-medium text-ink">
                            {productLabel(line.product, lang)}
                          </div>
                          <div className="font-mono text-[11px] text-muted">
                            {line.product.sku} · {c.stockLeft} {formatQty(line.product.onHand, lang)}
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          {options.length > 1 ? (
                            <Select
                              value={line.unit}
                              onChange={(e) =>
                                updateLineUnit(line.product.id, e.target.value as ProductUnit)
                              }
                              className="h-8 text-xs"
                            >
                              {options.map(({ unit }) => (
                                <option key={unit} value={unit}>
                                  {UNIT_LABELS[unit][lang]}
                                </option>
                              ))}
                            </Select>
                          ) : (
                            <span className="text-xs text-muted">
                              {UNIT_LABELS[line.unit][lang]}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex items-center justify-center gap-1">
                            <button
                              type="button"
                              onClick={() => updateLineQty(line.product.id, line.qty - 1)}
                              className="flex size-7 items-center justify-center rounded-control border border-line bg-surface-2 text-ink hover:border-line-strong"
                            >
                              <Minus className="size-3.5" />
                            </button>
                            <input
                              type="number"
                              min={1}
                              max={maxQty}
                              value={line.qty}
                              onChange={(e) => {
                                const val = Number.parseInt(e.target.value, 10)
                                if (Number.isFinite(val) && val > 0) {
                                  updateLineQty(line.product.id, val)
                                }
                              }}
                              className="num h-7 w-14 rounded-control border border-line bg-surface text-center text-xs font-medium text-ink outline-none focus:border-accent"
                            />
                            <button
                              type="button"
                              disabled={line.qty >= maxQty}
                              onClick={() => updateLineQty(line.product.id, line.qty + 1)}
                              className="flex size-7 items-center justify-center rounded-control border border-line bg-surface-2 text-ink hover:border-line-strong disabled:opacity-40"
                            >
                              <Plus className="size-3.5" />
                            </button>
                          </div>
                        </td>
                        <td className="num px-3 py-2 text-end text-xs text-muted">
                          {lineCostMinor !== null
                            ? formatMoney(lineCostMinor, currency, lang)
                            : formatMoney(lineCostUsd, 'USD', lang)}
                        </td>
                        <td className="px-2 py-2 text-end">
                          <button
                            type="button"
                            onClick={() => removeLine(line.product.id)}
                            className="flex size-7 items-center justify-center rounded-control text-muted hover:bg-danger-soft hover:text-danger"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 3. Final total & profit panel */}
        <div className="grid gap-5 border-y border-line py-4 sm:grid-cols-2">
          <div className="space-y-3">
            <Field label={c.currency}>
              <Segmented
                size="sm"
                value={currency}
                onChange={(val) => {
                  setCurrency(val as ActiveCurrencyCode)
                  setFinalTotalInput('')
                  setError(null)
                }}
                options={CURRENCIES.map((code) => ({
                  value: code,
                  label: (
                    <span dir="ltr" className="num">
                      {code} {CURRENCY_META[code].symbol}
                    </span>
                  ),
                }))}
              />
            </Field>

            <div className="flex items-center justify-between pt-1 text-xs">
              <span className="text-muted">{c.totalCapital}</span>
              <span className="num text-sm font-semibold text-ink">
                {totalCostMinor !== null
                  ? formatMoney(totalCostMinor, currency, lang)
                  : formatMoney(totalCostUsdCents, 'USD', lang)}
              </span>
            </div>
          </div>

          <div className="space-y-2">
            <Field label={c.finalTotal} required htmlFor="quick-sale-final-total">
              <Input
                ref={finalTotalRef}
                id="quick-sale-final-total"
                dir="ltr"
                inputMode="decimal"
                value={finalTotalInput}
                onChange={(e) => {
                  setFinalTotalInput(e.target.value)
                  setError(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void submitSale(true)
                  }
                }}
                placeholder={c.finalTotalPlaceholder}
                className="num h-11 text-base font-semibold"
                trailing={
                  <span className="text-xs font-medium text-muted">
                    {CURRENCY_META[currency].symbol}
                  </span>
                }
              />
            </Field>

            {expectedProfitMinor !== null ? (
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted">{c.expectedProfit}</span>
                {isBelowCost ? (
                  <span className="font-medium text-danger">{c.belowCostWarn}</span>
                ) : (
                  <span className="num font-semibold text-success">
                    +{formatMoney(expectedProfitMinor, currency, lang)}
                  </span>
                )}
              </div>
            ) : null}
          </div>
        </div>

        {/* 4. Payment method, optional customer, and note */}
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={c.paymentMethod}>
            <Segmented
              size="sm"
              value={paymentMethod}
              onChange={(val) => {
                const nextMethod = val as QuickPaymentMethod
                setPaymentMethod(nextMethod)
                if (nextMethod === 'credit') {
                  setOffsetEnabled(
                    Boolean(supplierData?.supplierId && supplierData.purchases.length > 0),
                  )
                } else {
                  setOffsetEnabled(false)
                }
                setError(null)
              }}
              options={[
                { value: 'cash', label: c.cash },
                { value: 'shamcash', label: c.shamcash },
                { value: 'credit', label: c.credit },
              ]}
            />
          </Field>

          {paymentMethod === 'shamcash' ? (
            <Field label={c.shamcashRef} required htmlFor="quick-sale-shamcash">
              <Input
                id="quick-sale-shamcash"
                dir="ltr"
                value={shamcashReceiptNo}
                onChange={(e) => setShamcashReceiptNo(e.target.value)}
                placeholder="SC-123456"
              />
            </Field>
          ) : (
            <Field
              label={c.customer}
              required={paymentMethod === 'credit'}
              htmlFor="quick-sale-customer"
            >
              <Select
                id="quick-sale-customer"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
              >
                <option value="">
                  {paymentMethod === 'credit' ? c.customerRequired : c.customerOptional}
                </option>
                {customers.map((cust) => (
                  <option key={cust.id} value={String(cust.id)}>
                    {cust.name}
                    {cust.matchedSupplierId && (cust.supplierUnpaidUsdCents ?? 0) > 0
                      ? ` (${lang === 'ar' ? 'مورد' : 'Supplier'} · ${formatMoney(cust.supplierUnpaidUsdCents ?? 0, 'USD', lang)})`
                      : ''}
                  </option>
                ))}
              </Select>
            </Field>
          )}

          <Field label={c.note} htmlFor="quick-sale-note">
            <Input
              id="quick-sale-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={c.notePlaceholder}
            />
          </Field>
        </div>

        <SupplierOffsetPanel
          supplierData={supplierData}
          enabled={offsetEnabled}
          onToggle={(next) => {
            setOffsetEnabled(next)
            setError(null)
            if (next && paymentMethod !== 'credit') {
              setPaymentMethod('credit')
            }
          }}
          selectedPurchaseId={offsetPurchaseId}
          onSelectPurchaseId={(id) => {
            setOffsetPurchaseId(id)
            setError(null)
          }}
          eligibleUsdCents={parsedFinalUsdCents}
          disabled={submitting}
        />
      </div>
    </Modal>
  )
}

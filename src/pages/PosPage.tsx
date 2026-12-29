/**
 * POS page (Barhomnz 2.0) — product grid + current cart + payment/hold flow.
 *
 * Layout and UX follow Raseed's POS: left product area (header, held orders,
 * currency switch, barcode/search input, category chips, favorite filter,
 * card grid) and a right cart panel (lines with unit + manual
 * payment-currency price, discount, live tax/total, F9 checkout).
 *
 * Pricing is computed client-side with `saleCalc` (`calcCartTotals`) as a
 * live mirror of the server rules; the server stays authoritative at
 * checkout. The cart's discount is stored as `DiscountState`
 * (`{kind:'percent',percent} | {kind:'amount',minor} | null`) and the
 * applied amount is clamped to the gross total.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  ChevronDown,
  CircleCheck,
  History,
  Maximize2,
  Minus,
  Monitor,
  NotebookPen,
  PauseCircle,
  Plus,
  ScanBarcode,
  ShoppingCart,
  Star,
  Tag,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import type { CurrencyCode, ProductUnit } from '../../shared/types'
import type { PromotionRule } from '../../shared/promotions'
import {
  customersApi,
  heldCartsApi,
  parseSettingsV2,
  printApi,
  productImageUrl,
  productsApi,
  promotionsApi,
  type CustomerDto,
  type HeldCartDto,
  type ProductSummary,
  type PromotionDto,
  type SaleDtoV2,
} from '../lib/api'
import { maxQtyInUnit, priceIssue, unitPriceFloorMinor } from '../lib/cart'
import type { SaleCalcLineInput } from '../lib/saleCalc'
import { productUnitFactor } from '../lib/units'
import {
  apiErrorText,
  buildHeldCartRequest,
  calcTotalsSafe,
  computeDiscountTotalMinor,
  heldCartCustomerId,
  initialUnitForProduct,
  parseHeldPayload,
  rateUnits,
  resolveBasePrices,
  resolveUnitPriceMinor,
  unitOptionsForLine,
  unitPriceFromTotalMinor,
  type DiscountState,
  type PosLine,
  type PricingMode,
  type PricingOptions,
} from '../lib/cartV2'
import { CURRENCIES, CURRENCY_META, UNIT_LABELS, type ActiveCurrencyCode } from '../lib/constants'
import {
  formatItemCount,
  formatMoney,
  formatPercentBp,
  formatQty,
  normalizeDigits,
  parseMoneyInput,
  toMajorInput,
} from '../lib/format'
import {
  convertCurrencyMinorToUsdCents,
  convertUsdCentsToCurrencyMinor,
  formatRateDisplay,
  isRateStale,
} from '../lib/rates'
import { openCustomerDisplay, publishDisplaySnapshot, type DisplaySnapshotInput } from '../lib/display'
import { useLoad } from '../lib/hooks'
import { navigate } from '../lib/router'
import { CategoryIcon } from '../lib/icons'
import { cn } from '../lib/cn'
import { useAppStore } from '../store/useAppStore'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import posStrings from '../i18n/v2/pos'
import { Badge } from '../components/kit/Badge'
import { Button } from '../components/kit/Button'
import { ConfirmDialog } from '../components/kit/ConfirmDialog'
import { EmptyState } from '../components/kit/EmptyState'
import { Field } from '../components/kit/Field'
import { Input } from '../components/kit/Input'
import { Modal } from '../components/kit/Modal'
import { PageHeader } from '../components/kit/PageHeader'
import { Segmented } from '../components/kit/Segmented'
import { Select } from '../components/kit/Select'
import { Skeleton } from '../components/kit/Skeleton'
import { CustomerPickerModal } from '../components/pos/CustomerPickerModal'
import { QuickTotalSaleModal } from '../components/pos/QuickTotalSaleModal'
import { DiscountModal } from '../components/pos/DiscountModal'
import { HeldCartsModal } from '../components/pos/HeldCartsModal'
import { PaymentModal } from '../components/pos/PaymentModal'
import { ReceiptModal } from '../components/ReceiptView'

const PRICING_MODE_STORAGE_KEY = 'barhomnz-pricing-mode'
const POS_CURRENCY_STORAGE_KEY = 'barhomnz-pos-currency'

/** Last sale currency used on this device, falling back to the shop default. */
function readStoredPosCurrency(defaultCurrency: 'USD' | 'SYP'): CurrencyCode {
  if (typeof window === 'undefined') return defaultCurrency === 'SYP' ? 'SYP' : 'USD'
  try {
    const stored = window.localStorage.getItem(POS_CURRENCY_STORAGE_KEY)
    if (stored === 'USD' || stored === 'SYP') return stored
  } catch {
    /* storage unavailable — use the shop default */
  }
  return defaultCurrency === 'SYP' ? 'SYP' : 'USD'
}
const PAID_DISPLAY_HOLD_MS = 3000

type Lang = 'ar' | 'en'

function biName(
  item: { nameAr?: string | null; nameEn?: string | null },
  lang: Lang,
  fallback = '',
): string {
  const primary = lang === 'ar' ? item.nameAr : item.nameEn
  const secondary = lang === 'ar' ? item.nameEn : item.nameAr
  return primary || secondary || fallback
}

function readStoredPricingMode(): PricingMode {
  if (typeof window === 'undefined') return 'retail'
  try {
    const stored = window.localStorage.getItem(PRICING_MODE_STORAGE_KEY)
    if (stored === 'wholesale' || stored === 'retail') return stored
  } catch {
    /* storage may be unavailable */
  }
  return 'retail'
}

function persistPricingMode(mode: PricingMode): void {
  try {
    window.localStorage.setItem(PRICING_MODE_STORAGE_KEY, mode)
  } catch {
    /* storage may be unavailable */
  }
}

function toPromotionRule(dto: PromotionDto): PromotionRule {
  return {
    id: dto.id,
    name: dto.name,
    type: dto.type,
    targetType: dto.targetType,
    productId: dto.productId,
    categoryId: dto.categoryId,
    percentBp: dto.percentBp,
    amountUsdCents: dto.amountUsdCents,
    minQty: dto.minQty,
    buyQty: dto.buyQty,
    getQty: dto.getQty,
    active: dto.active,
    startsAt: dto.startsAt,
    endsAt: dto.endsAt,
  }
}

/** Total customer change (invoice-currency minor) from a completed sale. */
function saleChangeMinorOf(sale: SaleDtoV2): number {
  const payments = sale.payments ?? []
  if (payments.length > 0) {
    let total = 0
    let found = false
    for (const payment of payments) {
      if (payment.method !== 'cash') continue
      if (
        typeof payment.changeInvoiceMinor === 'number' &&
        Number.isFinite(payment.changeInvoiceMinor)
      ) {
        total += payment.changeInvoiceMinor
        found = true
      } else if (
        (payment.currency ?? sale.paymentCurrency) === sale.paymentCurrency &&
        typeof payment.changeMinor === 'number' &&
        Number.isFinite(payment.changeMinor)
      ) {
        total += payment.changeMinor
        found = true
      }
    }
    if (found) return total
  }
  return typeof sale.changeMinor === 'number' && Number.isFinite(sale.changeMinor)
    ? sale.changeMinor
    : 0
}

type PriceEntryMode = 'unit' | 'total'
type IssueCode = 'PRICE_REQUIRED' | 'PRICE_NOT_ABOVE_COST' | 'PRICE_TOTAL_NOT_DIVISIBLE'

function QtyStepper({
  value,
  max,
  ariaLabel,
  onChange,
}: {
  value: number
  max: number
  ariaLabel: string
  onChange: (next: number) => void
}) {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')

  const commit = () => {
    const normalized = normalizeDigits(draft).trim()
    const parsed = Number(normalized)
    setEditing(false)
    if (!normalized || !Number.isFinite(parsed)) return
    const next = Math.min(Math.max(Math.trunc(parsed), 1), Math.max(1, max))
    onChange(next)
  }

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') setEditing(false)
        }}
        inputMode="numeric"
        aria-label={ariaLabel}
        className="num h-8 w-16 rounded-control border border-accent bg-surface text-center text-xs font-semibold text-ink outline-none focus:ring-2 focus:ring-accent/20"
      />
    )
  }

  const safeMax = Math.max(1, max)
  return (
    <div className="inline-flex h-8 items-stretch overflow-hidden rounded-control border border-line bg-surface">
      <button
        type="button"
        onClick={() => onChange(Math.max(1, value - 1))}
        disabled={value <= 1}
        aria-label={s.cart.qtyDecrease}
        title={s.cart.qtyDecrease}
        className="flex w-8 items-center justify-center text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Minus className="size-4" />
      </button>
      <button
        type="button"
        onClick={() => {
          setDraft(String(value))
          setEditing(true)
        }}
        title={s.cart.qtyEditTitle}
        aria-label={ariaLabel}
        className="num min-w-8 border-x border-line px-2 text-center text-xs font-semibold text-ink transition-colors duration-150 hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {formatQty(value, lang)}
      </button>
      <button
        type="button"
        onClick={() => onChange(Math.min(safeMax, value + 1))}
        disabled={value >= safeMax}
        aria-label={s.cart.qtyIncrease}
        title={s.cart.qtyIncrease}
        className="flex w-8 items-center justify-center text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Plus className="size-4" />
      </button>
    </div>
  )
}

function CartLineRow({
  line,
  product,
  currency,
  floorMinor,
  issue,
  priceText,
  totalPriceText,
  priceMode,
  expanded = false,
  promoDiscountMinor,
  promoName,
  onPriceChange,
  onTotalPriceChange,
  onUnitChange,
  onQtyChange,
  onRemove,
}: {
  line: PosLine
  product: ProductSummary
  currency: CurrencyCode
  floorMinor: number | null
  issue: IssueCode | null
  priceText: string
  totalPriceText: string
  priceMode: PriceEntryMode
  expanded?: boolean
  promoDiscountMinor: number
  promoName: string | null
  onPriceChange: (text: string) => void
  onTotalPriceChange: (text: string) => void
  onUnitChange: (unit: ProductUnit) => void
  onQtyChange: (qty: number) => void
  onRemove: () => void
}) {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)
  const name = biName(product, lang, product.sku || '—')
  const maxQty = maxQtyInUnit(product, line.unit)
  const options = unitOptionsForLine(product, line.unit)
  const unitLabel = UNIT_LABELS[line.unit][lang]
  const lineTotal =
    line.unitPriceMinor !== null ? line.qty * line.unitPriceMinor : null
  const symbol = CURRENCY_META[currency].symbol
  const issueText =
    issue === null
      ? null
      : issue === 'PRICE_TOTAL_NOT_DIVISIBLE'
        ? fill(s.cart.issueTotalNotDivisible, { qty: formatQty(line.qty, lang) })
        : issue === 'PRICE_REQUIRED'
          ? s.cart.issuePriceRequired
          : s.cart.issuePriceNotAboveCost
  const expandedIssueId = `cart-line-${product.id}-expanded-issue`
  const compactIssueId = `cart-line-${product.id}-compact-issue`

  if (expanded) {
    return (
      <div className="animate-roll-in border-b border-line last:border-b-0">
        <div className="grid min-w-[1040px] grid-cols-[minmax(240px,1.4fr)_180px_170px_190px_130px_40px] items-center gap-4 px-6 py-4">
          <div className="flex min-w-0 items-center gap-3">
            {product.hasImage ? (
              <img
                src={productImageUrl(product.id, product.imageUpdatedAt)}
                alt=""
                loading="lazy"
                className="size-12 shrink-0 rounded-control object-cover"
              />
            ) : (
              <div className="flex size-12 shrink-0 items-center justify-center rounded-control bg-surface-2 text-muted">
                <CategoryIcon name={product.categoryIcon} className="size-5" />
              </div>
            )}
            <div className="min-w-0">
              <p className="line-clamp-2 text-sm font-semibold text-ink">{name}</p>
              <p className="mt-1 truncate text-xs text-muted" dir="ltr">{product.sku}</p>
            </div>
          </div>

          <div className="flex flex-col items-start gap-2">
            <Select
              value={line.unit}
              onChange={(e) => onUnitChange(e.target.value as ProductUnit)}
              aria-label={fill(s.cart.unitAria, { name })}
              wrapperClassName="w-full"
              className="h-9 w-full ps-3 pe-8 text-xs font-medium"
            >
              {options.map((option) => (
                <option key={option.unit} value={option.unit}>
                  {UNIT_LABELS[option.unit][lang]}
                </option>
              ))}
            </Select>
            <QtyStepper
              value={line.qty}
              max={maxQty}
              ariaLabel={fill(s.cart.qtyAria, { name })}
              onChange={onQtyChange}
            />
          </div>

          <Input
            type="text"
            inputMode="decimal"
            dir="ltr"
            autoComplete="off"
            aria-label={fill(s.cart.priceAria, { name })}
            aria-describedby={issueText !== null ? expandedIssueId : undefined}
            invalid={issue !== null && issue !== 'PRICE_TOTAL_NOT_DIVISIBLE'}
            value={priceText}
            onChange={(e) => onPriceChange(e.target.value)}
            placeholder={s.cart.pricePlaceholder}
            trailing={<span className="text-xs font-medium text-muted">{symbol}</span>}
            wrapperClassName="w-full"
            className="num h-10 pe-8 text-end text-sm font-semibold"
          />

          <Input
            type="text"
            inputMode="decimal"
            dir="ltr"
            autoComplete="off"
            aria-label={fill(s.cart.totalPriceAria, { name })}
            aria-describedby={issueText !== null ? expandedIssueId : undefined}
            invalid={issue !== null}
            value={totalPriceText}
            onChange={(e) => onTotalPriceChange(e.target.value)}
            placeholder={s.cart.totalPricePlaceholder}
            trailing={<span className="text-xs font-medium text-muted">{symbol}</span>}
            wrapperClassName="w-full"
            className="num h-10 pe-8 text-end text-sm font-semibold"
          />

          <span className="num text-end text-base font-semibold text-ink">
            {lineTotal !== null ? formatMoney(lineTotal, currency, lang) : '—'}
          </span>

          <button
            type="button"
            onClick={onRemove}
            aria-label={fill(s.cart.removeAria, { name })}
            title={s.cart.removeTitle}
            className="flex size-9 items-center justify-center rounded-control text-muted transition-colors duration-150 hover:bg-danger-soft hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-4" />
          </button>
        </div>

        {floorMinor !== null || issueText !== null || promoDiscountMinor > 0 ? (
          <div className="flex min-w-[1040px] flex-wrap items-center gap-x-6 gap-y-1 px-6 pb-4 text-xs">
            {floorMinor !== null ? (
              <p className="text-muted">
                {fill(s.cart.floorHint, {
                  price: formatMoney(floorMinor, currency, lang),
                  unit: unitLabel,
                })}
              </p>
            ) : null}
            {issueText !== null ? (
              <p id={expandedIssueId} role="alert" className="font-medium text-danger">{issueText}</p>
            ) : null}
            {promoDiscountMinor > 0 ? (
              <p className="truncate font-medium text-accent" title={promoName ?? undefined}>
                {fill(s.cart.promoLine, {
                  amount: formatMoney(-promoDiscountMinor, currency, lang),
                })}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="animate-roll-in flex gap-3 border-b border-line py-4 last:border-b-0">
      {product.hasImage ? (
        <img
          src={productImageUrl(product.id, product.imageUpdatedAt)}
          alt=""
          loading="lazy"
          className="size-10 shrink-0 rounded-control object-cover"
        />
      ) : (
        <div className="flex size-10 shrink-0 items-center justify-center rounded-control bg-surface-2 text-muted">
          <CategoryIcon name={product.categoryIcon} className="size-4" />
        </div>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <p className="line-clamp-2 text-sm font-medium text-ink">{name}</p>
          <button
            type="button"
            onClick={onRemove}
            aria-label={fill(s.cart.removeAria, { name })}
            title={s.cart.removeTitle}
            className="-me-2 -mt-2 flex size-8 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 hover:bg-danger-soft hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="mt-2 flex items-center gap-2">
          <Select
            value={line.unit}
            onChange={(e) => onUnitChange(e.target.value as ProductUnit)}
            aria-label={fill(s.cart.unitAria, { name })}
            wrapperClassName="shrink-0"
            className="h-8 w-auto ps-3 pe-8 text-xs font-medium"
          >
            {options.map((option) => (
              <option key={option.unit} value={option.unit}>
                {UNIT_LABELS[option.unit][lang]}
              </option>
            ))}
          </Select>
          <Input
            type="text"
            inputMode="decimal"
            dir="ltr"
            autoComplete="off"
            aria-label={fill(priceMode === 'unit' ? s.cart.priceAria : s.cart.totalPriceAria, { name })}
            aria-describedby={issueText !== null ? compactIssueId : undefined}
            invalid={issue !== null}
            value={priceMode === 'unit' ? priceText : totalPriceText}
            onChange={(e) =>
              priceMode === 'unit'
                ? onPriceChange(e.target.value)
                : onTotalPriceChange(e.target.value)
            }
            placeholder={priceMode === 'unit' ? s.cart.pricePlaceholder : s.cart.totalPricePlaceholder}
            trailing={<span className="text-xs font-medium text-muted">{symbol}</span>}
            wrapperClassName="min-w-0 flex-1"
            className="num h-8 pe-8 text-end text-xs font-medium"
          />
        </div>

        {floorMinor !== null ? (
          <p className="mt-2 text-xs text-muted">
            {fill(s.cart.floorHint, {
              price: formatMoney(floorMinor, currency, lang),
              unit: unitLabel,
            })}
          </p>
        ) : null}
        {issueText !== null ? (
          <p id={compactIssueId} role="alert" className="mt-1 text-xs font-medium text-danger">
            {issueText}
          </p>
        ) : null}
        {promoDiscountMinor > 0 ? (
          <p
            className="mt-1 truncate text-xs font-medium text-accent"
            title={promoName ?? undefined}
          >
            {fill(s.cart.promoLine, {
              amount: formatMoney(-promoDiscountMinor, currency, lang),
            })}
          </p>
        ) : null}

        <div className="mt-2 flex items-center justify-between gap-2">
          <QtyStepper
            value={line.qty}
            max={maxQty}
            ariaLabel={fill(s.cart.qtyAria, { name })}
            onChange={onQtyChange}
          />
          <span className="num text-sm font-semibold text-ink">
            {lineTotal !== null ? formatMoney(lineTotal, currency, lang) : '—'}
          </span>
        </div>
      </div>
    </div>
  )
}

export default function PosPage() {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)

  const storeSettings = useAppStore((state) => state.settings)
  const settings = useMemo(() => storeSettings ?? parseSettingsV2(null), [storeSettings])
  const categories = useAppStore((state) => state.categories)
  const rates = useAppStore((state) => state.rates)
  const refreshRates = useAppStore((state) => state.refreshRates)
  const bumpData = useAppStore((state) => state.bumpData)

  const productsLoad = useLoad(() => productsApi.list(), [])
  const heldLoad = useLoad(() => heldCartsApi.list(), [])
  const products = useMemo(() => productsLoad.data ?? [], [productsLoad.data])
  const held = heldLoad.data ?? []
  const productsById = useMemo(
    () => new Map(products.map((product) => [product.id, product])),
    [products],
  )
  const categoryMap = useMemo(
    () => new Map(categories.map((category) => [category.id, category])),
    [categories],
  )

  const [lines, setLines] = useState<PosLine[]>([])
  const [priceTexts, setPriceTexts] = useState<Record<number, string>>({})
  const [totalPriceTexts, setTotalPriceTexts] = useState<Record<number, string>>({})
  const [priceMode, setPriceMode] = useState<PriceEntryMode>('unit')
  const [discount, setDiscount] = useState<DiscountState>(null)
  const [note, setNote] = useState('')
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerDto | null>(null)
  const [customerPickerOpen, setCustomerPickerOpen] = useState(false)
  const [currency, setCurrency] = useState<CurrencyCode>(() =>
    readStoredPosCurrency(settings.defaultCurrency === 'SYP' ? 'SYP' : 'USD'),
  )
  const [pricingMode, setPricingMode] = useState<PricingMode>(readStoredPricingMode)
  const [promotions, setPromotions] = useState<PromotionRule[]>([])
  const [displayHold, setDisplayHold] = useState(false)
  const displayHoldRef = useRef(false)
  const paidHoldTimerRef = useRef<number | null>(null)

  const [query, setQuery] = useState('')
  const [categoryId, setCategoryId] = useState<number | 'all'>('all')
  const [favoritesOnly, setFavoritesOnly] = useState(false)

  const [discountOpen, setDiscountOpen] = useState(false)
  const [cartExpandedOpen, setCartExpandedOpen] = useState(false)
  const [quickSaleOpen, setQuickSaleOpen] = useState(false)
  const [heldOpen, setHeldOpen] = useState(false)
  const [holdOpen, setHoldOpen] = useState(false)
  const [holdLabel, setHoldLabel] = useState('')
  const [holdSaving, setHoldSaving] = useState(false)
  const [paymentOpen, setPaymentOpen] = useState(false)
  const [receiptOpen, setReceiptOpen] = useState(false)
  const [receiptSale, setReceiptSale] = useState<SaleDtoV2 | null>(null)
  const [clearOpen, setClearOpen] = useState(false)
  const [cartHasMore, setCartHasMore] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const cartScrollRef = useRef<HTMLDivElement>(null)

  /* --------------------------- promotions --------------------------- */

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const rows = await promotionsApi.list({ activeNow: true })
        if (!cancelled) setPromotions(rows.map(toPromotionRule))
      } catch {
        /* promotions are optional; keep the last known list on failure */
      }
    }
    void load()
    const onFocus = () => {
      void load()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onFocus)
    }
  }, [])

  useEffect(
    () => () => {
      if (paidHoldTimerRef.current !== null) {
        window.clearTimeout(paidHoldTimerRef.current)
        paidHoldTimerRef.current = null
      }
    },
    [],
  )

  /* ----------------------------- pricing ---------------------------- */

  const rateFor = (code: CurrencyCode) =>
    code === 'SYP' ? ((rates ? rates.SYP : null) ?? null) : null
  const rate = rateFor(currency)
  const effectiveRate = currency === 'USD' ? null : rate
  const calcRate = effectiveRate
  const ratePresent = currency === 'USD' || rate !== null
  const rateStale = currency !== 'USD' && rate !== null && isRateStale(rate)

  const pricingOptions = useMemo<PricingOptions>(
    () => ({
      mode: pricingMode,
      rates: { SYP: rates?.SYP ?? null },
      roundingStepSyp: settings.roundingStepSyp,
    }),
    [pricingMode, rates, settings.roundingStepSyp],
  )

  const calcLines = useMemo<SaleCalcLineInput[]>(
    () =>
      lines.map((line) => {
        const product = productsById.get(line.productId)
        if (!product) {
          return {
            productId: line.productId,
            categoryId: null,
            qty: line.qty,
            unit: line.unit,
            unitFactor: 1,
            unitPriceMinor: line.unitPriceMinor ?? 0,
            unitCostUsdCents: 0,
            taxRateBp: null,
          }
        }
        return {
          productId: product.id,
          categoryId: product.categoryId ?? null,
          sku: product.sku,
          nameEn: product.nameEn,
          nameAr: product.nameAr,
          qty: line.qty,
          unit: line.unit,
          unitFactor: productUnitFactor(product, line.unit) ?? 1,
          unitPriceMinor: line.unitPriceMinor ?? 0,
          unitCostUsdCents: product.costUsdCents ?? 0,
          taxRateBp: product.taxRateBp ?? null,
        }
      }),
    [lines, productsById],
  )

  const grossTotals = useMemo(
    () =>
      calcTotalsSafe(calcLines, {
        currency,
        rate: calcRate,
        discountTotalMinor: 0,
        promotions,
        taxRateBp: settings.taxRateBp,
        taxInclusive: settings.taxInclusive,
      }),
    [calcLines, currency, calcRate, promotions, settings.taxRateBp, settings.taxInclusive],
  )

  const discountTotalMinor = useMemo(
    () => computeDiscountTotalMinor(discount, grossTotals.grossTotalMinor),
    [discount, grossTotals.grossTotalMinor],
  )

  const totals = useMemo(
    () =>
      calcTotalsSafe(calcLines, {
        currency,
        rate: calcRate,
        discountTotalMinor,
        promotions,
        taxRateBp: settings.taxRateBp,
        taxInclusive: settings.taxInclusive,
      }),
    [
      calcLines,
      currency,
      calcRate,
      discountTotalMinor,
      promotions,
      settings.taxRateBp,
      settings.taxInclusive,
    ],
  )

  const hasDiscount = totals.discountPaymentMinor > 0
  const promoDiscountMinor = totals.promoDiscountPaymentMinor ?? 0

  /* ------------------------ customer display ------------------------ */

  const safeUsdToMinor = (usdCents: number, code: CurrencyCode): number | null => {
    if (code === 'USD') return usdCents
    const units = rateUnits(rateFor(code))
    if (!units) return null
    try {
      return convertUsdCentsToCurrencyMinor(usdCents, code, units)
    } catch {
      return null
    }
  }
  const safeMinorToUsd = (minor: number, code: CurrencyCode): number | null => {
    if (code === 'USD') return minor
    const units = rateUnits(rateFor(code))
    if (!units) return null
    try {
      return convertCurrencyMinorToUsdCents(minor, code, units)
    } catch {
      return null
    }
  }

  const buildDisplaySnapshot = (
    state: 'idle' | 'cart' | 'paid',
    extra?: { receiptNo?: string | null; changeMinor?: number | null },
  ): DisplaySnapshotInput => {
    const total = totals.totalDueMinor
    const usd = safeMinorToUsd(total, currency)
    const syp = currency === 'SYP' ? total : usd !== null ? (safeUsdToMinor(usd, 'SYP') ?? 0) : 0
    const displayLines = lines.flatMap((line, index) => {
      const product = productsById.get(line.productId)
      if (!product) return []
      const priced = totals.lines[index]
      const unitPriceMinor = line.unitPriceMinor ?? 0
      const lineTotalMinor =
        priced && priced.productId === line.productId
          ? priced.grossMinor
          : line.qty * unitPriceMinor
      return [
        {
          nameAr: product.nameAr ?? null,
          nameEn: product.nameEn ?? null,
          qty: line.qty,
          unitLabel: UNIT_LABELS[line.unit]?.[lang] ?? line.unit,
          unitPriceMinor,
          lineTotalMinor,
        },
      ]
    })
    return {
      shopNameAr: settings.shopNameAr,
      shopNameEn: settings.shopNameEn,
      currency,
      lines: displayLines,
      itemCount: totals.itemCount,
      qtyTotal: totals.qtyTotal,
      subtotalMinor: totals.convertedSubtotalMinor,
      discountMinor: totals.discountPaymentMinor,
      promoDiscountMinor,
      taxMinor: totals.taxPaymentMinor,
      totalMinor: total,
      usdEquivalentMinor: usd,
      equivalents: { USD: usd ?? 0, SYP: syp },
      state,
      receiptNo: extra?.receiptNo ?? null,
      changeMinor: extra?.changeMinor ?? null,
    }
  }

  const liveDisplaySnapshot = useMemo(
    () => buildDisplaySnapshot(lines.length > 0 ? 'cart' : 'idle'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      lines,
      productsById,
      totals,
      currency,
      rates,
      settings.shopNameAr,
      settings.shopNameEn,
      lang,
    ],
  )

  useEffect(() => {
    if (displayHoldRef.current) {
      if (lines.length > 0) {
        // A new cart started before the paid screen timed out — resume live.
        if (paidHoldTimerRef.current !== null) {
          window.clearTimeout(paidHoldTimerRef.current)
          paidHoldTimerRef.current = null
        }
        displayHoldRef.current = false
        setDisplayHold(false)
      }
      return
    }
    publishDisplaySnapshot(liveDisplaySnapshot)
  }, [liveDisplaySnapshot, displayHold, lines.length])

  /* --------------------------- product grid ------------------------- */

  const filteredProducts = useMemo(() => {
    const q = query.trim().toLowerCase()
    return products
      .filter((product) => {
        if (categoryId !== 'all' && product.categoryId !== categoryId) return false
        if (favoritesOnly && !product.isFavorite) return false
        if (!q) return true
        const haystack = `${product.nameEn ?? ''} ${product.nameAr ?? ''} ${product.sku} ${product.barcode ?? ''}`.toLowerCase()
        return haystack.includes(q)
      })
      .sort(
        (a, b) =>
          Number(b.isFavorite) - Number(a.isFavorite) ||
          biName(a, lang, a.sku).localeCompare(biName(b, lang, b.sku), lang === 'ar' ? 'ar' : 'en'),
      )
  }, [products, categoryId, favoritesOnly, query, lang])

  const categoryCounts = useMemo(() => {
    const map = new Map<number, number>()
    for (const product of products) {
      if (product.categoryId !== null) {
        map.set(product.categoryId, (map.get(product.categoryId) ?? 0) + 1)
      }
    }
    return map
  }, [products])

  /* ----------------------------- modals ----------------------------- */

  const anyModal =
    discountOpen ||
    cartExpandedOpen ||
    heldOpen ||
    holdOpen ||
    paymentOpen ||
    receiptOpen ||
    clearOpen ||
    customerPickerOpen

  useEffect(() => {
    const raf = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [])

  // Visual scroll affordance for the cart list when more lines sit below the fold.
  useEffect(() => {
    const el = cartScrollRef.current
    if (!el) return
    const update = () => {
      const more = el.scrollHeight - el.scrollTop - el.clientHeight > 8
      setCartHasMore((previous) => (previous === more ? previous : more))
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => {
      el.removeEventListener('scroll', update)
      observer.disconnect()
    }
  }, [lines, discount, currency, hasDiscount, promoDiscountMinor, settings.taxInclusive])

  const scrollCartMore = () => {
    const el = cartScrollRef.current
    if (!el) return
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollBy({ top: Math.round(el.clientHeight * 0.7), behavior: reduceMotion ? 'auto' : 'smooth' })
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (anyModal) return
      const target = e.target as HTMLElement | null
      const typing =
        !!target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      if (e.key === 'F9' && lines.length > 0) {
        e.preventDefault()
        openPayment()
      } else if (e.key === '/' && !typing) {
        e.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  /* -------------------------- cart mutations ------------------------ */

  const productName = (product: ProductSummary) => biName(product, lang, product.sku || '—')

  const setPriceTextFor = (productId: number, text: string) => {
    setPriceTexts((previous) => ({ ...previous, [productId]: text }))
  }

  const setTotalPriceTextFor = (productId: number, text: string) => {
    setTotalPriceTexts((previous) => ({ ...previous, [productId]: text }))
  }

  const setLinePriceTexts = (
    productId: number,
    unitPriceMinor: number | null,
    qty: number,
    code: CurrencyCode = currency,
  ) => {
    setPriceTextFor(productId, unitPriceMinor !== null ? toMajorInput(unitPriceMinor, code) : '')
    const totalMinor = unitPriceMinor !== null ? unitPriceMinor * qty : null
    setTotalPriceTextFor(
      productId,
      totalMinor !== null && Number.isSafeInteger(totalMinor)
        ? toMajorInput(totalMinor, code)
        : '',
    )
  }

  const totalPriceIssueFor = (line: PosLine): IssueCode | null => {
    const text = totalPriceTexts[line.productId] ?? ''
    if (text.trim() === '') return null
    const parsed = parseMoneyInput(text, currency)
    if (!Number.isFinite(parsed) || parsed <= 0) return null
    return unitPriceFromTotalMinor(parsed, line.qty) === null
      ? 'PRICE_TOTAL_NOT_DIVISIBLE'
      : null
  }

  const issueForLine = (line: PosLine, floorMinor: number | null): IssueCode | null =>
    totalPriceIssueFor(line) ?? priceIssue(line.unitPriceMinor, floorMinor)

  const addProduct = (product: ProductSummary, addQty = 1) => {
    const name = productName(product)
    if (product.onHand <= 0) {
      toast.error(fill(s.pos.outOfStockToast, { name }))
      return
    }
    const existing = lines.find((line) => line.productId === product.id)
    if (existing) {
      const maxQty = maxQtyInUnit(product, existing.unit)
      if (existing.qty >= maxQty) {
        toast.error(
          fill(s.pos.maxStockToast, {
            name,
            qty: `${formatQty(maxQty, lang)} ${UNIT_LABELS[existing.unit][lang]}`,
          }),
        )
        return
      }
      const nextQty = Math.min(maxQty, existing.qty + addQty)
      const nextUnitPrice = existing.unitPriceMinor
      if (nextUnitPrice !== null) {
        const nextTotal = nextUnitPrice * nextQty
        if (Number.isSafeInteger(nextTotal)) {
          setTotalPriceTextFor(product.id, toMajorInput(nextTotal, currency))
        }
      }
      setLines((previous) =>
        previous.map((line) =>
          line.productId === product.id
            ? { ...line, qty: nextQty, unitPriceMinor: nextUnitPrice }
            : line,
        ),
      )
      return
    }
    const unit = initialUnitForProduct(product)
    if (unit === null) {
      toast.error(fill(s.pos.unavailableToast, { name }))
      return
    }
    const maxQty = maxQtyInUnit(product, unit)
    if (maxQty < 1) {
      toast.error(fill(s.pos.unavailableToast, { name }))
      return
    }
    const qty = Math.min(Math.max(Math.trunc(addQty), 1), maxQty)
    const defaultPrice = resolveUnitPriceMinor(product, unit, currency, pricingOptions)
    setLines((previous) =>
      previous.some((line) => line.productId === product.id)
        ? previous
        : [...previous, { productId: product.id, qty, unit, unitPriceMinor: defaultPrice }],
    )
    setLinePriceTexts(product.id, defaultPrice, qty)
  }

  const setLineQty = (productId: number, qty: number) => {
    const product = productsById.get(productId)
    const current = lines.find((line) => line.productId === productId)
    if (!product || !current) return
    const maxQty = Math.max(1, maxQtyInUnit(product, current.unit))
    const nextQty = Math.min(Math.max(Math.trunc(qty), 1), maxQty)
    if (nextQty === current.qty) return

    const nextUnitPrice = current.unitPriceMinor
    if (nextUnitPrice !== null) {
      const nextTotal = nextUnitPrice * nextQty
      if (Number.isSafeInteger(nextTotal)) {
        setTotalPriceTextFor(productId, toMajorInput(nextTotal, currency))
      }
    }
    setLines((previous) =>
      previous.map((line) =>
        line.productId === productId
          ? { ...line, qty: nextQty, unitPriceMinor: nextUnitPrice }
          : line,
      ),
    )
  }

  const handleUnitChange = (productId: number, newUnit: ProductUnit) => {
    const product = productsById.get(productId)
    if (!product) return
    const maxQty = maxQtyInUnit(product, newUnit)
    if (maxQty < 1) {
      toast.error(fill(s.pos.unavailableToast, { name: productName(product) }))
      return
    }
    const nextPrice = resolveUnitPriceMinor(product, newUnit, currency, pricingOptions)
    const currentQty = lines.find((line) => line.productId === productId)?.qty ?? 1
    const nextQty = Math.min(currentQty, maxQty)
    setLines((previous) =>
      previous.map((line) =>
        line.productId === productId
          ? {
              ...line,
              unit: newUnit,
              qty: nextQty,
              unitPriceMinor: nextPrice,
            }
          : line,
      ),
    )
    setLinePriceTexts(productId, nextPrice, nextQty)
  }

  const handlePriceChange = (productId: number, text: string) => {
    setPriceTextFor(productId, text)
    const line = lines.find((entry) => entry.productId === productId)
    let minor: number | null = null
    if (text.trim() !== '') {
      const parsed = parseMoneyInput(text, currency)
      minor = Number.isFinite(parsed) && parsed > 0 ? parsed : null
    }
    const totalMinor = minor !== null && line ? minor * line.qty : null
    setTotalPriceTextFor(
      productId,
      totalMinor !== null && Number.isSafeInteger(totalMinor)
        ? toMajorInput(totalMinor, currency)
        : '',
    )
    setLines((previous) =>
      previous.map((line) =>
        line.productId === productId ? { ...line, unitPriceMinor: minor } : line,
      ),
    )
  }

  const handleTotalPriceChange = (productId: number, text: string) => {
    setTotalPriceTextFor(productId, text)
    const line = lines.find((entry) => entry.productId === productId)
    let unitPriceMinor: number | null = null
    if (line && text.trim() !== '') {
      const parsedTotal = parseMoneyInput(text, currency)
      unitPriceMinor =
        Number.isFinite(parsedTotal) && parsedTotal > 0
          ? unitPriceFromTotalMinor(parsedTotal, line.qty)
          : null
    }
    setPriceTextFor(
      productId,
      unitPriceMinor !== null ? toMajorInput(unitPriceMinor, currency) : '',
    )
    setLines((previous) =>
      previous.map((entry) =>
        entry.productId === productId ? { ...entry, unitPriceMinor } : entry,
      ),
    )
  }

  const handlePriceEntryModeChange = (nextMode: PriceEntryMode) => {
    setPriceMode(nextMode)
    if (nextMode !== 'unit') return
    // Do not carry a hidden line-total error into the unit-price editor.
    // The line stays unpriced until the cashier enters a visible valid value.
    setTotalPriceTexts((previous) => {
      const next = { ...previous }
      for (const line of lines) {
        if (line.unitPriceMinor === null) next[line.productId] = ''
      }
      return next
    })
  }

  const removeLine = (productId: number) => {
    setLines((previous) => previous.filter((line) => line.productId !== productId))
    setPriceTexts((previous) => {
      if (!(productId in previous)) return previous
      const next = { ...previous }
      delete next[productId]
      return next
    })
    setTotalPriceTexts((previous) => {
      if (!(productId in previous)) return previous
      const next = { ...previous }
      delete next[productId]
      return next
    })
  }

  const resetCart = () => {
    setLines([])
    setPriceTexts({})
    setTotalPriceTexts({})
    setDiscount(null)
    setNote('')
    setQuery('')
    setSelectedCustomer(null)
  }

  const applyLineDefaults = (nextCurrency: CurrencyCode, options: PricingOptions) => {
    const nextLines = lines.map((line) => {
      const product = productsById.get(line.productId)
      const defaultPrice = product
        ? resolveUnitPriceMinor(product, line.unit, nextCurrency, options)
        : null
      return { ...line, unitPriceMinor: defaultPrice }
    })
    setLines(nextLines)
    const nextTexts: Record<number, string> = {}
    const nextTotalTexts: Record<number, string> = {}
    for (const line of nextLines) {
      nextTexts[line.productId] =
        line.unitPriceMinor !== null ? toMajorInput(line.unitPriceMinor, nextCurrency) : ''
      const totalMinor = line.unitPriceMinor !== null ? line.unitPriceMinor * line.qty : null
      nextTotalTexts[line.productId] =
        totalMinor !== null && Number.isSafeInteger(totalMinor)
          ? toMajorInput(totalMinor, nextCurrency)
          : ''
    }
    setPriceTexts(nextTexts)
    setTotalPriceTexts(nextTotalTexts)
  }

  const handleCurrencyChange = (nextCurrency: CurrencyCode) => {
    if (nextCurrency === currency) return
    setCurrency(nextCurrency)
    try {
      window.localStorage.setItem(POS_CURRENCY_STORAGE_KEY, nextCurrency)
    } catch {
      /* best-effort preference */
    }
    // Prices are entered in the payment currency: recompute every line's
    // default price in the new currency and drop manual overrides.
    applyLineDefaults(nextCurrency, pricingOptions)
    // Fixed-amount discounts are denominated in the payment currency.
    if (discount?.kind === 'amount') setDiscount(null)
  }

  const handlePricingModeChange = (nextMode: PricingMode) => {
    if (nextMode === pricingMode) return
    setPricingMode(nextMode)
    persistPricingMode(nextMode)
    // Switching price lists resets every line to the mode's default price.
    applyLineDefaults(currency, { ...pricingOptions, mode: nextMode })
  }

  /* ---------------------------- checkout ---------------------------- */

  const openPayment = (): boolean => {
    if (lines.length === 0) return false
    if (currency !== 'USD' && rate === null) {
      toast.error(s.errors.rateNotSet)
      return false
    }
    for (const line of lines) {
      const product = productsById.get(line.productId)
      if (!product) {
        toast.error(s.errors.productNotFound)
        return false
      }
      const floorMinor = unitPriceFloorMinor(product, line.unit, currency, effectiveRate)
      if (issueForLine(line, floorMinor) !== null) {
        toast.error(s.cart.checkoutPriceIssueToast)
        return false
      }
    }
    if (totals.totalDueMinor <= 0) {
      toast.error(s.cart.zeroTotalToast)
      return false
    }
    setPaymentOpen(true)
    return true
  }

  const openExpandedPayment = () => {
    if (openPayment()) setCartExpandedOpen(false)
  }

  const closePayment = () => {
    setPaymentOpen(false)
    requestAnimationFrame(() => searchRef.current?.focus())
  }

  const handleSaleErrorCode = (code: string) => {
    if (code === 'INSUFFICIENT_STOCK' || code === 'PRODUCT_NOT_FOUND') {
      void productsLoad.reload()
    }
    if (code === 'RATE_NOT_SET') {
      void refreshRates()
    }
  }

  const handleSaleSuccess = (sale: SaleDtoV2) => {
    // Customer display: hold the "paid" snapshot for ~3s before idle/cart.
    const paidSnapshot = buildDisplaySnapshot('paid', {
      receiptNo: sale.receiptNo || null,
      changeMinor: saleChangeMinorOf(sale),
    })
    displayHoldRef.current = true
    setDisplayHold(true)
    if (paidHoldTimerRef.current !== null) window.clearTimeout(paidHoldTimerRef.current)
    paidHoldTimerRef.current = window.setTimeout(() => {
      paidHoldTimerRef.current = null
      displayHoldRef.current = false
      setDisplayHold(false)
    }, PAID_DISPLAY_HOLD_MS)
    publishDisplaySnapshot(paidSnapshot)

    // Receipt printer / cash drawer automation (non-blocking).
    const hasCashPayment = (sale.payments ?? []).some((payment) => payment.method === 'cash')
    if (settings.autoPrintReceipt) {
      void printApi
        .printReceipt(sale.id, {
          openDrawer: hasCashPayment && settings.autoOpenDrawer,
        })
        .catch(() => {
          toast.warning(s.toasts.autoPrintFailed)
        })
    } else if (settings.autoOpenDrawer && hasCashPayment) {
      void printApi.openDrawer().catch(() => {})
    }

    setPaymentOpen(false)
    setReceiptSale(sale)
    setReceiptOpen(true)
    const appliedOffsets = sale.supplierOffsets ?? []
    if (appliedOffsets.length > 0) {
      const offsetTotal = appliedOffsets.reduce((sum, item) => sum + item.amountUsdCents, 0)
      const supName = appliedOffsets[0]?.supplierName ?? ''
      toast.success(
        lang === 'ar'
          ? `تم خصم ${formatMoney(offsetTotal, 'USD', lang)} من فواتير شراء المورد ${supName}`
          : `Deducted ${formatMoney(offsetTotal, 'USD', lang)} from supplier ${supName}'s unpaid purchase(s)`,
      )
    }
    resetCart()
    void productsLoad.reload()
    void heldLoad.reload()
    bumpData()
    toast.success(fill(s.toasts.saleDone, { no: sale.receiptNo }))
  }

  const handleOpenDisplay = async () => {
    const opened = await openCustomerDisplay()
    if (!opened) toast.error(s.pos.displayOpenFailed)
  }

  const closeReceipt = () => {
    setReceiptOpen(false)
    requestAnimationFrame(() => searchRef.current?.focus())
  }

  /* ------------------------------ hold ------------------------------ */

  const openHoldModal = () => {
    if (lines.length === 0) return
    if (cartHasPriceIssues) {
      toast.error(s.cart.checkoutPriceIssueToast)
      return
    }
    setHoldLabel(`${s.held.defaultLabel} ${held.length + 1}`)
    setHoldOpen(true)
  }

  const submitHold = async () => {
    if (lines.length === 0 || holdSaving) return
    const label = holdLabel.trim()
    if (!label) {
      toast.error(s.held.labelRequired)
      return
    }
    setHoldSaving(true)
    try {
      const customerId = selectedCustomer?.id ?? null
      const request = buildHeldCartRequest({
        label,
        lines: lines.map((line) => ({
          productId: line.productId,
          qty: line.qty,
          unit: line.unit,
          unitPriceMinor: line.unitPriceMinor,
        })),
        customerId,
        discount,
        currency,
        note,
        totalMinor: totals.totalDueMinor,
      })
      await heldCartsApi.create(request)
      setHoldOpen(false)
      resetCart()
      await heldLoad.reload()
      toast.success(s.held.savedToast)
      requestAnimationFrame(() => searchRef.current?.focus())
    } catch (e) {
      toast.error(apiErrorText(e, s.held.holdError))
    } finally {
      setHoldSaving(false)
    }
  }

  const resumeHeld = async (cart: HeldCartDto) => {
    const payload = parseHeldPayload(cart.payload, cart.currency)
    if (!payload) {
      toast.error(s.held.parseError)
      return
    }
    const targetCurrency = payload.currency
    const nextLines: PosLine[] = []
    let skipped = 0
    let clamped = false
    let adjustedUnit = false

    for (const item of payload.lines) {
      const product = productsById.get(item.productId)
      if (!product || product.onHand <= 0) {
        skipped += 1
        continue
      }
      let unit = item.unit
      let unitChanged = false
      if (
        unit === null ||
        productUnitFactor(product, unit) === null ||
        maxQtyInUnit(product, unit) < 1
      ) {
        unit = initialUnitForProduct(product)
        unitChanged = true
      }
      if (unit === null) {
        skipped += 1
        continue
      }
      const maxQty = maxQtyInUnit(product, unit)
      const qty = Math.min(Math.max(Math.trunc(item.qty), 1), maxQty)
      if (qty !== item.qty) clamped = true
      if (unitChanged) adjustedUnit = true
      const price = unitChanged
        ? resolveUnitPriceMinor(product, unit, targetCurrency, pricingOptions)
        : item.unitPriceMinor !== null &&
            Number.isSafeInteger(item.unitPriceMinor) &&
            item.unitPriceMinor > 0
          ? item.unitPriceMinor
          : null
      if (nextLines.some((line) => line.productId === product.id)) {
        skipped += 1
        continue
      }
      nextLines.push({ productId: product.id, qty, unit, unitPriceMinor: price })
    }

    if (nextLines.length === 0) {
      toast.error(s.held.nothingAvailable)
      return
    }

    // Restore the customer snapshot before mutating the ticket. The held DTO
    // only carries id/name; credit checkout and the balance hint need the full
    // current customer record from the customer list.
    const savedCustomerId = heldCartCustomerId(payload, cart.customerId)
    let restoredCustomer: CustomerDto | null = null
    if (savedCustomerId !== null) {
      if (selectedCustomer?.id === savedCustomerId) {
        restoredCustomer = selectedCustomer
      } else {
        try {
          const customers = await customersApi.list()
          restoredCustomer = customers.find((entry) => entry.id === savedCustomerId) ?? null
        } catch (e) {
          // Do not resume without the saved customer and drop the server copy:
          // the cashier can retry once the lookup succeeds.
          toast.error(apiErrorText(e, s.errors.network))
          return
        }
        if (restoredCustomer === null) toast.error(s.errors.customerNotFound)
      }
    }

    const nextTexts: Record<number, string> = {}
    const nextTotalTexts: Record<number, string> = {}
    for (const line of nextLines) {
      nextTexts[line.productId] =
        line.unitPriceMinor !== null ? toMajorInput(line.unitPriceMinor, targetCurrency) : ''
      const totalMinor = line.unitPriceMinor !== null ? line.unitPriceMinor * line.qty : null
      nextTotalTexts[line.productId] =
        totalMinor !== null && Number.isSafeInteger(totalMinor)
          ? toMajorInput(totalMinor, targetCurrency)
          : ''
    }
    setLines(nextLines)
    setPriceTexts(nextTexts)
    setTotalPriceTexts(nextTotalTexts)
    setDiscount(payload.discount)
    setCurrency(targetCurrency)
    setNote(payload.note)
    setSelectedCustomer(restoredCustomer)
    setQuery('')
    setCategoryId('all')
    setFavoritesOnly(false)
    try {
      await heldCartsApi.remove(cart.id)
    } catch {
      /* non-fatal: the cart stays listed if deletion failed */
    }
    await heldLoad.reload()
    setHeldOpen(false)
    if (skipped > 0) toast.info(fill(s.held.skipped, { count: skipped }))
    if (clamped) toast.info(s.held.clamped)
    if (adjustedUnit) toast.info(s.held.adjustedUnit)
    toast.success(fill(s.held.resumed, { label: cart.label }))
    requestAnimationFrame(() => searchRef.current?.focus())
  }

  const deleteHeld = async (id: number) => {
    try {
      await heldCartsApi.remove(id)
      await heldLoad.reload()
      toast.success(s.held.deletedToast)
    } catch (e) {
      toast.error(apiErrorText(e, s.held.deleteError))
    }
  }

  /* ----------------------------- search ----------------------------- */

  const onSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    const q = query.trim().toLowerCase()
    if (!q) return
    const exact = products.find(
      (product) =>
        (product.barcode ?? '').toLowerCase() === q || product.sku.toLowerCase() === q,
    )
    if (exact) {
      addProduct(exact)
      setQuery('')
      searchRef.current?.focus()
      return
    }
    if (filteredProducts.length === 1) {
      addProduct(filteredProducts[0])
      setQuery('')
      searchRef.current?.focus()
      return
    }
    if (filteredProducts.length === 0) {
      toast.error(s.pos.searchNotFound)
    }
  }

  const clearFilters = () => {
    setQuery('')
    setCategoryId('all')
    setFavoritesOnly(false)
    searchRef.current?.focus()
  }

  const paymentLines = useMemo(
    () =>
      lines.flatMap((line) =>
        line.unitPriceMinor === null
          ? []
          : [
              {
                productId: line.productId,
                qty: line.qty,
                unit: line.unit,
                unitPriceMinor: line.unitPriceMinor,
              },
            ],
      ),
    [lines],
  )

  const productsReady = productsLoad.data !== null
  const checkoutSymbol = CURRENCY_META[currency].symbol
  const cartHasPriceIssues = lines.some((line) => {
    const product = productsById.get(line.productId)
    if (!product) return true
    const floorMinor = unitPriceFloorMinor(product, line.unit, currency, effectiveRate)
    return issueForLine(line, floorMinor) !== null
  })
  const discountButtonLabel =
    discount !== null
      ? discount.kind === 'percent'
        ? fill(s.cart.discountPercentLabel, {
            percent: formatPercentBp(Math.round(discount.percent * 100), 1, lang),
          })
        : s.cart.discountLabel
      : s.cart.discountAdd

  return (
    <div
      className="flex h-full min-h-0 gap-4 p-4 sm:p-6"
      aria-hidden={cartExpandedOpen || undefined}
      inert={cartExpandedOpen}
    >
      <section className="flex min-w-0 flex-1 flex-col">
        <PageHeader
          title={s.pos.title}
          description={s.pos.description}
          actions={
            <>
              <Button
                variant="secondary"
                icon={<NotebookPen className="size-4" />}
                onClick={() => setQuickSaleOpen(true)}
              >
                {lang === 'ar' ? 'فاتورة بسعر إجمالي' : 'Quick Total Sale'}
              </Button>
              <Button
                variant="secondary"
                icon={<Monitor className="size-4" />}
                aria-label={s.pos.displayButton}
                title={s.pos.displayButton}
                onClick={() => void handleOpenDisplay()}
              >
                {s.pos.displayButton}
              </Button>
              <Button
                variant="secondary"
                icon={<History className="size-4" />}
                aria-label={s.pos.heldAria}
                onClick={() => setHeldOpen(true)}
              >
                {s.pos.heldButton}
                {held.length > 0 ? (
                  <Badge tone="neutral" className="ms-1">
                    {held.length}
                  </Badge>
                ) : null}
              </Button>
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-muted">
                  {s.pos.currencyLabel}
                </span>
                <Segmented
                  size="sm"
                  value={currency}
                  onChange={(value) => handleCurrencyChange(value as CurrencyCode)}
                  options={CURRENCIES.map((code) => {
                    const codeRate = rateFor(code)
                    return {
                      value: code,
                      label: (
                        <span dir="ltr" className="num inline-flex items-center gap-1">
                          {code} {CURRENCY_META[code].symbol}
                        </span>
                      ),
                      title: fill(s.pos.currencyOptionTitle, {
                        name: CURRENCY_META[code].name[lang],
                        rate: codeRate
                          ? formatRateDisplay(codeRate.unitsPerUsd, lang)
                          : '—',
                        symbol: CURRENCY_META[code].symbol,
                      }),
                    }
                  })}
                />
              </div>
            </>
          }
        />

        {productsLoad.error && productsReady ? (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-control border border-danger/25 bg-danger-soft px-4 py-2 text-xs text-danger"
          >
            <span>
              {fill(s.pos.refreshErrorBanner, { message: productsLoad.error })}
            </span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void productsLoad.reload()}
            >
              {s.common.retry}
            </Button>
          </div>
        ) : null}

        <Input
          ref={searchRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onSearchKeyDown}
          leading={<ScanBarcode className="size-4" />}
          trailing={
            query ? (
              <button
                type="button"
                onClick={() => {
                  setQuery('')
                  searchRef.current?.focus()
                }}
                aria-label={s.pos.clearSearchAria}
                className="flex size-8 items-center justify-center rounded-control text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-4" />
              </button>
            ) : undefined
          }
          placeholder={s.pos.searchPlaceholder}
          aria-label={s.pos.searchAria}
          className={cn('h-12 text-sm', query && 'pe-10')}
          autoComplete="off"
        />

        <div className="mt-4 flex items-center gap-2">
          <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
            <button
              type="button"
              onClick={() => setCategoryId('all')}
              aria-pressed={categoryId === 'all'}
              className={cn(
                'inline-flex h-8 shrink-0 items-center gap-2 rounded-control border px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg',
                categoryId === 'all'
                  ? 'border-accent bg-accent text-accent-ink'
                  : 'border-line bg-surface text-muted hover:border-line-strong hover:bg-surface-2 hover:text-ink',
              )}
            >
              {s.pos.categoryAll}
              <span className="num opacity-70">{products.length}</span>
            </button>
            {categories.map((category) => {
              const count = categoryCounts.get(category.id) ?? 0
              const active = categoryId === category.id
              return (
                <button
                  key={category.id}
                  type="button"
                  onClick={() => setCategoryId(category.id)}
                  aria-pressed={active}
                  className={cn(
                    'inline-flex h-8 shrink-0 items-center gap-2 rounded-control border px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg',
                    active
                      ? 'border-accent bg-accent text-accent-ink'
                      : 'border-line bg-surface text-muted hover:border-line-strong hover:bg-surface-2 hover:text-ink',
                  )}
                >
                  <CategoryIcon name={category.icon} className="size-4" />
                  {biName(category, lang, String(category.id))}
                  <span className="num opacity-70">{count}</span>
                </button>
              )
            })}
          </div>
          <button
            type="button"
            onClick={() => setFavoritesOnly((value) => !value)}
            aria-label={s.pos.favoritesOnlyAria}
            aria-pressed={favoritesOnly}
            title={s.pos.favoritesOnlyAria}
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-control border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg',
              favoritesOnly
                ? 'border-accent bg-accent-soft text-accent'
                : 'border-line bg-surface text-muted hover:border-line-strong hover:bg-surface-2 hover:text-ink',
            )}
          >
            <Star className={cn('size-4', favoritesOnly && 'fill-current')} />
          </button>
        </div>

        <div className="thin-scroll mt-4 grid min-h-0 flex-1 auto-rows-min grid-cols-[repeat(auto-fill,minmax(156px,1fr))] content-start gap-4 overflow-y-auto pb-2 pe-1">
          {productsLoad.loading && !productsReady ? (
            Array.from({ length: 10 }).map((_, index) => (
              <Skeleton key={index} className="h-44 rounded-card" />
            ))
          ) : productsLoad.error && !productsReady ? (
            <div className="col-span-full">
              <EmptyState
                icon={<ScanBarcode className="size-4" />}
                title={s.pos.loadErrorTitle}
                description={productsLoad.error}
                action={
                  <Button variant="secondary" onClick={() => void productsLoad.reload()}>
                    {s.pos.loadErrorRetry}
                  </Button>
                }
              />
            </div>
          ) : products.length === 0 ? (
            <div className="col-span-full">
              <EmptyState
                icon={<ShoppingCart className="size-4" />}
                title={s.pos.noProductsTitle}
                description={s.pos.noProductsDesc}
                action={
                  <Button
                    icon={<Plus className="size-4" />}
                    onClick={() => navigate('products', { action: 'new' })}
                  >
                    {s.pos.addFirstProduct}
                  </Button>
                }
              />
            </div>
          ) : filteredProducts.length === 0 ? (
            <div className="col-span-full">
              <EmptyState
                icon={<ScanBarcode className="size-4" />}
                title={s.pos.noMatchTitle}
                description={s.pos.noMatchDesc}
                action={
                  <Button variant="secondary" onClick={clearFilters}>
                    {s.pos.clearFilters}
                  </Button>
                }
              />
            </div>
          ) : (
            filteredProducts.map((product) => {
              const category =
                product.categoryId !== null ? categoryMap.get(product.categoryId) : undefined
              const iconName = product.categoryIcon ?? category?.icon ?? 'package'
              const categoryLabel = biName(
                {
                  nameAr: product.categoryNameAr ?? category?.nameAr,
                  nameEn: product.categoryNameEn ?? category?.nameEn,
                },
                lang,
                s.pos.uncategorized,
              )
              const name = productName(product)
              const resolved = resolveBasePrices(product, pricingOptions)
              const activePrice = currency === 'USD' ? resolved.usdMinor : resolved.sypMinor
              const fallbackUsdPrice =
                activePrice === null && resolved.usdMinor !== null ? resolved.usdMinor : null
              const hasSalePrice = activePrice !== null || fallbackUsdPrice !== null
              const equivalents = CURRENCIES.filter((code) => code !== currency)
                .map((code) => ({
                  code,
                  minor: code === 'USD' ? resolved.usdMinor : resolved.sypMinor,
                }))
                .filter(
                  (entry): entry is { code: ActiveCurrencyCode; minor: number } =>
                    entry.minor !== null,
                )
              const equivalentList =
                fallbackUsdPrice !== null
                  ? equivalents.filter((entry) => entry.code !== 'USD')
                  : equivalents
              const equivalentsText =
                equivalentList.length > 0
                  ? `≈ ${equivalentList
                      .map((entry) => formatMoney(entry.minor, entry.code, lang))
                      .join(' · ')}`
                  : null
              const costUsd = product.costUsdCents ?? 0
              let costFormatted = formatMoney(costUsd, 'USD', lang)
              if (currency !== 'USD') {
                try {
                  const costMinor = convertUsdCentsToCurrencyMinor(
                    costUsd,
                    currency,
                    rateUnits(calcRate),
                  )
                  costFormatted = formatMoney(costMinor, currency, lang)
                } catch {
                  costFormatted = formatMoney(costUsd, 'USD', lang)
                }
              }
              const out = product.onHand <= 0
              const threshold = product.lowStockThreshold ?? settings.lowStockThreshold
              const low = !out && threshold > 0 && product.onHand <= threshold
              const cartLine = lines.find((line) => line.productId === product.id)
              const inCartQty = cartLine?.qty ?? 0
              const lineMax = cartLine ? maxQtyInUnit(product, cartLine.unit) : 0
              const full = cartLine !== undefined && inCartQty >= lineMax
              return (
                <button
                  key={product.id}
                  type="button"
                  onClick={() => addProduct(product)}
                  disabled={out}
                  aria-label={fill(s.pos.addAria, { name })}
                  className="group relative flex flex-col rounded-card border border-line bg-surface p-4 text-start transition-[transform,border-color,background-color] duration-150 ease-[var(--motion-ease-creamy)] hover:-translate-y-0.5 hover:border-line-strong hover:bg-surface-hover active:translate-y-0 active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  <div className="flex items-start justify-between gap-2">
                    {product.hasImage ? (
                      <img
                        src={productImageUrl(product.id, product.imageUpdatedAt)}
                        alt=""
                        loading="lazy"
                        className="size-10 shrink-0 rounded-control object-cover"
                      />
                    ) : (
                      <div className="flex size-10 items-center justify-center rounded-control bg-surface-2 text-muted">
                        <CategoryIcon name={iconName} className="size-4" />
                      </div>
                    )}
                    <div className="flex flex-col items-end gap-2">
                      {product.isFavorite ? (
                        <Star className="size-4 fill-accent text-accent" />
                      ) : null}
                      {out ? (
                        <Badge tone="danger">{s.pos.outOfStockBadge}</Badge>
                      ) : inCartQty > 0 ? (
                        <Badge tone={full ? 'warning' : 'accent'}>
                          {fill(s.pos.inCartBadge, {
                            qty: formatQty(inCartQty, lang),
                          })}
                        </Badge>
                      ) : low ? (
                        <Badge tone="warning">
                          {fill(s.pos.lowStockBadge, {
                            qty: formatQty(product.onHand, lang),
                          })}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-3 flex-1 text-start">
                    <p className="line-clamp-2 text-pretty text-sm font-medium text-ink">{name}</p>
                    <p className="mt-1 truncate text-xs text-muted">
                      {categoryLabel} · {UNIT_LABELS[product.unit][lang]}
                    </p>
                  </div>
                  <div className="mt-3 flex items-end justify-between gap-2">
                    <div className="min-w-0">
                      {hasSalePrice ? (
                        <>
                          <p className="num truncate font-display text-base font-semibold text-ink">
                            {activePrice !== null
                              ? formatMoney(activePrice, currency, lang)
                              : formatMoney(fallbackUsdPrice as number, 'USD', lang)}
                          </p>
                          {equivalentsText ? (
                            <p className="num truncate text-xs text-muted" title={equivalentsText}>
                              {equivalentsText}
                            </p>
                          ) : null}
                          <p className="num truncate text-xs text-muted">
                            {s.pos.capitalLabel}: {costFormatted}
                          </p>
                        </>
                      ) : (
                        <>
                          <p className="truncate text-xs text-muted">
                            {s.pos.capitalLabel}
                          </p>
                          <p className="num truncate font-display text-base font-semibold text-ink">
                            {costFormatted}
                          </p>
                        </>
                      )}
                    </div>
                    <span
                      className={cn(
                        'flex size-8 shrink-0 items-center justify-center rounded-control border transition-[transform,background-color,border-color,color] duration-150 ease-[var(--motion-ease-spring)] group-hover:scale-105 group-active:scale-95',
                        inCartQty > 0
                          ? 'border-accent bg-accent text-accent-ink'
                          : 'border-line bg-surface text-muted group-hover:border-accent group-hover:text-accent',
                      )}
                    >
                      <Plus className="size-4" />
                    </span>
                  </div>
                </button>
              )
            })
          )}
        </div>
      </section>

      <aside className="flex w-[348px] shrink-0 flex-col xl:w-[380px]">
        <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-card border border-line bg-surface">
          <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-4">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent">
                <ShoppingCart className="size-4" />
              </span>
              <h2 className="truncate font-display text-base font-semibold text-ink">
                {s.cart.title}
              </h2>
              <Badge tone="neutral">{formatItemCount(totals.itemCount, lang)}</Badge>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="secondary"
                size="icon-sm"
                aria-label={s.cart.expandAria}
                title={s.cart.expandTitle}
                onClick={() => setCartExpandedOpen(true)}
                className="text-muted"
              >
                <Maximize2 className="size-4" />
              </Button>
              <Button
                variant="secondary"
                size="icon-sm"
                aria-label={s.cart.holdAria}
                title={s.cart.holdTitle}
                disabled={lines.length === 0 || cartHasPriceIssues}
                onClick={openHoldModal}
                className="text-muted"
              >
                <PauseCircle className="size-4" />
              </Button>
              <Button
                variant="secondary"
                size="icon-sm"
                aria-label={s.cart.clearAria}
                title={s.cart.clearTitle}
                disabled={lines.length === 0}
                onClick={() => setClearOpen(true)}
                className="text-muted hover:border-danger/30 hover:bg-danger-soft hover:text-danger"
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          </div>

          <div
            className={cn(
              'flex items-center gap-2 border-b border-line px-4 py-2',
              selectedCustomer ? 'bg-accent-soft' : 'bg-surface',
            )}
          >
            <button
              type="button"
              onClick={() => setCustomerPickerOpen(true)}
              aria-label={
                selectedCustomer
                  ? fill(s.cart.customerSelectedAria, { name: selectedCustomer.name })
                  : s.cart.customerNone
              }
              title={
                selectedCustomer
                  ? fill(s.cart.customerSelectedAria, { name: selectedCustomer.name })
                  : s.cart.customerNone
              }
              className={cn(
                'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-control px-2 text-start text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                selectedCustomer
                  ? 'text-accent hover:bg-accent/10'
                  : 'text-muted hover:bg-surface-2 hover:text-ink',
              )}
            >
              <Users className="size-4 shrink-0" />
              <span className="truncate">
                {selectedCustomer ? selectedCustomer.name : s.cart.customerNone}
              </span>
            </button>
            {selectedCustomer ? (
              <button
                type="button"
                onClick={() => setSelectedCustomer(null)}
                aria-label={s.cart.clearCustomerAria}
                title={s.cart.clearCustomerTitle}
                className="flex size-8 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-4" />
              </button>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 border-b border-line bg-surface px-4 py-3">
            <span className="text-xs font-medium text-muted">{s.pos.pricingModeLabel}</span>
            <Segmented
              size="sm"
              value={pricingMode}
              onChange={(value) => handlePricingModeChange(value as PricingMode)}
              options={[
                {
                  value: 'retail',
                  label: s.pos.pricingModeRetail,
                  title: s.pos.pricingModeRetailTitle,
                },
                {
                  value: 'wholesale',
                  label: s.pos.pricingModeWholesale,
                  title: s.pos.pricingModeWholesaleTitle,
                },
              ]}
            />
          </div>

          <div className="flex items-center justify-between gap-2 border-b border-line bg-surface px-4 py-3">
            <span className="text-xs font-medium text-muted">{s.cart.priceModeLabel}</span>
            <Segmented
              size="sm"
              value={priceMode}
              onChange={(value) => handlePriceEntryModeChange(value as PriceEntryMode)}
              options={[
                { value: 'unit', label: s.cart.priceModeUnit, title: s.cart.priceModeUnitTitle },
                { value: 'total', label: s.cart.priceModeTotal, title: s.cart.priceModeTotalTitle },
              ]}
            />
          </div>

          <div className="flex min-h-0 flex-1 flex-col">
            <div
              ref={cartScrollRef}
              className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-4"
            >
              {lines.length === 0 ? (
                <div className="flex h-full items-center justify-center">
                  <EmptyState
                    compact
                    icon={<ShoppingCart className="size-4" />}
                    title={s.cart.emptyTitle}
                    description={s.cart.emptyDesc}
                    className="py-8"
                  />
                </div>
              ) : (
              lines.map((line, index) => {
                const product = productsById.get(line.productId)
                if (!product) {
                  return (
                    <div key={line.productId} className="flex items-center justify-between gap-2 border-b border-line py-4 text-xs text-muted last:border-b-0">
                      <span>{s.errors.productNotFound}</span>
                      <button
                        type="button"
                        onClick={() => removeLine(line.productId)}
                        aria-label={s.cart.removeTitle}
                        className="flex size-8 items-center justify-center rounded-control text-muted transition-colors duration-150 hover:bg-danger-soft hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <X className="size-4" />
                      </button>
                    </div>
                  )
                }
                const floorMinor = unitPriceFloorMinor(
                  product,
                  line.unit,
                  currency,
                  effectiveRate,
                )
                const issue = issueForLine(line, floorMinor)
                const priced = totals.lines[index]
                const matchesLine = priced !== undefined && priced.productId === line.productId
                return (
                  <CartLineRow
                    key={line.productId}
                    line={line}
                    product={product}
                    currency={currency}
                    floorMinor={floorMinor}
                    issue={issue}
                    priceText={priceTexts[line.productId] ?? ''}
                    totalPriceText={totalPriceTexts[line.productId] ?? ''}
                    priceMode={priceMode}
                    promoDiscountMinor={matchesLine ? priced.promoDiscountMinor : 0}
                    promoName={matchesLine ? priced.promotionName : null}
                    onPriceChange={(text) => handlePriceChange(line.productId, text)}
                    onTotalPriceChange={(text) => handleTotalPriceChange(line.productId, text)}
                    onUnitChange={(unit) => handleUnitChange(line.productId, unit)}
                    onQtyChange={(qty) => setLineQty(line.productId, qty)}
                    onRemove={() => removeLine(line.productId)}
                  />
                )
              })
            )}
            </div>
            {cartHasMore ? (
              <button
                type="button"
                onClick={scrollCartMore}
                aria-label={s.cart.scrollMoreAria}
                title={s.cart.scrollMoreAria}
                className="flex h-6 w-full shrink-0 items-center justify-center border-t border-line bg-surface text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronDown className="size-4" />
              </button>
            ) : null}
          </div>

          <div
            className={cn(
              'px-4 pb-4 pt-4',
              !cartHasMore && 'border-t border-line',
            )}
          >
            <button
              type="button"
              onClick={() => setDiscountOpen(true)}
              disabled={lines.length === 0}
              className={cn(
                'flex h-10 w-full items-center justify-between gap-2 rounded-control border px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:cursor-not-allowed disabled:opacity-50',
                hasDiscount
                  ? 'border-accent/20 bg-accent-soft text-accent'
                  : 'border-line bg-surface text-muted hover:border-line-strong hover:bg-surface-2 hover:text-ink',
              )}
            >
              <span className="flex items-center gap-2">
                <Tag className="size-4" />
                {discountButtonLabel}
              </span>
              {hasDiscount ? (
                <span dir="ltr" className="num font-medium">
                  {formatMoney(-totals.discountPaymentMinor, currency, lang)}
                </span>
              ) : (
                <Plus className="size-4" />
              )}
            </button>

            <div className="mt-4 space-y-2 text-xs">
              <div className="flex items-center justify-between text-muted">
                <span>{s.cart.subtotal}</span>
                <span className="num">
                  {formatMoney(totals.convertedSubtotalMinor, currency, lang)}
                </span>
              </div>
              {hasDiscount ? (
                <div className="flex items-center justify-between text-danger">
                  <span>{s.cart.discountRow}</span>
                  <span className="num">
                    {formatMoney(-totals.discountPaymentMinor, currency, lang)}
                  </span>
                </div>
              ) : null}
              {promoDiscountMinor > 0 ? (
                <div className="flex items-center justify-between ps-4 text-accent">
                  <span>{s.cart.promoDiscountRow}</span>
                  <span className="num">
                    {formatMoney(-promoDiscountMinor, currency, lang)}
                  </span>
                </div>
              ) : null}
              <div className="flex items-center justify-between text-muted">
                <span>
                  {s.cart.tax}
                  {settings.taxInclusive ? (
                    <span className="ms-1 text-muted">
                      {s.cart.taxInclusiveTag}
                    </span>
                  ) : null}
                </span>
                <span className="num">{formatMoney(totals.taxPaymentMinor, currency, lang)}</span>
              </div>
            </div>

            <div className="mt-4 flex items-end justify-between gap-2 border-t border-line pt-4">
              <span className="font-display text-sm font-semibold text-ink">
                {s.cart.total}
              </span>
              <div className="text-end">
                <span className="num font-display text-2xl font-semibold text-ink">
                  {formatMoney(totals.totalDueMinor, currency, lang)}
                </span>
                {currency !== 'USD' && ratePresent && totals.currency === currency ? (
                  <span className="num block text-xs text-muted">
                    {fill(s.cart.usdApprox, {
                      amount: formatMoney(totals.netUsdCents, 'USD', lang),
                    })}
                  </span>
                ) : null}
              </div>
            </div>

            <Button
              size="lg"
              disabled={lines.length === 0}
              onClick={openPayment}
              aria-label={s.cart.checkoutAria}
              className="mt-4 w-full justify-between"
            >
              <span className="flex items-center gap-2 font-display font-semibold">
                <CircleCheck className="size-4" />
                {s.cart.checkout}
                <kbd className="rounded-control border border-accent-ink/25 bg-accent-ink/10 px-2 text-xs font-medium">
                  F9
                </kbd>
              </span>
              <span className="num font-display text-base font-semibold">
                {formatMoney(totals.totalDueMinor, currency, lang)}
              </span>
            </Button>

            {currency !== 'USD' ? (
              ratePresent && rate ? (
                <p
                  className={cn(
                    'mt-3 text-center text-xs',
                    rateStale ? 'text-warning' : 'text-muted',
                  )}
                >
                  {fill(s.cart.rateLine, {
                    rate: formatRateDisplay(rate.unitsPerUsd, lang),
                    symbol: checkoutSymbol,
                  })}
                  {s.cart.rateCanUpdate}
                  {rateStale ? s.cart.rateStaleWarning : ''}
                </p>
              ) : (
                <p className="mt-3 flex flex-wrap items-center justify-center gap-2 text-center text-xs text-warning">
                  {s.cart.rateMissingWarning}
                  <button
                    type="button"
                    onClick={() => void refreshRates()}
                    className="rounded-control font-medium underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {s.common.retry}
                  </button>
                </p>
              )
            ) : null}
          </div>
        </div>
      </aside>

      <Modal
        open={cartExpandedOpen}
        onClose={() => setCartExpandedOpen(false)}
        title={s.cart.expandedTitle}
        description={s.cart.expandedDescription}
        icon={<ShoppingCart className="size-5" />}
        size="3xl"
        className="h-[calc(100dvh-2rem)] max-h-[calc(100dvh-2rem)] max-w-none sm:h-[calc(100dvh-3rem)] sm:max-h-[calc(100dvh-3rem)]"
        bodyClassName="flex min-h-0 flex-col overflow-hidden p-0 sm:p-0"
        footerClassName="items-center justify-between"
        footer={
          <>
            <div className="flex items-center gap-4">
              <Badge tone="neutral">{formatItemCount(totals.itemCount, lang)}</Badge>
              <div>
                <p className="text-xs text-muted">{s.cart.total}</p>
                <p className="num font-display text-xl font-semibold text-ink">
                  {formatMoney(totals.totalDueMinor, currency, lang)}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={() => setCartExpandedOpen(false)}>
                {s.common.close}
              </Button>
              <Button
                icon={<CircleCheck className="size-4" />}
                disabled={lines.length === 0 || cartHasPriceIssues}
                onClick={openExpandedPayment}
                aria-label={s.cart.expandedCheckoutAria}
              >
                {s.cart.checkout}
              </Button>
            </div>
          </>
        }
      >
        <div className="border-b border-line bg-surface px-6 py-3 text-xs text-muted">
          {s.cart.expandedPriceHint}
        </div>
        <div className="thin-scroll min-h-0 flex-1 overflow-auto">
          <div className="sticky top-0 z-10 grid min-w-[1040px] grid-cols-[minmax(240px,1.4fr)_180px_170px_190px_130px_40px] items-center gap-4 border-b border-line bg-surface-2 px-6 py-3 text-xs font-medium text-muted">
            <span>{s.cart.expandedProductColumn}</span>
            <span>{s.cart.expandedUnitQtyColumn}</span>
            <span>{s.cart.priceModeUnit}</span>
            <span>{s.cart.priceModeTotal}</span>
            <span className="text-end">{s.cart.expandedTotalColumn}</span>
            <span className="sr-only">{s.cart.removeTitle}</span>
          </div>
          {lines.length === 0 ? (
            <EmptyState
              icon={<ShoppingCart className="size-5" />}
              title={s.cart.emptyTitle}
              description={s.cart.emptyDesc}
              className="py-16"
            />
          ) : (
            lines.map((line, index) => {
              const product = productsById.get(line.productId)
              if (!product) {
                return (
                  <div key={line.productId} className="flex min-w-[1040px] items-center justify-between gap-4 border-b border-line px-6 py-4 text-sm text-muted last:border-b-0">
                    <span>{s.errors.productNotFound}</span>
                    <button
                      type="button"
                      onClick={() => removeLine(line.productId)}
                      aria-label={s.cart.removeTitle}
                      className="flex size-9 items-center justify-center rounded-control text-muted hover:bg-danger-soft hover:text-danger"
                    >
                      <X className="size-4" />
                    </button>
                  </div>
                )
              }
              const floorMinor = unitPriceFloorMinor(product, line.unit, currency, effectiveRate)
              const priced = totals.lines[index]
              const matchesLine = priced !== undefined && priced.productId === line.productId
              return (
                <CartLineRow
                  key={line.productId}
                  expanded
                  line={line}
                  product={product}
                  currency={currency}
                  floorMinor={floorMinor}
                  issue={issueForLine(line, floorMinor)}
                  priceText={priceTexts[line.productId] ?? ''}
                  totalPriceText={totalPriceTexts[line.productId] ?? ''}
                  priceMode={priceMode}
                  promoDiscountMinor={matchesLine ? priced.promoDiscountMinor : 0}
                  promoName={matchesLine ? priced.promotionName : null}
                  onPriceChange={(text) => handlePriceChange(line.productId, text)}
                  onTotalPriceChange={(text) => handleTotalPriceChange(line.productId, text)}
                  onUnitChange={(unit) => handleUnitChange(line.productId, unit)}
                  onQtyChange={(qty) => setLineQty(line.productId, qty)}
                  onRemove={() => removeLine(line.productId)}
                />
              )
            })
          )}
        </div>
      </Modal>

      <DiscountModal
        open={discountOpen}
        onClose={() => setDiscountOpen(false)}
        calcLines={calcLines}
        currency={currency}
        rate={calcRate}
        taxRateBp={settings.taxRateBp}
        taxInclusive={settings.taxInclusive}
        grossTotalMinor={grossTotals.grossTotalMinor}
        discount={discount}
        onApply={setDiscount}
        promotions={promotions}
      />

      <HeldCartsModal
        open={heldOpen}
        onClose={() => setHeldOpen(false)}
        held={held}
        onResume={resumeHeld}
        onDelete={deleteHeld}
      />

      <Modal
        open={holdOpen}
        onClose={() => setHoldOpen(false)}
        title={s.held.holdTitle}
        description={s.held.holdDescription}
        icon={<PauseCircle className="size-4" />}
        size="sm"
        dismissible={!holdSaving}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setHoldOpen(false)}
              disabled={holdSaving}
            >
              {s.common.cancel}
            </Button>
            <Button onClick={() => void submitHold()} loading={holdSaving}>
              {s.held.save}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label={s.held.labelLabel} hint={s.held.labelHint}>
            <Input
              autoFocus
              data-autofocus
              value={holdLabel}
              maxLength={120}
              onChange={(e) => setHoldLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submitHold()
              }}
              placeholder={s.held.labelPlaceholder}
              aria-label={s.held.labelLabel}
            />
          </Field>
          <div className="flex items-center justify-between gap-2 rounded-control bg-surface-2 px-4 py-3 text-xs">
            <span className="min-w-0 truncate text-muted">
              {formatItemCount(lines.length, lang)}
            </span>
            <span className="num shrink-0 font-semibold text-ink">
              {formatMoney(totals.totalDueMinor, currency, lang)}
            </span>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={clearOpen}
        onClose={() => setClearOpen(false)}
        title={s.clearConfirm.title}
        description={s.clearConfirm.description}
        confirmLabel={s.clearConfirm.confirm}
        cancelLabel={s.common.cancel}
        onConfirm={() => {
          resetCart()
          setClearOpen(false)
          toast.success(s.clearConfirm.doneToast)
          requestAnimationFrame(() => searchRef.current?.focus())
        }}
      />

      <PaymentModal
        open={paymentOpen}
        onClose={closePayment}
        lines={paymentLines}
        totals={totals}
        currency={currency}
        rate={calcRate}
        rates={rates ?? null}
        note={note}
        onNoteChange={setNote}
        onSuccess={handleSaleSuccess}
        onErrorCode={handleSaleErrorCode}
        customer={selectedCustomer}
        onPickCustomer={() => setCustomerPickerOpen(true)}
        customerPickerOpen={customerPickerOpen}
      />

      <CustomerPickerModal
        open={customerPickerOpen}
        onClose={() => {
          setCustomerPickerOpen(false)
          if (!paymentOpen) requestAnimationFrame(() => searchRef.current?.focus())
        }}
        selectedCustomerId={selectedCustomer?.id ?? null}
        onSelect={(customer) => {
          setSelectedCustomer(customer)
          setCustomerPickerOpen(false)
          if (!paymentOpen) requestAnimationFrame(() => searchRef.current?.focus())
        }}
      />

      <ReceiptModal
        open={receiptOpen}
        onClose={closeReceipt}
        sale={receiptSale}
      />

      <QuickTotalSaleModal
        open={quickSaleOpen}
        onClose={() => setQuickSaleOpen(false)}
        initialProducts={products}
        initialCurrency={currency === 'SYP' ? 'SYP' : 'USD'}
        onSaved={() => {
          void productsLoad.reload()
          bumpData()
        }}
      />
    </div>
  )
}

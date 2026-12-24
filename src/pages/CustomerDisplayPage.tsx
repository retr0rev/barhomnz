/**
 * Customer display (Feature 10) — the standalone second-screen view rendered
 * at `#/display` (Tauri "customer-display" window or a browser tab).
 *
 * Subscribes to snapshots published by the POS (`src/lib/display.ts`) and
 * renders one of three FOREST MIST states:
 *   - idle → welcome screen (logo, store name, tagline)
 *   - cart → live item list + totals + USD/SYP equivalents
 *   - paid → success check, receipt no, total paid, change, equivalents
 * With no published snapshot yet it shows an idle welcome built from the
 * booted store settings. A live clock ticks every second. No shell chrome.
 */
import { useEffect, useMemo, useState } from 'react'
import { Check, ReceiptText, ShoppingBag, ShoppingCart } from 'lucide-react'
import type { CurrencyCode } from '../../shared/types'
import {
  subscribeDisplay,
  type DisplayLine,
  type DisplaySnapshot,
} from '../lib/display'
import { formatDate, formatMoney, formatQty } from '../lib/format'
import { cn } from '../lib/cn'
import { BrandMark } from '../components/BrandMark'
import { useAppStore } from '../store/useAppStore'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { tr } from '../i18n/v2/tr'
import displayStrings from '../i18n/v2/display'

type DisplayStrings = (typeof displayStrings)['ar']

const CURRENCY_CODES = ['USD', 'SYP'] as const

function safeNumber(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function CustomerDisplayPage() {
  const { lang } = useI18n()
  const s = tr(displayStrings, lang)
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const settings = useAppStore((state) => state.settings)

  // Latest snapshot from the POS (null until one has ever been published).
  const [snapshot, setSnapshot] = useState<DisplaySnapshot | null>(null)
  const [now, setNow] = useState<Date>(() => new Date())

  useEffect(() => subscribeDisplay(setSnapshot), [])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const timeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-US', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true,
      }),
    [lang],
  )
  const timeText = timeFormatter.format(now)
  const dateText = formatDate(now, 'long', lang)

  // Prefer the snapshot's own shop names (it was published at sale time),
  // falling back to booted store settings and finally the built-in defaults.
  const snapshotShopAr = snapshot?.shopNameAr?.trim() ?? ''
  const snapshotShopEn = snapshot?.shopNameEn?.trim() ?? ''
  const shopNameAr = snapshotShopAr || settings?.shopNameAr || 'برهومنز'
  const shopNameEn = snapshotShopEn || settings?.shopNameEn || 'Barhomnz'
  const shopName = lang === 'ar' ? shopNameAr || shopNameEn : shopNameEn || shopNameAr

  const currency: CurrencyCode =
    snapshot?.currency ?? settings?.defaultCurrency ?? 'USD'
  const view: DisplaySnapshot['state'] =
    snapshot?.state === 'paid' || snapshot?.state === 'cart' ? snapshot.state : 'idle'
  const lines: DisplayLine[] = Array.isArray(snapshot?.lines) ? snapshot.lines : []
  const rawEquivalents = snapshot?.equivalents
  const equivalents =
    rawEquivalents && typeof rawEquivalents === 'object'
      ? rawEquivalents
      : { USD: 0, SYP: 0 }
  const itemCount = safeNumber(snapshot?.itemCount)
  const qtyTotal = safeNumber(snapshot?.qtyTotal)
  const countQty = qtyTotal > 0 ? qtyTotal : itemCount
  const subtotalMinor = safeNumber(snapshot?.subtotalMinor)
  const discountMinor = safeNumber(snapshot?.discountMinor)
  const promoDiscountMinor = safeNumber(snapshot?.promoDiscountMinor)
  const taxMinor = safeNumber(snapshot?.taxMinor)
  const totalMinor = safeNumber(snapshot?.totalMinor)
  const rawChange = snapshot?.changeMinor
  const changeMinor =
    typeof rawChange === 'number' && Number.isFinite(rawChange) ? rawChange : null
  const receiptNo = snapshot?.receiptNo?.trim() || null

  return (
    <div
      dir={dir}
      lang={lang}
      role="region"
      aria-label={s.customerDisplay}
      className="fixed inset-0 flex flex-col overflow-hidden bg-sidebar font-sans text-sidebar-ink"
    >
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-sidebar-ink/10 px-4 py-4 sm:px-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-3">
          <BrandMark size={40} alt={shopName} />
          <div className="min-w-0">
            <div className="truncate font-display text-base font-semibold text-sidebar-ink sm:text-2xl">
              {shopName}
            </div>
            <div className="mt-1 flex items-center gap-2 text-xs font-medium text-sidebar-muted">
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-sidebar-muted" />
              <span className="truncate">{s.customerDisplay}</span>
            </div>
          </div>
        </div>
        <div className="shrink-0 text-end">
          <div className="num font-display text-2xl font-semibold text-sidebar-ink">
            {timeText}
          </div>
          <div className="mt-1 text-xs text-sidebar-muted">{dateText}</div>
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col px-4 pb-4 pt-4 sm:px-6 lg:px-8 lg:pb-8">
        {view === 'paid' ? (
          <PaidView
            key={`paid-${receiptNo ?? ''}`}
            lang={lang}
            s={s}
            receiptNo={receiptNo}
            totalMinor={totalMinor}
            changeMinor={changeMinor}
            currency={currency}
            equivalents={equivalents}
            countQty={countQty}
          />
        ) : view === 'cart' ? (
          <CartView
            lang={lang}
            s={s}
            lines={lines}
            currency={currency}
            itemCount={itemCount}
            qtyTotal={qtyTotal}
            subtotalMinor={subtotalMinor}
            discountMinor={discountMinor}
            promoDiscountMinor={promoDiscountMinor}
            taxMinor={taxMinor}
            totalMinor={totalMinor}
            equivalents={equivalents}
          />
        ) : (
          <IdleView welcome={s.welcome} shopName={shopName} tagline={s.tagline} />
        )}
      </main>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Idle — welcome screen                                               */
/* ------------------------------------------------------------------ */

function IdleView({
  welcome,
  shopName,
  tagline,
}: {
  welcome: string
  shopName: string
  tagline: string
}) {
  return (
    <section className="flex min-h-0 flex-1 flex-col items-center justify-center text-center">
      <div className="mb-6 flex size-24 items-center justify-center rounded-card border border-sidebar-ink/10 bg-sidebar-ink/5">
        <BrandMark size={64} alt={shopName} />
      </div>
      <h1 className="font-display text-2xl font-semibold text-sidebar-ink">
        {welcome}
      </h1>
      <p className="mt-2 font-display text-base font-medium text-sidebar-muted">
        {shopName}
      </p>
      <div aria-hidden="true" className="mt-4 h-px w-24 bg-sidebar-ink/20" />
      <p className="mt-4 text-sm text-sidebar-muted">{tagline}</p>
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Cart — live items + totals                                          */
/* ------------------------------------------------------------------ */

interface CartViewProps {
  lang: Lang
  s: DisplayStrings
  lines: DisplayLine[]
  currency: CurrencyCode
  itemCount: number
  qtyTotal: number
  subtotalMinor: number
  discountMinor: number
  promoDiscountMinor: number
  taxMinor: number
  totalMinor: number
  equivalents: { USD: number; SYP: number }
}

function CartView({
  lang,
  s,
  lines,
  currency,
  itemCount,
  qtyTotal,
  subtotalMinor,
  discountMinor,
  promoDiscountMinor,
  taxMinor,
  totalMinor,
  equivalents,
}: CartViewProps) {
  const countQty = qtyTotal > 0 ? qtyTotal : itemCount
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate font-display text-2xl font-semibold text-sidebar-ink">
            {s.cartTitle}
          </h2>
          <p className="mt-1 truncate text-sm text-sidebar-muted">{s.cartSubtitle}</p>
        </div>
        <span className="inline-flex shrink-0 items-center gap-2 rounded-control border border-sidebar-ink/10 bg-sidebar-ink/5 px-3 py-1 text-xs font-medium text-sidebar-ink">
          <ShoppingBag aria-hidden="true" className="size-4 text-sidebar-muted" />
          <span>{s.itemsCount}</span>
          <span className="num rounded-control bg-sidebar-ink/10 px-2 py-1 font-semibold">
            {formatQty(countQty, lang)}
          </span>
        </span>
      </div>

      <div className="thin-scroll grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-[minmax(0,1.45fr)_minmax(280px,1fr)] md:gap-6 md:overflow-hidden">
        {/* Items list */}
        <div className="flex min-h-0 flex-col overflow-hidden rounded-card border border-sidebar-ink/10 bg-sidebar-ink/5">
          {lines.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center">
              <span className="flex size-10 items-center justify-center rounded-control border border-sidebar-ink/10 bg-sidebar-ink/5 text-sidebar-muted">
                <ShoppingCart aria-hidden="true" className="size-4" />
              </span>
              <p className="text-sm text-sidebar-muted">{s.emptyCart}</p>
            </div>
          ) : (
            <ul className="thin-scroll divide-y divide-sidebar-ink/10 px-4 md:min-h-0 md:flex-1 md:overflow-y-auto lg:px-6">
              {lines.map((line, index) => (
                <CartLineRow
                  key={index}
                  line={line}
                  currency={currency}
                  lang={lang}
                />
              ))}
            </ul>
          )}
        </div>

        {/* Totals */}
        <aside className="thin-scroll flex min-h-0 flex-col md:overflow-y-auto">
          <div className="rounded-card border border-sidebar-ink/10 bg-sidebar-ink/5 p-4 lg:p-6">
            <dl className="space-y-2 text-sm">
              <TotalRow
                label={s.subtotal}
                value={formatMoney(subtotalMinor, currency, lang)}
              />
              {discountMinor > 0 && (
                <TotalRow
                  label={s.discount}
                  value={formatMoney(-discountMinor, currency, lang)}
                  muted
                />
              )}
              {promoDiscountMinor > 0 && (
                <div
                  className={cn(
                    'flex items-baseline justify-between gap-3 text-xs text-sidebar-muted',
                    discountMinor > 0 && 'ps-4',
                  )}
                >
                  <dt className="min-w-0 truncate">{s.promoIncluded}</dt>
                  <dd className="num shrink-0 font-medium">
                    {formatMoney(-promoDiscountMinor, currency, lang)}
                  </dd>
                </div>
              )}
              {taxMinor > 0 && (
                <TotalRow label={s.tax} value={formatMoney(taxMinor, currency, lang)} />
              )}
            </dl>

            <div className="mt-4 rounded-card border border-sidebar-ink/15 bg-sidebar-active p-4 lg:p-6">
              <div className="text-xs font-medium text-sidebar-muted">{s.total}</div>
              <div className="num mt-2 break-words font-display text-2xl font-semibold text-sidebar-ink">
                {formatMoney(totalMinor, currency, lang)}
              </div>
            </div>

            <div className="mt-4 border-t border-sidebar-ink/10 pt-4">
              <EquivalentsList
                label={s.equivalents}
                equivalents={equivalents}
                currency={currency}
                lang={lang}
              />
            </div>
          </div>
        </aside>
      </div>
    </section>
  )
}

function CartLineRow({
  line,
  currency,
  lang,
}: {
  line: DisplayLine
  currency: CurrencyCode
  lang: Lang
}) {
  const nameAr = line.nameAr?.trim() ?? ''
  const nameEn = line.nameEn?.trim() ?? ''
  const name = lang === 'ar' ? nameAr || nameEn || '—' : nameEn || nameAr || '—'
  const unitLabel = line.unitLabel?.trim() ?? ''
  const qty = safeNumber(line.qty)
  const unitPriceMinor = safeNumber(line.unitPriceMinor)
  const lineTotalMinor = safeNumber(line.lineTotalMinor)

  return (
    <li className="flex items-center gap-3 py-3 lg:py-4">
      <span className="num inline-flex shrink-0 items-center justify-center rounded-control border border-sidebar-ink/10 bg-sidebar-ink/10 px-2 py-1 text-xs font-medium text-sidebar-muted">
        ×{formatQty(qty, lang)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="line-clamp-2 text-base font-medium text-sidebar-ink">
          {name}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-sidebar-muted">
          <span className="num">{formatMoney(unitPriceMinor, currency, lang)}</span>
          {unitLabel && <span>· {unitLabel}</span>}
        </div>
      </div>
      <div className="num shrink-0 text-end text-base font-semibold text-sidebar-ink">
        {formatMoney(lineTotalMinor, currency, lang)}
      </div>
    </li>
  )
}

function TotalRow({
  label,
  value,
  muted = false,
}: {
  label: string
  value: string
  muted?: boolean
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="min-w-0 truncate text-sidebar-muted">{label}</dt>
      <dd
        className={cn(
          'num shrink-0 font-medium',
          muted ? 'text-sidebar-muted' : 'text-sidebar-ink',
        )}
      >
        {value}
      </dd>
    </div>
  )
}

function EquivalentsList({
  label,
  equivalents,
  currency,
  lang,
}: {
  label: string
  equivalents: { USD: number; SYP: number }
  currency: CurrencyCode
  lang: Lang
}) {
  return (
    <div>
      <div className="text-xs font-medium text-sidebar-muted">{label}</div>
      <div className="mt-2 space-y-2">
        {CURRENCY_CODES.map((code) => (
          <div
            key={code}
            className={cn(
              'flex items-center justify-between gap-3 rounded-control border px-3 py-2',
              code === currency
                ? 'border-sidebar-ink/20 bg-sidebar-ink/10 text-sidebar-ink'
                : 'border-sidebar-ink/10 text-sidebar-muted',
            )}
          >
            <span className="text-xs font-medium">{code}</span>
            <span className="num text-sm font-semibold">
              {formatMoney(safeNumber(equivalents[code]), code, lang)}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Paid — success confirmation                                         */
/* ------------------------------------------------------------------ */

interface PaidViewProps {
  lang: Lang
  s: DisplayStrings
  receiptNo: string | null
  totalMinor: number
  changeMinor: number | null
  currency: CurrencyCode
  equivalents: { USD: number; SYP: number }
  countQty: number
}

function PaidView({
  lang,
  s,
  receiptNo,
  totalMinor,
  changeMinor,
  currency,
  equivalents,
  countQty,
}: PaidViewProps) {
  const hasChange = changeMinor != null && changeMinor > 0
  return (
    <section className="thin-scroll flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto py-4 text-center">
      <div className="mb-4 flex size-12 items-center justify-center rounded-card border border-success/20 bg-success-soft text-success">
        <Check aria-hidden="true" className="size-4" />
      </div>

      <h2 className="font-display text-2xl font-semibold text-sidebar-ink">
        {s.paidTitle}
      </h2>

      {receiptNo && (
        <div className="mt-4 inline-flex max-w-full items-center gap-2 rounded-control border border-sidebar-ink/10 bg-sidebar-ink/5 px-3 py-2 text-sm text-sidebar-ink">
          <ReceiptText aria-hidden="true" className="size-4 shrink-0 text-sidebar-muted" />
          <span className="shrink-0 text-sidebar-muted">{s.receiptLabel}</span>
          <span className="bidi-ltr num truncate font-semibold">{receiptNo}</span>
        </div>
      )}

      <div
        className={cn(
          'mt-4 grid w-full gap-4',
          hasChange ? 'max-w-3xl sm:grid-cols-2' : 'max-w-md grid-cols-1',
        )}
      >
        <div className="rounded-card border border-sidebar-ink/10 bg-sidebar-ink/5 p-4 lg:p-6">
          <div className="text-xs font-medium text-sidebar-muted">{s.totalPaid}</div>
          <div className="num mt-2 break-words font-display text-2xl font-semibold text-sidebar-ink">
            {formatMoney(totalMinor, currency, lang)}
          </div>
          {countQty > 0 && (
            <div className="mt-2 text-xs text-sidebar-muted">
              {s.itemsCount}:{' '}
              <span className="num font-semibold">{formatQty(countQty, lang)}</span>
            </div>
          )}
        </div>
        {hasChange && changeMinor != null && (
          <div className="rounded-card border border-sidebar-ink/15 bg-sidebar-active p-4 lg:p-6">
            <div className="text-xs font-medium text-sidebar-muted">{s.changeLabel}</div>
            <div className="num mt-2 break-words font-display text-2xl font-semibold text-sidebar-ink">
              {formatMoney(changeMinor, currency, lang)}
            </div>
          </div>
        )}
      </div>

      <div className="mt-4 flex w-full max-w-3xl flex-wrap items-center justify-center gap-2">
        <span className="text-xs font-medium text-sidebar-muted">{s.equivalents}</span>
        {CURRENCY_CODES.map((code) => (
          <span
            key={code}
            className={cn(
              'inline-flex items-center gap-2 rounded-control border px-3 py-1 text-xs',
              code === currency
                ? 'border-sidebar-ink/20 bg-sidebar-ink/10 text-sidebar-ink'
                : 'border-sidebar-ink/10 text-sidebar-muted',
            )}
          >
            <span className="font-medium">{code}</span>
            <span className="num font-semibold">
              {formatMoney(safeNumber(equivalents[code]), code, lang)}
            </span>
          </span>
        ))}
      </div>

      <p className="mt-4 text-sm text-sidebar-muted">{s.thankYou}</p>
    </section>
  )
}

export default CustomerDisplayPage

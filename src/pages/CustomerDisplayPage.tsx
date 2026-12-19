/**
 * Customer display (Feature 10) — the standalone second-screen view rendered
 * at `#/display` (Tauri "customer-display" window or a browser tab).
 *
 * Subscribes to snapshots published by the POS (`src/lib/display.ts`) and
 * renders one of three FOREST MIST states:
 *   - idle → welcome screen (logo, store name, tagline)
 *   - cart → live item list + totals + USD/TL/SYP equivalents
 *   - paid → success check, receipt no, total paid, change, equivalents
 * With no published snapshot yet it shows an idle welcome built from the
 * booted store settings. A live clock ticks every second. No shell chrome.
 */
import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from 'react'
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

const CURRENCY_CODES: readonly CurrencyCode[] = ['USD', 'TL', 'SYP']

/** FOREST MIST canvas: deep navy → brand navy with mist-blue ambient glows. */
const CANVAS_STYLE: CSSProperties = {
  backgroundColor: '#001b2e',
  backgroundImage: [
    'radial-gradient(1100px 700px at 88% -10%, rgba(83, 118, 146, 0.55) 0%, transparent 62%)',
    'radial-gradient(900px 620px at 4% 106%, rgba(29, 63, 88, 0.9) 0%, transparent 60%)',
    'radial-gradient(620px 460px at 50% 44%, rgba(179, 205, 228, 0.08) 0%, transparent 72%)',
    'linear-gradient(140deg, #001b2e 0%, #0a2a42 52%, #123650 100%)',
  ].join(', '),
}

/** Subtle mist dot grid fading out toward the edges. */
const DOT_STYLE: CSSProperties = {
  backgroundImage:
    'radial-gradient(circle, rgba(179, 205, 228, 0.16) 1px, transparent 1.5px)',
  backgroundSize: '28px 28px',
  maskImage: 'radial-gradient(75% 70% at 50% 42%, #000 0%, transparent 100%)',
  WebkitMaskImage:
    'radial-gradient(75% 70% at 50% 42%, #000 0%, transparent 100%)',
}

const CARD_GRADIENT: CSSProperties = {
  backgroundImage: 'linear-gradient(135deg, #1d3f58 0%, #537692 100%)',
}

const DIVIDER_GRADIENT: CSSProperties = {
  backgroundImage:
    'linear-gradient(90deg, transparent 0%, rgba(179, 205, 228, 0.75) 50%, transparent 100%)',
}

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
      : { USD: 0, TL: 0, SYP: 0 }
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
      className="fixed inset-0 flex flex-col overflow-hidden bg-[#001b2e] font-sans text-[#eef3f9]"
      style={CANVAS_STYLE}
    >
      {/* Decorative background layers (never interactive). */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0" style={DOT_STYLE} />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-32 end-[-6rem] size-[26rem] rounded-full bg-[#537692]/30 blur-3xl"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-40 start-[-8rem] size-[30rem] rounded-full bg-[#1d3f58]/70 blur-3xl"
      />

      <header className="relative z-10 flex shrink-0 items-center justify-between gap-4 px-5 pb-3 pt-4 sm:px-7 lg:px-10 lg:pb-4 lg:pt-5">
        <div className="flex min-w-0 items-center gap-3">
          <div className="shrink-0 rounded-2xl border border-[#b3cde4]/20 bg-[#eef3f9]/10 p-1.5 shadow-lg backdrop-blur">
            <BrandMark size={44} alt={shopName} />
          </div>
          <div className="min-w-0">
            <div className="truncate font-display text-lg font-bold leading-tight text-[#eef3f9] sm:text-xl lg:text-2xl">
              {shopName}
            </div>
            <div className="mt-1 flex items-center gap-2 text-[11px] font-medium text-[#b3cde4] lg:text-xs">
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 animate-pulse-dot rounded-full bg-[#b3cde4]"
              />
              <span className="truncate">{s.customerDisplay}</span>
            </div>
          </div>
        </div>
        <div className="shrink-0 text-end">
          <div className="num font-display text-xl font-bold leading-none text-[#eef3f9] sm:text-2xl lg:text-3xl">
            {timeText}
          </div>
          <div className="mt-1.5 text-[11px] leading-tight text-[#b3cde4] sm:text-xs lg:text-sm">
            {dateText}
          </div>
        </div>
      </header>

      <main className="relative z-10 flex min-h-0 flex-1 flex-col px-5 pb-5 pt-1 sm:px-7 lg:px-10 lg:pb-7">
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
    <section className="flex min-h-0 flex-1 animate-fade-in flex-col items-center justify-center text-center">
      <div className="relative mb-5 animate-pop lg:mb-6">
        <div
          aria-hidden="true"
          className="absolute -inset-5 rounded-[2.5rem] bg-[#b3cde4]/10 blur-2xl"
        />
        <div className="relative animate-float rounded-[2rem] border border-[#b3cde4]/20 bg-[#eef3f9]/[0.06] p-4 shadow-2xl ring-1 ring-white/5 backdrop-blur-xl">
          <BrandMark size={112} alt={shopName} />
        </div>
      </div>
      <h1 className="font-display text-4xl font-bold leading-tight text-[#eef3f9] sm:text-5xl xl:text-6xl">
        {welcome}
      </h1>
      <p className="mt-2.5 font-display text-2xl font-bold text-[#b3cde4] sm:text-3xl xl:text-4xl">
        {shopName}
      </p>
      <div
        aria-hidden="true"
        className="mt-4 h-1 w-24 rounded-full"
        style={DIVIDER_GRADIENT}
      />
      <p className="mt-4 text-base text-[#b3cde4] sm:text-lg xl:text-xl">{tagline}</p>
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
  equivalents: { USD: number; TL: number; SYP: number }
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
    <section className="flex min-h-0 flex-1 animate-fade-in flex-col">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate font-display text-lg font-bold leading-tight text-[#eef3f9] sm:text-xl lg:text-2xl">
            {s.cartTitle}
          </h2>
          <p className="mt-0.5 truncate text-xs text-[#b3cde4] lg:text-sm">
            {s.cartSubtitle}
          </p>
        </div>
        <span className="inline-flex shrink-0 items-center gap-2 rounded-full border border-[#b3cde4]/25 bg-[#eef3f9]/[0.07] px-3.5 py-1.5 text-xs font-semibold text-[#eef3f9] backdrop-blur lg:text-sm">
          <ShoppingBag aria-hidden="true" className="size-4 text-[#b3cde4]" />
          <span>{s.itemsCount}</span>
          <span className="num rounded-full bg-[#537692]/50 px-2 py-0.5 font-bold">
            {formatQty(countQty, lang)}
          </span>
        </span>
      </div>

      <div className="thin-scroll grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-[minmax(0,1.45fr)_minmax(280px,1fr)] md:gap-5 md:overflow-hidden lg:gap-6">
        {/* Items list */}
        <div className="flex min-h-0 flex-col overflow-hidden rounded-3xl border border-white/10 bg-white/[0.06] shadow-2xl backdrop-blur-xl">
          {lines.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center text-[#b3cde4]">
              <span className="flex size-16 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.05]">
                <ShoppingCart aria-hidden="true" className="size-7 opacity-80" />
              </span>
              <p className="text-base lg:text-lg">{s.emptyCart}</p>
            </div>
          ) : (
            <ul className="thin-scroll divide-y divide-white/10 px-4 md:min-h-0 md:flex-1 md:overflow-y-auto lg:px-5">
              {lines.map((line, index) => (
                <CartLineRow
                  key={index}
                  line={line}
                  currency={currency}
                  lang={lang}
                  index={index}
                />
              ))}
            </ul>
          )}
        </div>

        {/* Totals */}
        <aside className="thin-scroll flex min-h-0 flex-col md:overflow-y-auto">
          <div className="rounded-3xl border border-white/10 bg-white/[0.06] p-4 shadow-2xl backdrop-blur-xl lg:p-5">
            <dl className="space-y-2 text-sm text-[#eef3f9] lg:text-base">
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
                    'flex items-baseline justify-between gap-3 text-[11px] text-[#b3cde4] lg:text-xs',
                    discountMinor > 0 && 'ps-3',
                  )}
                >
                  <dt className="min-w-0 truncate">{s.promoIncluded}</dt>
                  <dd className="num shrink-0 font-semibold">
                    {formatMoney(-promoDiscountMinor, currency, lang)}
                  </dd>
                </div>
              )}
              {taxMinor > 0 && (
                <TotalRow label={s.tax} value={formatMoney(taxMinor, currency, lang)} />
              )}
            </dl>

            <div
              className="mt-4 rounded-2xl border border-white/15 p-4 shadow-lg lg:p-5"
              style={CARD_GRADIENT}
            >
              <div className="text-[11px] font-semibold text-[#eef3f9]/85 lg:text-xs">
                {s.total}
              </div>
              <div
                className="num mt-1.5 break-words font-display font-bold leading-[1.05] text-[#eef3f9]"
                style={{ fontSize: 'clamp(1.6rem, 4.1vw, 3.25rem)' }}
              >
                {formatMoney(totalMinor, currency, lang)}
              </div>
            </div>

            <div className="mt-3.5 border-t border-white/10 pt-3">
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
  index,
}: {
  line: DisplayLine
  currency: CurrencyCode
  lang: Lang
  index: number
}) {
  const nameAr = line.nameAr?.trim() ?? ''
  const nameEn = line.nameEn?.trim() ?? ''
  const name = lang === 'ar' ? nameAr || nameEn || '—' : nameEn || nameAr || '—'
  const unitLabel = line.unitLabel?.trim() ?? ''
  const qty = safeNumber(line.qty)
  const unitPriceMinor = safeNumber(line.unitPriceMinor)
  const lineTotalMinor = safeNumber(line.lineTotalMinor)

  return (
    <li
      className="flex animate-slide-up items-center gap-3 py-3 lg:py-3.5"
      style={{ animationDelay: `${Math.min(index, 8) * 30}ms` }}
    >
      <span className="num inline-flex shrink-0 items-center justify-center rounded-xl border border-[#b3cde4]/20 bg-[#537692]/30 px-2.5 py-1 text-sm font-bold text-[#eef3f9] lg:text-base">
        ×{formatQty(qty, lang)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="line-clamp-2 text-base font-semibold leading-snug text-[#eef3f9] lg:text-lg">
          {name}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-[#b3cde4] lg:text-sm">
          <span className="num">{formatMoney(unitPriceMinor, currency, lang)}</span>
          {unitLabel && <span className="opacity-80">· {unitLabel}</span>}
        </div>
      </div>
      <div className="num shrink-0 text-end text-lg font-bold text-[#eef3f9] lg:text-2xl">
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
      <dt className="min-w-0 truncate text-[#b3cde4]">{label}</dt>
      <dd
        className={cn(
          'num shrink-0 font-semibold',
          muted ? 'text-[#b3cde4]' : 'text-[#eef3f9]',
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
  equivalents: { USD: number; TL: number; SYP: number }
  currency: CurrencyCode
  lang: Lang
}) {
  return (
    <div>
      <div className="text-[11px] font-semibold text-[#b3cde4] lg:text-xs">{label}</div>
      <div className="mt-2 space-y-1.5">
        {CURRENCY_CODES.map((code) => (
          <div
            key={code}
            className={cn(
              'flex items-center justify-between gap-3 rounded-xl border px-2.5 py-1 lg:px-3 lg:py-1.5',
              code === currency
                ? 'border-[#b3cde4]/35 bg-[#537692]/30'
                : 'border-white/10 bg-white/[0.04]',
            )}
          >
            <span className="text-[10px] font-bold tracking-wide text-[#b3cde4] lg:text-[11px]">
              {code}
            </span>
            <span className="num text-xs font-bold text-[#eef3f9] lg:text-sm">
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
  equivalents: { USD: number; TL: number; SYP: number }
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
    <section className="thin-scroll flex min-h-0 flex-1 animate-fade-in flex-col items-center justify-center overflow-y-auto py-2 text-center">
      <div className="relative mb-4 animate-pop lg:mb-5">
        <span
          aria-hidden="true"
          className="absolute -inset-4 rounded-full bg-[#34D399]/20 blur-2xl"
        />
        <span
          aria-hidden="true"
          className="absolute inset-0 animate-ping rounded-full border-2 border-[#34D399]/30"
        />
        <span className="relative flex size-24 items-center justify-center rounded-full border border-[#34D399]/40 bg-[#34D399]/15 shadow-2xl backdrop-blur lg:size-28">
          <span className="flex size-16 items-center justify-center rounded-full bg-[#34D399] text-[#001b2e] shadow-lg lg:size-20">
            <Check aria-hidden="true" className="size-9 lg:size-12" strokeWidth={3.5} />
          </span>
        </span>
      </div>

      <h2 className="animate-slide-up font-display text-3xl font-bold leading-tight text-[#eef3f9] sm:text-4xl lg:text-5xl">
        {s.paidTitle}
      </h2>

      {receiptNo && (
        <div
          className="mt-3 inline-flex max-w-full animate-slide-up items-center gap-2 rounded-full border border-[#b3cde4]/25 bg-[#eef3f9]/[0.07] px-4 py-1.5 text-sm text-[#eef3f9] backdrop-blur lg:text-base"
          style={{ animationDelay: '60ms' }}
        >
          <ReceiptText aria-hidden="true" className="size-4 shrink-0 text-[#b3cde4]" />
          <span className="shrink-0 text-[#b3cde4]">{s.receiptLabel}</span>
          <span className="bidi-ltr num truncate font-bold">{receiptNo}</span>
        </div>
      )}

      <div
        className={cn(
          'mt-4 grid w-full animate-slide-up gap-3 lg:mt-5 lg:gap-4',
          hasChange ? 'max-w-3xl sm:grid-cols-2' : 'max-w-sm grid-cols-1',
        )}
        style={{ animationDelay: '110ms' }}
      >
        <div className="rounded-3xl border border-white/10 bg-white/[0.06] px-5 py-3.5 shadow-2xl backdrop-blur-xl lg:py-4">
          <div className="text-xs font-medium text-[#b3cde4] lg:text-sm">{s.totalPaid}</div>
          <div
            className="num mt-1 break-words font-display font-bold leading-tight text-[#eef3f9]"
            style={{ fontSize: 'clamp(1.65rem, 3.2vw, 2.5rem)' }}
          >
            {formatMoney(totalMinor, currency, lang)}
          </div>
          {countQty > 0 && (
            <div className="mt-1 text-[11px] text-[#b3cde4] lg:text-xs">
              {s.itemsCount}:{' '}
              <span className="num font-semibold">{formatQty(countQty, lang)}</span>
            </div>
          )}
        </div>
        {hasChange && changeMinor != null && (
          <div
            className="rounded-3xl border border-[#b3cde4]/30 px-5 py-3.5 shadow-2xl lg:py-4"
            style={CARD_GRADIENT}
          >
            <div className="text-xs font-medium text-[#eef3f9]/85 lg:text-sm">
              {s.changeLabel}
            </div>
            <div
              className="num mt-1 break-words font-display font-bold leading-tight text-[#eef3f9]"
              style={{ fontSize: 'clamp(1.65rem, 3.2vw, 2.5rem)' }}
            >
              {formatMoney(changeMinor, currency, lang)}
            </div>
          </div>
        )}
      </div>

      <div
        className="mt-4 flex w-full max-w-3xl animate-slide-up flex-wrap items-center justify-center gap-2"
        style={{ animationDelay: '160ms' }}
      >
        <span className="text-[11px] font-medium text-[#b3cde4] lg:text-xs">
          {s.equivalents}
        </span>
        {CURRENCY_CODES.map((code) => (
          <span
            key={code}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-3 py-1',
              code === currency
                ? 'border-[#b3cde4]/35 bg-[#537692]/30'
                : 'border-white/10 bg-white/[0.05]',
            )}
          >
            <span className="text-[10px] font-bold text-[#b3cde4]">{code}</span>
            <span className="num text-xs font-bold text-[#eef3f9] lg:text-sm">
              {formatMoney(safeNumber(equivalents[code]), code, lang)}
            </span>
          </span>
        ))}
      </div>

      <p
        className="mt-3.5 animate-slide-up text-sm text-[#b3cde4] sm:text-base lg:text-lg"
        style={{ animationDelay: '210ms' }}
      >
        {s.thankYou}
      </p>
    </section>
  )
}

export default CustomerDisplayPage

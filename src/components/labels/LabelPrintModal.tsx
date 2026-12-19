/**
 * Barcode / shelf label print modal (opened from the Products page).
 *
 * Left: searchable product list with checkboxes; selecting a product reveals
 * inline USD / TL / SYP price editors (prefilled from `defaultLabelPrices`)
 * and a copies stepper. Right: template segmented control (product / shelf),
 * label size inputs with quick presets and a live preview grid (JsBarcode
 * rendered into `<svg>` refs). Print builds the label HTML via
 * `buildLabelsPrintHtml` (detached-SVG JsBarcode output for each copy) and
 * hands it to `printLabelsHtml`.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import JsBarcode from 'jsbarcode'
import { Layers, Printer, Search, Tag } from 'lucide-react'
import { toast } from 'sonner'
import type { ProductSummary } from '../../lib/api'
import { productImageUrl } from '../../lib/api'
import {
  barcodeFormatFor,
  barcodeValueFor,
  defaultLabelPrices,
  labelProductName,
  type LabelItemInput,
  type LabelPrices,
  type LabelTemplate,
} from '../../lib/labels'
import { buildLabelsPrintHtml, printLabelsHtml } from '../../lib/printLabels'
import {
  formatMoney,
  normalizeDigits,
  parseMoneyInput,
  toMajorInput,
} from '../../lib/format'
import { useI18n } from '../../i18n'
import { tr } from '../../i18n/v2/tr'
import labelStrings from '../../i18n/v2/labels'
import { useAppStore } from '../../store/useAppStore'
import { Modal } from '../kit/Modal'
import { Button } from '../kit/Button'
import { Input } from '../kit/Input'
import { Segmented } from '../kit/Segmented'
import { cn } from '../../lib/cn'

export interface LabelPrintModalProps {
  open: boolean
  onClose: () => void
  products: ProductSummary[]
}

interface DraftItem {
  prices: { usd: string; tl: string; syp: string }
  copies: string
}

type PriceKey = 'usd' | 'tl' | 'syp'

const CURRENCY_BY_KEY: Record<PriceKey, 'USD' | 'TL' | 'SYP'> = {
  usd: 'USD',
  tl: 'TL',
  syp: 'SYP',
}

const SIZE_PRESETS: Array<{ width: number; height: number; key: 'preset4030' | 'preset5030' | 'preset6040' }> = [
  { width: 40, height: 30, key: 'preset4030' },
  { width: 50, height: 30, key: 'preset5030' },
  { width: 60, height: 40, key: 'preset6040' },
]

function parseDraftPrices(draft: DraftItem): LabelPrices | null {
  const usd = parseMoneyInput(draft.prices.usd, 'USD')
  const tl = parseMoneyInput(draft.prices.tl, 'TL')
  const syp = parseMoneyInput(draft.prices.syp, 'SYP')
  if (!Number.isFinite(usd) || !Number.isFinite(tl) || !Number.isFinite(syp)) return null
  if (usd < 0 || tl < 0 || syp < 0) return null
  return { usdMinor: usd, tlMinor: tl, sypMinor: syp }
}

function parsePriceField(value: string, key: PriceKey): number | null {
  const parsed = parseMoneyInput(value, CURRENCY_BY_KEY[key])
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function parseCopies(value: string): number | null {
  const text = normalizeDigits(value ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const n = Number(text)
  return Number.isInteger(n) && n >= 1 && n <= 99 ? n : null
}

function PricePreview({
  product,
  prices,
  copies,
  template,
  widthMm,
  heightMm,
  showCost,
  lang,
  labels,
}: {
  product: ProductSummary
  prices: LabelPrices
  copies: number
  template: LabelTemplate
  widthMm: number
  heightMm: number
  showCost: boolean
  lang: 'ar' | 'en'
  labels: ReturnType<typeof tr<typeof labelStrings.ar>>
}) {
  const svgRef = useRef<SVGSVGElement>(null)
  const barcodeValue = barcodeValueFor(product)
  const barcodeFormat = barcodeFormatFor(barcodeValue)
  const name = labelProductName(product, lang)
  const costMinor =
    typeof product.costUsdCents === 'number' && Number.isFinite(product.costUsdCents)
      ? Math.max(0, Math.trunc(product.costUsdCents))
      : 0
  const safeWidth = Number.isFinite(widthMm) && widthMm >= 20 && widthMm <= 120 ? widthMm : 40
  const safeHeight = Number.isFinite(heightMm) && heightMm >= 15 && heightMm <= 120 ? heightMm : 30

  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    svg.innerHTML = ''
    if (!barcodeValue) return
    try {
      JsBarcode(svg, barcodeValue, {
        format: barcodeFormat,
        displayValue: template === 'product',
        fontSize: 11,
        margin: 2,
        height: template === 'product' ? 30 : 20,
        width: 1.5,
        background: '#ffffff',
        lineColor: '#001b2e',
      })
    } catch {
      /* barcode omitted when the value cannot be encoded */
    }
  }, [barcodeValue, barcodeFormat, template])

  return (
    <div className="relative w-full" title={name}>
      <div
        dir={lang === 'ar' ? 'rtl' : 'ltr'}
        className={cn(
          'flex flex-col justify-between overflow-hidden rounded-lg border border-line bg-white p-1.5 text-[#001b2e] shadow-sm',
          template === 'shelf' && 'gap-0.5',
        )}
        style={{
          width: `${safeWidth * 3}px`,
          maxWidth: '100%',
          aspectRatio: `${safeWidth} / ${safeHeight}`,
        }}
      >
        <div
          className={cn(
            'font-bold leading-tight',
            template === 'product'
              ? 'line-clamp-2 text-[11px]'
              : 'truncate text-[10px]',
          )}
        >
          {name}
        </div>
        {template === 'product' ? (
          <div className="flex min-h-0 flex-col gap-0.5">
            <div className="text-[17px] font-extrabold leading-none text-brand-strong">
              {formatMoney(prices.usdMinor, 'USD', lang)}
            </div>
            <div className="flex flex-wrap items-center gap-x-1.5 text-[9px] font-semibold text-muted">
              <span>{formatMoney(prices.tlMinor, 'TL', lang)}</span>
              <span className="text-[#b3cde4]">•</span>
              <span>{formatMoney(prices.sypMinor, 'SYP', lang)}</span>
            </div>
            {showCost ? (
              <div className="text-[8px] text-muted">
                {labels.cost}: {formatMoney(costMinor, 'USD', lang)}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="flex min-h-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-1.5">
              <span className="text-[16px] font-extrabold leading-none text-brand-strong">
                {formatMoney(prices.usdMinor, 'USD', lang)}
              </span>
              <span className="text-[16px] font-extrabold leading-none text-muted">
                {formatMoney(prices.tlMinor, 'TL', lang)}
              </span>
            </div>
            <div className="truncate text-[9px] font-semibold text-muted">
              {formatMoney(prices.sypMinor, 'SYP', lang)}
            </div>
            {showCost ? (
              <div className="text-[8px] text-muted">
                {labels.cost}: {formatMoney(costMinor, 'USD', lang)}
              </div>
            ) : null}
          </div>
        )}
        {barcodeValue ? (
          <svg
            ref={svgRef}
            style={{ maxWidth: '100%', height: 'auto', display: 'block', margin: '0 auto' }}
            className={template === 'product' ? 'max-h-[36%]' : 'max-h-[28%]'}
          />
        ) : null}
      </div>
      {copies > 1 ? (
        <span className="absolute -top-1.5 -end-1.5 rounded-full bg-brand px-1.5 py-0.5 text-[10px] font-bold leading-none text-brand-ink shadow-sm">
          {labels.copiesShort.replace('{n}', String(copies))}
        </span>
      ) : null}
    </div>
  )
}

export function LabelPrintModal({ open, onClose, products }: LabelPrintModalProps) {
  const { lang } = useI18n()
  const labels = tr(labelStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const rates = useAppStore((state) => state.rates)

  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Record<number, DraftItem>>({})
  const [template, setTemplate] = useState<LabelTemplate>('product')
  const [widthMm, setWidthMm] = useState('40')
  const [heightMm, setHeightMm] = useState('30')
  const wasOpen = useRef(false)

  const safeProducts = useMemo(
    () => (Array.isArray(products) ? products : []),
    [products],
  )

  useEffect(() => {
    if (open && !wasOpen.current) {
      setSelected({})
      setSearch('')
      setTemplate('product')
      setWidthMm(String(settings?.labelWidthMm ?? 40))
      setHeightMm(String(settings?.labelHeightMm ?? 30))
    }
    wasOpen.current = open
  }, [open, settings?.labelWidthMm, settings?.labelHeightMm])

  const makeDefaults = (product: ProductSummary): DraftItem => {
    const prices = defaultLabelPrices(product, rates, settings)
    return {
      prices: {
        usd: toMajorInput(prices.usdMinor, 'USD'),
        tl: toMajorInput(prices.tlMinor, 'TL'),
        syp: toMajorInput(prices.sypMinor, 'SYP'),
      },
      copies: '1',
    }
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return safeProducts
    return safeProducts.filter((product) =>
      [product.nameAr, product.nameEn, product.sku, product.barcode].some(
        (value) => typeof value === 'string' && value.toLowerCase().includes(q),
      ),
    )
  }, [safeProducts, search])

  const toggleProduct = (product: ProductSummary) => {
    setSelected((prev) => {
      if (prev[product.id]) {
        const next = { ...prev }
        delete next[product.id]
        return next
      }
      return { ...prev, [product.id]: makeDefaults(product) }
    })
  }

  const selectAllFiltered = () => {
    setSelected((prev) => {
      const next = { ...prev }
      for (const product of filtered) {
        if (!next[product.id]) next[product.id] = makeDefaults(product)
      }
      return next
    })
  }

  const clearSelection = () => setSelected({})

  const setPriceField = (id: number, key: PriceKey, value: string) => {
    setSelected((prev) => {
      const current = prev[id]
      if (!current) return prev
      return { ...prev, [id]: { ...current, prices: { ...current.prices, [key]: value } } }
    })
  }

  const setCopiesField = (id: number, value: string) => {
    setSelected((prev) => {
      const current = prev[id]
      if (!current) return prev
      return { ...prev, [id]: { ...current, copies: value } }
    })
  }

  const selectedProducts = useMemo(
    () => safeProducts.filter((product) => selected[product.id] !== undefined),
    [safeProducts, selected],
  )

  const totalLabels = selectedProducts.reduce((sum, product) => {
    const draft = selected[product.id]
    const copies = draft ? parseCopies(draft.copies) : null
    return sum + (copies ?? 0)
  }, 0)

  const widthNum = Number(normalizeDigits(widthMm).trim())
  const heightNum = Number(normalizeDigits(heightMm).trim())
  const widthValid = Number.isFinite(widthNum) && widthNum >= 20 && widthNum <= 120
  const heightValid = Number.isFinite(heightNum) && heightNum >= 15 && heightNum <= 120

  const handlePrint = () => {
    if (selectedProducts.length === 0) {
      toast.warning(labels.emptySelection)
      return
    }
    if (!widthValid || !heightValid) {
      toast.error(labels.invalidSize)
      return
    }
    const items: LabelItemInput[] = []
    for (const product of selectedProducts) {
      const draft = selected[product.id]
      if (!draft) continue
      const prices = parseDraftPrices(draft)
      if (!prices) {
        toast.error(labels.invalidPrice)
        return
      }
      const copies = parseCopies(draft.copies)
      if (copies === null) {
        toast.error(labels.invalidCopies)
        return
      }
      items.push({ product, prices, copies, template })
    }
    if (items.length === 0) {
      toast.warning(labels.emptySelection)
      return
    }
    const roundedWidth = Math.round(widthNum * 10) / 10
    const roundedHeight = Math.round(heightNum * 10) / 10
    const storeName =
      lang === 'ar'
        ? settings?.shopNameAr || 'برهومنز'
        : settings?.shopNameEn || 'Barhomnz'
    const html = buildLabelsPrintHtml(items, {
      widthMm: roundedWidth,
      heightMm: roundedHeight,
      storeName,
      lang,
      showCost: settings?.labelShowCost === true,
      template,
    })
    const cleanup = printLabelsHtml(html, {
      widthMm: roundedWidth,
      heightMm: roundedHeight,
    })
    if (cleanup) toast.success(labels.printStarted)
    else toast.error(labels.printError)
  }

  const previewItems = selectedProducts.slice(0, 6)
  const showCost = settings?.labelShowCost === true
  const previewWidth = widthValid ? widthNum : 40
  const previewHeight = heightValid ? heightNum : 30

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={labels.title}
      description={labels.subtitle}
      icon={<Tag className="size-5" />}
      size="2xl"
      footer={
        <>
          <span className="me-auto text-[12px] text-muted">
            {labels.selectedCount.replace('{n}', String(selectedProducts.length))} ·{' '}
            {labels.labelsCount.replace('{n}', String(totalLabels))}
          </span>
          <Button variant="secondary" onClick={onClose}>
            {labels.cancel}
          </Button>
          <Button icon={<Printer className="size-4" />} onClick={handlePrint}>
            {labels.print}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.08fr)]">
        {/* Selection + per-product price editors */}
        <section className="flex min-w-0 flex-col gap-3 rounded-2xl border border-line bg-surface-2 p-3">
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={labels.searchPlaceholder}
            leading={<Search className="size-4" />}
            aria-label={labels.searchPlaceholder}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={selectAllFiltered} disabled={filtered.length === 0}>
              {labels.selectAll}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={clearSelection}
              disabled={selectedProducts.length === 0}
            >
              {labels.clearAll}
            </Button>
            <span className="ms-auto text-[11.5px] text-muted">
              {labels.selectedCount.replace('{n}', String(selectedProducts.length))}
            </span>
          </div>

          {safeProducts.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line bg-surface px-4 py-10 text-center text-[12.5px] text-muted">
              <Tag className="size-6 text-muted" />
              {labels.noProducts}
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line bg-surface px-4 py-10 text-center text-[12.5px] text-muted">
              <Search className="size-6 text-muted" />
              {labels.noResults}
            </div>
          ) : (
            <div className="thin-scroll -me-1 max-h-[380px] space-y-2 overflow-y-auto pe-1">
              {filtered.map((product) => {
                const draft = selected[product.id]
                const checked = draft !== undefined
                const defaults = checked ? null : defaultLabelPrices(product, rates, settings)
                const draftPrices = draft ? parseDraftPrices(draft) : null
                const shownPrices = draftPrices ?? defaults
                const name = labelProductName(product, lang)
                return (
                  <div
                    key={product.id}
                    className={cn(
                      'rounded-xl border bg-surface p-2.5 transition-colors',
                      checked ? 'border-brand/40 shadow-sm' : 'border-line',
                    )}
                  >
                    <label className="flex cursor-pointer items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleProduct(product)}
                        className="mt-1 size-4 shrink-0 cursor-pointer rounded"
                        style={{ accentColor: '#1d3f58' }}
                        aria-label={name}
                      />
                      {product.hasImage ? (
                        <img
                          src={productImageUrl(product.id, product.imageUpdatedAt)}
                          alt=""
                          className="size-9 shrink-0 rounded-lg object-cover"
                          loading="lazy"
                        />
                      ) : (
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
                          <Tag className="size-4" />
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-semibold text-ink">
                          {name}
                        </span>
                        <span className="block truncate text-[11px] text-muted">
                          {product.sku}
                          {product.barcode ? ` · ${product.barcode}` : ''}
                        </span>
                        {shownPrices ? (
                          <span className="mt-0.5 block text-[11px] font-medium text-brand">
                            {formatMoney(shownPrices.usdMinor, 'USD', lang)}
                            {' · '}
                            {formatMoney(shownPrices.tlMinor, 'TL', lang)}
                            {' · '}
                            {formatMoney(shownPrices.sypMinor, 'SYP', lang)}
                          </span>
                        ) : null}
                      </span>
                    </label>

                    {checked && draft ? (
                      <div className="mt-2.5 grid grid-cols-2 gap-2 border-t border-line pt-2.5 sm:grid-cols-4">
                        {(['usd', 'tl', 'syp'] as PriceKey[]).map((key) => {
                          const invalid = parsePriceField(draft.prices[key], key) === null
                          return (
                            <label key={key} className="flex min-w-0 flex-col gap-1">
                              <span className="text-[10.5px] font-medium text-muted">
                                {key === 'usd'
                                  ? labels.currencyUsd
                                  : key === 'tl'
                                    ? labels.currencyTl
                                    : labels.currencySyp}
                              </span>
                              <Input
                                value={draft.prices[key]}
                                onChange={(event) => setPriceField(product.id, key, event.target.value)}
                                inputMode="decimal"
                                dir="ltr"
                                invalid={invalid}
                                className="h-9 px-2.5 text-[12px]"
                              />
                            </label>
                          )
                        })}
                        <label className="flex min-w-0 flex-col gap-1">
                          <span className="text-[10.5px] font-medium text-muted">
                            {labels.copies}
                          </span>
                          <Input
                            value={draft.copies}
                            onChange={(event) => setCopiesField(product.id, event.target.value)}
                            inputMode="numeric"
                            dir="ltr"
                            invalid={parseCopies(draft.copies) === null}
                            className="h-9 px-2.5 text-[12px]"
                          />
                        </label>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* Template, size, preview */}
        <section className="flex min-w-0 flex-col gap-4">
          <div className="rounded-2xl border border-line bg-surface-2 p-3">
            <div className="mb-2 text-[12px] font-semibold text-ink">{labels.templateTitle}</div>
            <Segmented<LabelTemplate>
              fullWidth
              value={template}
              onChange={setTemplate}
              options={[
                {
                  value: 'product',
                  label: labels.templateProduct,
                  icon: <Tag className="size-3.5" />,
                },
                {
                  value: 'shelf',
                  label: labels.templateShelf,
                  icon: <Layers className="size-3.5" />,
                },
              ]}
            />
            <p className="mt-2 text-[11.5px] leading-5 text-muted">
              {template === 'product' ? labels.templateProductHint : labels.templateShelfHint}
            </p>
          </div>

          <div className="rounded-2xl border border-line bg-surface-2 p-3">
            <div className="mb-2 text-[12px] font-semibold text-ink">{labels.sizeTitle}</div>
            <div className="grid grid-cols-2 gap-2">
              <label className="flex min-w-0 flex-col gap-1">
                <span className="text-[10.5px] font-medium text-muted">{labels.widthMm}</span>
                <Input
                  value={widthMm}
                  onChange={(event) => setWidthMm(event.target.value)}
                  inputMode="numeric"
                  dir="ltr"
                  invalid={!widthValid}
                  className="h-9 px-2.5 text-[12px]"
                />
              </label>
              <label className="flex min-w-0 flex-col gap-1">
                <span className="text-[10.5px] font-medium text-muted">{labels.heightMm}</span>
                <Input
                  value={heightMm}
                  onChange={(event) => setHeightMm(event.target.value)}
                  inputMode="numeric"
                  dir="ltr"
                  invalid={!heightValid}
                  className="h-9 px-2.5 text-[12px]"
                />
              </label>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="text-[10.5px] text-muted">{labels.presetTitle}</span>
              {SIZE_PRESETS.map((preset) => {
                const active =
                  Math.abs(widthNum - preset.width) < 0.01 && Math.abs(heightNum - preset.height) < 0.01
                return (
                  <button
                    key={preset.key}
                    type="button"
                    onClick={() => {
                      setWidthMm(String(preset.width))
                      setHeightMm(String(preset.height))
                    }}
                    className={cn(
                      'rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors',
                      active
                        ? 'border-brand bg-brand-soft text-brand'
                        : 'border-line bg-surface text-muted hover:text-ink',
                    )}
                  >
                    {labels[preset.key]}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="rounded-2xl border border-line bg-surface-2 p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-ink">{labels.previewTitle}</span>
              <span className="text-[11px] text-muted">
                {labels.labelsCount.replace('{n}', String(totalLabels))}
              </span>
            </div>
            {previewItems.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-line bg-surface px-4 py-8 text-center text-[12px] text-muted">
                <Tag className="size-5 text-muted" />
                {labels.previewEmpty}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {previewItems.map((product) => {
                  const draft = selected[product.id]
                  if (!draft) return null
                  const prices = parseDraftPrices(draft) ?? { usdMinor: 0, tlMinor: 0, sypMinor: 0 }
                  const copies = parseCopies(draft.copies) ?? 1
                  return (
                    <PricePreview
                      key={product.id}
                      product={product}
                      prices={prices}
                      copies={copies}
                      template={template}
                      widthMm={previewWidth}
                      heightMm={previewHeight}
                      showCost={showCost}
                      lang={lang}
                      labels={labels}
                    />
                  )
                })}
              </div>
            )}
            <p className="mt-2 text-[10.5px] text-muted">{labels.previewHint}</p>
          </div>
        </section>
      </div>
    </Modal>
  )
}

export default LabelPrintModal

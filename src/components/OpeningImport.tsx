/**
 * Bulk opening stock — "فواتير أول المدة".
 *
 * Excel → clipboard → this page. The paste is parsed live, every row shows
 * whether it will create or update a product, and one button posts the whole
 * batch (one purchase receipt per supplier). No file pickers, no wizards.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useI18n } from '../i18n'
import { Badge, Button, Icon } from './ui'
import {
  newClientRequestId,
  openingImportApi,
  productsApi,
  type OpeningImportResult,
  type ProductSummary,
} from '../lib/api'
import { formatUsdCents } from '../lib/format'
import {
  OPENING_TEMPLATE_HEADER,
  parseOpeningTable,
  type OpeningError,
} from '../lib/openingImport'

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

const ERROR_KEYS: Record<OpeningError, 'errSupplier' | 'errName' | 'errQty' | 'errCost' | 'errPrice'> = {
  supplier: 'errSupplier',
  name: 'errName',
  qty: 'errQty',
  cost: 'errCost',
  price: 'errPrice',
}

export function OpeningImport({
  onClose,
  onImported,
}: {
  onClose: () => void
  onImported: () => void
}) {
  const { t, lang } = useI18n()
  const [text, setText] = useState('')
  const [products, setProducts] = useState<ProductSummary[]>([])
  const [invoiceRef, setInvoiceRef] = useState('')
  const [note, setNote] = useState('')
  const [clientRequestId, setClientRequestId] = useState(() => newClientRequestId())
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [result, setResult] = useState<OpeningImportResult | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    void productsApi
      .list()
      .then(setProducts)
      .catch(() => setProducts([]))
  }, [])

  const parsed = useMemo(() => parseOpeningTable(text), [text])

  const productsBySku = useMemo(() => {
    const map = new Map<string, ProductSummary>()
    for (const product of products) map.set(product.sku.toLowerCase(), product)
    return map
  }, [products])

  const rows = useMemo(
    () =>
      parsed.rows.map((row) => {
        const existing = row.sku ? productsBySku.get(row.sku.toLowerCase()) : undefined
        return { row, existing }
      }),
    [parsed.rows, productsBySku],
  )

  const invalidCount = rows.filter(({ row }) => row.errors.length > 0).length
  const newCount = rows.filter(({ row, existing }) => row.errors.length === 0 && !existing).length
  const updateCount = rows.filter(({ existing }) => Boolean(existing)).length
  const lineCount = rows.filter(({ row }) => row.errors.length === 0).length
  const totalCents = rows.reduce(
    (sum, { row }) =>
      row.errors.length === 0 && row.qty !== null && row.unitCostUsdCents !== null
        ? sum + row.qty * row.unitCostUsdCents
        : sum,
    0,
  )

  const canImport = lineCount > 0 && invalidCount === 0 && !submitting

  const copyHeader = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(OPENING_TEMPLATE_HEADER)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard blocked: the header is visible in the placeholder anyway.
    }
  }, [])

  async function handleImport() {
    if (!canImport) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const payload = rows
        .filter(({ row }) => row.errors.length === 0)
        .map(({ row }) => ({
          supplier: row.supplier,
          category: row.category,
          sku: row.sku,
          nameAr: row.nameAr,
          nameEn: row.nameEn,
          unit: row.unit,
          qty: row.qty as number,
          unitCostUsdCents: row.unitCostUsdCents as number,
          ...(row.priceUsdCents === null ? {} : { priceUsdCents: row.priceUsdCents }),
        }))

      const response = await openingImportApi.create({
        clientRequestId,
        invoiceRef: invoiceRef.trim() || null,
        note: note.trim() || null,
        rows: payload,
      })
      setResult(response)
      setText('')
      onImported()
      // Refresh the catalog so a second batch sees the products this one
      // just created (otherwise every row would still read "New").
      void productsApi
        .list()
        .then(setProducts)
        .catch(() => {})
    } catch {
      setSubmitError(t.opening.errSubmit)
      // The retry keeps the same key: already-posted invoices replay, never
      // duplicate, so a network blip cannot double the opening stock.
      setClientRequestId((current) => current || newClientRequestId())
    } finally {
      setSubmitting(false)
    }
  }

  if (result) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-4 p-4 lg:p-6">
        <section className="space-y-4 rounded-xl border border-border bg-card p-6 shadow-sm">
          <div className="flex items-start gap-3">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-600/20">
              <Icon name="purchases" className="h-5 w-5" />
            </span>
            <div>
              <h1 className="text-lg font-semibold text-ink">{t.opening.successTitle}</h1>
              <p className="mt-1 text-sm text-slate-600">{t.opening.successBody}</p>
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: t.opening.statProducts, value: result.productsCreated },
              { label: t.opening.statSuppliers, value: result.suppliersCreated },
              { label: t.opening.statCategories, value: result.categoriesCreated },
              { label: t.opening.statLines, value: result.lines },
            ].map((stat) => (
              <div key={stat.label} className="rounded-lg border border-border bg-canvas/50 px-3 py-2">
                <dt className="text-[11px] uppercase tracking-wide text-slate-500">{stat.label}</dt>
                <dd className="text-lg font-semibold tabular-nums text-ink">{stat.value}</dd>
              </div>
            ))}
          </dl>

          <div className="flex items-center justify-between border-t border-border pt-3">
            <p className="text-sm text-slate-600">{t.opening.totalImported}</p>
            <p className="text-base font-semibold tabular-nums text-ink">
              {formatUsdCents(result.totalCostUsdCents, lang)}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              {t.opening.backToPurchases}
            </Button>
            <Button
              onClick={() => {
                setResult(null)
                setClientRequestId(newClientRequestId())
              }}
            >
              {t.opening.importAnother}
            </Button>
          </div>
        </section>
      </div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 p-4 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" className="px-2.5 py-1.5 text-sm" onClick={onClose}>
          <Icon name={lang === 'ar' ? 'chevron-right' : 'chevron-left'} className="h-4 w-4" />
          {t.opening.backToPurchases}
        </Button>
        <p className="text-xs text-slate-400">{t.opening.title}</p>
      </div>

      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h1 className="text-base font-semibold text-ink">{t.opening.pasteTitle}</h1>
            <p className="mt-0.5 text-sm text-slate-500">{t.opening.pasteHint}</p>
          </div>
          <Button variant="secondary" className="px-3 py-1.5 text-xs" onClick={() => void copyHeader()}>
            {copied ? t.opening.copied : t.opening.copyHeader}
          </Button>
        </div>

        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={8}
          dir="ltr"
          spellCheck={false}
          placeholder={t.opening.pastePlaceholder}
          className={`${INPUT_CLASS} min-h-40 resize-y font-mono text-xs leading-relaxed`}
        />

        <p className="text-xs leading-relaxed text-slate-500">{t.opening.columnsHint}</p>
      </section>

      {parsed.rows.length > 0 ? (
        <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">{t.opening.previewTitle}</h2>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone="neutral">
                {t.opening.statLines} {rows.length}
              </Badge>
              <Badge tone="success">
                {t.opening.statusNew} {newCount}
              </Badge>
              <Badge tone="warning">
                {t.opening.statusUpdate} {updateCount}
              </Badge>
              {invalidCount > 0 ? (
                <Badge tone="danger">
                  {t.opening.statusError} {invalidCount}
                </Badge>
              ) : null}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[46rem] text-sm">
              <thead className="bg-canvas/60 text-[11px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" className="px-2 py-2 text-start font-medium">#</th>
                  <th scope="col" className="px-2 py-2 text-start font-medium">{t.purchases.supplier}</th>
                  <th scope="col" className="px-2 py-2 text-start font-medium">{t.opening.colProduct}</th>
                  <th scope="col" className="px-2 py-2 text-start font-medium">{t.opening.colSku}</th>
                  <th scope="col" className="px-2 py-2 text-end font-medium">{t.purchases.qty}</th>
                  <th scope="col" className="px-2 py-2 text-end font-medium">{t.purchases.unitCost}</th>
                  <th scope="col" className="px-2 py-2 text-end font-medium">{t.purchases.lineTotal}</th>
                  <th scope="col" className="px-2 py-2 text-start font-medium">{t.opening.colStatus}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map(({ row, existing }) => {
                  const name =
                    (lang === 'ar' ? row.nameAr : row.nameEn) ||
                    row.nameAr ||
                    row.nameEn ||
                    '—'
                  const failed = row.errors.length > 0
                  return (
                    <tr key={row.line} className={failed ? 'bg-rose-50/60' : undefined}>
                      <td className="px-2 py-2 text-xs tabular-nums text-slate-400">{row.line}</td>
                      <td className="px-2 py-2 text-slate-700">{row.supplier || '—'}</td>
                      <td className="px-2 py-2">
                        <p className="font-medium text-ink">{name}</p>
                        <p className="text-[11px] text-slate-400">
                          {[row.category, row.unit !== 'piece' ? row.unit : null]
                            .filter(Boolean)
                            .join(' · ') || '—'}
                        </p>
                      </td>
                      <td className="px-2 py-2 font-mono text-[11px] text-slate-500">
                        {row.sku ?? t.opening.autoSku}
                      </td>
                      <td className="px-2 py-2 text-end tabular-nums text-slate-700">
                        {row.qty ?? '—'}
                      </td>
                      <td className="px-2 py-2 text-end tabular-nums text-slate-700">
                        {row.unitCostUsdCents === null
                          ? '—'
                          : formatUsdCents(row.unitCostUsdCents, lang)}
                      </td>
                      <td className="px-2 py-2 text-end font-medium tabular-nums text-ink">
                        {row.qty !== null && row.unitCostUsdCents !== null
                          ? formatUsdCents(row.qty * row.unitCostUsdCents, lang)
                          : '—'}
                      </td>
                      <td className="px-2 py-2">
                        {failed ? (
                          <span className="text-xs font-medium text-rose-600">
                            {row.errors.map((error) => t.opening[ERROR_KEYS[error]]).join(' · ')}
                          </span>
                        ) : existing ? (
                          <Badge tone="warning">{t.opening.statusUpdate}</Badge>
                        ) : (
                          <Badge tone="success">{t.opening.statusNew}</Badge>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {parsed.extraCells > 0 ? (
            <p className="text-xs text-amber-700">{t.opening.extraCellsHint}</p>
          ) : null}
        </section>
      ) : null}

      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-sm">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="opening-invoice" className="text-xs font-medium text-slate-600">
              {t.purchases.invoiceRef}
            </label>
            <input
              id="opening-invoice"
              value={invoiceRef}
              onChange={(event) => setInvoiceRef(event.target.value)}
              placeholder={t.purchases.invoiceRefPlaceholder}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="opening-note" className="text-xs font-medium text-slate-600">
              {t.purchases.note}
            </label>
            <input
              id="opening-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={t.purchases.notePlaceholder}
              className={INPUT_CLASS}
            />
          </div>
        </div>

        {submitError ? (
          <p role="alert" className="text-sm text-rose-600">
            {submitError}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          <div className="text-sm">
            <span className="text-slate-500">{t.purchases.total}: </span>
            <span className="font-semibold tabular-nums text-ink">
              {formatUsdCents(totalCents, lang)}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {invalidCount > 0 ? (
              <span className="text-xs text-rose-600">{t.opening.fixErrorsHint}</span>
            ) : null}
            <Button onClick={() => void handleImport()} disabled={!canImport}>
              {submitting ? t.opening.submitting : t.opening.submit}
            </Button>
          </div>
        </div>
      </section>
    </div>
  )
}

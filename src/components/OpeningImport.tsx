/**
 * Bulk opening stock — "فواتير أول المدة".
 *
 * Excel → clipboard → this page. The paste is parsed live, every row shows
 * whether it will create or update a product, and one button posts the whole
 * batch (one purchase receipt per supplier). No file pickers, no wizards.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Truck } from 'lucide-react'
import { useI18n } from '../i18n'
import { Badge, Button } from './kit'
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
  'h-10 w-full rounded-control border border-line bg-surface px-3 text-sm text-ink outline-none transition-colors duration-150 placeholder:text-muted hover:border-line-strong focus:border-accent focus:ring-2 focus:ring-accent/25 disabled:cursor-not-allowed disabled:border-line disabled:bg-surface-2 disabled:text-muted disabled:opacity-60'

const ERROR_KEYS: Record<OpeningError, 'errSupplier' | 'errName' | 'errQty' | 'errCost'> = {
  supplier: 'errSupplier',
  name: 'errName',
  qty: 'errQty',
  cost: 'errCost',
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

  const normalizeName = (value: string | null | undefined): string | null => {
    if (!value) return null
    const cleaned = value.trim().replace(/\s+/g, ' ').toLowerCase()
    return cleaned === '' ? null : cleaned
  }

  const productsBySku = useMemo(() => {
    const map = new Map<string, ProductSummary>()
    for (const product of products) map.set(product.sku.toLowerCase(), product)
    return map
  }, [products])

  const productsByName = useMemo(() => {
    const map = new Map<string, ProductSummary>()
    for (const product of products) {
      const ar = normalizeName(product.nameAr)
      const en = normalizeName(product.nameEn)
      if (ar) map.set(ar, product)
      if (en) map.set(en, product)
    }
    return map
  }, [products])

  const rows = useMemo(() => {
    const seenBatchSku = new Map<string, number>()
    const seenBatchName = new Map<string, number>()
    const maxCostByKey = new Map<string, number>()

    const firstPass = parsed.rows.map((row) => {
      const skuKey = row.sku ? row.sku.toLowerCase() : null
      const arKey = normalizeName(row.nameAr)
      const enKey = normalizeName(row.nameEn)

      const existing =
        (skuKey ? productsBySku.get(skuKey) : undefined) ??
        (arKey ? productsByName.get(arKey) : undefined) ??
        (enKey ? productsByName.get(enKey) : undefined)

      let mergedInBatch = false
      let groupKey: string
      if (existing) {
        groupKey = `id:${existing.id}`
      } else {
        const existingBatchIdx =
          (skuKey ? seenBatchSku.get(skuKey) : undefined) ??
          (arKey ? seenBatchName.get(arKey) : undefined) ??
          (enKey ? seenBatchName.get(enKey) : undefined)
        if (existingBatchIdx !== undefined) {
          mergedInBatch = true
          groupKey = `batch:${existingBatchIdx}`
        } else {
          groupKey = `batch:${row.line}`
          if (skuKey) seenBatchSku.set(skuKey, row.line)
          if (arKey) seenBatchName.set(arKey, row.line)
          if (enKey) seenBatchName.set(enKey, row.line)
        }
      }

      if (row.errors.length === 0 && row.unitCostUsdCents !== null) {
        const prior = maxCostByKey.get(groupKey) ?? existing?.costUsdCents ?? 0
        maxCostByKey.set(groupKey, Math.max(prior, row.unitCostUsdCents))
      }

      return { row, existing, mergedInBatch, groupKey }
    })

    return firstPass.map((entry) => ({
      ...entry,
      highestCostUsdCents: maxCostByKey.get(entry.groupKey) ?? entry.row.unitCostUsdCents,
    }))
  }, [parsed.rows, productsBySku, productsByName])

  const invalidCount = rows.filter(({ row }) => row.errors.length > 0).length
  const newCount = rows.filter(
    ({ row, existing, mergedInBatch }) => row.errors.length === 0 && !existing && !mergedInBatch,
  ).length
  const updateCount = rows.filter(
    ({ row, existing, mergedInBatch }) =>
      row.errors.length === 0 && (Boolean(existing) || mergedInBatch),
  ).length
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
        <section className="space-y-4 rounded-card border border-line bg-surface p-6">
          <div className="flex items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-control bg-success-soft text-success">
              <Truck className="size-4" aria-hidden="true" />
            </span>
            <div>
              <h1 className="text-base font-semibold text-ink">{t.opening.successTitle}</h1>
              <p className="mt-1 text-sm text-muted">{t.opening.successBody}</p>
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: t.opening.statProducts, value: result.productsCreated },
              { label: t.opening.statSuppliers, value: result.suppliersCreated },
              { label: t.opening.statCategories, value: result.categoriesCreated },
              { label: t.opening.statLines, value: result.lines },
            ].map((stat) => (
              <div key={stat.label} className="rounded-control border border-line bg-surface-2/60 px-3 py-2">
                <dt className="text-xs text-muted">{stat.label}</dt>
                <dd className="text-base font-semibold tabular-nums text-ink">{stat.value}</dd>
              </div>
            ))}
          </dl>

          <div className="flex items-center justify-between border-t border-line pt-3">
            <p className="text-sm text-muted">{t.opening.totalImported}</p>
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
        <Button variant="ghost" className="px-3" onClick={onClose}>
          {lang === 'ar' ? (
            <ChevronRight className="size-4" aria-hidden="true" />
          ) : (
            <ChevronLeft className="size-4" aria-hidden="true" />
          )}
          {t.opening.backToPurchases}
        </Button>
        <p className="text-xs text-muted">{t.opening.title}</p>
      </div>

      <section className="space-y-3 rounded-card border border-line bg-surface p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h1 className="text-base font-semibold text-ink">{t.opening.pasteTitle}</h1>
            <p className="mt-1 text-sm text-muted">{t.opening.pasteHint}</p>
          </div>
          <Button variant="secondary" className="h-8 px-3 text-xs" onClick={() => void copyHeader()}>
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
          className={`${INPUT_CLASS} min-h-40 resize-y font-mono text-xs `}
        />

        <p className="text-xs text-muted">{t.opening.columnsHint}</p>
      </section>

      {parsed.rows.length > 0 ? (
        <section className="space-y-3 rounded-card border border-line bg-surface p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">{t.opening.previewTitle}</h2>
            <div className="flex flex-wrap items-center gap-2">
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
              <thead>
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
              <tbody>
                {rows.map(({ row, existing, mergedInBatch, highestCostUsdCents }) => {
                  const name =
                    (lang === 'ar' ? row.nameAr : row.nameEn) ||
                    row.nameAr ||
                    row.nameEn ||
                    '—'
                  const failed = row.errors.length > 0
                  const showHigherBase =
                    !failed &&
                    highestCostUsdCents !== null &&
                    row.unitCostUsdCents !== null &&
                    highestCostUsdCents > row.unitCostUsdCents
                  return (
                    <tr key={row.line} className={failed ? 'bg-danger-soft' : undefined}>
                      <td className="px-2 py-2 text-xs tabular-nums text-muted">{row.line}</td>
                      <td className="px-2 py-2 text-ink">{row.supplier || '—'}</td>
                      <td className="px-2 py-2">
                        <p className="font-medium text-ink">{name}</p>
                        <p className="text-xs text-muted">
                          {[row.category, row.unit !== 'piece' ? row.unit : null]
                            .filter(Boolean)
                            .join(' · ') || '—'}
                        </p>
                      </td>
                      <td className="px-2 py-2 font-mono text-xs text-muted">
                        {existing?.sku ?? row.sku ?? t.opening.autoSku}
                      </td>
                      <td className="px-2 py-2 text-end tabular-nums text-ink">
                        {row.qty ?? '—'}
                      </td>
                      <td className="px-2 py-2 text-end tabular-nums text-ink">
                        <div>
                          {row.unitCostUsdCents === null
                            ? '—'
                            : formatUsdCents(row.unitCostUsdCents, lang)}
                        </div>
                        {showHigherBase ? (
                          <div className="text-[11px] text-warning">
                            {lang === 'ar' ? 'رأس المال: ' : 'Base: '}
                            {formatUsdCents(highestCostUsdCents, lang)}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-2 py-2 text-end font-medium tabular-nums text-ink">
                        {row.qty !== null && row.unitCostUsdCents !== null
                          ? formatUsdCents(row.qty * row.unitCostUsdCents, lang)
                          : '—'}
                      </td>
                      <td className="px-2 py-2">
                        {failed ? (
                          <span className="text-xs font-medium text-danger">
                            {row.errors.map((error) => t.opening[ERROR_KEYS[error]]).join(' · ')}
                          </span>
                        ) : existing || mergedInBatch ? (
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
            <p className="text-xs text-warning">{t.opening.extraCellsHint}</p>
          ) : null}
        </section>
      ) : null}

      <section className="space-y-3 rounded-card border border-line bg-surface p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor="opening-invoice" className="text-xs font-medium text-muted">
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
          <div className="space-y-2">
            <label htmlFor="opening-note" className="text-xs font-medium text-muted">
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
          <p role="alert" className="text-sm text-danger">
            {submitError}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <div className="text-sm">
            <span className="text-muted">{t.purchases.total}: </span>
            <span className="font-semibold tabular-nums text-ink">
              {formatUsdCents(totalCents, lang)}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {invalidCount > 0 ? (
              <span className="text-xs text-danger">{t.opening.fixErrorsHint}</span>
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

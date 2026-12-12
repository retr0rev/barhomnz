/**
 * Full receipt view for one purchase (opening stock, supplier deliveries).
 *
 * Opened from the receipt list on the Purchases page; every field the API
 * returns is shown (supplier, invoice ref, date, actor, note, per-line cost
 * and totals) in a print-clean, RTL-safe layout.
 */
import type { PurchaseDto } from '../lib/api'
import { formatUsdCents } from '../lib/format'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { Badge, Button, Icon } from './ui'

const DATE_LOCALES: Record<Lang, string> = {
  en: 'en-US',
  ar: 'ar-SY-u-nu-latn',
}

function displayName(
  named: { nameEn: string | null; nameAr: string | null },
  lang: Lang,
  fallback: string,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary || secondary || fallback
}

function formatTimestamp(value: string, lang: Lang): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(DATE_LOCALES[lang], {
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(date)
}

function MetaTile({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="rounded-lg border border-border bg-canvas/50 px-3 py-2">
      <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className={`mt-0.5 truncate text-sm text-ink ${mono ? 'font-mono' : ''}`} title={value}>
        {value}
      </p>
    </div>
  )
}

export function PurchaseDetail({ purchase, onBack }: { purchase: PurchaseDto; onBack: () => void }) {
  const { t, lang } = useI18n()

  const totalQty = purchase.lines.reduce((sum, line) => sum + line.qty, 0)
  // Hint the direction the back chevron should point in (mirrored in AR).
  const backIcon = lang === 'ar' ? 'chevron-right' : 'chevron-left'

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-4 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" className="px-2.5 py-1.5 text-sm" onClick={onBack}>
          <Icon name={backIcon} className="h-4 w-4" />
          {t.purchases.backToList}
        </Button>
        <span className="text-xs text-slate-400">{t.purchases.receiptDetail}</span>
      </div>

      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border p-5">
          <div className="flex min-w-0 items-start gap-3">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary ring-1 ring-inset ring-primary/20">
              <Icon name="purchases" className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold text-ink">{purchase.supplierName}</h1>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <Badge tone="neutral">
                  {t.purchases.receiptNo} {purchase.id}
                </Badge>
                {purchase.invoiceRef ? (
                  <Badge tone="neutral">
                    {t.purchases.invoice} {purchase.invoiceRef}
                  </Badge>
                ) : null}
                <Badge tone="success">{formatTimestamp(purchase.receivedAt, lang)}</Badge>
              </div>
            </div>
          </div>
          <div className="text-end">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
              {t.purchases.total}
            </p>
            <p className="text-2xl font-semibold tabular-nums text-ink">
              {formatUsdCents(purchase.totalCostUsdCents, lang)}
            </p>
          </div>
        </header>

        <div className="grid gap-2 p-4 sm:grid-cols-3">
          <MetaTile label={t.purchases.supplier} value={purchase.supplierName} />
          <MetaTile
            label={t.purchases.invoiceRef}
            value={purchase.invoiceRef ?? '—'}
            mono={Boolean(purchase.invoiceRef)}
          />
          <MetaTile label={t.purchases.actor} value={purchase.actor ?? '—'} />
        </div>

        <div className="border-t border-border">
          <table className="w-full text-sm">
            <thead className="bg-canvas/60 text-[11px] uppercase tracking-wide text-slate-500">
              <tr>
                <th scope="col" className="px-4 py-2 text-start font-medium">
                  {t.purchases.product}
                </th>
                <th scope="col" className="px-3 py-2 text-end font-medium">
                  {t.purchases.qty}
                </th>
                <th scope="col" className="px-3 py-2 text-end font-medium">
                  {t.purchases.unitCost}
                </th>
                <th scope="col" className="px-4 py-2 text-end font-medium">
                  {t.purchases.lineTotal}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {purchase.lines.map((line) => (
                <tr key={line.productId} className="transition-colors hover:bg-canvas/50">
                  <td className="px-4 py-2.5">
                    <p className="font-medium text-ink">
                      {displayName(line, lang, line.sku)}
                    </p>
                    <p className="font-mono text-[11px] text-slate-400">{line.sku}</p>
                  </td>
                  <td className="px-3 py-2.5 text-end tabular-nums text-slate-700">{line.qty}</td>
                  <td className="px-3 py-2.5 text-end tabular-nums text-slate-700">
                    {formatUsdCents(line.unitCostUsdCents, lang)}
                  </td>
                  <td className="px-4 py-2.5 text-end font-medium tabular-nums text-ink">
                    {formatUsdCents(line.lineTotalUsdCents, lang)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-border bg-canvas/60">
                <td className="px-4 py-3 text-xs text-slate-500" colSpan={2}>
                  {t.purchases.linesLabel}: {purchase.lines.length} · {t.purchases.qty}: {totalQty}
                </td>
                <td className="px-3 py-3 text-end text-sm font-semibold text-ink">
                  {t.purchases.total}
                </td>
                <td className="px-4 py-3 text-end text-base font-semibold tabular-nums text-ink">
                  {formatUsdCents(purchase.totalCostUsdCents, lang)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        {purchase.note ? (
          <div className="border-t border-border p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
              {t.purchases.note}
            </p>
            <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-slate-700">
              {purchase.note}
            </p>
          </div>
        ) : null}
      </section>
    </div>
  )
}

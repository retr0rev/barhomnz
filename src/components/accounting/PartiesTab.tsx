import { useState, type ReactNode } from 'react'
import { FileText, Info, RefreshCw, ScrollText, Truck, Users } from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  customersApi,
  suppliersApi,
  type PartiesReportDto,
  type PartyBalanceDto,
} from '../../lib/api'
import { formatBusinessDate } from '../../lib/format'
import type { Lang } from '../../i18n/en'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { Badge, Button, Card, CardHeader, EmptyState, Modal, Skeleton } from '../kit'
import { PartyStatementView } from './PartyStatementView'
import {
  accountingErrorText,
  firstOfMonthIso,
  formatUsd,
  LoadErrorCard,
  RefreshErrorBanner,
  todayIso,
  useAsyncData,
  type AccountingStrings,
} from './shared'

function PartyTable({
  title,
  subtitle,
  rows,
  totalCents,
  totalLabel,
  emptyTitle,
  emptyDescription,
  icon,
  lang,
  s,
  partyKind,
  statementLookupPending,
  onViewJournal,
  onViewStatement,
}: {
  title: string
  subtitle: string
  rows: PartyBalanceDto[]
  totalCents: number
  totalLabel: string
  emptyTitle: string
  emptyDescription: string
  icon: ReactNode
  lang: Lang
  s: AccountingStrings
  partyKind: 'customer' | 'supplier'
  statementLookupPending: boolean
  onViewJournal: (partyName: string) => void
  onViewStatement: (partyName: string, partyType: 'customer' | 'supplier') => void
}) {
  const debitTotal = rows.reduce((sum, row) => sum + row.debitUsdCents, 0)
  const creditTotal = rows.reduce((sum, row) => sum + row.creditUsdCents, 0)
  return (
    <Card className="overflow-hidden">
      <div className="border-b border-line px-4 py-4 sm:px-5">
        <CardHeader
          title={title}
          subtitle={subtitle}
          icon={icon}
          action={
            <div className="text-end">
              <p className="text-[11px] text-muted">{totalLabel}</p>
              <p className="num mt-0.5 whitespace-nowrap font-display text-[16px] font-semibold leading-6 text-ink">
                {formatUsd(totalCents, lang)}
              </p>
            </div>
          }
        />
      </div>
      {rows.length === 0 ? (
        <EmptyState
          compact
          icon={icon}
          title={emptyTitle}
          description={emptyDescription}
        />
      ) : (
        <div className="thin-scroll overflow-x-auto">
          <table className="w-full min-w-[500px] text-start text-sm">
            <thead>
              <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                  {s.parties.thParty}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.parties.thDebit}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.parties.thCredit}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.parties.thBalance}
                </th>
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                  {s.parties.thActions}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => {
                const partyName = row.partyName?.trim() ?? ''
                const display = partyName || s.parties.unnamed
                return (
                  <tr
                    key={`${partyName}-${index}`}
                    className="border-t border-line/70 align-middle transition-colors hover:bg-surface-2/50"
                  >
                    <td className="px-4 py-3 align-middle">
                      <span
                        className={
                          'text-[12.5px] ' +
                          (partyName ? 'font-medium text-ink' : 'text-muted')
                        }
                      >
                        {display}
                      </span>
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3 text-end align-middle text-[12.5px] text-ink">
                      {formatUsd(row.debitUsdCents, lang)}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3 text-end align-middle text-[12.5px] text-ink">
                      {formatUsd(row.creditUsdCents, lang)}
                    </td>
                    <td
                      className={
                        'num whitespace-nowrap px-3 py-3 text-end align-middle text-[12.5px] font-semibold ' +
                        (row.balanceUsdCents === 0
                          ? 'text-muted'
                          : row.balanceUsdCents < 0
                            ? 'text-danger'
                            : 'text-ink')
                      }
                    >
                      {formatUsd(row.balanceUsdCents, lang)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-end align-middle">
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={fill(s.parties.statementAria, { name: display })}
                          title={
                            partyName ? s.parties.statementAction : s.parties.unnamed
                          }
                          disabled={!partyName || statementLookupPending}
                          onClick={() => onViewStatement(partyName, partyKind)}
                        >
                          <FileText className="size-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={fill(s.parties.viewEntriesAria, { name: display })}
                          title={partyName ? s.parties.viewEntries : s.parties.unnamed}
                          disabled={!partyName}
                          onClick={() => onViewJournal(partyName)}
                        >
                          <ScrollText className="size-4" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-line bg-surface-2/60">
                <td className="px-4 py-2.5 text-[12px] font-semibold text-ink">
                  {s.common.totals}
                </td>
                <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                  {formatUsd(debitTotal, lang)}
                </td>
                <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                  {formatUsd(creditTotal, lang)}
                </td>
                <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                  {formatUsd(totalCents, lang)}
                </td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </Card>
  )
}

export function PartiesTab({
  onViewJournal,
}: {
  onViewJournal: (partyName: string) => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)

  const { data, loading, error, reload } = useAsyncData<PartiesReportDto>(
    () => accountingApi.reports.parties(),
    [],
  )
  const showSkeleton = loading && data === null
  const fatalError = error !== null && data === null

  const [statementTarget, setStatementTarget] = useState<{
    partyType: 'customer' | 'supplier'
    partyId: number
    name: string
  } | null>(null)
  const [statementLookupPending, setStatementLookupPending] = useState(false)

  async function handleViewStatement(
    partyName: string,
    partyType: 'customer' | 'supplier',
  ) {
    const trimmed = partyName.trim()
    if (!trimmed || statementLookupPending) return
    setStatementLookupPending(true)
    try {
      const normalized = trimmed.toLowerCase()
      if (partyType === 'customer') {
        const rows = await customersApi.list()
        const match = rows.find(
          (customer) => customer.name.trim().toLowerCase() === normalized,
        )
        if (!match) {
          toast.error(fill(s.parties.statementNoMatchCustomers, { name: trimmed }))
          return
        }
        setStatementTarget({ partyType: 'customer', partyId: match.id, name: match.name })
      } else {
        const rows = await suppliersApi.list(true)
        const match = rows.find(
          (supplier) => supplier.name.trim().toLowerCase() === normalized,
        )
        if (!match) {
          toast.error(fill(s.parties.statementNoMatchSuppliers, { name: trimmed }))
          return
        }
        setStatementTarget({ partyType: 'supplier', partyId: match.id, name: match.name })
      }
    } catch {
      toast.error(s.parties.statementLookupError)
    } finally {
      setStatementLookupPending(false)
    }
  }

  return (
    <div className="space-y-4">
      {error !== null && data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : null}

      <div
        role="note"
        className="flex items-start gap-3 rounded-2xl border border-brand/30 bg-brand-soft px-4 py-3"
      >
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface/80 text-brand">
          <Info className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold text-ink">{s.parties.hintTitle}</p>
          <p className="mt-0.5 text-[12.5px] leading-6 text-ink/75">
            {s.parties.hintBody}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={s.parties.refreshAria}
          title={s.common.refresh}
          onClick={() => void reload()}
          className="shrink-0 text-brand"
        >
          <RefreshCw className={'size-4' + (loading ? ' animate-spin' : '')} />
        </Button>
      </div>

      {showSkeleton ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {[0, 1].map((i) => (
            <Card key={i} className="p-4 sm:p-5">
              <div className="flex items-center justify-between gap-3">
                <Skeleton className="h-6 w-44" />
                <Skeleton className="h-8 w-28" />
              </div>
              <div className="mt-4 space-y-2.5">
                {[0, 1, 2, 3].map((row) => (
                  <Skeleton key={row} className="h-11 rounded-xl" />
                ))}
              </div>
            </Card>
          ))}
        </div>
      ) : fatalError ? (
        <LoadErrorCard
          title={s.parties.loadErrorTitle}
          description={accountingErrorText(error, s, s.parties.loadErrorDescription)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : data === null ? null : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12px] text-muted">
              {fill(s.parties.asOf, { date: formatBusinessDate(data.asOf, lang) })}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone="info" className="num">
                {fill(s.parties.countBadge, { count: data.customers.length })}
              </Badge>
              <Badge tone="warning" className="num">
                {fill(s.parties.countBadge, { count: data.suppliers.length })}
              </Badge>
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <PartyTable
              title={s.parties.customersTitle}
              subtitle={s.parties.customersSubtitle}
              rows={data.customers}
              totalCents={data.totalReceivableUsdCents}
              totalLabel={s.parties.totalReceivable}
              emptyTitle={s.parties.customersEmpty}
              emptyDescription={s.parties.customersEmptyDesc}
              icon={<Users className="size-5" />}
              lang={lang}
              s={s}
              partyKind="customer"
              statementLookupPending={statementLookupPending}
              onViewJournal={onViewJournal}
              onViewStatement={(name, type) => void handleViewStatement(name, type)}
            />
            <PartyTable
              title={s.parties.suppliersTitle}
              subtitle={s.parties.suppliersSubtitle}
              rows={data.suppliers}
              totalCents={data.totalPayableUsdCents}
              totalLabel={s.parties.totalPayable}
              emptyTitle={s.parties.suppliersEmpty}
              emptyDescription={s.parties.suppliersEmptyDesc}
              icon={<Truck className="size-5" />}
              lang={lang}
              s={s}
              partyKind="supplier"
              statementLookupPending={statementLookupPending}
              onViewJournal={onViewJournal}
              onViewStatement={(name, type) => void handleViewStatement(name, type)}
            />
          </div>
        </>
      )}

      {statementTarget ? (
        <Modal
          open
          onClose={() => setStatementTarget(null)}
          size="3xl"
          title={fill(s.parties.statementTitle, { name: statementTarget.name })}
          description={
            statementTarget.partyType === 'customer'
              ? s.statement.customerLabel
              : s.statement.supplierLabel
          }
          icon={<FileText className="size-5" />}
          closeLabel={s.parties.statementModalClose}
          footer={
            <Button variant="secondary" onClick={() => setStatementTarget(null)}>
              {s.parties.statementModalClose}
            </Button>
          }
        >
          <PartyStatementView
            partyType={statementTarget.partyType}
            partyId={statementTarget.partyId}
            from={firstOfMonthIso()}
            to={todayIso()}
          />
        </Modal>
      ) : null}
    </div>
  )
}

export default PartiesTab

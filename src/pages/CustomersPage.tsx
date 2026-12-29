/**
 * Customers page (Barhomnz 4.1) — customer directory, balances, credit-sale
 * receivables, debt collection and detailed account statements.
 *
 * Route `customers` (permission `sales_view`). Balance display follows the
 * server ledger rule: when AR journal activity exists (`hasLedgerActivity`)
 * the ledger balance is authoritative, otherwise the legacy stored balance.
 */
import { useMemo, useState } from 'react'
import {
  HandCoins,
  MessageCircle,
  Pencil,
  Plus,
  ReceiptText,
  RefreshCw,
  ScrollText,
  Search,
  Trash2,
  TriangleAlert,
  UserRound,
  Users,
  Wallet,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  ApiRequestError,
  customersApi,
  type CustomerDto,
  type SupplierDto,
} from '../lib/api'
import { apiErrorText } from '../lib/cartV2'
import { cn } from '../lib/cn'
import { formatMoney, formatNumber } from '../lib/format'
import { useLoad } from '../lib/hooks'
import { useAppStore } from '../store/useAppStore'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import customersStrings from '../i18n/v2/customers'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  Input,
  PageHeader,
  Skeleton,
  StatCard,
} from '../components/kit'
import { customerDisplayBalance } from '../components/customers/balance'
import { CollectDebtModal } from '../components/customers/CollectDebtModal'
import { CustomerModal, type CustomerPrefill } from '../components/customers/CustomerModal'
import {
  buildWhatsAppLink,
  CustomerStatementModal,
} from '../components/customers/CustomerStatementModal'
import { SupplierImportModal } from '../components/customers/SupplierImportModal'

interface CustomerModalState {
  customer: CustomerDto | null
  prefill: CustomerPrefill | null
}

export default function CustomersPage() {
  const { lang } = useI18n()
  const s = tr(customersStrings, lang)
  const storeSettings = useAppStore((state) => state.settings)
  const shopName =
    lang === 'ar'
      ? storeSettings?.shopNameAr || storeSettings?.shopNameEn || 'Barhomnz'
      : storeSettings?.shopNameEn || storeSettings?.shopNameAr || 'Barhomnz'

  const load = useLoad<CustomerDto[]>(() => customersApi.list(), [])
  const rows = useMemo(() => load.data ?? [], [load.data])
  const loading = load.loading && load.data === null

  const [search, setSearch] = useState('')
  const [supplierImportOpen, setSupplierImportOpen] = useState(false)
  const [customerModal, setCustomerModal] = useState<CustomerModalState | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CustomerDto | null>(null)
  const [deleteLoading, setDeleteLoading] = useState(false)
  const [collectCustomer, setCollectCustomer] = useState<CustomerDto | null>(null)
  const [statementCustomer, setStatementCustomer] = useState<CustomerDto | null>(null)

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return rows
    return rows.filter((customer) =>
      [customer.name, customer.phone, customer.email, customer.address, customer.notes].some(
        (value) => (value ?? '').toLowerCase().includes(q),
      ),
    )
  }, [rows, search])

  const summary = useMemo(() => {
    let withBalance = 0
    let receivable = 0
    let totalSpent = 0
    for (const customer of rows) {
      const { balanceUsdCents } = customerDisplayBalance(customer)
      if (balanceUsdCents > 0) {
        withBalance += 1
        receivable += balanceUsdCents
      }
      totalSpent += Number.isFinite(customer.totalSpentUsdCents)
        ? customer.totalSpentUsdCents
        : 0
    }
    return { total: rows.length, withBalance, receivable, totalSpent }
  }, [rows])

  const openCreate = () => setCustomerModal({ customer: null, prefill: null })

  const openEdit = (customer: CustomerDto) =>
    setCustomerModal({ customer, prefill: null })

  const handleSupplierPick = (supplier: SupplierDto) => {
    setSupplierImportOpen(false)
    toast.info(fill(s.supplierImport.pickedToast, { name: supplier.name }))
    setCustomerModal({
      customer: null,
      prefill: {
        name: supplier.name,
        phone: supplier.phone,
        email: supplier.email,
        address: supplier.address,
        notes: supplier.notes,
        linkedSupplierId: supplier.id,
      },
    })
  }

  const handleSaved = async (_saved: CustomerDto) => {
    setCustomerModal(null)
    await load.reload()
  }

  const requestDelete = (customer: CustomerDto) => {
    const { balanceUsdCents } = customerDisplayBalance(customer)
    if (balanceUsdCents > 0) {
      toast.error(
        fill(s.delete.blockedDesc, {
          name: customer.name,
          balance: formatMoney(balanceUsdCents, 'USD', lang),
        }),
      )
      return
    }
    setDeleteTarget(customer)
  }

  const confirmDelete = async () => {
    const target = deleteTarget
    if (!target || deleteLoading) return
    setDeleteLoading(true)
    try {
      await customersApi.remove(target.id)
      toast.success(fill(s.delete.deletedToast, { name: target.name }))
      setDeleteTarget(null)
      await load.reload()
    } catch (e) {
      if (e instanceof ApiRequestError && e.code === 'CUSTOMER_HAS_DEBT') {
        const balance = customerDisplayBalance(target).balanceUsdCents
        toast.error(
          balance > 0
            ? fill(s.delete.blockedDesc, {
                name: target.name,
                balance: formatMoney(balance, 'USD', lang),
              })
            : s.delete.hasDebtError,
        )
        setDeleteTarget(null)
        await load.reload()
      } else {
        toast.error(apiErrorText(e, s.delete.deleteError))
      }
    } finally {
      setDeleteLoading(false)
    }
  }

  const handleCollected = (_customer: CustomerDto) => {
    setCollectCustomer(null)
    void load.reload()
  }

  return (
    <div className="thin-scroll h-full overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto w-full max-w-[1500px]">
        <PageHeader
          title={s.title}
          description={s.subtitle}
          actions={
            <>
              <Button
                variant="secondary"
                icon={
                  <RefreshCw className={cn('size-4', load.loading && 'animate-spin')} />
                }
                onClick={() => void load.reload()}
                disabled={load.loading}
              >
                {s.refresh}
              </Button>
              <Button
                variant="secondary"
                icon={<Users className="size-4" />}
                onClick={() => setSupplierImportOpen(true)}
              >
                {s.importFromSuppliers}
              </Button>
              <Button icon={<Plus className="size-4" />} onClick={openCreate}>
                {s.addCustomer}
              </Button>
            </>
          }
        />

        {load.error && load.data !== null ? (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-card border border-danger/25 bg-danger-soft px-4 py-3 text-xs text-danger"
          >
            <span>{load.error}</span>
            <Button size="sm" variant="secondary" onClick={() => void load.reload()}>
              {s.retry}
            </Button>
          </div>
        ) : null}

        <div className="stagger-children grid grid-cols-2 gap-4 xl:grid-cols-4">
          <StatCard
            label={s.stats.total}
            value={formatNumber(summary.total, 0, 0, lang)}
            icon={<Users className="size-4" />}
            tone="accent"
            hint={s.stats.totalHint}
            loading={loading}
          />
          <StatCard
            label={s.stats.withBalance}
            value={formatNumber(summary.withBalance, 0, 0, lang)}
            icon={<UserRound className="size-4" />}
            tone="warning"
            hint={s.stats.withBalanceHint}
            loading={loading}
          />
          <StatCard
            label={s.stats.receivable}
            value={formatMoney(summary.receivable, 'USD', lang)}
            icon={<Wallet className="size-4" />}
            tone="info"
            hint={s.stats.receivableHint}
            loading={loading}
          />
          <StatCard
            label={s.stats.totalSpent}
            value={formatMoney(summary.totalSpent, 'USD', lang)}
            icon={<ReceiptText className="size-4" />}
            tone="success"
            hint={s.stats.totalSpentHint}
            loading={loading}
          />
        </div>

        <Card className="mt-4 p-4">
          <CardHeader
            title={s.listTitle}
            subtitle={s.listSubtitle}
            icon={<Users className="size-4" />}
            action={
              <div className="relative">
                <Input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={s.searchPlaceholder}
                  aria-label={s.searchAria}
                  leading={<Search className="size-4" />}
                  trailing={
                    search ? (
                      <button
                        type="button"
                        aria-label={s.clearSearch}
                        title={s.clearSearch}
                        onClick={() => setSearch('')}
                        className="flex size-5 items-center justify-center rounded-control text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <X className="size-4" />
                      </button>
                    ) : null
                  }
                  className="h-10 w-[220px] sm:w-[280px]"
                />
              </div>
            }
          />

          {loading ? (
            <div className="mt-4 space-y-2">
              {[0, 1, 2, 3, 4].map((index) => (
                <Skeleton key={index} className="h-[58px] w-full rounded-control" />
              ))}
            </div>
          ) : load.error && load.data === null ? (
            <EmptyState
              icon={<TriangleAlert className="size-4" />}
              title={s.loadError}
              description={load.error}
              action={
                <Button variant="secondary" onClick={() => void load.reload()}>
                  {s.retry}
                </Button>
              }
            />
          ) : rows.length === 0 ? (
            <EmptyState
              icon={<Users className="size-4" />}
              title={s.empty}
              description={s.emptyDesc}
              action={
                <Button icon={<Plus className="size-4" />} onClick={openCreate}>
                  {s.addCustomer}
                </Button>
              }
            />
          ) : filtered.length === 0 ? (
            <EmptyState
              icon={<Search className="size-4" />}
              title={s.emptySearch}
              description={s.emptySearchDesc}
              action={
                <Button variant="secondary" onClick={() => setSearch('')}>
                  {s.clearSearch}
                </Button>
              }
            />
          ) : (
            <div className="thin-scroll mt-4 overflow-x-auto rounded-card border border-line">
              <table className="w-full min-w-[920px]">
                <thead>
                  <tr>
                    <th className="px-4 py-3 text-start font-medium">
                      {s.table.customer}
                    </th>
                    <th className="px-4 py-3 text-end font-medium">
                      {s.table.totalSpent}
                    </th>
                    <th className="px-4 py-3 text-end font-medium">
                      {s.table.visits}
                    </th>
                    <th className="px-4 py-3 text-end font-medium">
                      {s.table.balance}
                    </th>
                    <th className="px-4 py-3 text-end font-medium">
                      {s.table.actions}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((customer) => {
                    const display = customerDisplayBalance(customer)
                    const balance = display.balanceUsdCents
                    const hasDebt = balance > 0
                    const canDelete = balance <= 0
                    const contactLines = [customer.phone, customer.email, customer.address]
                      .map((value) => (value ?? '').trim())
                      .filter(Boolean)
                    const blockedHint = fill(s.delete.blockedHint, {
                      balance: formatMoney(balance, 'USD', lang),
                    })
                    const limit =
                      typeof customer.creditLimitUsdCents === 'number' &&
                      customer.creditLimitUsdCents > 0
                        ? customer.creditLimitUsdCents
                        : null
                    const overLimit = limit !== null && balance > limit
                    const termDays =
                      typeof customer.paymentTermDays === 'number'
                        ? customer.paymentTermDays
                        : 0
                    const reminderMessage = fill(s.table.whatsappReminder, {
                      shop: shopName,
                      customer: customer.name,
                      balance: formatMoney(balance, 'USD', lang),
                    })
                    const whatsappLink = buildWhatsAppLink(customer.phone, reminderMessage)
                    const whatsappTitle = !customer.phone
                      ? s.actions.whatsappNoPhone
                      : whatsappLink
                        ? s.actions.whatsapp
                        : s.actions.whatsappInvalidPhone
                    return (
                      <tr
                        key={customer.id}
                        className="transition-colors"
                      >
                        <td className="px-4 py-3 align-top">
                          <div className="font-semibold text-ink">{customer.name}</div>
                          {customer.matchedSupplierId ? (
                            <div className="mt-0.5 text-xs text-accent">
                              {lang === 'ar'
                                ? `مورد: ${customer.matchedSupplierName ?? customer.name}`
                                : `Supplier: ${customer.matchedSupplierName ?? customer.name}`}
                              {(customer.supplierUnpaidUsdCents ?? 0) > 0 ? (
                                <span className="num text-muted">
                                  {' · '}
                                  {lang === 'ar' ? 'فواتير شراء غير مدفوعة' : 'Unpaid purchases'}{' '}
                                  {formatMoney(customer.supplierUnpaidUsdCents ?? 0, 'USD', lang)}
                                </span>
                              ) : null}
                            </div>
                          ) : null}
                          <div className="mt-1 space-y-1 text-xs text-muted">
                            {contactLines.length > 0 ? (
                              contactLines.map((line, index) => (
                                <div
                                  key={index}
                                  className={cn(
                                    'max-w-[320px] truncate',
                                    /^[+\d]/.test(line) && 'num',
                                  )}
                                  dir={line.includes('@') ? 'ltr' : undefined}
                                  title={line}
                                >
                                  {line}
                                </div>
                              ))
                            ) : (
                              <div>{s.table.noContact}</div>
                            )}
                          </div>
                        </td>
                        <td className="num whitespace-nowrap px-4 py-3 text-end align-top font-medium text-ink">
                          {formatMoney(customer.totalSpentUsdCents, 'USD', lang)}
                        </td>
                        <td className="num whitespace-nowrap px-4 py-3 text-end align-top text-muted">
                          {formatNumber(customer.visits, 0, 0, lang)}
                        </td>
                        <td className="px-4 py-3 text-end align-top">
                          <div className="flex items-center justify-end gap-2">
                            {display.legacyMismatch ? (
                              <span
                                title={s.table.legacyMismatch}
                                className="inline-flex text-warning"
                              >
                                <TriangleAlert className="size-4" aria-hidden="true" />
                              </span>
                            ) : null}
                            <span
                              className={cn(
                                'num whitespace-nowrap font-semibold',
                                hasDebt
                                  ? 'text-warning'
                                  : balance < 0
                                    ? 'text-info'
                                    : 'text-muted',
                              )}
                            >
                              {formatMoney(balance, 'USD', lang)}
                            </span>
                          </div>
                          {display.legacyMismatch ? (
                            <div
                              className="num mt-1 whitespace-nowrap text-xs text-warning"
                              title={s.table.ledgerNote}
                            >
                              {fill(s.table.ledgerNote, {
                                ledger: formatMoney(display.balanceUsdCents, 'USD', lang),
                                legacy: formatMoney(display.legacyUsdCents, 'USD', lang),
                              })}
                            </div>
                          ) : (
                            <div className="mt-1 text-xs text-muted">
                              {display.hasLedgerActivity
                                ? s.table.ledgerBadge
                                : s.table.legacyBadge}
                            </div>
                          )}
                          <div className="mt-1 flex flex-wrap items-center justify-end gap-1">
                            <span
                              className={cn(
                                'num whitespace-nowrap text-xs',
                                overLimit ? 'font-semibold text-danger' : 'text-muted',
                              )}
                            >
                              {limit !== null
                                ? fill(s.table.creditLimit, {
                                    limit: formatMoney(limit, 'USD', lang),
                                  })
                                : s.table.noLimit}
                            </span>
                            {overLimit ? <Badge tone="danger">{s.table.overLimit}</Badge> : null}
                          </div>
                          <div className="mt-1 text-xs text-muted">
                            {termDays > 0
                              ? fill(s.table.termDays, { days: termDays })
                              : s.table.termNone}
                          </div>
                        </td>
                        <td className="px-4 py-3 align-top">
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.actions.statementAria, {
                                name: customer.name,
                              })}
                              title={s.actions.statement}
                              onClick={() => setStatementCustomer(customer)}
                              className="text-muted hover:text-accent"
                            >
                              <ScrollText className="size-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.actions.collectAria, {
                                name: customer.name,
                              })}
                              title={s.actions.collect}
                              onClick={() => setCollectCustomer(customer)}
                              className="text-muted hover:text-accent"
                            >
                              <HandCoins className="size-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.actions.whatsappAria, {
                                name: customer.name,
                              })}
                              title={whatsappTitle}
                              disabled={!whatsappLink}
                              onClick={() => {
                                if (whatsappLink) {
                                  window.open(whatsappLink, '_blank', 'noopener,noreferrer')
                                }
                              }}
                              className="text-muted hover:text-accent"
                            >
                              <MessageCircle className="size-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.actions.editAria, {
                                name: customer.name,
                              })}
                              title={s.actions.edit}
                              onClick={() => openEdit(customer)}
                              className="text-muted hover:text-accent"
                            >
                              <Pencil className="size-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.actions.deleteAria, {
                                name: customer.name,
                              })}
                              title={canDelete ? s.actions.delete : blockedHint}
                              disabled={!canDelete}
                              onClick={() => requestDelete(customer)}
                              className="text-muted hover:bg-danger-soft hover:text-danger"
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!loading && rows.length > 0 && filtered.length > 0 ? (
            <p className="mt-3 text-xs text-muted">
              {fill(s.listCount, {
                shown: formatNumber(filtered.length, 0, 0, lang),
                total: formatNumber(rows.length, 0, 0, lang),
              })}
            </p>
          ) : null}
        </Card>
      </div>

      <SupplierImportModal
        open={supplierImportOpen}
        onClose={() => setSupplierImportOpen(false)}
        onPick={handleSupplierPick}
      />

      <CustomerModal
        open={customerModal !== null}
        onClose={() => setCustomerModal(null)}
        customer={customerModal?.customer ?? null}
        prefill={customerModal?.prefill ?? null}
        onSaved={(saved) => void handleSaved(saved)}
      />

      <CollectDebtModal
        open={collectCustomer !== null}
        customer={collectCustomer}
        onClose={() => setCollectCustomer(null)}
        onCollected={handleCollected}
      />

      <CustomerStatementModal
        open={statementCustomer !== null}
        customer={statementCustomer}
        onClose={() => setStatementCustomer(null)}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => {
          if (!deleteLoading) setDeleteTarget(null)
        }}
        title={s.delete.title}
        description={
          deleteTarget ? fill(s.delete.description, { name: deleteTarget.name }) : ''
        }
        confirmLabel={s.delete.confirm}
        cancelLabel={s.delete.cancel}
        tone="danger"
        loading={deleteLoading}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  )
}

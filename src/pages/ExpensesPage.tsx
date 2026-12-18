/**
 * Expenses page (Barhomnz 2.1) — standalone Management section entry for the
 * drawer operating expenses list: period filter, summary cards, full history
 * (including voided rows) and the shared add / void modals.
 *
 * Deep link: `#/expenses?action=new` opens the add-expense modal.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Banknote,
  CalendarDays,
  Plus,
  ReceiptText,
  RefreshCw,
  Smartphone,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import type { ExpenseDto } from '../../shared/types'
import { expensesApi } from '../lib/api'
import {
  EXPENSE_CATEGORY_LABELS,
  type Bi,
} from '../lib/constants'
import {
  formatBusinessDate,
  formatDateTime,
  formatMoney,
  formatNumber,
} from '../lib/format'
import { useLoad } from '../lib/hooks'
import { navigate } from '../lib/router'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import expensesStrings from '../i18n/v2/expenses'
import { useAppStore } from '../store/useAppStore'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Input,
  PageHeader,
  Skeleton,
  StatCard,
} from '../components/kit'
import { AddExpenseModal, VoidExpenseModal } from '../components/reports/ExpenseModals'

function localDate(value: Date): string {
  const y = value.getFullYear()
  const m = String(value.getMonth() + 1).padStart(2, '0')
  const d = String(value.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function categoryLabel(category: string, lang: 'ar' | 'en'): string {
  const pair =
    (EXPENSE_CATEGORY_LABELS as Record<string, Bi | undefined>)[category] ??
    EXPENSE_CATEGORY_LABELS.other
  return tr(pair, lang)
}

export default function ExpensesPage({
  params,
}: {
  params?: Record<string, string>
}) {
  const { lang } = useI18n()
  const s = tr(expensesStrings, lang)
  const bumpData = useAppStore((state) => state.bumpData)

  const today = useMemo(() => localDate(new Date()), [])
  const defaultFrom = useMemo(
    () => localDate(new Date(Date.now() - 29 * 86_400_000)),
    [],
  )
  const [from, setFrom] = useState(defaultFrom)
  const [to, setTo] = useState(today)
  const [reloadKey, setReloadKey] = useState(0)
  const [addOpen, setAddOpen] = useState(false)
  const [voidTarget, setVoidTarget] = useState<ExpenseDto | null>(null)

  // Deep link `#/expenses?action=new` opens the add-expense modal.
  useEffect(() => {
    if (params?.action === 'new') {
      setAddOpen(true)
      navigate('expenses')
    }
  }, [params?.action])

  const rangeInvalid = from !== '' && to !== '' && from > to

  const load = useCallback(async () => {
    if (rangeInvalid) return []
    return expensesApi.list({ from: from || undefined, to: to || undefined })
  }, [from, to, rangeInvalid])

  const state = useLoad<ExpenseDto[]>(async () => load(), [from, to, reloadKey])
  const rows = state.data ?? []
  const loading = state.loading && state.data === null

  const active = useMemo(() => rows.filter((row) => row.voidedAt === null), [rows])
  const voidedCount = rows.length - active.length

  const totals = useMemo(() => {
    let total = 0
    let cash = 0
    let shamcash = 0
    for (const row of active) {
      total += row.amountUsdCents
      if (row.paymentMethod === 'shamcash') shamcash += row.amountUsdCents
      else cash += row.amountUsdCents
    }
    return { total, cash, shamcash }
  }, [active])

  const handleChanged = useCallback(async () => {
    await state.reload()
    setReloadKey((value) => value + 1)
    bumpData()
  }, [state, bumpData])

  const errorMessage =
    state.error && state.data !== null
      ? state.error
      : state.error && state.data === null
        ? state.error
        : null

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1500px]">
        <PageHeader
          title={s.title}
          description={s.subtitle}
          actions={
            <>
              <Button
                variant="secondary"
                icon={<RefreshCw className={state.loading ? 'size-4 animate-spin' : 'size-4'} />}
                onClick={() => {
                  setReloadKey((value) => value + 1)
                  bumpData()
                }}
              >
                {s.refresh}
              </Button>
              <Button
                icon={<Plus className="size-4" />}
                onClick={() => setAddOpen(true)}
              >
                {s.add}
              </Button>
            </>
          }
        />

        {errorMessage && !rangeInvalid ? (
          <div
            role="alert"
            className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/25 bg-danger-soft px-4 py-3 text-[12.5px] text-danger"
          >
            <span>{state.error}</span>
            <Button size="sm" variant="secondary" onClick={() => void handleChanged()}>
              {s.retry}
            </Button>
          </div>
        ) : null}

        <div className="stagger-children mt-5 grid grid-cols-2 gap-4 xl:grid-cols-4">
          <StatCard
            label={s.stats.total}
            value={formatMoney(totals.total, 'USD', lang)}
            icon={<ReceiptText className="size-5" />}
            tone="brand"
            hint={
              voidedCount > 0
                ? `${s.stats.totalHint} · ${fill(s.stats.voidedHint, {
                    count: formatNumber(voidedCount, 0, 0, lang),
                  })}`
                : s.stats.totalHint
            }
            loading={loading}
          />
          <StatCard
            label={s.stats.count}
            value={formatNumber(active.length, 0, 0, lang)}
            icon={<CalendarDays className="size-5" />}
            tone="info"
            hint={
              voidedCount > 0
                ? fill(s.stats.voidedHint, {
                    count: formatNumber(voidedCount, 0, 0, lang),
                  })
                : s.stats.countHint
            }
            loading={loading}
          />
          <StatCard
            label={s.stats.cash}
            value={formatMoney(totals.cash, 'USD', lang)}
            icon={<Banknote className="size-5" />}
            tone="success"
            hint={s.stats.cashHint}
            loading={loading}
          />
          <StatCard
            label={s.stats.shamcash}
            value={formatMoney(totals.shamcash, 'USD', lang)}
            icon={<Smartphone className="size-5" />}
            tone="accent"
            hint={s.stats.shamcashHint}
            loading={loading}
          />
        </div>

        <Card className="mt-5 p-5">
          <CardHeader
            title={s.listTitle}
            subtitle={s.listSubtitle}
            icon={<ReceiptText className="size-5" />}
            action={
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5 text-[11.5px] text-muted">
                  <span>{s.from}</span>
                  <Input
                    type="date"
                    value={from}
                    onChange={(event) => setFrom(event.target.value)}
                    className="h-9 w-[142px]"
                    aria-label={s.from}
                  />
                </label>
                <label className="flex items-center gap-1.5 text-[11.5px] text-muted">
                  <span>{s.to}</span>
                  <Input
                    type="date"
                    value={to}
                    onChange={(event) => setTo(event.target.value)}
                    className="h-9 w-[142px]"
                    aria-label={s.to}
                  />
                </label>
              </div>
            }
          />

          {rangeInvalid ? (
            <div
              role="alert"
              className="mt-4 flex items-start gap-2.5 rounded-xl border border-warning/25 bg-warning-soft px-3.5 py-2.5 text-[12px] text-warning"
            >
              <TriangleAlert className="mt-0.5 size-4 shrink-0" />
              <span>{s.rangeError}</span>
            </div>
          ) : loading ? (
            <div className="mt-4 space-y-2">
              {[0, 1, 2, 3, 4].map((index) => (
                <Skeleton key={index} className="h-[52px] w-full rounded-xl" />
              ))}
            </div>
          ) : state.error && state.data === null ? (
            <EmptyState
              icon={<TriangleAlert className="size-5" />}
              title={s.loadError}
              description={state.error}
              action={
                <Button variant="secondary" onClick={() => void handleChanged()}>
                  {s.retry}
                </Button>
              }
            />
          ) : rows.length === 0 ? (
            <EmptyState
              icon={<ReceiptText className="size-5" />}
              title={s.empty}
              description={s.emptyDesc}
              action={
                <Button icon={<Plus className="size-4" />} onClick={() => setAddOpen(true)}>
                  {s.add}
                </Button>
              }
            />
          ) : (
            <div className="thin-scroll mt-4 overflow-x-auto rounded-2xl border border-line">
              <table className="w-full min-w-[900px] border-collapse text-[12.5px]">
                <thead>
                  <tr className="bg-surface-2/70 text-[11.5px] text-muted">
                    <th className="px-3.5 py-2.5 text-start font-medium">{s.table.date}</th>
                    <th className="px-3.5 py-2.5 text-start font-medium">{s.table.category}</th>
                    <th className="px-3.5 py-2.5 text-start font-medium">{s.table.note}</th>
                    <th className="px-3.5 py-2.5 text-start font-medium">{s.table.method}</th>
                    <th className="px-3.5 py-2.5 text-end font-medium">{s.table.amount}</th>
                    <th className="px-3.5 py-2.5 text-end font-medium">{s.table.usd}</th>
                    <th className="px-3.5 py-2.5 text-start font-medium">{s.table.status}</th>
                    <th className="px-3.5 py-2.5 text-end font-medium" aria-hidden="true" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((expense) => {
                    const cat = categoryLabel(expense.category, lang)
                    const label = expense.note ?? cat
                    const isVoid = expense.voidedAt !== null
                    const when = expense.createdAt
                      ? formatDateTime(expense.createdAt, lang)
                      : formatBusinessDate(expense.businessDate, lang)
                    const methodLabel =
                      expense.paymentMethod === 'shamcash'
                        ? s.method.shamcash
                        : s.method.cash
                    return (
                      <tr
                        key={expense.id}
                        className={`border-t border-line transition-colors hover:bg-surface-2/40 ${
                          isVoid ? 'opacity-70' : ''
                        }`}
                      >
                        <td className="px-3.5 py-3 align-top">
                          <div className="num whitespace-nowrap font-medium text-ink">
                            {formatBusinessDate(expense.businessDate, lang)}
                          </div>
                          <div className="mt-0.5 whitespace-nowrap text-[10.5px] text-muted">
                            {when}
                          </div>
                        </td>
                        <td className="px-3.5 py-3 align-top">
                          <Badge tone={isVoid ? 'neutral' : 'brand'}>{cat}</Badge>
                          <div className="mt-1 whitespace-nowrap text-[10.5px] text-muted">
                            {fill(s.table.rowShift, { id: expense.shiftId })}
                          </div>
                        </td>
                        <td className="max-w-[260px] px-3.5 py-3 align-top">
                          <div className="truncate font-medium text-ink" title={label}>
                            {expense.note?.trim() ? expense.note : s.table.noNote}
                          </div>
                          {expense.actor ? (
                            <div className="mt-0.5 truncate text-[10.5px] text-muted">
                              {fill(s.table.actor, { actor: expense.actor })}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-3.5 py-3 align-top">
                          <Badge tone={expense.paymentMethod === 'shamcash' ? 'info' : 'neutral'}>
                            {methodLabel}
                          </Badge>
                        </td>
                        <td className="num whitespace-nowrap px-3.5 py-3 text-end align-top font-semibold text-ink">
                          {formatMoney(expense.amountMinor, expense.currency, lang)}
                        </td>
                        <td className="num whitespace-nowrap px-3.5 py-3 text-end align-top text-muted">
                          {formatMoney(expense.amountUsdCents, 'USD', lang)}
                        </td>
                        <td className="px-3.5 py-3 align-top">
                          {isVoid ? (
                            <>
                              <Badge tone="danger" dot>
                                {s.table.voided}
                              </Badge>
                              {expense.voidReason ? (
                                <div className="mt-1 max-w-[180px] truncate text-[10.5px] text-muted">
                                  {fill(s.table.voidedReason, { reason: expense.voidReason })}
                                </div>
                              ) : null}
                            </>
                          ) : (
                            <Badge tone="success" dot>
                              {s.table.active}
                            </Badge>
                          )}
                        </td>
                        <td className="px-3.5 py-3 text-end align-top">
                          {!isVoid ? (
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.table.voidAria, { label })}
                              title={s.table.voidButton}
                              className="text-muted hover:bg-danger-soft hover:text-danger"
                              onClick={() => setVoidTarget(expense)}
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          ) : null}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {rows.length > 0 && !rangeInvalid ? (
            <p className="mt-3 text-[11px] text-muted">{s.loadMoreNote}</p>
          ) : null}
        </Card>
      </div>

      <AddExpenseModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onSaved={handleChanged}
      />
      <VoidExpenseModal
        expense={voidTarget}
        onClose={() => setVoidTarget(null)}
        onVoided={handleChanged}
      />
    </div>
  )
}

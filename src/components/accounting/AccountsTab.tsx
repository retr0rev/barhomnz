import { useMemo, useState } from 'react'
import {
  Info,
  ListTree,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type AccountDto,
  type AccountType,
} from '../../lib/api'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Input,
} from '../kit'
import { AccountModal } from './AccountModal'
import {
  accountingErrorText,
  formatUsd,
  LoadErrorCard,
  localizedPair,
  RefreshErrorBanner,
  TableSkeleton,
  TypeBadge,
  useAsyncData,
} from './shared'

type TypeFilter = 'all' | AccountType
const TYPE_FILTERS: readonly TypeFilter[] = [
  'all',
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
]

export function AccountsTab({ canManage }: { canManage: boolean }) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)

  const { data, loading, error, reload } = useAsyncData<AccountDto[]>(
    () => accountingApi.accounts.list({ active: 'all' }),
    [],
  )
  const accounts = useMemo(() => data ?? [], [data])
  const showSkeleton = loading && data === null
  const fatalError = error !== null && data === null

  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')
  const [query, setQuery] = useState('')
  const [modal, setModal] = useState<
    { mode: 'create' } | { mode: 'edit'; account: AccountDto } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<AccountDto | null>(null)
  const [deleting, setDeleting] = useState(false)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return accounts.filter((a) => {
      if (typeFilter !== 'all' && a.type !== typeFilter) return false
      if (!q) return true
      const haystack = [a.code, a.nameAr, a.nameEn, a.note ?? ''].join(' ').toLowerCase()
      return haystack.includes(q)
    })
  }, [accounts, typeFilter, query])

  function clearFilters() {
    setTypeFilter('all')
    setQuery('')
  }

  async function handleDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await accountingApi.accounts.remove(deleteTarget.id)
      toast.success(
        fill(s.accounts.toasts.deleted, { name: localizedPair(deleteTarget, lang) }),
      )
      setDeleteTarget(null)
      await reload()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setDeleting(false)
    }
  }

  if (showSkeleton) {
    return (
      <Card className="overflow-hidden">
        <div className="space-y-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="skeleton h-6 w-44" />
            <div className="skeleton h-10 w-64 rounded-xl" />
          </div>
          <div className="skeleton h-9 w-full max-w-xl rounded-xl" />
        </div>
        <div className="thin-scroll overflow-x-auto">
          <table className="w-full min-w-[960px] text-start text-sm">
            <tbody>
              <TableSkeleton rows={7} cols={7} />
            </tbody>
          </table>
        </div>
      </Card>
    )
  }

  if (fatalError) {
    return (
      <LoadErrorCard
        title={s.accounts.loadErrorTitle}
        description={accountingErrorText(error, s, s.accounts.loadErrorDescription)}
        retryLabel={s.common.retry}
        onRetry={() => void reload()}
      />
    )
  }

  return (
    <div className="space-y-4">
      {error !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : null}

      <Card className="overflow-hidden">
        <div className="space-y-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="font-display text-[16px] font-semibold text-ink">
                {s.tabs.accounts}
              </h2>
              <Badge tone="neutral" className="num">
                {fill(s.accounts.countLabel, { count: filtered.length })}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={s.accounts.searchPlaceholder}
                aria-label={s.accounts.searchAria}
                leading={<Search className="size-4" />}
                trailing={
                  query ? (
                    <button
                      type="button"
                      onClick={() => setQuery('')}
                      aria-label={s.common.clear}
                      title={s.common.clear}
                      className="rounded p-0.5 text-muted transition hover:text-ink"
                    >
                      <X className="size-3.5" />
                    </button>
                  ) : undefined
                }
                wrapperClassName="w-full sm:w-64"
                autoComplete="off"
              />
              <Button
                variant="secondary"
                size="icon"
                aria-label={s.common.refresh}
                title={s.common.refresh}
                onClick={() => void reload()}
              >
                <RefreshCw className={'size-4' + (loading ? ' animate-spin' : '')} />
              </Button>
              {canManage ? (
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setModal({ mode: 'create' })}
                >
                  {s.accounts.newAccount}
                </Button>
              ) : null}
            </div>
          </div>

          <div
            role="group"
            aria-label={s.accounts.thType}
            className="thin-scroll flex gap-1 overflow-x-auto rounded-xl border border-line bg-surface-2/50 p-1"
          >
            {TYPE_FILTERS.map((key) => {
              const active = typeFilter === key
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTypeFilter(key)}
                  className={
                    'inline-flex h-8 shrink-0 items-center rounded-lg px-3 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ' +
                    (active
                      ? 'bg-surface text-ink shadow-sm'
                      : 'text-muted hover:text-ink')
                  }
                >
                  {key === 'all' ? s.accounts.filterAll : s.accountTypes[key]}
                </button>
              )
            })}
          </div>
        </div>

        {accounts.length === 0 ? (
          <EmptyState
            icon={<ListTree className="size-6" />}
            title={s.accounts.emptyTitle}
            description={s.accounts.emptyDescription}
            action={
              canManage ? (
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setModal({ mode: 'create' })}
                >
                  {s.accounts.newAccount}
                </Button>
              ) : undefined
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Search className="size-6" />}
            title={s.accounts.noMatchTitle}
            description={s.accounts.noMatchDescription}
            action={
              <Button variant="secondary" onClick={clearFilters}>
                {s.accounts.clearFilters}
              </Button>
            }
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[940px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {s.accounts.thCode}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.accounts.thName}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.accounts.thType}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.accounts.thDebit}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.accounts.thCredit}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.accounts.thBalance}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.accounts.thStatus}
                  </th>
                  {canManage ? (
                    <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                      {s.accounts.thActions}
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {filtered.map((a) => {
                  const name = localizedPair(a, lang)
                  const otherName =
                    lang === 'ar' ? a.nameEn.trim() : a.nameAr.trim()
                  const otherDiffers = otherName !== '' && otherName !== name
                  return (
                    <tr
                      key={a.id}
                      className="border-t border-line/70 align-middle transition-colors hover:bg-surface-2/50"
                    >
                      <td className="whitespace-nowrap px-4 py-3.5 align-middle">
                        <span className="num inline-flex items-center rounded-lg border border-line bg-surface-2 px-2 py-0.5 text-[12px] font-semibold text-ink">
                          {a.code}
                        </span>
                      </td>
                      <td className="px-3 py-3.5 align-middle">
                        <p className="text-[13px] font-medium text-ink">{name}</p>
                        {otherDiffers ? (
                          <p
                            className="mt-0.5 max-w-[260px] truncate text-[11px] text-muted"
                            dir={lang === 'ar' ? 'ltr' : 'rtl'}
                          >
                            {otherName}
                          </p>
                        ) : null}
                        {a.note ? (
                          <p
                            className="mt-0.5 max-w-[260px] truncate text-[11px] text-muted"
                            title={a.note}
                          >
                            {a.note}
                          </p>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3.5 align-middle">
                        <TypeBadge type={a.type} s={s} />
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 text-end align-middle text-[12.5px] text-ink">
                        {formatUsd(a.debitUsdCents, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 text-end align-middle text-[12.5px] text-ink">
                        {formatUsd(a.creditUsdCents, lang)}
                      </td>
                      <td
                        className={
                          'num whitespace-nowrap px-3 py-3.5 text-end align-middle text-[12.5px] font-semibold ' +
                          (a.balanceUsdCents === 0 ? 'text-muted' : 'text-ink')
                        }
                        title={s.accounts.balanceHint}
                      >
                        {formatUsd(a.balanceUsdCents, lang)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3.5 align-middle">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {a.isSystem ? (
                            <Badge tone="brand">{s.accounts.systemBadge}</Badge>
                          ) : null}
                          {a.active ? (
                            <Badge tone="success" dot>
                              {s.accounts.activeBadge}
                            </Badge>
                          ) : (
                            <Badge tone="neutral" dot>
                              {s.accounts.inactiveBadge}
                            </Badge>
                          )}
                        </div>
                      </td>
                      {canManage ? (
                        <td className="whitespace-nowrap px-4 py-3.5 text-end align-middle">
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.accounts.editAria, { name })}
                              title={fill(s.accounts.editAria, { name })}
                              onClick={() => setModal({ mode: 'edit', account: a })}
                            >
                              <Pencil className="size-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.accounts.deleteAria, { name })}
                              title={
                                a.isSystem
                                  ? s.accounts.systemDeleteHint
                                  : fill(s.accounts.deleteAria, { name })
                              }
                              disabled={a.isSystem}
                              onClick={() => setDeleteTarget(a)}
                              className="text-danger hover:bg-danger-soft"
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex items-start gap-2 border-t border-line bg-surface-2/30 px-4 py-3 text-[11.5px] leading-5 text-muted sm:px-5">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>{canManage ? s.accounts.footerNote : s.overview.syncHintReadOnly}</span>
        </div>
      </Card>

      {modal ? (
        <AccountModal
          key={modal.mode === 'edit' ? `edit-${modal.account.id}` : 'create'}
          mode={modal.mode}
          account={modal.mode === 'edit' ? modal.account : null}
          accounts={accounts}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null)
            void reload()
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={s.accounts.deleteDialog.title}
        confirmLabel={s.accounts.deleteDialog.confirm}
        cancelLabel={s.accounts.deleteDialog.cancel}
        loading={deleting}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      >
        {deleteTarget ? (
          <div className="space-y-2">
            <p className="font-medium text-ink">
              {fill(s.accounts.deleteDialog.message, {
                code: deleteTarget.code,
                name: localizedPair(deleteTarget, lang),
              })}
            </p>
            <p className="text-[12.5px] leading-6 text-muted">
              {s.accounts.deleteDialog.warning}
            </p>
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  )
}

export default AccountsTab

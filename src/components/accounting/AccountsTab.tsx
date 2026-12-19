import { useMemo, useState, type ReactNode } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Info,
  ListTree,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Table2,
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
  Segmented,
} from '../kit'
import { AccountModal } from './AccountModal'
import {
  accountingErrorText,
  formatUsd,
  isGroupAccount,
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

type ViewMode = 'tree' | 'table'

interface Rollup {
  debit: number
  credit: number
  balance: number
  descendants: number
}

function compareAccounts(a: AccountDto, b: AccountDto): number {
  return a.code.localeCompare(b.code, undefined, { numeric: true, sensitivity: 'base' })
}

function matchesAccount(
  account: AccountDto,
  typeFilter: TypeFilter,
  query: string,
): boolean {
  if (typeFilter !== 'all' && account.type !== typeFilter) return false
  if (!query) return true
  const haystack = [
    account.code,
    account.nameAr,
    account.nameEn,
    account.note ?? '',
  ]
    .join(' ')
    .toLowerCase()
  return haystack.includes(query)
}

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
  const [viewMode, setViewMode] = useState<ViewMode>('tree')
  const [collapsed, setCollapsed] = useState<Record<number, boolean>>({})
  const [modal, setModal] = useState<
    { mode: 'create' } | { mode: 'edit'; account: AccountDto } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<AccountDto | null>(null)
  const [deleting, setDeleting] = useState(false)

  const trimmedQuery = query.trim().toLowerCase()
  const filtering = typeFilter !== 'all' || trimmedQuery !== ''

  const filtered = useMemo(
    () => accounts.filter((a) => matchesAccount(a, typeFilter, trimmedQuery)),
    [accounts, typeFilter, trimmedQuery],
  )

  const tree = useMemo(() => {
    const byId = new Map<number, AccountDto>()
    for (const account of accounts) byId.set(account.id, account)
    const sorted = [...accounts].sort(compareAccounts)
    const childrenOf = new Map<number, AccountDto[]>()
    for (const account of sorted) {
      if (account.parentId === null || account.parentId === undefined) continue
      const parent = byId.get(account.parentId)
      if (!parent || parent.id === account.id) continue
      const list = childrenOf.get(parent.id) ?? []
      list.push(account)
      childrenOf.set(parent.id, list)
    }

    // Rollup = own + descendants (cycle-safe, memoized).
    const rollup = new Map<number, Rollup>()
    function computeRollup(id: number, stack: Set<number>): Rollup {
      const cached = rollup.get(id)
      if (cached) return cached
      const account = byId.get(id)
      if (!account) return { debit: 0, credit: 0, balance: 0, descendants: 0 }
      let debit = account.debitUsdCents
      let credit = account.creditUsdCents
      let balance = account.balanceUsdCents
      let descendants = 0
      stack.add(id)
      for (const child of childrenOf.get(id) ?? []) {
        if (stack.has(child.id)) continue
        const childRollup = computeRollup(child.id, stack)
        debit += childRollup.debit
        credit += childRollup.credit
        balance += childRollup.balance
        descendants += 1 + childRollup.descendants
      }
      stack.delete(id)
      const result = { debit, credit, balance, descendants }
      rollup.set(id, result)
      return result
    }
    for (const account of sorted) computeRollup(account.id, new Set<number>())

    // Roots: accounts without a valid parent, plus any orphan/cycle nodes that
    // are not reachable from those roots.
    const rootIds: number[] = []
    const reachable = new Set<number>()
    function markReachable(id: number) {
      if (reachable.has(id)) return
      reachable.add(id)
      for (const child of childrenOf.get(id) ?? []) markReachable(child.id)
    }
    for (const account of sorted) {
      const parent =
        account.parentId !== null && account.parentId !== undefined
          ? byId.get(account.parentId)
          : undefined
      if (
        account.parentId === null ||
        account.parentId === undefined ||
        !parent ||
        parent.id === account.id
      ) {
        rootIds.push(account.id)
        markReachable(account.id)
      }
    }
    for (const account of sorted) {
      if (!reachable.has(account.id)) {
        rootIds.push(account.id)
        markReachable(account.id)
      }
    }
    const roots = rootIds
      .map((id) => byId.get(id))
      .filter((account): account is AccountDto => account !== undefined)

    // Filtering keeps matching branches with all their ancestors.
    let visible: Set<number> | null = null
    if (filtering) {
      visible = new Set<number>()
      const guard = new Set<number>()
      for (const account of accounts) {
        if (!matchesAccount(account, typeFilter, trimmedQuery)) continue
        let current: AccountDto | undefined = account
        guard.clear()
        while (current && !guard.has(current.id)) {
          guard.add(current.id)
          visible.add(current.id)
          current =
            current.parentId !== null && current.parentId !== undefined
              ? byId.get(current.parentId)
              : undefined
        }
      }
    }

    return { byId, childrenOf, rollup, roots, visible }
  }, [accounts, filtering, typeFilter, trimmedQuery])

  const treeRowCount = tree.visible ? tree.visible.size : accounts.length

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

  function toggleCollapsed(id: number) {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  function renderTreeRows(nodes: AccountDto[], depth: number): ReactNode[] {
    const rows: ReactNode[] = []
    for (const account of nodes) {
      if (tree.visible && !tree.visible.has(account.id)) continue
      const isGroup = isGroupAccount(account)
      const childList = (tree.childrenOf.get(account.id) ?? []).filter(
        (child) => !tree.visible || tree.visible.has(child.id),
      )
      const hasChildren = childList.length > 0
      const isCollapsed = !filtering && collapsed[account.id] === true
      const rollup = tree.rollup.get(account.id)
      const useRollup = hasChildren || isGroup
      const debit = useRollup ? rollup?.debit ?? account.debitUsdCents : account.debitUsdCents
      const credit = useRollup
        ? rollup?.credit ?? account.creditUsdCents
        : account.creditUsdCents
      const balance = useRollup
        ? rollup?.balance ?? account.balanceUsdCents
        : account.balanceUsdCents
      const name = localizedPair(account, lang)
      const otherName = lang === 'ar' ? account.nameEn.trim() : account.nameAr.trim()
      const otherDiffers = otherName !== '' && otherName !== name
      const descendants = rollup?.descendants ?? 0

      rows.push(
        <tr
          key={account.id}
          className={
            'border-t border-line/70 align-middle transition-colors hover:bg-surface-2/50' +
            (isGroup ? ' bg-surface-2/30' : '')
          }
        >
          <td className="px-4 py-3.5 align-middle">
            <div
              className="flex items-center gap-2"
              style={{ paddingInlineStart: depth * 20 }}
            >
              {hasChildren ? (
                <button
                  type="button"
                  onClick={() => toggleCollapsed(account.id)}
                  aria-expanded={!isCollapsed}
                  aria-label={fill(
                    isCollapsed ? s.accounts.expandAria : s.accounts.collapseAria,
                    { name },
                  )}
                  title={fill(
                    isCollapsed ? s.accounts.expandAria : s.accounts.collapseAria,
                    { name },
                  )}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {isCollapsed ? (
                    <ChevronRight className="size-4 rtl:rotate-180" />
                  ) : (
                    <ChevronDown className="size-4" />
                  )}
                </button>
              ) : (
                <span className="inline-block size-7 shrink-0" aria-hidden="true" />
              )}
              <span className="num inline-flex items-center rounded-lg border border-line bg-surface-2 px-2 py-0.5 text-[12px] font-semibold text-ink">
                {account.code}
              </span>
            </div>
          </td>
          <td className="px-3 py-3.5 align-middle">
            <div className="flex flex-wrap items-center gap-1.5">
              <p
                className={
                  'text-[13px] text-ink ' + (isGroup ? 'font-semibold' : 'font-medium')
                }
              >
                {name}
              </p>
              {isGroup ? <Badge tone="accent">{s.accounts.groupBadge}</Badge> : null}
              {isGroup && descendants > 0 ? (
                <span className="num text-[10.5px] text-muted">
                  {fill(s.accounts.childrenCount, { count: descendants })}
                </span>
              ) : null}
            </div>
            {otherDiffers ? (
              <p
                className="mt-0.5 max-w-[260px] truncate text-[11px] text-muted"
                dir={lang === 'ar' ? 'ltr' : 'rtl'}
              >
                {otherName}
              </p>
            ) : null}
            {account.note ? (
              <p
                className="mt-0.5 max-w-[260px] truncate text-[11px] text-muted"
                title={account.note}
              >
                {account.note}
              </p>
            ) : null}
          </td>
          <td className="whitespace-nowrap px-3 py-3.5 align-middle">
            <TypeBadge type={account.type} s={s} />
          </td>
          <td className="num whitespace-nowrap px-3 py-3.5 text-end align-middle text-[12.5px] text-ink">
            {formatUsd(debit, lang)}
          </td>
          <td className="num whitespace-nowrap px-3 py-3.5 text-end align-middle text-[12.5px] text-ink">
            {formatUsd(credit, lang)}
          </td>
          <td
            className={
              'num whitespace-nowrap px-3 py-3.5 text-end align-middle text-[12.5px] font-semibold ' +
              (balance === 0 ? 'text-muted' : 'text-ink')
            }
            title={useRollup ? s.accounts.groupRollupHint : s.accounts.balanceHint}
          >
            {formatUsd(balance, lang)}
          </td>
          <td className="whitespace-nowrap px-3 py-3.5 align-middle">
            <div className="flex flex-wrap items-center gap-1.5">
              {account.isSystem ? (
                <Badge tone="brand">{s.accounts.systemBadge}</Badge>
              ) : null}
              {account.active ? (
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
                  title={
                    isGroup ? s.accounts.groupProtectedHint : fill(s.accounts.editAria, { name })
                  }
                  disabled={isGroup}
                  onClick={() => setModal({ mode: 'edit', account })}
                >
                  <Pencil className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={fill(s.accounts.deleteAria, { name })}
                  title={
                    isGroup
                      ? s.accounts.groupProtectedHint
                      : account.isSystem
                        ? s.accounts.systemDeleteHint
                        : fill(s.accounts.deleteAria, { name })
                  }
                  disabled={isGroup || account.isSystem}
                  onClick={() => setDeleteTarget(account)}
                  className="text-danger hover:bg-danger-soft"
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            </td>
          ) : null}
        </tr>,
      )

      if (hasChildren && !isCollapsed) {
        rows.push(...renderTreeRows(childList, depth + 1))
      }
    }
    return rows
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

  const tableHeaders = (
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
  )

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
                {fill(s.accounts.countLabel, {
                  count: viewMode === 'tree' && filtering ? treeRowCount : filtered.length,
                })}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div title={s.accounts.viewToggleAria}>
                <Segmented<ViewMode>
                  size="sm"
                  value={viewMode}
                  onChange={setViewMode}
                  options={[
                    {
                      value: 'tree',
                      label: s.accounts.viewTree,
                      icon: <Network className="size-3.5" />,
                    },
                    {
                      value: 'table',
                      label: s.accounts.viewTable,
                      icon: <Table2 className="size-3.5" />,
                    },
                  ]}
                />
              </div>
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
        ) : viewMode === 'tree' ? (
          <div className="thin-scroll overflow-x-auto" aria-label={s.accounts.treeAria}>
            <table className="w-full min-w-[960px] text-start text-sm">
              <thead>{tableHeaders}</thead>
              <tbody>{renderTreeRows(tree.roots, 0)}</tbody>
            </table>
          </div>
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[940px] text-start text-sm">
              <thead>{tableHeaders}</thead>
              <tbody>
                {filtered.map((a) => {
                  const name = localizedPair(a, lang)
                  const otherName =
                    lang === 'ar' ? a.nameEn.trim() : a.nameAr.trim()
                  const otherDiffers = otherName !== '' && otherName !== name
                  const isGroup = isGroupAccount(a)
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
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="text-[13px] font-medium text-ink">{name}</p>
                          {isGroup ? (
                            <Badge tone="accent">{s.accounts.groupBadge}</Badge>
                          ) : null}
                        </div>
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
                              title={
                                isGroup
                                  ? s.accounts.groupProtectedHint
                                  : fill(s.accounts.editAria, { name })
                              }
                              disabled={isGroup}
                              onClick={() => setModal({ mode: 'edit', account: a })}
                            >
                              <Pencil className="size-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={fill(s.accounts.deleteAria, { name })}
                              title={
                                isGroup
                                  ? s.accounts.groupProtectedHint
                                  : a.isSystem
                                    ? s.accounts.systemDeleteHint
                                    : fill(s.accounts.deleteAria, { name })
                              }
                              disabled={isGroup || a.isSystem}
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

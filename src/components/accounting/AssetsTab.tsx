import { useMemo, useState } from 'react'
import {
  Building2,
  Calculator,
  CalendarDays,
  Coins,
  Info,
  Layers,
  Pencil,
  PiggyBank,
  Plus,
  RefreshCw,
  ScrollText,
  Trash2,
  TrendingDown,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  type AccountDto,
  type FixedAssetDto,
} from '../../lib/api'
import {
  formatBusinessDate,
  formatDateTime,
  formatNumber,
} from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { useAppStore } from '../../store/useAppStore'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Modal,
  Skeleton,
  StatCard,
} from '../kit'
import { AssetModal } from './AssetModal'
import {
  accountingErrorText,
  currentPeriodValue,
  formatUsd,
  isIsoPeriod,
  LoadErrorCard,
  localizedPair,
  RefreshErrorBanner,
  TableSkeleton,
  useAsyncData,
} from './shared'

export function AssetsTab({ canManage }: { canManage: boolean }) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const bumpData = useAppStore((state) => state.bumpData)

  const assetsState = useAsyncData<FixedAssetDto[]>(
    () => accountingApi.fixedAssets.list(),
    [],
  )
  const accountsState = useAsyncData<AccountDto[]>(
    () => accountingApi.accounts.list({ active: '1' }),
    [],
  )

  const assets = useMemo(() => assetsState.data ?? [], [assetsState.data])
  const accounts = useMemo(() => accountsState.data ?? [], [accountsState.data])

  const summary = useMemo(() => {
    const active = assets.filter((a) => a.status === 'active')
    let totalCost = 0
    let totalAccumulated = 0
    let totalNet = 0
    for (const a of active) {
      totalCost += a.costUsdCents
      totalAccumulated += a.accumulatedDepreciationUsdCents
      totalNet += a.netBookValueUsdCents
    }
    return { activeCount: active.length, totalCost, totalAccumulated, totalNet }
  }, [assets])

  const [period, setPeriod] = useState(currentPeriodValue)
  const [periodError, setPeriodError] = useState<string | undefined>(undefined)
  const [running, setRunning] = useState(false)

  const [modal, setModal] = useState<
    { mode: 'create' } | { mode: 'edit'; asset: FixedAssetDto } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<FixedAssetDto | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [historyTarget, setHistoryTarget] = useState<FixedAssetDto | null>(null)

  const showSkeleton = assetsState.loading && assetsState.data === null
  const fatalError = assetsState.error !== null && assetsState.data === null

  async function handleRunDepreciation() {
    if (running) return
    const trimmed = period.trim()
    if (!isIsoPeriod(trimmed)) {
      setPeriodError(s.assets.depreciationPeriodInvalid)
      return
    }
    if (trimmed > currentPeriodValue()) {
      setPeriodError(s.errors.codes.INVALID_PERIOD_FUTURE)
      return
    }
    setPeriodError(undefined)
    setRunning(true)
    try {
      const result = await accountingApi.fixedAssets.depreciate({ period: trimmed })
      const processed = result.processed.length
      const skipped = result.skipped.length
      const totalCents = result.processed.reduce(
        (sum, item) => sum + item.amountUsdCents,
        0,
      )
      if (processed > 0) {
        toast.success(
          fill(s.assets.depreciationDone, {
            processed,
            amount: formatUsd(totalCents, lang),
          }),
        )
        if (skipped > 0) {
          toast.info(fill(s.assets.depreciationSkipped, { skipped }))
        }
      } else if (skipped > 0) {
        toast.info(
          `${fill(s.assets.depreciationNone, { period: trimmed })} ${fill(
            s.assets.depreciationNoneSkipped,
            { skipped },
          )}`,
        )
      } else {
        toast.info(fill(s.assets.depreciationNone, { period: trimmed }))
      }
      await assetsState.reload()
      bumpData()
    } catch (err) {
      toast.error(accountingErrorText(err, s, s.assets.depreciationFailed))
    } finally {
      setRunning(false)
    }
  }

  async function handleDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await accountingApi.fixedAssets.remove(deleteTarget.id)
      toast.success(
        fill(s.assets.toasts.deleted, { name: localizedPair(deleteTarget, lang) }),
      )
      setDeleteTarget(null)
      await assetsState.reload()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setDeleting(false)
    }
  }

  function fundingLabel(asset: FixedAssetDto): string | null {
    const name = localizedPair(
      {
        nameAr: asset.fundingAccountNameAr ?? null,
        nameEn: asset.fundingAccountNameEn ?? null,
      },
      lang,
    )
    const code = asset.fundingAccountCode ?? ''
    if (code && name) return `${code} — ${name}`
    return code || name || null
  }

  return (
    <div className="space-y-4">
      {assetsState.error !== null && assetsState.data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(assetsState.error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void assetsState.reload()}
        />
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label={s.assets.summaryActive}
          value={formatNumber(summary.activeCount, 0, 0, lang)}
          icon={<Layers className="size-5" />}
          tone="brand"
          hint={fill(s.assets.summaryActiveHint, { total: assets.length })}
          loading={showSkeleton}
        />
        <StatCard
          label={s.assets.summaryCost}
          value={formatUsd(summary.totalCost, lang)}
          icon={<Coins className="size-5" />}
          tone="accent"
          hint={s.assets.summaryForActive}
          loading={showSkeleton}
        />
        <StatCard
          label={s.assets.summaryAccumulated}
          value={formatUsd(summary.totalAccumulated, lang)}
          icon={<TrendingDown className="size-5" />}
          tone="warning"
          hint={s.assets.summaryForActive}
          loading={showSkeleton}
        />
        <StatCard
          label={s.assets.summaryNetBook}
          value={formatUsd(summary.totalNet, lang)}
          icon={<PiggyBank className="size-5" />}
          tone="success"
          hint={s.assets.summaryForActive}
          loading={showSkeleton}
        />
      </div>

      {canManage ? (
        <Card className="p-4 sm:p-5">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="min-w-0 flex-1 basis-full lg:basis-auto">
              <CardHeader
                title={s.assets.depreciationTitle}
                subtitle={s.assets.depreciationHint}
                icon={<Calculator className="size-5" />}
              />
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <Field
                label={s.assets.period}
                error={periodError}
                htmlFor="asset-depreciation-period"
                className="w-[190px]"
              >
                <Input
                  id="asset-depreciation-period"
                  type="month"
                  value={period}
                  onChange={(e) => {
                    setPeriod(e.target.value)
                    setPeriodError(undefined)
                  }}
                  aria-label={s.assets.periodAria}
                  invalid={!!periodError}
                  disabled={running}
                  dir="ltr"
                  className="num text-start"
                />
              </Field>
              <Button
                onClick={() => void handleRunDepreciation()}
                loading={running}
                icon={running ? undefined : <Calculator className="size-4" />}
              >
                {running ? s.assets.runningDepreciation : s.assets.runDepreciation}
              </Button>
            </div>
          </div>
        </Card>
      ) : null}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="font-display text-[16px] font-semibold text-ink">
              {s.tabs.assets}
            </h2>
            {!showSkeleton ? (
              <Badge tone="neutral" className="num">
                {formatNumber(assets.length, 0, 0, lang)}
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="icon"
              aria-label={s.assets.refreshAria}
              title={s.common.refresh}
              onClick={() => void assetsState.reload()}
            >
              <RefreshCw
                className={'size-4' + (assetsState.loading ? ' animate-spin' : '')}
              />
            </Button>
            {canManage ? (
              <Button
                icon={<Plus className="size-4" />}
                onClick={() => setModal({ mode: 'create' })}
              >
                {s.assets.newAsset}
              </Button>
            ) : null}
          </div>
        </div>

        {showSkeleton ? (
          <div className="space-y-4 p-4 sm:p-5">
            <div className="grid gap-3 sm:grid-cols-3">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-20 rounded-2xl" />
              ))}
            </div>
            <div className="thin-scroll overflow-x-auto">
              <table className="w-full min-w-[1100px] text-start text-sm">
                <tbody>
                  <TableSkeleton rows={5} cols={9} />
                </tbody>
              </table>
            </div>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={s.assets.loadErrorTitle}
              description={accountingErrorText(
                assetsState.error,
                s,
                s.assets.loadErrorDescription,
              )}
              retryLabel={s.common.retry}
              onRetry={() => void assetsState.reload()}
            />
          </div>
        ) : assets.length === 0 ? (
          <EmptyState
            icon={<Building2 className="size-6" />}
            title={s.assets.emptyTitle}
            description={s.assets.emptyDescription}
            action={
              canManage ? (
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setModal({ mode: 'create' })}
                >
                  {s.assets.newAsset}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[1180px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {s.assets.thAsset}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.assets.thPurchaseDate}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.assets.thCost}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.assets.thSalvage}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.assets.thLife}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.assets.thMonthly}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.assets.thAccumulated}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {s.assets.thNetBook}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {s.assets.thStatus}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                    {s.assets.thActions}
                  </th>
                </tr>
              </thead>
              <tbody>
                {assets.map((asset) => {
                  const name = localizedPair(asset, lang)
                  const hasDeps = asset.depreciations.length > 0
                  const funding = fundingLabel(asset)
                  const subParts: string[] = []
                  if (asset.code) subParts.push(fill(s.assets.codeLabel, { code: asset.code }))
                  if (asset.category) subParts.push(asset.category)
                  return (
                    <tr
                      key={asset.id}
                      className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/50"
                    >
                      <td className="px-4 py-3.5 align-top">
                        <p className="max-w-[220px] truncate text-[13px] font-medium text-ink" title={name}>
                          {name}
                        </p>
                        <p className="mt-0.5 max-w-[240px] truncate text-[11px] text-muted">
                          {subParts.length > 0
                            ? subParts.join(' · ')
                            : s.assets.categoryFallback}
                        </p>
                        {funding ? (
                          <p
                            className="mt-0.5 max-w-[240px] truncate text-[11px] text-muted"
                            title={fill(s.assets.fundingAccount, { account: funding })}
                          >
                            {fill(s.assets.fundingAccount, { account: funding })}
                          </p>
                        ) : null}
                        {hasDeps ? (
                          <p className="mt-1 text-[11px] text-muted">
                            {fill(s.assets.depreciationsCount, {
                              count: formatNumber(asset.depreciations.length, 0, 0, lang),
                            })}
                          </p>
                        ) : null}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 align-top text-[12px] text-muted">
                        {formatBusinessDate(asset.purchaseDate, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 text-end align-top text-[12.5px] text-ink">
                        {formatUsd(asset.costUsdCents, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 text-end align-top text-[12.5px] text-ink">
                        {formatUsd(asset.salvageUsdCents, lang)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3.5 align-top text-[12px] text-ink">
                        {fill(s.assets.months, {
                          n: formatNumber(asset.usefulLifeMonths, 0, 0, lang),
                        })}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 text-end align-top text-[12.5px] text-ink">
                        {formatUsd(asset.monthlyDepreciationUsdCents, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 text-end align-top text-[12.5px] text-ink">
                        {formatUsd(asset.accumulatedDepreciationUsdCents, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3.5 text-end align-top text-[12.5px] font-semibold text-ink">
                        {formatUsd(asset.netBookValueUsdCents, lang)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3.5 align-top">
                        <Badge tone={asset.status === 'active' ? 'success' : 'neutral'} dot>
                          {s.assets.status[asset.status]}
                        </Badge>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-end align-top">
                        <div className="flex items-center justify-end gap-0.5">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={fill(s.assets.viewDepreciationsAria, { name })}
                            title={s.assets.viewDepreciations}
                            onClick={() => setHistoryTarget(asset)}
                          >
                            <ScrollText className="size-4" />
                          </Button>
                          {canManage ? (
                            <>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(s.assets.editAria, { name })}
                                title={
                                  hasDeps
                                    ? s.assets.lockedHint
                                    : fill(s.assets.editAria, { name })
                                }
                                disabled={hasDeps}
                                onClick={() => setModal({ mode: 'edit', asset })}
                              >
                                <Pencil className="size-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(s.assets.deleteAria, { name })}
                                title={
                                  hasDeps
                                    ? s.assets.lockedHint
                                    : fill(s.assets.deleteAria, { name })
                                }
                                disabled={hasDeps}
                                onClick={() => setDeleteTarget(asset)}
                                className="text-danger hover:bg-danger-soft"
                              >
                                <Trash2 className="size-4" />
                              </Button>
                            </>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex items-start gap-2 border-t border-line bg-surface-2/30 px-4 py-3 text-[11.5px] leading-5 text-muted sm:px-5">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>{s.assets.lockedHint}</span>
        </div>
      </Card>

      {modal ? (
        <AssetModal
          key={modal.mode === 'edit' ? `edit-${modal.asset.id}` : 'create'}
          mode={modal.mode}
          asset={modal.mode === 'edit' ? modal.asset : null}
          accounts={accounts}
          accountsLoading={accountsState.loading && accountsState.data === null}
          accountsError={accountsState.error !== null && accountsState.data === null}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null)
            void assetsState.reload()
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={s.assets.deleteDialog.title}
        confirmLabel={s.assets.deleteDialog.confirm}
        cancelLabel={s.assets.deleteDialog.cancel}
        loading={deleting}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      >
        {deleteTarget ? (
          <div className="space-y-2">
            <p className="font-medium text-ink">
              {fill(s.assets.deleteDialog.message, {
                name: localizedPair(deleteTarget, lang),
              })}
            </p>
            <p className="text-[12.5px] leading-6 text-muted">
              {s.assets.deleteDialog.warning}
            </p>
          </div>
        ) : null}
      </ConfirmDialog>

      {historyTarget ? (
        <DepreciationHistoryModal
          asset={historyTarget}
          onClose={() => setHistoryTarget(null)}
        />
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Depreciation history modal                                                 */
/* -------------------------------------------------------------------------- */

function DepreciationHistoryModal({
  asset,
  onClose,
}: {
  asset: FixedAssetDto
  onClose: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const name = localizedPair(asset, lang)

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={fill(s.assets.depreciationDialog.title, { name })}
      description={fill(s.assets.depreciationDialog.description, {
        amount: formatUsd(asset.accumulatedDepreciationUsdCents, lang),
        net: formatUsd(asset.netBookValueUsdCents, lang),
      })}
      icon={<CalendarDays className="size-5" />}
      closeLabel={s.assets.depreciationDialog.close}
      footer={
        <Button variant="secondary" onClick={onClose}>
          {s.assets.depreciationDialog.close}
        </Button>
      }
    >
      {asset.depreciations.length === 0 ? (
        <EmptyState
          compact
          icon={<CalendarDays className="size-5" />}
          title={s.assets.depreciationDialog.empty}
        />
      ) : (
        <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
          <table className="w-full min-w-[520px] text-start text-sm">
            <thead>
              <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                  {s.assets.depreciationDialog.thPeriod}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {s.assets.depreciationDialog.thAmount}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                  {s.assets.depreciationDialog.thEntry}
                </th>
                <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                  {s.assets.depreciationDialog.thDate}
                </th>
              </tr>
            </thead>
            <tbody>
              {asset.depreciations.map((dep) => (
                <tr key={dep.id} className="border-t border-line/70">
                  <td className="num whitespace-nowrap px-4 py-2.5 text-[12.5px] font-medium text-ink">
                    {dep.period}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                    {formatUsd(dep.amountUsdCents, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-[12px]">
                    {dep.journalEntryId !== null ? (
                      <span className="text-brand">
                        {fill(s.assets.depreciationDialog.entryRef, {
                          id: dep.journalEntryId,
                        })}
                      </span>
                    ) : (
                      <span className="text-muted">
                        {s.assets.depreciationDialog.entryNone}
                      </span>
                    )}
                  </td>
                  <td className="num whitespace-nowrap px-4 py-2.5 text-[12px] text-muted">
                    {formatDateTime(dep.createdAt, lang) || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  )
}

export default AssetsTab

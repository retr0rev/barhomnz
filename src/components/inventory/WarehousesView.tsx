/**
 * Warehouses & internal transfers view (v5.0 advanced suite, feature 5).
 *
 * Three inner sections (segmented tabs):
 * - Warehouses: list / add / edit / archive / delete (default protected).
 * - Stock: per-product on-hand with the main residual and per-branch
 *   allocations, optionally focused on one warehouse.
 * - Transfers: history + "new transfer" modal with dynamic product lines,
 *   source-warehouse availability hints and server error mapping.
 *
 * All strings come from `i18n/v2/inventoryAdvanced.ts`.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowRightLeft,
  Check,
  CircleAlert,
  Eye,
  PackageSearch,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  TriangleAlert,
  Warehouse,
} from 'lucide-react'
import { toast } from 'sonner'
import type { ProductUnit } from '../../../shared/types'
import {
  ApiRequestError,
  newClientRequestId,
  productsApi,
  type ProductSummary,
} from '../../lib/api'
import {
  inventoryAdvancedApi,
  type TransferListDto,
  type WarehouseDto,
  type WarehouseStockDto,
  type WarehouseStockRowDto,
  type WarehouseTransferDto,
} from '../../lib/inventoryAdvancedApi'
import { UNIT_LABELS } from '../../lib/constants'
import { formatBusinessDate, formatNumber, formatQty } from '../../lib/format'
import { useDebouncedValue, useLoad } from '../../lib/hooks'
import { useI18n } from '../../i18n'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import { useAppStore } from '../../store/useAppStore'
import strings from '../../i18n/v2/inventoryAdvanced'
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
  Segmented,
  Select,
  Skeleton,
  Textarea,
} from '../kit'

type InventoryAdvancedStrings = (typeof strings)['ar']
type WarehousesStrings = InventoryAdvancedStrings['warehouses']
type WarehouseTab = 'warehouses' | 'stock' | 'transfers'

const DASH = '—'
const KNOWN_UNITS: readonly string[] = ['piece', 'dozen', 'set', 'pack', 'kg', 'carton']
const TH = 'whitespace-nowrap px-4 py-2.5 text-start text-[11px] font-medium text-muted'
const TH_END = 'whitespace-nowrap px-4 py-2.5 text-end text-[11px] font-medium text-muted'
const TD = 'px-4 py-2.5 align-middle text-[12.5px]'
const TD_END = 'num whitespace-nowrap px-4 py-2.5 text-end align-middle text-[12.5px]'

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

function pickName(
  nameEn: string | null | undefined,
  nameAr: string | null | undefined,
  lang: Lang,
): string | null {
  const primary = lang === 'en' ? nameEn : nameAr
  const secondary = lang === 'en' ? nameAr : nameEn
  return primary?.trim() || secondary?.trim() || null
}

function productName(
  product: { nameAr: string | null; nameEn: string | null; sku: string },
  lang: Lang,
): string {
  return pickName(product.nameEn, product.nameAr, lang) ?? (product.sku || DASH)
}

function warehouseName(
  warehouse: { nameAr: string; nameEn: string },
  lang: Lang,
): string {
  return pickName(warehouse.nameEn, warehouse.nameAr, lang) ?? DASH
}

function unitLabel(unit: string, lang: Lang): string {
  if (KNOWN_UNITS.includes(unit)) return tr(UNIT_LABELS[unit as ProductUnit], lang)
  return unit || DASH
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return fallback
}

function apiErrorCode(err: unknown): string {
  return err instanceof ApiRequestError ? err.code : ''
}

/** Current calendar date (`YYYY-MM-DD`) in an IANA timezone. */
function todayInTimeZone(timeZone: string): string {
  try {
    const text = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date())
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text
  } catch {
    // Invalid timezone — fall back to the device's local date.
  }
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/* -------------------------------------------------------------------------- */
/*  Root view                                                                 */
/* -------------------------------------------------------------------------- */

export function WarehousesView() {
  const { lang } = useI18n()
  const t = tr(strings, lang)
  const s = t.warehouses
  const bumpData = useAppStore((state) => state.bumpData)

  const [tab, setTab] = useState<WarehouseTab>('warehouses')
  const [version, setVersion] = useState(0)

  const handleChanged = useCallback(() => {
    setVersion((value) => value + 1)
    bumpData()
  }, [bumpData])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label={s.tabsAria}>
          <Segmented<WarehouseTab>
            value={tab}
            onChange={setTab}
            options={[
              {
                value: 'warehouses',
                label: s.tabWarehouses,
                icon: <Warehouse className="size-3.5" />,
              },
              {
                value: 'stock',
                label: s.tabStock,
                icon: <PackageSearch className="size-3.5" />,
              },
              {
                value: 'transfers',
                label: s.tabTransfers,
                icon: <ArrowRightLeft className="size-3.5" />,
              },
            ]}
          />
        </div>
      </div>

      {tab === 'warehouses' ? (
        <WarehousesListSection
          lang={lang}
          s={s}
          t={t}
          version={version}
          onChanged={handleChanged}
        />
      ) : null}
      {tab === 'stock' ? (
        <WarehouseStockSection lang={lang} s={s} t={t} version={version} />
      ) : null}
      {tab === 'transfers' ? (
        <TransfersSection
          lang={lang}
          s={s}
          t={t}
          version={version}
          onChanged={handleChanged}
        />
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  (a) Warehouses list                                                       */
/* -------------------------------------------------------------------------- */

function WarehousesListSection({
  lang,
  s,
  t,
  version,
  onChanged,
}: {
  lang: Lang
  s: WarehousesStrings
  t: InventoryAdvancedStrings
  version: number
  onChanged: () => void
}) {
  const listState = useLoad<WarehouseDto[]>(
    () => inventoryAdvancedApi.warehouses.list(true),
    [version],
  )
  const [form, setForm] = useState<{ warehouse: WarehouseDto | null } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<WarehouseDto | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [busyId, setBusyId] = useState<number | null>(null)

  const rows = listState.data ?? []
  const loading = listState.loading && listState.data === null
  const fatal = listState.error !== null && listState.data === null

  async function toggleActive(warehouse: WarehouseDto) {
    if (busyId !== null) return
    setBusyId(warehouse.id)
    try {
      await inventoryAdvancedApi.warehouses.update(warehouse.id, { active: !warehouse.active })
      toast.success(warehouse.active ? s.toasts.archived : s.toasts.activated)
      onChanged()
    } catch (err) {
      if (apiErrorCode(err) === 'DEFAULT_WAREHOUSE_PROTECTED') {
        toast.error(s.form.defaultProtected)
      } else {
        toast.error(errorText(err, s.toasts.failed))
      }
    } finally {
      setBusyId(null)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await inventoryAdvancedApi.warehouses.remove(deleteTarget.id)
      toast.success(s.toasts.deleted)
      setDeleteTarget(null)
      onChanged()
    } catch (err) {
      const code = apiErrorCode(err)
      if (code === 'WAREHOUSE_IN_USE') toast.error(s.deleteDialog.inUse)
      else if (code === 'DEFAULT_WAREHOUSE_PROTECTED') toast.error(s.deleteDialog.defaultProtected)
      else toast.error(errorText(err, s.toasts.failed))
    } finally {
      setDeleting(false)
    }
  }

  function handleSaved(mode: 'add' | 'edit') {
    setForm(null)
    toast.success(mode === 'add' ? s.toasts.created : s.toasts.updated)
    onChanged()
  }

  const deleteName = deleteTarget ? warehouseName(deleteTarget, lang) : ''

  return (
    <>
      <Card className="overflow-hidden">
        <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
          <CardHeader
            title={s.list.title}
            subtitle={s.list.subtitle}
            icon={<Warehouse className="size-5" />}
            action={
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="icon"
                  aria-label={t.common.refresh}
                  title={t.common.refresh}
                  onClick={() => void listState.reload()}
                  loading={listState.loading && listState.data !== null}
                >
                  {listState.loading && listState.data !== null ? undefined : (
                    <RefreshCw className="size-4" />
                  )}
                </Button>
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setForm({ warehouse: null })}
                >
                  {s.list.addAction}
                </Button>
              </div>
            }
          />
        </div>

        {fatal ? (
          <EmptyState
            icon={<TriangleAlert className="size-6" />}
            title={s.list.loadFailed}
            description={listState.error ?? undefined}
            action={
              <Button
                variant="secondary"
                icon={<RefreshCw className="size-4" />}
                onClick={() => void listState.reload()}
              >
                {t.common.retry}
              </Button>
            }
          />
        ) : loading ? (
          <ListSkeleton rows={3} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<Warehouse className="size-6" />}
            title={s.list.emptyTitle}
            description={s.list.emptyDescription}
            action={
              <Button icon={<Plus className="size-4" />} onClick={() => setForm({ warehouse: null })}>
                {s.list.addAction}
              </Button>
            }
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[820px] text-start text-[12.5px]">
              <thead className="border-b border-line bg-surface-2/60">
                <tr>
                  <th scope="col" className={TH}>{s.list.colCode}</th>
                  <th scope="col" className={TH}>{s.list.colNameAr}</th>
                  <th scope="col" className={TH}>{s.list.colNameEn}</th>
                  <th scope="col" className={TH}>{s.list.colAddress}</th>
                  <th scope="col" className={TH}>{s.list.colStatus}</th>
                  <th scope="col" className="px-4 py-2.5 text-end text-[11px] font-medium text-muted">
                    {s.list.colActions}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((warehouse) => {
                  const name = warehouseName(warehouse, lang)
                  return (
                    <tr key={warehouse.id} className="transition-colors hover:bg-surface-2/40">
                      <td className={`${TD} num whitespace-nowrap font-semibold text-ink`}>
                        <span dir="ltr">{warehouse.code}</span>
                      </td>
                      <td className={`${TD} whitespace-nowrap text-ink`}>{warehouse.nameAr}</td>
                      <td className={`${TD} whitespace-nowrap text-ink`}>{warehouse.nameEn}</td>
                      <td className={`${TD} max-w-[240px] truncate text-muted`} title={warehouse.address ?? undefined}>
                        {warehouse.address ?? DASH}
                      </td>
                      <td className={`${TD} whitespace-nowrap`}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {warehouse.isDefault ? (
                            <Badge tone="brand" className="px-2 py-0.5 text-[10.5px] leading-4">
                              {s.defaultBadge}
                            </Badge>
                          ) : null}
                          <Badge
                            tone={warehouse.active ? 'success' : 'neutral'}
                            dot
                            className="px-2 py-0.5 text-[10.5px] leading-4"
                          >
                            {warehouse.active ? s.activeBadge : s.inactiveBadge}
                          </Badge>
                        </div>
                      </td>
                      <td className={`${TD} whitespace-nowrap text-end`}>
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={fill(s.list.editAria, { name })}
                            title={s.list.edit}
                            className="text-muted hover:bg-surface-2 hover:text-ink"
                            onClick={() => setForm({ warehouse })}
                          >
                            <Pencil className="size-4" />
                          </Button>
                          {!warehouse.isDefault ? (
                            <>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`${warehouse.active ? s.list.archive : s.list.activate} — ${name}`}
                                title={warehouse.active ? s.list.archive : s.list.activate}
                                className="text-muted hover:bg-surface-2 hover:text-ink"
                                loading={busyId === warehouse.id}
                                onClick={() => void toggleActive(warehouse)}
                              >
                                {busyId === warehouse.id ? undefined : warehouse.active ? (
                                  <Archive className="size-4" />
                                ) : (
                                  <ArchiveRestore className="size-4" />
                                )}
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(s.list.removeAria, { name })}
                                title={s.list.remove}
                                className="text-muted hover:bg-danger-soft hover:text-danger"
                                onClick={() => setDeleteTarget(warehouse)}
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
      </Card>

      {form ? (
        <WarehouseFormModal
          key={form.warehouse?.id ?? 'new'}
          s={s}
          t={t}
          warehouse={form.warehouse}
          onClose={() => setForm(null)}
          onSaved={handleSaved}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={s.deleteDialog.title}
        description={fill(s.deleteDialog.description, { name: deleteName || DASH })}
        confirmLabel={s.deleteDialog.confirm}
        cancelLabel={t.common.cancel}
        loading={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      />
    </>
  )
}

/* -------------------------------------------------------------------------- */
/*  Warehouse add/edit modal                                                  */
/* -------------------------------------------------------------------------- */

function WarehouseFormModal({
  s,
  t,
  warehouse,
  onClose,
  onSaved,
}: {
  s: WarehousesStrings
  t: InventoryAdvancedStrings
  warehouse: WarehouseDto | null
  onClose: () => void
  onSaved: (mode: 'add' | 'edit') => void
}) {
  const isEdit = warehouse !== null
  const isDefault = warehouse?.isDefault === true
  const [code, setCode] = useState(warehouse?.code ?? '')
  const [nameAr, setNameAr] = useState(warehouse?.nameAr ?? '')
  const [nameEn, setNameEn] = useState(warehouse?.nameEn ?? '')
  const [address, setAddress] = useState(warehouse?.address ?? '')
  const [active, setActive] = useState(warehouse?.active ?? true)
  const [errors, setErrors] = useState<{
    code?: string
    nameAr?: string
    nameEn?: string
    address?: string
  }>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return
    const f = s.form.errors
    const next: typeof errors = {}
    const trimmedCode = code.trim()
    const trimmedAr = nameAr.trim()
    const trimmedEn = nameEn.trim()
    const trimmedAddress = address.trim()
    if (!trimmedCode) next.code = f.codeRequired
    else if (trimmedCode.length > 120) next.code = f.codeTooLong
    if (!trimmedAr) next.nameAr = f.nameArRequired
    else if (trimmedAr.length > 120) next.nameAr = f.nameArTooLong
    if (!trimmedEn) next.nameEn = f.nameEnRequired
    else if (trimmedEn.length > 120) next.nameEn = f.nameEnTooLong
    if (trimmedAddress.length > 240) next.address = f.addressTooLong
    setErrors(next)
    if (Object.keys(next).length > 0) return

    setFormError(null)
    setSaving(true)
    try {
      const payload = {
        code: trimmedCode,
        nameAr: trimmedAr,
        nameEn: trimmedEn,
        address: trimmedAddress || null,
        active: isDefault ? true : active,
      }
      if (warehouse) {
        await inventoryAdvancedApi.warehouses.update(warehouse.id, payload)
      } else {
        await inventoryAdvancedApi.warehouses.create(payload)
      }
      onSaved(isEdit ? 'edit' : 'add')
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (err.code === 'WAREHOUSE_CODE_TAKEN') {
          setErrors((prev) => ({ ...prev, code: f.codeTaken }))
        } else if (err.code === 'DEFAULT_WAREHOUSE_PROTECTED') {
          setFormError(s.form.defaultProtected)
        } else if (err.code === 'VALIDATION_ERROR') {
          const details = (err.details ?? {}) as { field?: string }
          const field = typeof details.field === 'string' ? details.field : ''
          if (field === 'code') setErrors((prev) => ({ ...prev, code: f.codeRequired }))
          else if (field === 'nameAr') setErrors((prev) => ({ ...prev, nameAr: f.nameArRequired }))
          else if (field === 'nameEn') setErrors((prev) => ({ ...prev, nameEn: f.nameEnRequired }))
          else if (field === 'address') setErrors((prev) => ({ ...prev, address: f.addressTooLong }))
          else setFormError(f.saveFailed)
        } else if (err.code === 'NETWORK_ERROR') {
          setFormError(t.common.networkError)
        } else {
          setFormError(err.message || f.saveFailed)
        }
      } else {
        setFormError(errorText(err, f.saveFailed))
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      dismissible={!saving}
      title={isEdit ? s.form.editTitle : s.form.addTitle}
      description={isEdit ? s.form.editDescription : s.form.addDescription}
      icon={<Warehouse className="size-5" />}
      closeLabel={t.common.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {t.common.cancel}
          </Button>
          <Button
            type="submit"
            form="warehouse-form"
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {isEdit ? s.form.submitEdit : s.form.submitAdd}
          </Button>
        </>
      }
    >
      <form id="warehouse-form" onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        {formError ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-danger/25 bg-danger-soft px-3.5 py-2.5 text-[12px] leading-5 text-danger"
          >
            <CircleAlert className="mt-0.5 size-4 shrink-0" />
            <span>{formError}</span>
          </div>
        ) : null}

        <Field label={s.form.code} required error={errors.code} htmlFor="warehouse-code">
          <Input
            id="warehouse-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={s.form.codePlaceholder}
            invalid={!!errors.code}
            maxLength={120}
            dir="ltr"
            autoComplete="off"
            data-autofocus={!isEdit ? true : undefined}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={s.form.nameAr} required error={errors.nameAr} htmlFor="warehouse-name-ar">
            <Input
              id="warehouse-name-ar"
              value={nameAr}
              onChange={(e) => setNameAr(e.target.value)}
              placeholder={s.form.nameArPlaceholder}
              invalid={!!errors.nameAr}
              maxLength={120}
              autoComplete="off"
            />
          </Field>
          <Field label={s.form.nameEn} required error={errors.nameEn} htmlFor="warehouse-name-en">
            <Input
              id="warehouse-name-en"
              value={nameEn}
              onChange={(e) => setNameEn(e.target.value)}
              placeholder={s.form.nameEnPlaceholder}
              invalid={!!errors.nameEn}
              maxLength={120}
              dir="ltr"
              autoComplete="off"
            />
          </Field>
        </div>

        <Field label={s.form.address} error={errors.address} htmlFor="warehouse-address">
          <Input
            id="warehouse-address"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={s.form.addressPlaceholder}
            invalid={!!errors.address}
            maxLength={240}
            autoComplete="off"
          />
        </Field>

        <div className="rounded-2xl border border-line bg-surface-2/40 px-4 py-3">
          <label className="flex cursor-pointer items-center gap-2.5 text-[12.5px] font-medium text-ink">
            <input
              type="checkbox"
              checked={isDefault ? true : active}
              disabled={isDefault}
              onChange={(e) => setActive(e.target.checked)}
              className="size-4 accent-[var(--brand)] disabled:cursor-not-allowed"
            />
            {s.form.active}
          </label>
          <p className="mt-1.5 text-[11.5px] leading-5 text-muted">
            {isDefault ? s.form.defaultProtected : s.form.activeHint}
          </p>
        </div>
      </form>
    </Modal>
  )
}

/* -------------------------------------------------------------------------- */
/*  (b) Stock per warehouse                                                   */
/* -------------------------------------------------------------------------- */

function WarehouseStockSection({
  lang,
  s,
  t,
  version,
}: {
  lang: Lang
  s: WarehousesStrings
  t: InventoryAdvancedStrings
  version: number
}) {
  const [warehouseId, setWarehouseId] = useState<number | null>(null)
  const [search, setSearch] = useState('')
  const q = useDebouncedValue(search, 250)

  const stockState = useLoad<WarehouseStockDto>(
    () => inventoryAdvancedApi.stock({ warehouseId, q, includeZero: true }),
    [warehouseId, q, version],
  )

  const data = stockState.data
  const loading = stockState.loading && data === null
  const fatal = stockState.error !== null && data === null
  const activeWarehouses = (data?.warehouses ?? []).filter((w) => w.active)
  const rows = data?.rows ?? []

  // If the selected warehouse was archived or removed, fall back to "all".
  useEffect(() => {
    if (!data || warehouseId === null) return
    const found = data.warehouses.find((w) => w.id === warehouseId)
    if (!found || !found.active) setWarehouseId(null)
  }, [data, warehouseId])

  const selectedWarehouse =
    warehouseId !== null
      ? data?.warehouses.find((w) => w.id === warehouseId) ?? null
      : null
  const selectedName = selectedWarehouse ? warehouseName(selectedWarehouse, lang) : ''
  const hasNegativeMain = rows.some((row) => row.mainQty < 0)

  return (
    <Card className="overflow-hidden">
      <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
        <CardHeader
          title={s.stock.title}
          subtitle={s.stock.subtitle}
          icon={<PackageSearch className="size-5" />}
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="neutral" className="num whitespace-nowrap">
                {loading
                  ? '…'
                  : fill(s.stock.count, { count: formatNumber(rows.length, 0, 0, lang) })}
              </Badge>
              <Button
                variant="secondary"
                size="icon"
                aria-label={t.common.refresh}
                title={t.common.refresh}
                onClick={() => void stockState.reload()}
                loading={stockState.loading && data !== null}
              >
                {stockState.loading && data !== null ? undefined : (
                  <RefreshCw className="size-4" />
                )}
              </Button>
            </div>
          }
        />
        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          <Select
            aria-label={s.stock.warehouseLabel}
            value={warehouseId === null ? '' : String(warehouseId)}
            onChange={(e) => setWarehouseId(e.target.value === '' ? null : Number(e.target.value))}
            className="w-[220px] shrink-0"
          >
            <option value="">{s.stock.allWarehouses}</option>
            {activeWarehouses.map((warehouse) => (
              <option key={warehouse.id} value={String(warehouse.id)}>
                {`${warehouse.code} — ${warehouseName(warehouse, lang)}`}
              </option>
            ))}
          </Select>
          <Input
            leading={<Search className="size-4" />}
            wrapperClassName="min-w-[200px] flex-1"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={s.stock.searchPlaceholder}
            aria-label={s.stock.searchAria}
            autoComplete="off"
          />
        </div>
      </div>

      {fatal ? (
        <EmptyState
          icon={<TriangleAlert className="size-6" />}
          title={s.stock.loadFailed}
          description={stockState.error ?? undefined}
          action={
            <Button
              variant="secondary"
              icon={<RefreshCw className="size-4" />}
              onClick={() => void stockState.reload()}
            >
              {t.common.retry}
            </Button>
          }
        />
      ) : loading ? (
        <ListSkeleton rows={6} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<PackageSearch className="size-6" />}
          title={s.stock.emptyTitle}
          description={s.stock.emptyDescription}
        />
      ) : (
        <>
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[860px] text-start text-[12.5px]">
              <thead className="border-b border-line bg-surface-2/60">
                <tr>
                  <th scope="col" className={TH}>{s.stock.colProduct}</th>
                  <th scope="col" className={TH}>{s.stock.colSku}</th>
                  <th scope="col" className={TH}>{s.stock.colUnit}</th>
                  <th scope="col" className={TH_END}>{s.stock.colOnHand}</th>
                  <th scope="col" className={TH_END}>{s.stock.colMain}</th>
                  <th scope="col" className={TH_END}>{s.stock.colOther}</th>
                  {selectedWarehouse ? (
                    <th scope="col" className={TH_END}>
                      {fill(s.stock.colSelected, { name: selectedName })}
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((row) => (
                  <StockTableRow
                    key={row.productId}
                    row={row}
                    lang={lang}
                    selected={selectedWarehouse}
                  />
                ))}
              </tbody>
            </table>
          </div>
          {hasNegativeMain ? (
            <p className="flex items-center gap-1.5 border-t border-line px-4 py-2.5 text-[11px] text-warning">
              <TriangleAlert className="size-3.5 shrink-0" />
              {s.stock.negativeHint}
            </p>
          ) : null}
        </>
      )}
    </Card>
  )
}

function StockTableRow({
  row,
  lang,
  selected,
}: {
  row: WarehouseStockRowDto
  lang: Lang
  selected: WarehouseDto | null
}): ReactNode {
  const branchQty = Object.values(row.byWarehouse).reduce((sum, qty) => sum + qty, 0)
  const name = pickName(row.nameEn, row.nameAr, lang) ?? (row.sku || DASH)
  return (
    <tr className="transition-colors hover:bg-surface-2/40">
      <td className={`${TD} font-medium text-ink`}>{name}</td>
      <td className={`${TD} num whitespace-nowrap text-muted`}>
        <span dir="ltr">{row.sku || DASH}</span>
      </td>
      <td className={`${TD} whitespace-nowrap text-muted`}>{unitLabel(row.unit, lang)}</td>
      <td className={`${TD_END} font-semibold text-ink`}>{formatQty(row.onHand, lang)}</td>
      <td
        className={`${TD_END} ${row.mainQty < 0 ? 'font-semibold text-danger' : 'text-ink'}`}
      >
        {formatQty(row.mainQty, lang)}
      </td>
      <td className={`${TD_END} text-muted`}>{formatQty(branchQty, lang)}</td>
      {selected ? (
        <td className={`${TD_END} font-semibold text-brand`}>
          {formatQty(row.selectedQty ?? 0, lang)}
        </td>
      ) : null}
    </tr>
  )
}

/* -------------------------------------------------------------------------- */
/*  (c) Transfers                                                             */
/* -------------------------------------------------------------------------- */

function TransfersSection({
  lang,
  s,
  t,
  version,
  onChanged,
}: {
  lang: Lang
  s: WarehousesStrings
  t: InventoryAdvancedStrings
  version: number
  onChanged: () => void
}) {
  const settings = useAppStore((state) => state.settings)
  const timeZone = settings?.timezone || 'Asia/Damascus'
  const today = useMemo(() => todayInTimeZone(timeZone), [timeZone])

  const transfersState = useLoad<TransferListDto>(
    () => inventoryAdvancedApi.transfers({ limit: 100 }),
    [version],
  )
  const productsState = useLoad<ProductSummary[]>(() => productsApi.list(), [])
  const [createOpen, setCreateOpen] = useState(false)
  const [viewTarget, setViewTarget] = useState<WarehouseTransferDto | null>(null)

  const transfers = transfersState.data?.transfers ?? []
  const loading = transfersState.loading && transfersState.data === null
  const fatal = transfersState.error !== null && transfersState.data === null
  const products = productsState.data ?? []

  return (
    <>
      <Card className="overflow-hidden">
        <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
          <CardHeader
            title={s.transfers.title}
            subtitle={s.transfers.subtitle}
            icon={<ArrowRightLeft className="size-5" />}
            action={
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="icon"
                  aria-label={t.common.refresh}
                  title={t.common.refresh}
                  onClick={() => void transfersState.reload()}
                  loading={transfersState.loading && transfersState.data !== null}
                >
                  {transfersState.loading && transfersState.data !== null ? undefined : (
                    <RefreshCw className="size-4" />
                  )}
                </Button>
                <Button icon={<Plus className="size-4" />} onClick={() => setCreateOpen(true)}>
                  {s.transfers.newAction}
                </Button>
              </div>
            }
          />
        </div>

        {fatal ? (
          <EmptyState
            icon={<TriangleAlert className="size-6" />}
            title={s.transfers.loadFailed}
            description={transfersState.error ?? undefined}
            action={
              <Button
                variant="secondary"
                icon={<RefreshCw className="size-4" />}
                onClick={() => void transfersState.reload()}
              >
                {t.common.retry}
              </Button>
            }
          />
        ) : loading ? (
          <ListSkeleton rows={5} />
        ) : transfers.length === 0 ? (
          <EmptyState
            icon={<ArrowRightLeft className="size-6" />}
            title={s.transfers.emptyTitle}
            description={s.transfers.emptyDescription}
            action={
              <Button icon={<Plus className="size-4" />} onClick={() => setCreateOpen(true)}>
                {s.transfers.newAction}
              </Button>
            }
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[900px] text-start text-[12.5px]">
              <thead className="border-b border-line bg-surface-2/60">
                <tr>
                  <th scope="col" className={TH}>{s.transfers.colNo}</th>
                  <th scope="col" className={TH}>{s.transfers.colDate}</th>
                  <th scope="col" className={TH}>{s.transfers.colFrom}</th>
                  <th scope="col" className={TH}>{s.transfers.colTo}</th>
                  <th scope="col" className={TH}>{s.transfers.colItems}</th>
                  <th scope="col" className={TH}>{s.transfers.colNote}</th>
                  <th scope="col" className="px-4 py-2.5 text-end text-[11px] font-medium text-muted">
                    {s.transfers.colActions}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {transfers.map((transfer) => {
                  const fromName = pickName(
                    transfer.fromWarehouseNameEn,
                    transfer.fromWarehouseNameAr,
                    lang,
                  )
                  const toName = pickName(
                    transfer.toWarehouseNameEn,
                    transfer.toWarehouseNameAr,
                    lang,
                  )
                  const label = `${transfer.transferNo}`
                  return (
                    <tr key={transfer.id} className="transition-colors hover:bg-surface-2/40">
                      <td className={`${TD} num whitespace-nowrap font-semibold text-ink`}>
                        <span dir="ltr">{transfer.transferNo}</span>
                      </td>
                      <td className={`${TD} num whitespace-nowrap text-muted`}>
                        {formatBusinessDate(transfer.transferDate, lang) || transfer.transferDate}
                      </td>
                      <td className={`${TD} whitespace-nowrap text-ink`}>
                        <span className="num text-[11px] text-muted" dir="ltr">
                          {transfer.fromWarehouseCode}
                        </span>{' '}
                        {fromName}
                      </td>
                      <td className={`${TD} whitespace-nowrap text-ink`}>
                        <span className="num text-[11px] text-muted" dir="ltr">
                          {transfer.toWarehouseCode}
                        </span>{' '}
                        {toName}
                      </td>
                      <td className={`${TD} num whitespace-nowrap text-muted`}>
                        {fill(s.transfers.itemsCount, {
                          count: formatNumber(transfer.items.length, 0, 0, lang),
                        })}
                      </td>
                      <td className={`${TD} max-w-[220px] truncate text-muted`} title={transfer.note ?? undefined}>
                        {transfer.note ?? DASH}
                      </td>
                      <td className={`${TD} whitespace-nowrap text-end`}>
                        <Button
                          variant="ghost"
                          size="sm"
                          icon={<Eye className="size-3.5" />}
                          aria-label={fill(s.transfers.viewAria, { no: label })}
                          onClick={() => setViewTarget(transfer)}
                          className="h-8 px-2.5 text-[12px]"
                        >
                          {s.transfers.view}
                        </Button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {createOpen ? (
        <TransferCreateModal
          lang={lang}
          s={s}
          t={t}
          products={products}
          today={today}
          onClose={() => setCreateOpen(false)}
          onCreated={(dto) => {
            setCreateOpen(false)
            toast.success(fill(s.transfers.toasts.created, { no: dto.transferNo }))
            onChanged()
          }}
        />
      ) : null}

      {viewTarget ? (
        <TransferDetailModal
          transfer={viewTarget}
          lang={lang}
          s={s}
          t={t}
          onClose={() => setViewTarget(null)}
        />
      ) : null}
    </>
  )
}

/* -------------------------------------------------------------------------- */
/*  Transfer detail modal                                                     */
/* -------------------------------------------------------------------------- */

function TransferDetailModal({
  transfer,
  lang,
  s,
  t,
  onClose,
}: {
  transfer: WarehouseTransferDto
  lang: Lang
  s: WarehousesStrings
  t: InventoryAdvancedStrings
  onClose: () => void
}) {
  const fromName = pickName(transfer.fromWarehouseNameEn, transfer.fromWarehouseNameAr, lang)
  const toName = pickName(transfer.toWarehouseNameEn, transfer.toWarehouseNameAr, lang)
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={fill(s.transfers.detailTitle, { no: transfer.transferNo })}
      icon={<ArrowRightLeft className="size-5" />}
      closeLabel={t.common.close}
      footer={
        <Button variant="secondary" onClick={onClose}>
          {t.common.close}
        </Button>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 rounded-2xl border border-line bg-surface-2/40 p-4 sm:grid-cols-2">
          <MetaItem label={s.transfers.detailFrom} value={`${transfer.fromWarehouseCode} — ${fromName ?? DASH}`} />
          <MetaItem label={s.transfers.detailTo} value={`${transfer.toWarehouseCode} — ${toName ?? DASH}`} />
          <MetaItem
            label={s.transfers.detailDate}
            value={formatBusinessDate(transfer.transferDate, lang) || transfer.transferDate}
          />
          <MetaItem label={s.transfers.detailActor} value={transfer.actor || s.transfers.systemActor} />
          {transfer.note ? (
            <div className="sm:col-span-2">
              <p className="text-[11px] text-muted">{s.transfers.detailNote}</p>
              <p className="mt-0.5 text-[12.5px] leading-5 text-ink">{transfer.note}</p>
            </div>
          ) : null}
        </div>

        <div>
          <p className="mb-2 text-[12px] font-semibold text-ink">{s.transfers.detailItems}</p>
          <div className="thin-scroll overflow-x-auto rounded-xl border border-line">
            <table className="w-full min-w-[420px] text-start text-[12px]">
              <thead className="border-b border-line bg-surface-2/60">
                <tr>
                  <th scope="col" className={TH}>{s.transfers.detailColProduct}</th>
                  <th scope="col" className={TH}>{t.common.sku}</th>
                  <th scope="col" className={TH_END}>{s.transfers.detailColQty}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {transfer.items.map((item) => (
                  <tr key={item.id}>
                    <td className={`${TD} text-ink`}>
                      {pickName(item.nameEn, item.nameAr, lang) ?? (item.sku || DASH)}
                    </td>
                    <td className={`${TD} num whitespace-nowrap text-muted`}>
                      <span dir="ltr">{item.sku || DASH}</span>
                    </td>
                    <td className={`${TD_END} font-semibold text-ink`}>
                      {formatQty(item.qty, lang)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </Modal>
  )
}

function MetaItem({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[11px] text-muted">{label}</p>
      <p className="mt-0.5 text-[12.5px] font-medium text-ink">{value}</p>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Transfer create modal                                                     */
/* -------------------------------------------------------------------------- */

interface TransferLine {
  key: number
  productId: number | null
  qty: string
}

interface LineErrors {
  product?: string
  qty?: string
}

interface TransferFormErrors {
  from?: string
  to?: string
  date?: string
  items?: string
  lines: Record<number, LineErrors>
}

function TransferCreateModal({
  lang,
  s,
  t,
  products,
  today,
  onClose,
  onCreated,
}: {
  lang: Lang
  s: WarehousesStrings
  t: InventoryAdvancedStrings
  products: ProductSummary[]
  today: string
  onClose: () => void
  onCreated: (dto: WarehouseTransferDto) => void
}) {
  const warehousesState = useLoad<WarehouseDto[]>(
    () => inventoryAdvancedApi.warehouses.list(false),
    [],
  )
  const warehouses = (warehousesState.data ?? []).filter((w) => w.active)
  const form = s.transfers.form

  const [fromId, setFromId] = useState<number | null>(null)
  const [toId, setToId] = useState<number | null>(null)
  const [date, setDate] = useState(today)
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<TransferLine[]>([{ key: 1, productId: null, qty: '' }])
  const nextKey = useRef(2)
  const [clientRequestId] = useState(() => newClientRequestId())
  const [errors, setErrors] = useState<TransferFormErrors>({ lines: {} })
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [availability, setAvailability] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error'
    byProduct: Record<number, number>
  }>({ status: 'idle', byProduct: {} })

  useEffect(() => {
    if (fromId === null) {
      setAvailability({ status: 'idle', byProduct: {} })
      return
    }
    let cancelled = false
    setAvailability({ status: 'loading', byProduct: {} })
    inventoryAdvancedApi
      .stock({ warehouseId: fromId, includeZero: true })
      .then((res) => {
        if (cancelled) return
        const byProduct: Record<number, number> = {}
        for (const row of res.rows) byProduct[row.productId] = row.selectedQty ?? 0
        setAvailability({ status: 'ready', byProduct })
      })
      .catch(() => {
        if (!cancelled) setAvailability({ status: 'error', byProduct: {} })
      })
    return () => {
      cancelled = true
    }
  }, [fromId])

  const sortedProducts = useMemo(() => {
    const collator = new Intl.Collator(lang === 'en' ? 'en' : 'ar')
    return [...products].sort(
      (a, b) =>
        collator.compare(productName(a, lang), productName(b, lang)) || a.id - b.id,
    )
  }, [products, lang])

  function updateLine(key: number, patch: Partial<TransferLine>) {
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)))
    setErrors((prev) => {
      if (!prev.lines[key]) return prev
      const nextLines = { ...prev.lines }
      delete nextLines[key]
      return { ...prev, lines: nextLines }
    })
    setFormError(null)
  }

  function addLine() {
    setLines((prev) => [...prev, { key: nextKey.current++, productId: null, qty: '' }])
    setErrors((prev) => ({ ...prev, items: undefined }))
  }

  function removeLine(key: number) {
    setLines((prev) => (prev.length <= 1 ? prev : prev.filter((line) => line.key !== key)))
    setErrors((prev) => {
      const nextLines = { ...prev.lines }
      delete nextLines[key]
      return { ...prev, lines: nextLines }
    })
  }

  function availabilityHint(productId: number | null): string | null {
    if (fromId === null) return null
    if (availability.status === 'loading') return form.availableLoading
    if (availability.status === 'error') return t.common.loadFailed
    if (availability.status === 'ready' && productId !== null) {
      const available = availability.byProduct[productId] ?? 0
      return fill(form.available, { qty: formatQty(available, lang) })
    }
    return null
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return
    const f = form.errors
    const next: TransferFormErrors = { lines: {} }

    if (fromId === null) next.from = f.fromRequired
    if (toId === null) next.to = f.toRequired
    else if (fromId !== null && toId === fromId) next.to = f.sameWarehouse
    if (!date.trim()) next.date = f.dateRequired
    else if (date > today) next.date = f.dateFuture
    if (lines.length === 0) next.items = f.itemsRequired

    const seen = new Map<number, number>()
    const parsed: Array<{ productId: number; qty: number }> = []
    for (const line of lines) {
      const lineError: LineErrors = {}
      if (line.productId === null) lineError.product = f.productRequired
      const trimmedQty = line.qty.trim()
      let qty = 0
      const numeric = /^\d+$/.test(trimmedQty) ? Number(trimmedQty) : Number.NaN
      if (!Number.isSafeInteger(numeric) || numeric <= 0) {
        lineError.qty = f.qtyRequired
      } else {
        qty = numeric
      }
      if (line.productId !== null) {
        const product = sortedProducts.find((p) => p.id === line.productId) ?? null
        if (seen.has(line.productId)) {
          lineError.product = fill(f.duplicateProduct, {
            name: product ? productName(product, lang) : String(line.productId),
          })
        } else {
          seen.set(line.productId, line.key)
        }
        if (!lineError.qty && fromId !== null && availability.status === 'ready') {
          const available = availability.byProduct[line.productId] ?? 0
          if (qty > available) {
            lineError.qty = fill(f.insufficient, { available: formatQty(available, lang) })
          }
        }
      }
      if (lineError.product || lineError.qty) next.lines[line.key] = lineError
      if (line.productId !== null && qty > 0) {
        parsed.push({ productId: line.productId, qty })
      }
    }

    const hasErrors =
      next.from !== undefined ||
      next.to !== undefined ||
      next.date !== undefined ||
      next.items !== undefined ||
      Object.keys(next.lines).length > 0
    setErrors(next)
    if (hasErrors) return
    if (parsed.length === 0) {
      setErrors({ ...next, items: f.itemsRequired })
      return
    }

    setFormError(null)
    setSaving(true)
    try {
      const dto = await inventoryAdvancedApi.createTransfer({
        clientRequestId,
        transferDate: date.trim(),
        fromWarehouseId: fromId as number,
        toWarehouseId: toId as number,
        note: note.trim() || null,
        items: parsed,
      })
      onCreated(dto)
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (err.code === 'INSUFFICIENT_WAREHOUSE_STOCK') {
          const details = (err.details ?? {}) as {
            productId?: number
            availableQty?: number
          }
          const productId = typeof details.productId === 'number' ? details.productId : null
          const availableQty = typeof details.availableQty === 'number' ? details.availableQty : 0
          if (productId !== null) {
            const target = lines.find((line) => line.productId === productId)
            if (target) {
              setErrors((prev) => ({
                ...prev,
                lines: {
                  ...prev.lines,
                  [target.key]: {
                    qty: fill(f.insufficient, { available: formatQty(availableQty, lang) }),
                  },
                },
              }))
            }
            setAvailability((prev) => ({
              status: 'ready',
              byProduct: { ...prev.byProduct, [productId]: availableQty },
            }))
          }
          setFormError(s.transfers.errors.insufficient)
        } else if (err.code === 'VALIDATION_ERROR') {
          setFormError(s.transfers.errors.validation)
        } else if (err.code === 'WAREHOUSE_NOT_FOUND') {
          setFormError(s.transfers.errors.warehouseNotFound)
        } else if (err.code === 'NETWORK_ERROR') {
          setFormError(t.common.networkError)
        } else {
          setFormError(err.message || s.transfers.errors.saveFailed)
        }
      } else {
        setFormError(errorText(err, s.transfers.errors.saveFailed))
      }
    } finally {
      setSaving(false)
    }
  }

  const warehousesLoading = warehousesState.loading && warehousesState.data === null

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      dismissible={!saving}
      title={form.title}
      description={form.description}
      icon={<ArrowRightLeft className="size-5" />}
      closeLabel={t.common.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {t.common.cancel}
          </Button>
          <Button
            type="submit"
            form="transfer-form"
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {form.submit}
          </Button>
        </>
      }
    >
      <form id="transfer-form" onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        {formError ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-danger/25 bg-danger-soft px-3.5 py-2.5 text-[12px] leading-5 text-danger"
          >
            <CircleAlert className="mt-0.5 size-4 shrink-0" />
            <span>{formError}</span>
          </div>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={form.fromLabel} required error={errors.from} htmlFor="transfer-from">
            <Select
              id="transfer-from"
              value={fromId === null ? '' : String(fromId)}
              onChange={(e) => {
                setFromId(e.target.value === '' ? null : Number(e.target.value))
                setErrors((prev) => ({ ...prev, from: undefined, to: undefined }))
                setFormError(null)
              }}
              invalid={!!errors.from}
              data-autofocus
            >
              <option value="">
                {warehousesLoading ? t.common.loading : form.warehousePlaceholder}
              </option>
              {warehouses.map((warehouse) => (
                <option key={warehouse.id} value={String(warehouse.id)}>
                  {`${warehouse.code} — ${warehouseName(warehouse, lang)}`}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={form.toLabel} required error={errors.to} htmlFor="transfer-to">
            <Select
              id="transfer-to"
              value={toId === null ? '' : String(toId)}
              onChange={(e) => {
                setToId(e.target.value === '' ? null : Number(e.target.value))
                setErrors((prev) => ({ ...prev, to: undefined }))
                setFormError(null)
              }}
              invalid={!!errors.to}
            >
              <option value="">
                {warehousesLoading ? t.common.loading : form.warehousePlaceholder}
              </option>
              {warehouses.map((warehouse) => (
                <option key={warehouse.id} value={String(warehouse.id)}>
                  {`${warehouse.code} — ${warehouseName(warehouse, lang)}`}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-[200px_1fr]">
          <Field label={form.dateLabel} required error={errors.date} htmlFor="transfer-date">
            <Input
              id="transfer-date"
              type="date"
              value={date}
              max={today}
              onChange={(e) => {
                setDate(e.target.value)
                setErrors((prev) => ({ ...prev, date: undefined }))
              }}
              invalid={!!errors.date}
              className="num"
            />
          </Field>
          <Field label={form.noteLabel} htmlFor="transfer-note">
            <Textarea
              id="transfer-note"
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={form.notePlaceholder}
              maxLength={500}
              className="min-h-[70px]"
            />
          </Field>
        </div>

        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12.5px] font-semibold text-ink">{form.linesTitle}</p>
            <Button
              variant="secondary"
              size="sm"
              icon={<Plus className="size-3.5" />}
              onClick={addLine}
              disabled={sortedProducts.length === 0}
            >
              {form.addLine}
            </Button>
          </div>

          {sortedProducts.length === 0 ? (
            <p className="rounded-xl border border-dashed border-line bg-surface-2/50 px-4 py-4 text-center text-[12px] text-muted">
              {form.noProducts}
            </p>
          ) : (
            <div className="space-y-2.5">
              {lines.map((line, index) => {
                const lineError = errors.lines[line.key]
                const hint = availabilityHint(line.productId)
                const product = line.productId !== null
                  ? sortedProducts.find((p) => p.id === line.productId) ?? null
                  : null
                return (
                  <div
                    key={line.key}
                    className="rounded-2xl border border-line bg-surface-2/30 p-3"
                  >
                    <div className="flex flex-wrap items-start gap-2">
                      <Field
                        label={form.productLabel}
                        error={lineError?.product}
                        htmlFor={`transfer-product-${line.key}`}
                        className="min-w-[200px] flex-1"
                      >
                        <Select
                          id={`transfer-product-${line.key}`}
                          value={line.productId === null ? '' : String(line.productId)}
                          onChange={(e) =>
                            updateLine(line.key, {
                              productId: e.target.value === '' ? null : Number(e.target.value),
                            })
                          }
                          invalid={!!lineError?.product}
                        >
                          <option value="">{form.productPlaceholder}</option>
                          {sortedProducts.map((p) => (
                            <option key={p.id} value={String(p.id)}>
                              {`${productName(p, lang)} — ${p.sku}`}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field
                        label={form.qtyLabel}
                        error={lineError?.qty}
                        htmlFor={`transfer-qty-${line.key}`}
                        className="w-[120px] shrink-0"
                      >
                        <Input
                          id={`transfer-qty-${line.key}`}
                          inputMode="numeric"
                          className="num"
                          value={line.qty}
                          onChange={(e) => updateLine(line.key, { qty: e.target.value })}
                          placeholder={form.qtyPlaceholder}
                          invalid={!!lineError?.qty}
                          autoComplete="off"
                        />
                      </Field>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={fill(form.removeLineAria, {
                          name: product ? productName(product, lang) : String(index + 1),
                        })}
                        title={form.removeLine}
                        onClick={() => removeLine(line.key)}
                        disabled={lines.length <= 1}
                        className="mt-[22px] shrink-0 text-muted hover:bg-danger-soft hover:text-danger"
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                    {hint ? (
                      <p
                        className={
                          availability.status === 'ready' &&
                          product &&
                          Number(line.qty) > (availability.byProduct[product.id] ?? 0)
                            ? 'mt-1 text-[11px] text-danger'
                            : 'mt-1 text-[11px] text-muted'
                        }
                      >
                        {hint}
                      </p>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
          {errors.items ? (
            <p className="mt-1 flex items-center gap-1 text-[11.5px] text-danger">
              <CircleAlert className="size-3.5 shrink-0" />
              {errors.items}
            </p>
          ) : null}
        </div>
      </form>
    </Modal>
  )
}

/* -------------------------------------------------------------------------- */
/*  Skeleton                                                                  */
/* -------------------------------------------------------------------------- */

function ListSkeleton({ rows }: { rows: number }) {
  return (
    <div className="space-y-2 p-4">
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="flex items-center gap-3">
          <Skeleton className="h-4 w-20" />
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="h-4 w-16" />
          <Skeleton className="h-4 w-24" />
        </div>
      ))}
    </div>
  )
}

export default WarehousesView

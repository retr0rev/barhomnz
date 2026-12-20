/**
 * Payroll tab (Barhomnz 5.0 — advanced suite #6).
 *
 * Two segmented sub-tabs:
 * - Employees: stat cards, table, create/edit modal, archive/reactivate,
 *   permanent delete (blocked with EMPLOYEE_IN_USE when used in a run).
 * - Payroll runs: monthly draft runs snapshotting active employees, detail
 *   modal with items + totals, posting (Dr 5110 gross / Cr payment account
 *   net / Cr 2300 deductions), reversal, draft deletion and a printable
 *   payroll sheet built with `printDocumentHtml`.
 */
import { useMemo, useState, type FormEvent } from 'react'
import {
  Archive,
  ArchiveRestore,
  Banknote,
  Coins,
  Eye,
  Info,
  ListChecks,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Trash2,
  UserPlus,
  Users,
  Wallet,
} from 'lucide-react'
import { toast } from 'sonner'
import { ApiRequestError, newClientRequestId } from '../../lib/api'
import {
  payrollApi,
  type EmployeeDto,
  type EmployeeInput,
  type PayrollPaymentMethod,
  type PayrollRunDetailDto,
  type PayrollRunDto,
  type PayrollStatus,
} from '../../lib/payrollApi'
import {
  formatBusinessDate,
  formatDateTime,
  formatNumber,
  parseMoneyInput,
  toMajorInput,
} from '../../lib/format'
import { cn } from '../../lib/cn'
import { escapeHtml, printDocumentHtml } from '../../lib/printHtml'
import { useI18n } from '../../i18n'
import type { Lang } from '../../i18n/en'
import { fill, tr } from '../../i18n/v2/tr'
import payrollStrings, { type PayrollStrings } from '../../i18n/v2/payroll'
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
  Segmented,
  Select,
  Skeleton,
  StatCard,
  Textarea,
  type BadgeTone,
} from '../kit'
import {
  currentPeriodValue,
  formatUsd,
  InlineAlert,
  isIsoDate,
  isIsoPeriod,
  LoadErrorCard,
  RefreshErrorBanner,
  TableSkeleton,
  todayIso,
  useAsyncData,
} from './shared'

/* -------------------------------------------------------------------------- */
/*  Small helpers                                                              */
/* -------------------------------------------------------------------------- */

const PAYMENT_METHODS: readonly PayrollPaymentMethod[] = ['cash', 'shamcash', 'card', 'wallet']

const RUN_STATUS_TONE: Record<PayrollStatus, BadgeTone> = {
  draft: 'warning',
  posted: 'success',
  reversed: 'neutral',
}

/** Map a thrown API error to a localized payroll message. */
function payrollErrorText(err: unknown, p: PayrollStrings, fallback?: string): string {
  if (err instanceof ApiRequestError) {
    const map = p.errors.codes as Record<string, string | undefined>
    if (Object.prototype.hasOwnProperty.call(map, err.code) && map[err.code]) {
      return map[err.code] as string
    }
    return err.message || fallback || p.errors.generic
  }
  if (err instanceof Error && err.message) return err.message
  return fallback || p.errors.generic
}

/** Major-unit USD text → integer cents (blank = 0, invalid/negative = null). */
function parseSalaryInput(text: string): number | null {
  const raw = (text ?? '').trim()
  if (raw === '') return 0
  const cents = parseMoneyInput(raw, 'USD')
  if (!Number.isFinite(cents) || !Number.isSafeInteger(cents) || cents < 0) return null
  return cents
}

/* -------------------------------------------------------------------------- */
/*  Tab shell                                                                  */
/* -------------------------------------------------------------------------- */

export function PayrollTab({ canManage = false }: { canManage?: boolean }) {
  const { lang } = useI18n()
  const p = tr(payrollStrings, lang)
  const [subTab, setSubTab] = useState<'employees' | 'runs'>('employees')

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-[17px] font-semibold text-ink">
            {p.tabs[subTab]}
          </h2>
          <p className="mt-0.5 text-[12.5px] leading-5 text-muted">{p.subtitle}</p>
        </div>
        <Segmented<'employees' | 'runs'>
          value={subTab}
          onChange={setSubTab}
          options={[
            {
              value: 'employees',
              label: p.tabs.employees,
              icon: <Users className="size-4" />,
            },
            {
              value: 'runs',
              label: p.tabs.runs,
              icon: <ListChecks className="size-4" />,
            },
          ]}
        />
      </div>
      {subTab === 'employees' ? (
        <EmployeesSection canManage={canManage} />
      ) : (
        <RunsSection canManage={canManage} />
      )}
    </div>
  )
}

export default PayrollTab

/* -------------------------------------------------------------------------- */
/*  Employees                                                                  */
/* -------------------------------------------------------------------------- */

function EmployeesSection({ canManage }: { canManage: boolean }) {
  const { lang } = useI18n()
  const p = tr(payrollStrings, lang)
  const state = useAsyncData<EmployeeDto[]>(() => payrollApi.employees.list(true), [])
  const employees = useMemo(() => state.data ?? [], [state.data])

  const summary = useMemo(() => {
    const active = employees.filter((e) => e.active)
    let base = 0
    let net = 0
    for (const e of active) {
      base += e.baseSalaryUsdCents
      const gross = e.baseSalaryUsdCents + e.allowancesUsdCents
      net += Math.max(0, gross - e.deductionsUsdCents)
    }
    return { activeCount: active.length, base, net }
  }, [employees])

  const [modal, setModal] = useState<
    { mode: 'create' } | { mode: 'edit'; employee: EmployeeDto } | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<EmployeeDto | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [busyId, setBusyId] = useState<number | null>(null)

  const showSkeleton = state.loading && state.data === null
  const fatalError = state.error !== null && state.data === null

  async function toggleActive(employee: EmployeeDto) {
    if (busyId !== null) return
    setBusyId(employee.id)
    try {
      await payrollApi.employees.update(employee.id, { active: !employee.active })
      toast.success(
        fill(employee.active ? p.employees.toasts.archived : p.employees.toasts.reactivated, {
          name: employee.name,
        }),
      )
      await state.reload()
    } catch (err) {
      toast.error(payrollErrorText(err, p, p.employees.toasts.statusFailed))
    } finally {
      setBusyId(null)
    }
  }

  async function handleDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await payrollApi.employees.remove(deleteTarget.id)
      toast.success(fill(p.employees.toasts.deleted, { name: deleteTarget.name }))
      setDeleteTarget(null)
      await state.reload()
    } catch (err) {
      toast.error(payrollErrorText(err, p, p.employees.toasts.deleteFailed))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="space-y-4">
      {state.error !== null && state.data !== null ? (
        <RefreshErrorBanner
          message={payrollErrorText(state.error, p, p.refreshError)}
          retryLabel={p.retry}
          onRetry={() => void state.reload()}
        />
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard
          label={p.employees.summaryActive}
          value={formatNumber(summary.activeCount, 0, 0, lang)}
          icon={<Users className="size-5" />}
          tone="brand"
          hint={fill(p.employees.summaryActiveHint, { total: employees.length })}
          loading={showSkeleton}
        />
        <StatCard
          label={p.employees.summaryBase}
          value={formatUsd(summary.base, lang)}
          icon={<Coins className="size-5" />}
          tone="accent"
          hint={p.employees.summaryForActive}
          loading={showSkeleton}
        />
        <StatCard
          label={p.employees.summaryNet}
          value={formatUsd(summary.net, lang)}
          icon={<Wallet className="size-5" />}
          tone="success"
          hint={p.employees.summaryForActive}
          loading={showSkeleton}
        />
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <CardHeader
              title={p.employees.listTitle}
              icon={<Users className="size-5" />}
            />
            {!showSkeleton ? (
              <Badge tone="neutral" className="num">
                {formatNumber(employees.length, 0, 0, lang)}
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="icon"
              aria-label={p.employees.refreshAria}
              title={p.refresh}
              onClick={() => void state.reload()}
            >
              <RefreshCw
                className={cn('size-4', state.loading ? 'animate-spin' : '')}
              />
            </Button>
            {canManage ? (
              <Button
                icon={<Plus className="size-4" />}
                onClick={() => setModal({ mode: 'create' })}
              >
                {p.employees.newEmployee}
              </Button>
            ) : null}
          </div>
        </div>

        {showSkeleton ? (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[920px] text-start text-sm">
              <tbody>
                <TableSkeleton rows={5} cols={9} />
              </tbody>
            </table>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={p.employees.loadErrorTitle}
              description={payrollErrorText(
                state.error,
                p,
                p.employees.loadErrorDescription,
              )}
              retryLabel={p.retry}
              onRetry={() => void state.reload()}
            />
          </div>
        ) : employees.length === 0 ? (
          <EmptyState
            icon={<UserPlus className="size-6" />}
            title={p.employees.emptyTitle}
            description={p.employees.emptyDescription}
            action={
              canManage ? (
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setModal({ mode: 'create' })}
                >
                  {p.employees.newEmployee}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[920px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {p.employees.thName}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {p.employees.thCode}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {p.employees.thPosition}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {p.employees.thBase}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {p.employees.thAllowances}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {p.employees.thDeductions}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {p.employees.thNet}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {p.employees.thStatus}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                    {p.employees.thActions}
                  </th>
                </tr>
              </thead>
              <tbody>
                {employees.map((employee) => {
                  const gross = employee.baseSalaryUsdCents + employee.allowancesUsdCents
                  const net = Math.max(0, gross - employee.deductionsUsdCents)
                  return (
                    <tr
                      key={employee.id}
                      className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/50"
                    >
                      <td className="px-4 py-3">
                        <p
                          className="max-w-[220px] truncate text-[13px] font-medium text-ink"
                          title={employee.name}
                        >
                          {employee.name}
                        </p>
                        {employee.phone ? (
                          <p className="num mt-0.5 text-[11px] text-muted" dir="ltr">
                            {employee.phone}
                          </p>
                        ) : null}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3 text-[12px] text-muted">
                        {employee.code || p.employees.noCode}
                      </td>
                      <td className="px-3 py-3 text-[12px] text-ink">
                        {employee.position || p.employees.noPosition}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                        {formatUsd(employee.baseSalaryUsdCents, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                        {formatUsd(employee.allowancesUsdCents, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                        {formatUsd(employee.deductionsUsdCents, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold text-ink">
                        {formatUsd(net, lang)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3">
                        <Badge tone={employee.active ? 'success' : 'neutral'} dot>
                          {employee.active ? p.employees.active : p.employees.inactive}
                        </Badge>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-end">
                        <div className="flex items-center justify-end gap-0.5">
                          {canManage ? (
                            <>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(p.employees.editAria, { name: employee.name })}
                                title={fill(p.employees.editAria, { name: employee.name })}
                                onClick={() => setModal({ mode: 'edit', employee })}
                              >
                                <Pencil className="size-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                loading={busyId === employee.id}
                                aria-label={fill(
                                  employee.active
                                    ? p.employees.archiveAria
                                    : p.employees.reactivateAria,
                                  { name: employee.name },
                                )}
                                title={
                                  employee.active
                                    ? p.employees.archive
                                    : p.employees.reactivate
                                }
                                onClick={() => void toggleActive(employee)}
                              >
                                {employee.active ? (
                                  <Archive className="size-4" />
                                ) : (
                                  <ArchiveRestore className="size-4" />
                                )}
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(p.employees.deleteAria, { name: employee.name })}
                                title={fill(p.employees.deleteAria, { name: employee.name })}
                                onClick={() => setDeleteTarget(employee)}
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
      </Card>

      {modal ? (
        <EmployeeFormModal
          key={modal.mode === 'edit' ? `edit-${modal.employee.id}` : 'create'}
          employee={modal.mode === 'edit' ? modal.employee : null}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null)
            void state.reload()
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={p.employees.deleteDialog.title}
        confirmLabel={p.employees.deleteDialog.confirm}
        cancelLabel={p.employees.deleteDialog.cancel}
        loading={deleting}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      >
        {deleteTarget ? (
          <div className="space-y-2">
            <p className="font-medium text-ink">
              {fill(p.employees.deleteDialog.message, { name: deleteTarget.name })}
            </p>
            <p className="text-[12.5px] leading-6 text-muted">
              {p.employees.deleteDialog.warning}
            </p>
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  )
}

function EmployeeFormModal({
  employee,
  onClose,
  onSaved,
}: {
  employee: EmployeeDto | null
  onClose: () => void
  onSaved: () => void
}) {
  const { lang } = useI18n()
  const p = tr(payrollStrings, lang)
  const f = p.employees.form
  const isEdit = employee !== null

  const [code, setCode] = useState(employee?.code ?? '')
  const [name, setName] = useState(employee?.name ?? '')
  const [position, setPosition] = useState(employee?.position ?? '')
  const [phone, setPhone] = useState(employee?.phone ?? '')
  const [hireDate, setHireDate] = useState(employee?.hireDate ?? '')
  const [baseSalary, setBaseSalary] = useState(
    employee ? toMajorInput(employee.baseSalaryUsdCents, 'USD') : '',
  )
  const [allowances, setAllowances] = useState(
    employee ? toMajorInput(employee.allowancesUsdCents, 'USD') : '',
  )
  const [deductions, setDeductions] = useState(
    employee ? toMajorInput(employee.deductionsUsdCents, 'USD') : '',
  )
  const [active, setActive] = useState(employee ? employee.active : true)
  const [notes, setNotes] = useState(employee?.notes ?? '')
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)

  const baseCents = parseSalaryInput(baseSalary)
  const allowancesCents = parseSalaryInput(allowances)
  const deductionsCents = parseSalaryInput(deductions)
  const netPreview =
    baseCents !== null && allowancesCents !== null && deductionsCents !== null
      ? baseCents + allowancesCents - deductionsCents
      : null

  function clearError(...keys: string[]) {
    setErrors((prev) => {
      let changed = false
      const next = { ...prev }
      for (const key of keys) {
        if (next[key] !== undefined) {
          delete next[key]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const next: Record<string, string> = {}
    const trimmedName = name.trim()
    if (!trimmedName) next.name = f.errors.nameRequired
    else if (trimmedName.length > 160) next.name = f.errors.nameTooLong
    if (code.trim().length > 40) next.code = f.errors.codeTooLong
    if (position.trim().length > 120) next.position = f.errors.positionTooLong
    if (phone.trim().length > 40) next.phone = f.errors.phoneTooLong
    const trimmedHire = hireDate.trim()
    if (trimmedHire !== '' && !isIsoDate(trimmedHire)) next.hireDate = f.errors.hireDateInvalid
    if (baseCents === null) next.baseSalary = f.errors.baseInvalid
    if (allowancesCents === null) next.allowances = f.errors.allowancesInvalid
    if (deductionsCents === null) next.deductions = f.errors.deductionsInvalid
    if (notes.trim().length > 500) next.notes = f.errors.notesTooLong
    if (
      baseCents !== null &&
      allowancesCents !== null &&
      deductionsCents !== null &&
      deductionsCents > baseCents + allowancesCents
    ) {
      next.deductions = f.errors.deductionsTooHigh
    }
    setErrors(next)
    if (
      Object.keys(next).length > 0 ||
      baseCents === null ||
      allowancesCents === null ||
      deductionsCents === null
    ) {
      return
    }

    const payload: EmployeeInput = {
      code: code.trim() || null,
      name: trimmedName,
      position: position.trim() || null,
      phone: phone.trim() || null,
      hireDate: trimmedHire || null,
      baseSalaryUsdCents: baseCents,
      allowancesUsdCents: allowancesCents,
      deductionsUsdCents: deductionsCents,
      active,
      notes: notes.trim() || null,
    }

    setSaving(true)
    try {
      if (employee) {
        await payrollApi.employees.update(employee.id, payload)
        toast.success(fill(p.employees.toasts.updated, { name: trimmedName }))
      } else {
        await payrollApi.employees.create(payload)
        toast.success(fill(p.employees.toasts.created, { name: trimmedName }))
      }
      onSaved()
    } catch (err) {
      const message = payrollErrorText(err, p, p.employees.toasts.saveFailed)
      toast.error(message)
      const details =
        err instanceof ApiRequestError
          ? (err.details as { field?: unknown } | undefined)
          : undefined
      const serverField = typeof details?.field === 'string' ? details.field : null
      if (serverField !== null) {
        const fieldMap: Record<string, string> = {
          baseSalaryUsdCents: 'baseSalary',
          allowancesUsdCents: 'allowances',
          deductionsUsdCents: 'deductions',
        }
        const uiField = fieldMap[serverField] ?? serverField
        if (
          ['name', 'code', 'position', 'phone', 'hireDate', 'baseSalary', 'allowances', 'deductions', 'notes'].includes(
            uiField,
          )
        ) {
          setErrors((prev) => ({ ...prev, [uiField]: message }))
        }
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose()
      }}
      size="lg"
      dismissible={!saving}
      title={isEdit ? f.editTitle : f.createTitle}
      description={isEdit ? f.editSubtitle : f.createSubtitle}
      icon={<UserPlus className="size-5" />}
      closeLabel={p.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {p.cancel}
          </Button>
          <Button type="submit" form="payroll-employee-form" loading={saving}>
            {saving ? p.saving : p.save}
          </Button>
        </>
      }
    >
      <form id="payroll-employee-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field
            label={f.name}
            required
            error={errors.name}
            htmlFor="payroll-emp-name"
          >
            <Input
              id="payroll-emp-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value)
                clearError('name')
              }}
              maxLength={160}
              invalid={!!errors.name}
              disabled={saving}
              autoComplete="off"
            />
          </Field>
          <Field label={f.code} error={errors.code} htmlFor="payroll-emp-code">
            <Input
              id="payroll-emp-code"
              value={code}
              onChange={(e) => {
                setCode(e.target.value)
                clearError('code')
              }}
              maxLength={40}
              invalid={!!errors.code}
              disabled={saving}
              autoComplete="off"
            />
          </Field>
          <Field label={f.position} error={errors.position} htmlFor="payroll-emp-position">
            <Input
              id="payroll-emp-position"
              value={position}
              onChange={(e) => {
                setPosition(e.target.value)
                clearError('position')
              }}
              maxLength={120}
              invalid={!!errors.position}
              disabled={saving}
              autoComplete="off"
            />
          </Field>
          <Field label={f.phone} error={errors.phone} htmlFor="payroll-emp-phone">
            <Input
              id="payroll-emp-phone"
              value={phone}
              onChange={(e) => {
                setPhone(e.target.value)
                clearError('phone')
              }}
              maxLength={40}
              invalid={!!errors.phone}
              disabled={saving}
              dir="ltr"
              className="num text-start"
              autoComplete="off"
            />
          </Field>
          <Field label={f.hireDate} error={errors.hireDate} htmlFor="payroll-emp-hire">
            <Input
              id="payroll-emp-hire"
              type="date"
              value={hireDate}
              onChange={(e) => {
                setHireDate(e.target.value)
                clearError('hireDate')
              }}
              invalid={!!errors.hireDate}
              disabled={saving}
              dir="ltr"
              className="num text-start"
            />
          </Field>
          <Field
            label={f.baseSalary}
            required
            error={errors.baseSalary}
            htmlFor="payroll-emp-base"
          >
            <Input
              id="payroll-emp-base"
              value={baseSalary}
              onChange={(e) => {
                setBaseSalary(e.target.value)
                clearError('baseSalary', 'deductions')
              }}
              inputMode="decimal"
              invalid={!!errors.baseSalary}
              disabled={saving}
              dir="ltr"
              className="num text-start"
              autoComplete="off"
              placeholder="0.00"
            />
          </Field>
          <Field label={f.allowances} error={errors.allowances} htmlFor="payroll-emp-allow">
            <Input
              id="payroll-emp-allow"
              value={allowances}
              onChange={(e) => {
                setAllowances(e.target.value)
                clearError('allowances', 'deductions')
              }}
              inputMode="decimal"
              invalid={!!errors.allowances}
              disabled={saving}
              dir="ltr"
              className="num text-start"
              autoComplete="off"
              placeholder="0.00"
            />
          </Field>
          <Field label={f.deductions} error={errors.deductions} htmlFor="payroll-emp-ded">
            <Input
              id="payroll-emp-ded"
              value={deductions}
              onChange={(e) => {
                setDeductions(e.target.value)
                clearError('deductions')
              }}
              inputMode="decimal"
              invalid={!!errors.deductions}
              disabled={saving}
              dir="ltr"
              className="num text-start"
              autoComplete="off"
              placeholder="0.00"
            />
          </Field>
        </div>

        <div className="rounded-2xl border border-line bg-surface-2/60 px-4 py-3">
          <p className="text-[11.5px] text-muted">{f.netPreview}</p>
          <p
            className={cn(
              'num mt-0.5 font-display text-[20px] font-semibold',
              netPreview !== null && netPreview < 0 ? 'text-danger' : 'text-ink',
            )}
          >
            {netPreview !== null ? formatUsd(netPreview, lang) : '—'}
          </p>
          {netPreview !== null && netPreview < 0 ? (
            <p className="mt-1 text-[11.5px] text-danger">{f.errors.deductionsTooHigh}</p>
          ) : null}
        </div>

        <label className="flex cursor-pointer items-center gap-2.5 text-[12.5px] text-ink">
          <input
            type="checkbox"
            checked={active}
            onChange={(e) => setActive(e.target.checked)}
            disabled={saving}
            className="size-4 accent-[var(--brand)]"
          />
          <span>{f.activeLabel}</span>
        </label>

        <Field label={f.notes} error={errors.notes} htmlFor="payroll-emp-notes">
          <Textarea
            id="payroll-emp-notes"
            value={notes}
            onChange={(e) => {
              setNotes(e.target.value)
              clearError('notes')
            }}
            maxLength={500}
            invalid={!!errors.notes}
            disabled={saving}
          />
        </Field>
      </form>
    </Modal>
  )
}

/* -------------------------------------------------------------------------- */
/*  Payroll runs                                                               */
/* -------------------------------------------------------------------------- */

function RunsSection({ canManage }: { canManage: boolean }) {
  const { lang } = useI18n()
  const p = tr(payrollStrings, lang)
  const settings = useAppStore((state) => state.settings)
  const runsState = useAsyncData<PayrollRunDto[]>(() => payrollApi.runs.list({ limit: 200 }), [])
  const runs = useMemo(() => runsState.data ?? [], [runsState.data])

  const [createOpen, setCreateOpen] = useState(false)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [detail, setDetail] = useState<PayrollRunDetailDto | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<unknown>(null)
  const [postTarget, setPostTarget] = useState<PayrollRunDetailDto | null>(null)
  const [reverseTarget, setReverseTarget] = useState<PayrollRunDetailDto | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<PayrollRunDetailDto | null>(null)
  const [deleting, setDeleting] = useState(false)

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  const showSkeleton = runsState.loading && runsState.data === null
  const fatalError = runsState.error !== null && runsState.data === null

  async function openDetail(id: number) {
    setSelectedId(id)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    try {
      const dto = await payrollApi.runs.get(id)
      setDetail(dto)
    } catch (err) {
      setDetailError(err)
    } finally {
      setDetailLoading(false)
    }
  }

  function closeDetail() {
    setSelectedId(null)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(false)
  }

  async function handleDeleteDraft() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await payrollApi.runs.removeDraft(deleteTarget.id)
      toast.success(fill(p.runs.toasts.deleted, { no: deleteTarget.runNo }))
      setDeleteTarget(null)
      closeDetail()
      await runsState.reload()
    } catch (err) {
      toast.error(payrollErrorText(err, p, p.runs.toasts.deleteFailed))
    } finally {
      setDeleting(false)
    }
  }

  function handlePrint(run: PayrollRunDetailDto) {
    const html = buildPayrollPrintHtml(run, { shopName, lang, p })
    printDocumentHtml(html, {
      title: `${p.print.sheetTitle} ${run.period} — ${shopName}`,
    })
  }

  return (
    <div className="space-y-4">
      {runsState.error !== null && runsState.data !== null ? (
        <RefreshErrorBanner
          message={payrollErrorText(runsState.error, p, p.refreshError)}
          retryLabel={p.retry}
          onRetry={() => void runsState.reload()}
        />
      ) : null}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <CardHeader
              title={p.runs.listTitle}
              icon={<ListChecks className="size-5" />}
            />
            {!showSkeleton ? (
              <Badge tone="neutral" className="num">
                {formatNumber(runs.length, 0, 0, lang)}
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="icon"
              aria-label={p.runs.refreshAria}
              title={p.refresh}
              onClick={() => void runsState.reload()}
            >
              <RefreshCw
                className={cn('size-4', runsState.loading ? 'animate-spin' : '')}
              />
            </Button>
            {canManage ? (
              <Button
                icon={<Plus className="size-4" />}
                onClick={() => setCreateOpen(true)}
              >
                {p.runs.newRun}
              </Button>
            ) : null}
          </div>
        </div>

        {showSkeleton ? (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[960px] text-start text-sm">
              <tbody>
                <TableSkeleton rows={5} cols={9} />
              </tbody>
            </table>
          </div>
        ) : fatalError ? (
          <div className="p-4 sm:p-5">
            <LoadErrorCard
              title={p.runs.loadErrorTitle}
              description={payrollErrorText(runsState.error, p, p.runs.loadErrorDescription)}
              retryLabel={p.retry}
              onRetry={() => void runsState.reload()}
            />
          </div>
        ) : runs.length === 0 ? (
          <EmptyState
            icon={<ListChecks className="size-6" />}
            title={p.runs.emptyTitle}
            description={p.runs.emptyDescription}
            action={
              canManage ? (
                <Button
                  icon={<Plus className="size-4" />}
                  onClick={() => setCreateOpen(true)}
                >
                  {p.runs.newRun}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="thin-scroll overflow-x-auto">
            <table className="w-full min-w-[960px] text-start text-sm">
              <thead>
                <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                    {p.runs.thNo}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {p.runs.thPeriod}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {p.runs.thPayDate}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                    {p.runs.thStatus}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {p.runs.thGross}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {p.runs.thDeductions}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {p.runs.thNet}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                    {p.runs.thEmployees}
                  </th>
                  <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-end font-medium">
                    {p.runs.thActions}
                  </th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <tr
                    key={run.id}
                    className="border-t border-line/70 align-top transition-colors hover:bg-surface-2/50"
                  >
                    <td className="num whitespace-nowrap px-4 py-3 text-[12.5px] font-medium text-ink">
                      {run.runNo}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3 text-[12.5px] text-ink">
                      {run.period}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3 text-[12px] text-muted">
                      {formatBusinessDate(run.payDate, lang)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3">
                      <Badge tone={RUN_STATUS_TONE[run.status]} dot>
                        {p.status[run.status]}
                      </Badge>
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                      {formatUsd(run.grossUsdCents, lang)}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                      {formatUsd(run.deductionsUsdCents, lang)}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] font-semibold text-ink">
                      {formatUsd(run.netUsdCents, lang)}
                    </td>
                    <td className="num whitespace-nowrap px-3 py-3 text-end text-[12.5px] text-ink">
                      {formatNumber(run.employeeCount, 0, 0, lang)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-end">
                      <div className="flex items-center justify-end gap-0.5">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={fill(p.runs.viewAria, { no: run.runNo })}
                          title={fill(p.runs.viewAria, { no: run.runNo })}
                          onClick={() => void openDetail(run.id)}
                        >
                          <Eye className="size-4" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {selectedId !== null ? (
        <Modal
          open
          onClose={closeDetail}
          size="xl"
          title={
            detail
              ? fill(p.runs.detail.title, { period: detail.period })
              : p.runs.listTitle
          }
          description={detail ? `${detail.runNo} · ${p.status[detail.status]}` : undefined}
          icon={<ListChecks className="size-5" />}
          closeLabel={p.close}
          footer={
            detail ? (
              <>
                {canManage && detail.status === 'draft' ? (
                  <Button
                    variant="danger"
                    icon={<Trash2 className="size-4" />}
                    onClick={() => setDeleteTarget(detail)}
                  >
                    {p.runs.detail.deleteDraft}
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  icon={<Printer className="size-4" />}
                  onClick={() => handlePrint(detail)}
                >
                  {p.runs.detail.print}
                </Button>
                {canManage && detail.status === 'draft' ? (
                  <Button
                    icon={<Banknote className="size-4" />}
                    onClick={() => setPostTarget(detail)}
                  >
                    {p.runs.detail.post}
                  </Button>
                ) : null}
                {canManage && detail.status === 'posted' ? (
                  <Button
                    variant="danger"
                    icon={<RotateCcw className="size-4" />}
                    onClick={() => setReverseTarget(detail)}
                  >
                    {p.runs.detail.reverse}
                  </Button>
                ) : null}
                <Button variant="secondary" onClick={closeDetail}>
                  {p.runs.detail.close}
                </Button>
              </>
            ) : (
              <Button variant="secondary" onClick={closeDetail}>
                {p.close}
              </Button>
            )
          }
        >
          {detailLoading ? (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                {[0, 1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-16 rounded-2xl" />
                ))}
              </div>
              <Skeleton className="h-24 rounded-2xl" />
              <Skeleton className="h-48 rounded-2xl" />
            </div>
          ) : detailError !== null ? (
            <LoadErrorCard
              title={p.runs.loadErrorTitle}
              description={payrollErrorText(detailError, p, p.runs.loadErrorDescription)}
              retryLabel={p.retry}
              onRetry={() => {
                if (selectedId !== null) void openDetail(selectedId)
              }}
            />
          ) : detail ? (
            <RunDetailBody run={detail} lang={lang} p={p} />
          ) : null}
        </Modal>
      ) : null}

      {createOpen ? (
        <CreateRunModal
          onClose={() => setCreateOpen(false)}
          onCreated={(created) => {
            setCreateOpen(false)
            void runsState.reload()
            setSelectedId(created.id)
            setDetail(created)
            setDetailError(null)
            setDetailLoading(false)
          }}
        />
      ) : null}

      {postTarget ? (
        <PostPayrollModal
          key={`post-${postTarget.id}`}
          run={postTarget}
          onClose={() => setPostTarget(null)}
          onPosted={(updated) => {
            setPostTarget(null)
            setDetail(updated)
            void runsState.reload()
          }}
        />
      ) : null}

      {reverseTarget ? (
        <ReversePayrollModal
          key={`reverse-${reverseTarget.id}`}
          run={reverseTarget}
          onClose={() => setReverseTarget(null)}
          onReversed={(updated) => {
            setReverseTarget(null)
            setDetail(updated)
            void runsState.reload()
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={p.runs.deleteDraft.title}
        confirmLabel={p.runs.deleteDraft.confirm}
        cancelLabel={p.runs.deleteDraft.cancel}
        loading={deleting}
        onConfirm={() => void handleDeleteDraft()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      >
        {deleteTarget ? (
          <div className="space-y-2">
            <p className="font-medium text-ink">
              {fill(p.runs.deleteDraft.message, {
                no: deleteTarget.runNo,
                period: deleteTarget.period,
              })}
            </p>
            <p className="text-[12.5px] leading-6 text-muted">
              {p.runs.deleteDraft.warning}
            </p>
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  )
}

function SummaryTile({
  label,
  value,
  accent,
}: {
  label: string
  value: string
  accent?: boolean
}) {
  return (
    <div className="rounded-2xl border border-line bg-surface-2/50 px-3.5 py-2.5">
      <p className="text-[11px] text-muted">{label}</p>
      <p
        className={cn(
          'num mt-0.5 font-display text-[15px] font-semibold',
          accent ? 'text-brand' : 'text-ink',
        )}
      >
        {value}
      </p>
    </div>
  )
}

function RunDetailBody({
  run,
  lang,
  p,
}: {
  run: PayrollRunDetailDto
  lang: Lang
  p: PayrollStrings
}) {
  const d = p.runs.detail
  const totals = useMemo(() => {
    let base = 0
    let allowances = 0
    let deductions = 0
    let net = 0
    for (const item of run.items) {
      base += item.baseSalaryUsdCents
      allowances += item.allowancesUsdCents
      deductions += item.deductionsUsdCents
      net += item.netUsdCents
    }
    return { base, allowances, deductions, net }
  }, [run.items])

  const info: Array<{ label: string; value: string }> = [
    { label: d.infoPeriod, value: run.period },
    { label: d.infoPayDate, value: formatBusinessDate(run.payDate, lang) },
    {
      label: d.infoMethod,
      value: run.status === 'draft' ? '—' : p.methods[run.paymentMethod],
    },
    {
      label: d.infoEntry,
      value: run.journalEntryId !== null ? `#${run.journalEntryId}` : d.noEntry,
    },
    {
      label: d.infoReversalEntry,
      value: run.reversalEntryId !== null ? `#${run.reversalEntryId}` : d.noReversal,
    },
    {
      label: d.infoShift,
      value: run.shiftId !== null ? `#${run.shiftId}` : d.noShift,
    },
    { label: d.infoCreatedAt, value: formatDateTime(run.createdAt, lang) || '—' },
  ]
  if (run.createdBy) info.push({ label: d.infoCreatedBy, value: run.createdBy })
  if (run.reversedBy) info.push({ label: d.infoReversedBy, value: run.reversedBy })
  if (run.reversedAt) {
    info.push({
      label: d.infoReversedAt,
      value: formatDateTime(run.reversedAt, lang) || '—',
    })
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <SummaryTile label={p.runs.thGross} value={formatUsd(run.grossUsdCents, lang)} />
        <SummaryTile
          label={p.runs.thDeductions}
          value={formatUsd(run.deductionsUsdCents, lang)}
        />
        <SummaryTile label={p.runs.thNet} value={formatUsd(run.netUsdCents, lang)} accent />
        <SummaryTile
          label={p.runs.thEmployees}
          value={formatNumber(run.employeeCount, 0, 0, lang)}
        />
      </div>

      <div className="grid grid-cols-1 gap-x-5 gap-y-2 rounded-2xl border border-line bg-surface-2/50 px-4 py-3 text-[12.5px] sm:grid-cols-2 lg:grid-cols-3">
        {info.map((row) => (
          <div key={row.label} className="flex items-baseline justify-between gap-3">
            <span className="text-muted">{row.label}</span>
            <span className="num font-medium text-ink" title={row.value}>
              {row.value}
            </span>
          </div>
        ))}
      </div>

      {run.note?.trim() ? (
        <div className="flex items-start gap-2 rounded-2xl border border-line bg-surface-2/40 px-3.5 py-2.5 text-[12.5px] leading-6 text-ink">
          <Info className="mt-1 size-4 shrink-0 text-muted" />
          <span>
            <span className="text-muted">{d.infoNote}: </span>
            {run.note}
          </span>
        </div>
      ) : null}

      <div>
        <h3 className="mb-2 font-display text-[13px] font-semibold text-ink">
          {d.itemsTitle}
        </h3>
        <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
          <table className="w-full min-w-[720px] text-start text-sm">
            <thead>
              <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-start font-medium">
                  {d.thEmployee}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                  {d.thPosition}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {d.thBase}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {d.thAllowances}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                  {d.thDeductions}
                </th>
                <th scope="col" className="whitespace-nowrap px-3.5 py-2.5 text-end font-medium">
                  {d.thNet}
                </th>
              </tr>
            </thead>
            <tbody>
              {run.items.map((item) => (
                <tr key={item.id} className="border-t border-line/70">
                  <td className="px-3.5 py-2.5 text-[12.5px] font-medium text-ink">
                    {item.employeeName}
                  </td>
                  <td className="px-3 py-2.5 text-[12px] text-muted">
                    {item.position || '—'}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                    {formatUsd(item.baseSalaryUsdCents, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                    {formatUsd(item.allowancesUsdCents, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] text-ink">
                    {formatUsd(item.deductionsUsdCents, lang)}
                  </td>
                  <td className="num whitespace-nowrap px-3.5 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                    {formatUsd(item.netUsdCents, lang)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-line bg-surface-2/60">
                <td colSpan={2} className="px-3.5 py-2.5 text-[12px] font-semibold text-ink">
                  {d.totals}
                </td>
                <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                  {formatUsd(totals.base, lang)}
                </td>
                <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                  {formatUsd(totals.allowances, lang)}
                </td>
                <td className="num whitespace-nowrap px-3 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                  {formatUsd(totals.deductions, lang)}
                </td>
                <td className="num whitespace-nowrap px-3.5 py-2.5 text-end text-[12.5px] font-semibold text-ink">
                  {formatUsd(totals.net, lang)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        <p className="mt-2 text-[11.5px] text-muted">
          {fill(d.itemCountLine, { count: run.employeeCount })}
        </p>
      </div>
    </div>
  )
}

function CreateRunModal({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (run: PayrollRunDetailDto) => void
}) {
  const { lang } = useI18n()
  const p = tr(payrollStrings, lang)
  const c = p.runs.create
  const today = todayIso()
  const [period, setPeriod] = useState(currentPeriodValue())
  const [payDate, setPayDate] = useState(today)
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)

  function clearError(...keys: string[]) {
    setErrors((prev) => {
      let changed = false
      const next = { ...prev }
      for (const key of keys) {
        if (next[key] !== undefined) {
          delete next[key]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return
    const next: Record<string, string> = {}
    const trimmedPeriod = period.trim()
    if (!trimmedPeriod) next.period = c.errors.periodRequired
    else if (!isIsoPeriod(trimmedPeriod)) next.period = c.errors.periodInvalid
    const trimmedDate = payDate.trim()
    if (!trimmedDate) next.payDate = c.errors.payDateRequired
    else if (!isIsoDate(trimmedDate)) next.payDate = c.errors.payDateInvalid
    else if (trimmedDate > today) next.payDate = c.errors.payDateFuture
    if (note.trim().length > 500) next.note = c.errors.noteTooLong
    setErrors(next)
    if (Object.keys(next).length > 0) return

    setSaving(true)
    try {
      const created = await payrollApi.runs.createDraft({
        period: trimmedPeriod,
        payDate: trimmedDate,
        note: note.trim() || null,
        clientRequestId: newClientRequestId(),
      })
      toast.success(fill(p.runs.toasts.created, { no: created.runNo }))
      onCreated(created)
    } catch (err) {
      toast.error(payrollErrorText(err, p, p.runs.toasts.createFailed))
      const details =
        err instanceof ApiRequestError
          ? (err.details as { field?: unknown } | undefined)
          : undefined
      if (details?.field === 'period') setErrors((prev) => ({ ...prev, period: c.errors.periodInvalid }))
      if (details?.field === 'payDate') setErrors((prev) => ({ ...prev, payDate: c.errors.payDateInvalid }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose()
      }}
      size="md"
      dismissible={!saving}
      title={c.title}
      description={c.subtitle}
      icon={<ListChecks className="size-5" />}
      closeLabel={p.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {p.cancel}
          </Button>
          <Button type="submit" form="payroll-create-run-form" loading={saving}>
            {saving ? c.submitting : c.submit}
          </Button>
        </>
      }
    >
      <form id="payroll-create-run-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label={c.period} required error={errors.period} htmlFor="payroll-run-period">
            <Input
              id="payroll-run-period"
              type="month"
              value={period}
              onChange={(e) => {
                setPeriod(e.target.value)
                clearError('period')
              }}
              invalid={!!errors.period}
              disabled={saving}
              dir="ltr"
              className="num text-start"
            />
          </Field>
          <Field label={c.payDate} required error={errors.payDate} htmlFor="payroll-run-paydate">
            <Input
              id="payroll-run-paydate"
              type="date"
              value={payDate}
              max={today}
              onChange={(e) => {
                setPayDate(e.target.value)
                clearError('payDate')
              }}
              invalid={!!errors.payDate}
              disabled={saving}
              dir="ltr"
              className="num text-start"
            />
          </Field>
        </div>
        <Field label={c.note} error={errors.note} htmlFor="payroll-run-note">
          <Textarea
            id="payroll-run-note"
            value={note}
            onChange={(e) => {
              setNote(e.target.value)
              clearError('note')
            }}
            maxLength={500}
            placeholder={c.notePlaceholder}
            invalid={!!errors.note}
            disabled={saving}
          />
        </Field>
      </form>
    </Modal>
  )
}

function PostPayrollModal({
  run,
  onClose,
  onPosted,
}: {
  run: PayrollRunDetailDto
  onClose: () => void
  onPosted: (run: PayrollRunDetailDto) => void
}) {
  const { lang } = useI18n()
  const p = tr(payrollStrings, lang)
  const t = p.runs.post
  const [method, setMethod] = useState<PayrollPaymentMethod>('cash')
  const [submitError, setSubmitError] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)

  const isDrawer = method === 'cash' || method === 'shamcash'
  const methodHint =
    method === 'cash'
      ? t.cashWarning
      : method === 'shamcash'
        ? t.shamcashWarning
        : method === 'card'
          ? t.cardHint
          : t.walletHint

  async function handlePost() {
    if (saving) return
    if (!PAYMENT_METHODS.includes(method)) {
      setSubmitError(t.errors.methodRequired)
      return
    }
    setSubmitError(undefined)
    setSaving(true)
    try {
      const updated = await payrollApi.runs.post(run.id, {
        paymentMethod: method,
        clientRequestId: newClientRequestId(),
      })
      toast.success(fill(p.runs.toasts.posted, { no: updated.runNo }))
      onPosted(updated)
    } catch (err) {
      setSubmitError(payrollErrorText(err, p, p.runs.toasts.postFailed))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose()
      }}
      size="md"
      dismissible={!saving}
      title={t.title}
      description={t.subtitle}
      icon={<Banknote className="size-5" />}
      closeLabel={p.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {p.cancel}
          </Button>
          <Button onClick={() => void handlePost()} loading={saving}>
            {saving ? t.confirming : t.confirm}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <SummaryTile label={p.runs.thGross} value={formatUsd(run.grossUsdCents, lang)} />
          <SummaryTile
            label={p.runs.thDeductions}
            value={formatUsd(run.deductionsUsdCents, lang)}
          />
          <SummaryTile label={p.runs.thNet} value={formatUsd(run.netUsdCents, lang)} accent />
          <SummaryTile
            label={p.runs.thEmployees}
            value={formatNumber(run.employeeCount, 0, 0, lang)}
          />
        </div>

        <Field label={t.method} required hint={t.methodHint} htmlFor="payroll-post-method">
          <Select
            id="payroll-post-method"
            value={method}
            onChange={(e) => {
              setMethod(e.target.value as PayrollPaymentMethod)
              setSubmitError(undefined)
            }}
            disabled={saving}
          >
            {PAYMENT_METHODS.map((option) => (
              <option key={option} value={option}>
                {p.methods[option]}
              </option>
            ))}
          </Select>
        </Field>

        <InlineAlert
          tone={isDrawer ? 'warning' : 'info'}
          icon={<Info className="size-4" />}
        >
          {methodHint}
        </InlineAlert>

        {submitError ? (
          <InlineAlert tone="danger" icon={<Info className="size-4" />}>
            {submitError}
          </InlineAlert>
        ) : null}
      </div>
    </Modal>
  )
}

function ReversePayrollModal({
  run,
  onClose,
  onReversed,
}: {
  run: PayrollRunDetailDto
  onClose: () => void
  onReversed: (run: PayrollRunDetailDto) => void
}) {
  const { lang } = useI18n()
  const p = tr(payrollStrings, lang)
  const t = p.runs.reverse
  const today = todayIso()
  const [entryDate, setEntryDate] = useState(today)
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [submitError, setSubmitError] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)

  function clearError(...keys: string[]) {
    setErrors((prev) => {
      let changed = false
      const next = { ...prev }
      for (const key of keys) {
        if (next[key] !== undefined) {
          delete next[key]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return
    const next: Record<string, string> = {}
    const trimmedDate = entryDate.trim()
    if (trimmedDate !== '') {
      if (!isIsoDate(trimmedDate)) next.entryDate = t.errors.dateInvalid
      else if (trimmedDate > today) next.entryDate = t.errors.dateFuture
      else if (trimmedDate < run.payDate) next.entryDate = t.errors.dateBeforePayDate
    }
    if (note.trim().length > 500) next.note = t.errors.noteTooLong
    setErrors(next)
    if (Object.keys(next).length > 0) return

    setSubmitError(undefined)
    setSaving(true)
    try {
      const updated = await payrollApi.runs.reverse(run.id, {
        entryDate: trimmedDate || undefined,
        note: note.trim() || null,
      })
      toast.success(fill(p.runs.toasts.reversed, { no: updated.runNo }))
      onReversed(updated)
    } catch (err) {
      setSubmitError(payrollErrorText(err, p, p.runs.toasts.reverseFailed))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose()
      }}
      size="md"
      dismissible={!saving}
      title={t.title}
      description={t.subtitle}
      icon={<RotateCcw className="size-5" />}
      closeLabel={p.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {p.cancel}
          </Button>
          <Button
            type="submit"
            form="payroll-reverse-form"
            variant="danger"
            loading={saving}
          >
            {saving ? t.confirming : t.confirm}
          </Button>
        </>
      }
    >
      <form id="payroll-reverse-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="rounded-2xl border border-line bg-surface-2/50 px-3.5 py-2.5 text-[12.5px] text-ink">
          <span className="text-muted">{p.runs.thNo}: </span>
          <span className="num font-medium">{run.runNo}</span>
          <span className="mx-2 text-muted">·</span>
          <span className="text-muted">{p.runs.thNet}: </span>
          <span className="num font-medium">{formatUsd(run.netUsdCents, lang)}</span>
        </div>
        <Field label={t.date} error={errors.entryDate} htmlFor="payroll-reverse-date">
          <Input
            id="payroll-reverse-date"
            type="date"
            value={entryDate}
            min={run.payDate}
            max={today}
            onChange={(e) => {
              setEntryDate(e.target.value)
              clearError('entryDate')
            }}
            invalid={!!errors.entryDate}
            disabled={saving}
            dir="ltr"
            className="num text-start"
          />
        </Field>
        <Field label={t.note} error={errors.note} htmlFor="payroll-reverse-note">
          <Textarea
            id="payroll-reverse-note"
            value={note}
            onChange={(e) => {
              setNote(e.target.value)
              clearError('note')
            }}
            maxLength={500}
            placeholder={t.notePlaceholder}
            invalid={!!errors.note}
            disabled={saving}
          />
        </Field>
        {submitError ? (
          <InlineAlert tone="danger" icon={<Info className="size-4" />}>
            {submitError}
          </InlineAlert>
        ) : null}
      </form>
    </Modal>
  )
}

/* -------------------------------------------------------------------------- */
/*  Printable payroll sheet (FOREST MIST inline styles)                        */
/* -------------------------------------------------------------------------- */

const PRINT_COLORS = {
  navy: '#001b2e',
  deep: '#1d3f58',
  mid: '#537692',
  light: '#b3cde4',
  tint: '#eef3f9',
  white: '#ffffff',
  success: '#0f6b4a',
  danger: '#b42318',
} as const

function buildPayrollPrintHtml(
  run: PayrollRunDetailDto,
  ctx: { shopName: string; lang: Lang; p: PayrollStrings },
): string {
  const { shopName, lang, p } = ctx
  const pr = p.print
  const c = PRINT_COLORS
  const dir = lang === 'ar' ? 'rtl' : 'ltr'
  const shop = shopName.trim() || 'Barhomnz'

  const thHtml = (label: string, align: 'start' | 'end' = 'start'): string =>
    `<th style="padding:7px 8px;border:1px solid ${c.mid};background:${c.deep};color:${c.white};font-weight:600;font-size:11px;text-align:${align};white-space:nowrap;">${escapeHtml(label)}</th>`

  const tdHtml = (
    html: string,
    opts: {
      align?: 'start' | 'end'
      bold?: boolean
      bg?: string
      color?: string
      colSpan?: number
      nowrap?: boolean
    } = {},
  ): string =>
    `<td${opts.colSpan ? ` colspan="${opts.colSpan}"` : ''} style="padding:6px 8px;border:1px solid ${c.light};font-size:11px;vertical-align:top;text-align:${opts.align ?? 'start'};${opts.bold ? 'font-weight:700;' : ''}${opts.bg ? `background:${opts.bg};` : ''}${opts.color ? `color:${opts.color};` : ''}${opts.nowrap ? 'white-space:nowrap;' : ''}">${html}</td>`

  const money = (cents: number): string => escapeHtml(formatUsd(cents, lang))

  const totals = run.items.reduce(
    (acc, item) => ({
      base: acc.base + item.baseSalaryUsdCents,
      allowances: acc.allowances + item.allowancesUsdCents,
      deductions: acc.deductions + item.deductionsUsdCents,
      net: acc.net + item.netUsdCents,
    }),
    { base: 0, allowances: 0, deductions: 0, net: 0 },
  )

  const summaryTiles = [
    { label: pr.thBase, value: money(totals.base) },
    { label: pr.thAllowances, value: money(totals.allowances) },
    { label: pr.thDeductions, value: money(run.deductionsUsdCents) },
    { label: pr.thNet, value: money(run.netUsdCents) },
  ]
    .map(
      (tile) =>
        `<div style="flex:1 1 130px;min-width:120px;border:1px solid ${c.light};background:${c.tint};padding:8px 10px;">` +
        `<div style="font-size:10px;color:${c.mid};">${escapeHtml(tile.label)}</div>` +
        `<div style="font-size:12.5px;font-weight:700;color:${c.navy};margin-top:2px;">${tile.value}</div>` +
        `</div>`,
    )
    .join('')
  const summaryHtml = `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:12px;">${summaryTiles}</div>`

  const infoRows: Array<{ label: string; value: string }> = [
    { label: pr.runNo, value: run.runNo },
    { label: pr.period, value: run.period },
    { label: pr.payDate, value: formatBusinessDate(run.payDate, lang) },
    { label: pr.status, value: p.status[run.status] },
  ]
  if (run.status !== 'draft') {
    infoRows.push({ label: pr.method, value: p.methods[run.paymentMethod] })
  }
  if (run.journalEntryId !== null) {
    infoRows.push({ label: pr.entryNo, value: `#${run.journalEntryId}` })
  }
  if (run.reversalEntryId !== null) {
    infoRows.push({ label: pr.reversalEntry, value: `#${run.reversalEntryId}` })
  }
  const infoLines: string[] = []
  for (let i = 0; i < infoRows.length; i += 2) {
    const first = infoRows[i]
    const second = infoRows[i + 1]
    infoLines.push(
      '<tr>' +
        tdHtml(escapeHtml(first.label), { bg: c.tint, bold: true }) +
        tdHtml(escapeHtml(first.value)) +
        (second
          ? tdHtml(escapeHtml(second.label), { bg: c.tint, bold: true }) +
            tdHtml(escapeHtml(second.value))
          : `<td colspan="2" style="border:1px solid ${c.light};padding:6px 8px;"></td>`) +
        '</tr>',
    )
  }
  const infoHtml =
    `<table style="width:100%;border-collapse:collapse;margin-top:10px;table-layout:fixed;"><tbody>` +
    infoLines.join('') +
    `</tbody></table>`

  const itemRows = run.items.map(
    (item) =>
      `<tr>` +
      tdHtml(escapeHtml(item.employeeName), { bold: true }) +
      tdHtml(escapeHtml(item.position || '—')) +
      tdHtml(money(item.baseSalaryUsdCents), { align: 'end', nowrap: true }) +
      tdHtml(money(item.allowancesUsdCents), { align: 'end', nowrap: true }) +
      tdHtml(money(item.deductionsUsdCents), { align: 'end', nowrap: true }) +
      tdHtml(money(item.netUsdCents), { align: 'end', nowrap: true, bold: true }) +
      `</tr>`,
  )
  itemRows.push(
    `<tr>` +
      tdHtml(escapeHtml(pr.totals), { bold: true, bg: c.tint, colSpan: 2 }) +
      tdHtml(money(totals.base), { align: 'end', bold: true, bg: c.tint, nowrap: true }) +
      tdHtml(money(totals.allowances), { align: 'end', bold: true, bg: c.tint, nowrap: true }) +
      tdHtml(money(totals.deductions), { align: 'end', bold: true, bg: c.tint, nowrap: true }) +
      tdHtml(money(totals.net), { align: 'end', bold: true, bg: c.tint, nowrap: true }) +
      `</tr>`,
  )
  const itemsTable =
    `<table style="width:100%;border-collapse:collapse;margin-top:6px;table-layout:auto;">` +
    `<thead><tr>` +
    thHtml(pr.thEmployee) +
    thHtml(pr.thPosition) +
    thHtml(pr.thBase, 'end') +
    thHtml(pr.thAllowances, 'end') +
    thHtml(pr.thDeductions, 'end') +
    thHtml(pr.thNet, 'end') +
    `</tr></thead><tbody>${itemRows.join('')}</tbody></table>`

  const noteHtml = run.note?.trim()
    ? `<div style="margin-top:10px;border:1px solid ${c.light};background:${c.tint};padding:7px 10px;font-size:11px;color:${c.deep};">` +
      `<span style="font-weight:700;">${escapeHtml(pr.note)}:</span> ${escapeHtml(run.note.trim())}` +
      `</div>`
    : ''

  const signatures = [pr.signatures.prepared, pr.signatures.accountant, pr.signatures.manager]
    .map(
      (label) =>
        `<div style="flex:1 1 140px;min-width:120px;">` +
        `<div style="height:34px;"></div>` +
        `<div style="border-top:1px solid ${c.deep};padding-top:4px;font-size:10.5px;color:${c.deep};text-align:center;font-weight:600;">${escapeHtml(label)}</div>` +
        `</div>`,
    )
    .join('')
  const signaturesHtml =
    `<div style="margin-top:28px;display:flex;flex-wrap:wrap;gap:24px;page-break-inside:avoid;">${signatures}</div>`

  let printedAt = ''
  try {
    printedAt = new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date())
  } catch {
    printedAt = new Date().toLocaleString()
  }

  const statusColor = run.status === 'posted' ? c.success : run.status === 'reversed' ? c.danger : c.mid

  return (
    `<div dir="${dir}" lang="${lang}" style="font-family:'Segoe UI', Tahoma, Arial, sans-serif;color:${c.navy};background:${c.white};padding:2px;line-height:1.5;">` +
    `<div style="display:flex;justify-content:space-between;align-items:flex-end;gap:16px;border-bottom:3px solid ${c.navy};padding-bottom:10px;">` +
    `<div style="min-width:0;">` +
    `<div style="font-size:19px;font-weight:800;color:${c.navy};">${escapeHtml(shop)}</div>` +
    `<div style="font-size:10.5px;color:${c.mid};margin-top:3px;">Barhomnz</div>` +
    `</div>` +
    `<div style="text-align:end;min-width:0;">` +
    `<div style="font-size:16px;font-weight:700;color:${c.deep};">${escapeHtml(`${pr.sheetTitle} — ${run.period}`)}</div>` +
    `<div style="font-size:11px;color:${statusColor};margin-top:3px;font-weight:600;">${escapeHtml(p.status[run.status])} · ${escapeHtml(run.runNo)}</div>` +
    `</div>` +
    `</div>` +
    summaryHtml +
    infoHtml +
    itemsTable +
    noteHtml +
    signaturesHtml +
    `<div style="margin-top:16px;border-top:1px solid ${c.light};padding-top:6px;display:flex;justify-content:space-between;gap:12px;font-size:10px;color:${c.mid};">` +
    `<span>${escapeHtml(pr.generatedAt)}: ${escapeHtml(printedAt)}</span>` +
    `<span>${escapeHtml(shop)} · Barhomnz</span>` +
    `</div>` +
    `</div>`
  )
}

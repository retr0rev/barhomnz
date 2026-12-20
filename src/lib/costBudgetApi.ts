/**
 * Cost centers + budgets API client (v5.0 advanced suite).
 *
 * Paths omit the `/api` prefix (`requestJson` adds `API_BASE`). DTOs mirror
 * `server/api/costCenters.ts` and `server/api/budgets.ts` field-for-field.
 */
import { requestJson } from './api'

/* ------------------------------------------------------------------ */
/* Cost centers                                                        */
/* ------------------------------------------------------------------ */

export interface CostCenterDto {
  id: number
  code: string
  nameAr: string
  nameEn: string
  active: boolean
  createdAt: string
  updatedAt: string
}

export interface CostCenterInput {
  code: string
  nameAr: string
  nameEn: string
  active?: boolean
}

export interface CostCenterPatchInput {
  code?: string
  nameAr?: string
  nameEn?: string
  active?: boolean
}

export interface CostCenterReportRowDto {
  costCenterId: number | null
  code: string | null
  nameAr: string
  nameEn: string
  revenueUsdCents: number
  expenseUsdCents: number
  netUsdCents: number
  linesCount: number
}

export interface CostCenterReportDto {
  from: string
  to: string
  rows: CostCenterReportRowDto[]
  totals: {
    revenueUsdCents: number
    expenseUsdCents: number
    netUsdCents: number
  }
}

export const costCentersApi = {
  /** GET `/accounting/cost-centers?includeInactive=1` — active only by default. */
  list(includeInactive = false): Promise<CostCenterDto[]> {
    return requestJson<CostCenterDto[]>(
      `/accounting/cost-centers${includeInactive ? '?includeInactive=1' : ''}`,
    )
  },

  /** POST `/accounting/cost-centers` → 201 `CostCenterDto`. */
  create(input: CostCenterInput): Promise<CostCenterDto> {
    return requestJson<CostCenterDto>('/accounting/cost-centers', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  /** PATCH `/accounting/cost-centers/:id` → updated `CostCenterDto`. */
  update(id: number, patch: CostCenterPatchInput): Promise<CostCenterDto> {
    return requestJson<CostCenterDto>(`/accounting/cost-centers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
  },

  /** DELETE `/accounting/cost-centers/:id` → `{ deleted }` (409 if in use). */
  remove(id: number): Promise<{ deleted: number }> {
    return requestJson<{ deleted: number }>(`/accounting/cost-centers/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    })
  },

  /** GET `/accounting/cost-centers/report?from=&to=` — P&L per cost center. */
  report(params: { from?: string; to?: string } = {}): Promise<CostCenterReportDto> {
    const search = new URLSearchParams()
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    const query = search.toString()
    return requestJson<CostCenterReportDto>(
      `/accounting/cost-centers/report${query ? `?${query}` : ''}`,
    )
  },
}

/* ------------------------------------------------------------------ */
/* Budgets                                                             */
/* ------------------------------------------------------------------ */

export interface BudgetLineDto {
  id: number
  accountId: number
  code: string
  nameAr: string
  nameEn: string
  type: 'revenue' | 'expense'
  amountUsdCents: number
  actualUsdCents: number
  /** `actual - budget`: expense over budget is positive; revenue over target is positive. */
  varianceUsdCents: number
  /** `actual / budget` in basis points, or `null` when the budget is zero. */
  utilizationBp: number | null
}

export interface BudgetDto {
  id: number
  fiscalYear: number
  name: string
  note: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
  lines: BudgetLineDto[]
  totalBudgetUsdCents: number
  totalActualUsdCents: number
}

export interface BudgetLineInput {
  accountId: number
  amountUsdCents: number
}

export interface BudgetCreateInput {
  year: number
  name: string
  note?: string | null
  lines: BudgetLineInput[]
}

export interface BudgetPatchInput {
  name?: string
  note?: string | null
  lines?: BudgetLineInput[]
}

export const budgetsApi = {
  /** GET `/accounting/budgets?year=&asOf=` — budgets for a fiscal year with actuals. */
  async list(params: { year?: number; asOf?: string } = {}): Promise<BudgetDto[]> {
    const search = new URLSearchParams()
    if (params.year !== undefined) search.set('year', String(params.year))
    if (params.asOf) search.set('asOf', params.asOf)
    const query = search.toString()
    const rows = await requestJson<unknown[]>(`/accounting/budgets${query ? `?${query}` : ''}`)
    return Array.isArray(rows) ? (rows as BudgetDto[]) : []
  },

  /** POST `/accounting/budgets` → 201 `BudgetDto`. */
  create(input: BudgetCreateInput): Promise<BudgetDto> {
    return requestJson<BudgetDto>('/accounting/budgets', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  /** PATCH `/accounting/budgets/:id` → updated `BudgetDto`. */
  update(id: number, patch: BudgetPatchInput): Promise<BudgetDto> {
    return requestJson<BudgetDto>(`/accounting/budgets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
  },

  /** DELETE `/accounting/budgets/:id` → `{ deleted }`. */
  remove(id: number): Promise<{ deleted: number }> {
    return requestJson<{ deleted: number }>(`/accounting/budgets/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    })
  },
}

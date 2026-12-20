/**
 * Client bindings for the payroll API (`/api/accounting/employees` and
 * `/api/accounting/payroll`, v5.0). All requests go through `requestJson`
 * from `./api` so failures surface as `ApiRequestError` with the server code.
 */
import { requestJson } from './api'

/* -------------------------------------------------------------------------- */
/*  Employees                                                                  */
/* -------------------------------------------------------------------------- */

export interface EmployeeDto {
  id: number
  code: string | null
  name: string
  position: string | null
  phone: string | null
  hireDate: string | null
  baseSalaryUsdCents: number
  allowancesUsdCents: number
  deductionsUsdCents: number
  active: boolean
  notes: string | null
  createdAt: string
  updatedAt: string
}

export interface EmployeeInput {
  code?: string | null
  name: string
  position?: string | null
  phone?: string | null
  hireDate?: string | null
  baseSalaryUsdCents: number
  allowancesUsdCents?: number
  deductionsUsdCents?: number
  active?: boolean
  notes?: string | null
}

export type EmployeeUpdateInput = Partial<EmployeeInput>

/* -------------------------------------------------------------------------- */
/*  Payroll runs                                                               */
/* -------------------------------------------------------------------------- */

export type PayrollStatus = 'draft' | 'posted' | 'reversed'
export type PayrollPaymentMethod = 'cash' | 'shamcash' | 'card' | 'wallet'

export interface PayrollRunDto {
  id: number
  runNo: string
  period: string
  payDate: string
  status: PayrollStatus
  grossUsdCents: number
  deductionsUsdCents: number
  netUsdCents: number
  paymentMethod: PayrollPaymentMethod
  shiftId: number | null
  journalEntryId: number | null
  reversalEntryId: number | null
  note: string | null
  createdBy: string | null
  createdAt: string
  reversedBy: string | null
  reversedAt: string | null
  employeeCount: number
}

export interface PayrollItemDto {
  id: number
  employeeId: number
  employeeName: string
  position: string | null
  baseSalaryUsdCents: number
  allowancesUsdCents: number
  deductionsUsdCents: number
  netUsdCents: number
}

export interface PayrollRunDetailDto extends PayrollRunDto {
  items: PayrollItemDto[]
}

export interface PayrollListFilters {
  period?: string
  status?: PayrollStatus
  limit?: number
}

export interface PayrollCreateInput {
  period: string
  payDate: string
  note?: string | null
  clientRequestId?: string
}

export interface PayrollPostInput {
  paymentMethod: PayrollPaymentMethod
  clientRequestId?: string
}

export interface PayrollReverseInput {
  entryDate?: string
  note?: string | null
}

function runsQuery(filters: PayrollListFilters): string {
  const params = new URLSearchParams()
  if (filters.period) params.set('period', filters.period)
  if (filters.status) params.set('status', filters.status)
  if (filters.limit !== undefined) params.set('limit', String(filters.limit))
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

/* -------------------------------------------------------------------------- */
/*  API                                                                        */
/* -------------------------------------------------------------------------- */

export const payrollApi = {
  employees: {
    /** GET `/api/accounting/employees` — active only unless `includeInactive`. */
    async list(includeInactive = false): Promise<EmployeeDto[]> {
      return requestJson<EmployeeDto[]>(
        `/accounting/employees${includeInactive ? '?includeInactive=1' : ''}`,
      )
    },

    async create(input: EmployeeInput): Promise<EmployeeDto> {
      return requestJson<EmployeeDto>('/accounting/employees', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    async update(id: number, input: EmployeeUpdateInput): Promise<EmployeeDto> {
      return requestJson<EmployeeDto>(`/accounting/employees/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      })
    },

    async remove(id: number): Promise<{ deleted: number }> {
      return requestJson<{ deleted: number }>(`/accounting/employees/${id}`, {
        method: 'DELETE',
      })
    },
  },

  runs: {
    /** GET `/api/accounting/payroll` — newest first. */
    async list(filters: PayrollListFilters = {}): Promise<PayrollRunDto[]> {
      return requestJson<PayrollRunDto[]>(`/accounting/payroll${runsQuery(filters)}`)
    },

    async get(id: number): Promise<PayrollRunDetailDto> {
      return requestJson<PayrollRunDetailDto>(`/accounting/payroll/${id}`)
    },

    /** POST `/api/accounting/payroll` — create a draft run. */
    async createDraft(input: PayrollCreateInput): Promise<PayrollRunDetailDto> {
      return requestJson<PayrollRunDetailDto>('/accounting/payroll', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    async removeDraft(id: number): Promise<{ deleted: number }> {
      return requestJson<{ deleted: number }>(`/accounting/payroll/${id}`, {
        method: 'DELETE',
      })
    },

    /** POST `/api/accounting/payroll/:id/post` — post a draft run to the GL. */
    async post(id: number, input: PayrollPostInput): Promise<PayrollRunDetailDto> {
      return requestJson<PayrollRunDetailDto>(`/accounting/payroll/${id}/post`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },

    /** POST `/api/accounting/payroll/:id/reverse` — reverse a posted run. */
    async reverse(id: number, input: PayrollReverseInput = {}): Promise<PayrollRunDetailDto> {
      return requestJson<PayrollRunDetailDto>(`/accounting/payroll/${id}/reverse`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
  },
}

export default payrollApi

import { requestJson } from './api'

export interface PeriodLockDto {
  locked: boolean
  lockedThrough: string | null
  closingId: number | null
  fiscalYear: number | null
}

export const periodLockApi = {
  /** GET `/api/accounting/period-lock` — active closing-derived lock status. */
  async get(): Promise<PeriodLockDto> {
    return requestJson<PeriodLockDto>('/accounting/period-lock')
  },
}

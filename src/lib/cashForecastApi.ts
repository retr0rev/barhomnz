/**
 * Client for the cash-flow forecast report:
 * `GET /api/accounting/cash-forecast?days=30|60|90`.
 */
import { requestJson } from './api'

export type CashForecastDays = 30 | 60 | 90
export type CashForecastItemKind = 'invoice' | 'cheque'

export interface CashForecastBucketDto {
  index: number
  from: string
  to: string
  inflowsUsdCents: number
  outflowsUsdCents: number
  netUsdCents: number
  closingUsdCents: number
}

export interface CashForecastItemDto {
  date: string
  partyName: string | null
  ref: string | null
  description: string | null
  amountUsdCents: number
  kind: CashForecastItemKind
}

export interface CashForecastReportDto {
  asOf: string
  days: CashForecastDays
  openingCashUsdCents: number
  expectedInflowsUsdCents: number
  expectedOutflowsUsdCents: number
  netUsdCents: number
  projectedClosingUsdCents: number
  buckets: CashForecastBucketDto[]
  inflows: CashForecastItemDto[]
  outflows: CashForecastItemDto[]
}

export const cashForecastApi = {
  async get(params: { days?: CashForecastDays } = {}): Promise<CashForecastReportDto> {
    const search = new URLSearchParams()
    if (params.days !== undefined) search.set('days', String(params.days))
    const query = search.toString()
    return requestJson<CashForecastReportDto>(
      `/accounting/cash-forecast${query ? `?${query}` : ''}`,
    )
  },
}

export default cashForecastApi

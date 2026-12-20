/**
 * Client for the AR/AP aging report:
 * `GET /api/accounting/aging?partyType=customer|supplier&asOf=YYYY-MM-DD`.
 */
import { requestJson } from './api'

export type AgingPartyType = 'customer' | 'supplier'
export type AgingBucketKey = 'current' | 'd1_30' | 'd31_60' | 'd61_90' | 'd90plus'

export interface AgingBucketsDto {
  current: number
  d1_30: number
  d31_60: number
  d61_90: number
  d90plus: number
}

export interface AgingDocumentDto {
  entryId: number
  entryNo: string
  date: string
  dueDate: string
  ref: string | null
  description: string | null
  sourceType: string | null
  originalUsdCents: number
  outstandingUsdCents: number
  daysOverdue: number
  bucket: AgingBucketKey
}

export interface AgingPartyDto {
  partyId: number | null
  partyName: string | null
  phone: string | null
  paymentTermDays: number
  creditLimitUsdCents: number | null
  totalUsdCents: number
  buckets: AgingBucketsDto
  documents: AgingDocumentDto[]
}

export interface AgingTotalsDto extends AgingBucketsDto {
  totalUsdCents: number
}

export interface AgingReportDto {
  partyType: AgingPartyType
  asOf: string
  parties: AgingPartyDto[]
  totals: AgingTotalsDto
  ledgerTotalUsdCents: number
  differenceUsdCents: number
  creditBalanceUsdCents: number
}

export const agingApi = {
  async get(params: { partyType: AgingPartyType; asOf?: string }): Promise<AgingReportDto> {
    const search = new URLSearchParams()
    search.set('partyType', params.partyType)
    if (params.asOf?.trim()) search.set('asOf', params.asOf.trim())
    return requestJson<AgingReportDto>(`/accounting/aging?${search.toString()}`)
  },
}

export default agingApi

/**
 * Tax report API client (v5.0) — `GET /api/accounting/tax-report?from=&to=`.
 * Uses the shared `requestJson` wrapper from `./api` (never edits it).
 */
import { requestJson } from './api'

export interface TaxReportMonthDto {
  /** `YYYY-MM` calendar month intersecting the requested range. */
  month: string
  salesTaxUsdCents: number
  purchaseTaxUsdCents: number
  netUsdCents: number
}

export interface TaxReportDto {
  from: string
  to: string
  salesTaxUsdCents: number
  purchaseTaxUsdCents: number
  /** salesTax − purchaseTax; positive = payable, negative = refundable. */
  netTaxUsdCents: number
  salesTaxableUsdCents: number
  purchaseTaxableUsdCents: number
  /** Number of sales invoices (`sales` rows) in the range. */
  invoiceCount: number
  monthly: TaxReportMonthDto[]
  /** Server-side conventions note (UTC purchase date, pre-tax returns). */
  note?: string
}

export interface TaxReportQuery {
  from?: string
  to?: string
}

export const taxApi = {
  /** GET `/api/accounting/tax-report` — defaults to the current store month. */
  async get(params: TaxReportQuery = {}): Promise<TaxReportDto> {
    const query = new URLSearchParams()
    if (params.from) query.set('from', params.from)
    if (params.to) query.set('to', params.to)
    const suffix = query.toString()
    return requestJson<TaxReportDto>(
      `/accounting/tax-report${suffix ? `?${suffix}` : ''}`,
    )
  },
}

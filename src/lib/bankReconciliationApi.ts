/**
 * Bank reconciliation API client (Barhomnz 5.0).
 *
 * Mirrors the DTOs exported by `server/api/bankReconciliation.ts`:
 * - `GET    /api/accounting/bank-reconciliations?accountId=&asOf=` → draft
 * - `POST   /api/accounting/bank-reconciliations`                  → 201 DTO
 * - `GET    /api/accounting/bank-reconciliations/:id`              → DTO
 * - `DELETE /api/accounting/bank-reconciliations/:id`              → { deleted }
 */
import { requestJson } from './api'

export interface BankReconciliationAccountDto {
  id: number
  code: string
  nameAr: string
  nameEn: string
  systemKey: string | null
}

export interface BankReconciliationLineDto {
  journalLineId: number
  entryId: number
  entryNo: string
  entryDate: string
  description: string
  memo: string | null
  partyName: string | null
  sourceType: string | null
  sourceRef: string | null
  debitUsdCents: number
  creditUsdCents: number
  runningBalanceUsdCents: number
  cleared: boolean
  reconciliationId: number | null
}

export interface BankReconciliationDto {
  id: number
  accountId: number
  accountCode: string
  accountNameAr: string
  accountNameEn: string
  statementDate: string
  statementBalanceUsdCents: number
  bookBalanceUsdCents: number
  clearedBalanceUsdCents: number
  differenceUsdCents: number
  note: string | null
  createdBy: string | null
  createdAt: string
  clearedLineIds: number[]
}

export interface BankReconciliationDraftDto {
  account: BankReconciliationAccountDto
  asOf: string
  bookBalanceUsdCents: number
  clearedBalanceUsdCents: number
  statementBalanceUsdCents: number | null
  differenceUsdCents: number | null
  lines: BankReconciliationLineDto[]
  lastReconciliation: BankReconciliationDto | null
  history: BankReconciliationDto[]
}

export interface BankReconciliationCreateInput {
  accountId: number
  statementDate: string
  statementBalanceUsdCents: number
  clearedLineIds: number[]
  note?: string | null
  clientRequestId?: string | null
}

const BASE = '/accounting/bank-reconciliations'

export const bankReconciliationApi = {
  /** GET `/api/accounting/bank-reconciliations?accountId=&asOf=` — draft + history. */
  listDraft(params: { accountId: number; asOf?: string }): Promise<BankReconciliationDraftDto> {
    const search = new URLSearchParams()
    search.set('accountId', String(params.accountId))
    if (params.asOf !== undefined && params.asOf.trim() !== '') {
      search.set('asOf', params.asOf.trim())
    }
    return requestJson<BankReconciliationDraftDto>(`${BASE}?${search.toString()}`)
  },

  /** GET `/api/accounting/bank-reconciliations/:id` — one reconciliation. */
  get(id: number): Promise<BankReconciliationDto> {
    return requestJson<BankReconciliationDto>(`${BASE}/${id}`)
  },

  /** POST `/api/accounting/bank-reconciliations` — snapshot cleared lines. */
  create(input: BankReconciliationCreateInput): Promise<BankReconciliationDto> {
    return requestJson<BankReconciliationDto>(BASE, {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  /** DELETE `/api/accounting/bank-reconciliations/:id` — delete + reopen. */
  remove(id: number): Promise<{ deleted: number }> {
    return requestJson<{ deleted: number }>(`${BASE}/${id}`, { method: 'DELETE' })
  },
}

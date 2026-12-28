/**
 * Browser API client barrel.
 *
 * Domain clients live under `src/lib/api/*` for maintainability and bundler
 * tree-shaking while preserving 100% backward-compatible imports from `../lib/api`.
 */
export * from './api/core'
export * from './api/catalogAndSales'
export * from './api/purchasing'
export * from './api/operations'
export * from './api/reports'
export * from './api/accounting'
export type { SaleDto } from '../../shared/types'

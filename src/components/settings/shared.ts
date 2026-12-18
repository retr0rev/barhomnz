/**
 * Shared helpers for the Settings page tabs: error-code → localized message
 * mapping and small date helpers.
 */
import { ApiRequestError } from '../../lib/api'
import type { SettingsStrings } from '../../i18n/v2/settings'

export type { SettingsStrings }

/** Server default for `cashier_name` when the setting is missing or blank. */
export const DEFAULT_CASHIER_NAME = 'مدير المتجر'

/** Map an API error (code/envelope) to a localized settings message. */
export function settingsErrorMessage(
  error: unknown,
  s: SettingsStrings,
  fallback: string = s.common.errSave,
): string {
  if (error instanceof ApiRequestError) {
    switch (error.code) {
      case 'NETWORK_ERROR':
        return s.common.errNetwork
      case 'INVALID_TIMEZONE':
        return s.store.errTimezone
      case 'INVALID_RETURN_WINDOW':
        return s.store.errReturnWindow
      case 'INVALID_UNIT_FACTOR':
        return s.currencies.errUnitFactor
      case 'VALIDATION_ERROR': {
        const details = error.details as { reason?: string } | null | undefined
        if (details && details.reason === 'RATE_TOO_SMALL') return s.currencies.errTooSmall
        return s.common.errValidation
      }
      default:
        return fallback
    }
  }
  return fallback
}

/** Local calendar day as `YYYY-MM-DD` (used for CSV file names / date fallback). */
export function localDateStamp(now: Date = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

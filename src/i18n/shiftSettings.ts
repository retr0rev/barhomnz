/**
 * Settings + shift copy and local API helpers for Task 9 UI.
 *
 * TODO(coordinator): fold into en/ar catalogs
 *
 * These strings are intentionally kept in their own module instead of
 * `src/i18n/en.ts` / `ar.ts` because a parallel workstream owns those
 * catalogs this wave. `useShiftSettingsStrings()` returns the catalog for
 * the active language, following the same shape convention (`typeof en`
 * checked, Arabic typed against it).
 *
 * The module also carries small local `fetch` helpers for the rates,
 * shifts and settings endpoints. `src/lib/api.ts` is owned by another
 * agent this wave, so until the catalogs/client are folded we do not edit
 * it; these helpers mirror its `requestJson` behaviour (JSON bodies,
 * error-envelope parsing) and can be deleted when the coordinator wires
 * `api.ts`.
 */
import type { CurrencyCode, FxRate, ShiftDto } from '../../shared/types'
import { useI18n } from './index'
import type { Lang } from './en'

/* ------------------------------------------------------------------ */
/* Catalogs                                                            */
/* ------------------------------------------------------------------ */

export const en = {
  subtitle: 'Exchange rates and shop profile',
  // Daily rates card
  ratesTitle: 'Daily rates',
  ratesTl: 'Turkish lira (TL)',
  ratesSyp: 'Syrian pound (SYP)',
  unitsPerUsd: 'Units per USD',
  effectiveDate: 'Effective date',
  saveRate: 'Save rate',
  rateSaved: 'Rate saved.',
  currentRate: 'Current rate',
  noRate: 'No rate set',
  // Shop settings card
  shopTitle: 'Shop settings',
  shopNameEn: 'Shop name (English)',
  shopNameAr: 'Shop name (Arabic)',
  shopPhone: 'Phone',
  shopAddressEn: 'Address (English)',
  shopAddressAr: 'Address (Arabic)',
  timezone: 'Timezone',
  saveSettings: 'Save settings',
  settingsSaved: 'Settings saved.',
  save: 'Save',
  saved: 'Saved',
  // Shift open/close
  openTitle: 'Open shift',
  closeTitle: 'Close shift',
  floatUsd: 'Opening float — USD',
  floatTl: 'Opening float — TL',
  floatSyp: 'Opening float — SYP',
  countedCash: 'Counted cash',
  countedShamCash: 'Counted ShamCash',
  notes: 'Notes',
  notesPlaceholder: 'Notes (optional)',
  submitOpen: 'Open shift',
  submitClose: 'Close shift',
  cancel: 'Cancel',
  done: 'Done',
  closedSummary: 'Shift closed',
  expected: 'Expected',
  counted: 'Counted',
  variance: 'Variance',
  cashLabel: 'Cash',
  shamcashLabel: 'ShamCash',
  closeShiftNote: 'Expected is computed at close from posted sales/refunds',
  // Errors (generic; server codes are mapped where useful)
  retry: 'Retry',
  errLoad: 'Could not load the data.',
  errNumber: 'Enter a valid amount.',
  errDecimals: 'Too many decimal places for this currency.',
  errDate: 'Choose an effective date.',
  errPositiveRate: 'Enter a positive rate.',
  errSaveRate: 'Could not save the rate.',
  errSaveSettings: 'Could not save the settings.',
  errTimezone: 'That timezone is not valid.',
  errOpen: 'Could not open the shift.',
  errClose: 'Could not close the shift.',
  errAlreadyOpen: 'A shift is already open; refreshing.',
}

/** Every string key; Arabic is checked against this shape. */
export type ShiftSettingsMessages = typeof en

export const ar: Record<keyof ShiftSettingsMessages, string> = {
  subtitle: 'أسعار الصرف وبيانات المتجر',
  ratesTitle: 'أسعار الصرف اليومية',
  ratesTl: 'الليرة التركية (TL)',
  ratesSyp: 'الليرة السورية (SYP)',
  unitsPerUsd: 'الوحدات لكل دولار',
  effectiveDate: 'تاريخ السريان',
  saveRate: 'حفظ السعر',
  rateSaved: 'تم حفظ السعر.',
  currentRate: 'السعر الحالي',
  noRate: 'لا يوجد سعر',
  shopTitle: 'إعدادات المتجر',
  shopNameEn: 'اسم المتجر (بالإنجليزية)',
  shopNameAr: 'اسم المتجر (بالعربية)',
  shopPhone: 'الهاتف',
  shopAddressEn: 'العنوان (بالإنجليزية)',
  shopAddressAr: 'العنوان (بالعربية)',
  timezone: 'المنطقة الزمنية',
  saveSettings: 'حفظ الإعدادات',
  settingsSaved: 'تم حفظ الإعدادات.',
  save: 'حفظ',
  saved: 'تم الحفظ',
  openTitle: 'فتح الوردية',
  closeTitle: 'إغلاق الوردية',
  floatUsd: 'الرصيد الافتتاحي — الدولار الأمريكي',
  floatTl: 'الرصيد الافتتاحي — الليرة التركية',
  floatSyp: 'الرصيد الافتتاحي — الليرة السورية',
  countedCash: 'النقد المعدود',
  countedShamCash: 'شام كاش المعدود',
  notes: 'ملاحظات',
  notesPlaceholder: 'ملاحظات (اختياري)',
  submitOpen: 'فتح الوردية',
  submitClose: 'إغلاق الوردية',
  cancel: 'إلغاء',
  done: 'تم',
  closedSummary: 'تم إغلاق الوردية',
  expected: 'المتوقع',
  counted: 'المعدود',
  variance: 'الفرق',
  cashLabel: 'نقد',
  shamcashLabel: 'شام كاش',
  closeShiftNote: 'يُحتسب المتوقع عند الإغلاق من المبيعات والمرتجعات المسجلة',
  retry: 'إعادة المحاولة',
  errLoad: 'تعذّر تحميل البيانات.',
  errNumber: 'أدخل مبلغاً صالحاً.',
  errDecimals: 'عدد الخانات العشرية أكبر من المسموح.',
  errDate: 'اختر تاريخ السريان.',
  errPositiveRate: 'أدخل سعراً موجباً.',
  errSaveRate: 'تعذّر حفظ السعر.',
  errSaveSettings: 'تعذّر حفظ الإعدادات.',
  errTimezone: 'المنطقة الزمنية غير صالحة.',
  errOpen: 'تعذّر فتح الوردية.',
  errClose: 'تعذّر إغلاق الوردية.',
  errAlreadyOpen: 'هناك وردية مفتوحة بالفعل؛ سيتم التحديث.',
}

const CATALOGS: Record<Lang, Record<keyof ShiftSettingsMessages, string>> = { en, ar }

/** Catalog for the active UI language (from `useI18n().lang`). */
export function useShiftSettingsStrings(): Record<keyof ShiftSettingsMessages, string> {
  const { lang } = useI18n()
  return CATALOGS[lang]
}

/* ------------------------------------------------------------------ */
/* Local API client (temporary home; see module doc)                   */
/* ------------------------------------------------------------------ */

const API_BASE = '/api'

/** Typed failure mirroring `src/lib/api.ts`'s `ApiRequestError`. */
export class ShiftSettingsApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown

  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message)
    this.name = 'ShiftSettingsApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers:
        init?.body === undefined
          ? undefined
          : { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    })
  } catch {
    throw new ShiftSettingsApiError('NETWORK_ERROR', 0, 'Network request failed')
  }

  const text = await response.text()
  let body: unknown = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
  }

  if (!response.ok) {
    const envelope = body as
      | { error?: { code?: string; message?: string; details?: unknown } }
      | null
    throw new ShiftSettingsApiError(
      envelope?.error?.code ?? 'HTTP_ERROR',
      response.status,
      envelope?.error?.message ?? `Request failed with status ${response.status}`,
      envelope?.error?.details,
    )
  }

  return body as T
}

/** `GET /api/rates` response (`date` defaults to today in the store tz). */
export interface RatesResponse {
  date: string
  rates: { TL: FxRate | null; SYP: FxRate | null }
}

/** `GET /api/shifts/current` response. */
export interface CurrentShiftResponse {
  open: ShiftDto | null
}

/** `POST /api/shifts/:id/close` payload. */
export interface ShiftClosePayload {
  countedCash: Record<CurrencyCode, number>
  countedShamCash: Record<CurrencyCode, number>
  notes?: string
}

export type SettingsMap = Record<string, string>

/** `GET /api/settings` → every setting row as `key → value`. */
export function fetchSettings(): Promise<SettingsMap> {
  return requestJson<SettingsMap>('/settings')
}

/** `PUT /api/settings` → refreshed map. */
export function saveSettings(values: SettingsMap): Promise<SettingsMap> {
  return requestJson<SettingsMap>('/settings', {
    method: 'PUT',
    body: JSON.stringify({ values }),
  })
}

/** `GET /api/rates` (optionally for a specific `YYYY-MM-DD`). */
export function fetchRates(date?: string): Promise<RatesResponse> {
  const query = date ? `?date=${encodeURIComponent(date)}` : ''
  return requestJson<RatesResponse>(`/rates${query}`)
}

/** `POST /api/rates` — append-only revision; returns the new `FxRate`. */
export function saveRate(input: {
  currency: 'TL' | 'SYP'
  effectiveDate: string
  unitsPerUsd: string
}): Promise<FxRate> {
  return requestJson<FxRate>('/rates', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

/** `GET /api/shifts/current` → `{ open: ShiftDto | null }`. */
export function fetchCurrentShift(): Promise<CurrentShiftResponse> {
  return requestJson<CurrentShiftResponse>('/shifts/current')
}

/** `POST /api/shifts/open` → `201 ShiftDto`. */
export function openShift(floats: Record<CurrencyCode, number>): Promise<ShiftDto> {
  return requestJson<ShiftDto>('/shifts/open', {
    method: 'POST',
    body: JSON.stringify({ floats }),
  })
}

/** `POST /api/shifts/:id/close` → `200 ShiftDto` with expected/variance. */
export function closeShift(id: number, payload: ShiftClosePayload): Promise<ShiftDto> {
  return requestJson<ShiftDto>(`/shifts/${id}/close`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

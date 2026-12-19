/**
 * Customer display synchronization (Feature 10).
 *
 * The POS publishes a {@link DisplaySnapshot} whenever the cart/totals
 * change; the customer display window (second Tauri window or browser tab
 * at `#/display`) subscribes to it. Transport is BroadcastChannel (cross
 * window/tab) + localStorage (late-join / last-value cache) + a window
 * CustomEvent (same-window listeners and environments without
 * BroadcastChannel). All three are best-effort and guarded so jsdom /
 * private mode never throw.
 */
import type { CurrencyCode } from '../../shared/types'
import { invoke } from '@tauri-apps/api/core'
import { isDesktop } from './download'

export const DISPLAY_CHANNEL = 'barhomnz-display'
export const DISPLAY_STORAGE_KEY = 'barhomnz-display-last'
export const DISPLAY_EVENT = 'barhomnz-display-snapshot'

export interface DisplayLine {
  nameAr: string | null
  nameEn: string | null
  qty: number
  unitLabel?: string | null
  unitPriceMinor: number
  lineTotalMinor: number
}

export interface DisplaySnapshot {
  shopNameAr: string
  shopNameEn: string
  currency: CurrencyCode
  lines: DisplayLine[]
  itemCount: number
  qtyTotal: number
  subtotalMinor: number
  discountMinor: number
  promoDiscountMinor: number
  taxMinor: number
  totalMinor: number
  usdEquivalentMinor: number | null
  equivalents: { USD: number; TL: number; SYP: number }
  state: 'idle' | 'cart' | 'paid'
  receiptNo?: string | null
  changeMinor?: number | null
  updatedAt: number
}

/** Input accepted by {@link publishDisplaySnapshot} (`updatedAt` is stamped). */
export type DisplaySnapshotInput = Omit<DisplaySnapshot, 'updatedAt'> & {
  updatedAt?: number
}

let lastSnapshot: DisplaySnapshot | null = null

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isCurrency(value: unknown): value is CurrencyCode {
  return value === 'USD' || value === 'TL' || value === 'SYP'
}

function isValidLine(value: unknown): value is DisplayLine {
  if (!value || typeof value !== 'object') return false
  const line = value as Record<string, unknown>
  return (
    (line.nameAr === null || line.nameAr === undefined || typeof line.nameAr === 'string') &&
    (line.nameEn === null || line.nameEn === undefined || typeof line.nameEn === 'string') &&
    isFiniteNumber(line.qty) &&
    isFiniteNumber(line.unitPriceMinor) &&
    isFiniteNumber(line.lineTotalMinor)
  )
}

/** Validate an untrusted value (localStorage / postMessage) as a snapshot. */
export function isValidDisplaySnapshot(value: unknown): value is DisplaySnapshot {
  if (!value || typeof value !== 'object') return false
  const snap = value as Record<string, unknown>
  if (!isFiniteNumber(snap.updatedAt)) return false
  if (snap.state !== 'idle' && snap.state !== 'cart' && snap.state !== 'paid') return false
  if (!isCurrency(snap.currency)) return false
  if (!Array.isArray(snap.lines) || !snap.lines.every(isValidLine)) return false
  if (
    !isFiniteNumber(snap.itemCount) ||
    !isFiniteNumber(snap.qtyTotal) ||
    !isFiniteNumber(snap.subtotalMinor) ||
    !isFiniteNumber(snap.discountMinor) ||
    !isFiniteNumber(snap.promoDiscountMinor) ||
    !isFiniteNumber(snap.taxMinor) ||
    !isFiniteNumber(snap.totalMinor)
  ) {
    return false
  }
  if (snap.usdEquivalentMinor !== null && !isFiniteNumber(snap.usdEquivalentMinor)) return false
  const equivalents = snap.equivalents as Record<string, unknown> | undefined
  if (
    !equivalents ||
    typeof equivalents !== 'object' ||
    !isFiniteNumber(equivalents.USD) ||
    !isFiniteNumber(equivalents.TL) ||
    !isFiniteNumber(equivalents.SYP)
  ) {
    return false
  }
  if (typeof snap.shopNameAr !== 'string' || typeof snap.shopNameEn !== 'string') return false
  return true
}

function readStoredSnapshot(): DisplaySnapshot | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(DISPLAY_STORAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    return isValidDisplaySnapshot(parsed) ? parsed : null
  } catch {
    return null
  }
}

function postToBroadcastChannel(snapshot: DisplaySnapshot): void {
  if (typeof BroadcastChannel === 'undefined') return
  try {
    const channel = new BroadcastChannel(DISPLAY_CHANNEL)
    channel.postMessage(snapshot)
    try {
      channel.close()
    } catch {
      /* ignore */
    }
  } catch {
    /* BroadcastChannel may be blocked (sandboxed iframe, old runtime) */
  }
}

/**
 * Publish the current cart/totals snapshot to every customer display.
 * Stamps `updatedAt`, caches it in localStorage, broadcasts it and emits a
 * same-window CustomEvent. Returns the stamped snapshot.
 */
export function publishDisplaySnapshot(input: DisplaySnapshotInput): DisplaySnapshot {
  const snapshot: DisplaySnapshot = { ...input, updatedAt: Date.now() }
  lastSnapshot = snapshot

  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(DISPLAY_STORAGE_KEY, JSON.stringify(snapshot))
    } catch {
      /* storage may be unavailable or full */
    }
  }

  postToBroadcastChannel(snapshot)

  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent<DisplaySnapshot>(DISPLAY_EVENT, { detail: snapshot }),
      )
    } catch {
      /* CustomEvent unavailable */
    }
  }

  return snapshot
}

/**
 * Subscribe to customer display snapshots. The handler is invoked
 * immediately with the latest known snapshot (or `null` when none exists),
 * then on every broadcast/storage/custom-event update. Returns an
 * unsubscribe function.
 */
export function subscribeDisplay(
  handler: (snapshot: DisplaySnapshot | null) => void,
): () => void {
  let closed = false
  let lastKey: string | null = null

  const deliver = (snapshot: DisplaySnapshot | null) => {
    if (closed) return
    let key: string
    try {
      key = snapshot ? `s:${JSON.stringify(snapshot)}` : 'n'
    } catch {
      key = `s:${snapshot?.updatedAt ?? 0}`
    }
    if (key === lastKey) return
    lastKey = key
    handler(snapshot)
  }

  deliver(lastSnapshot ?? readStoredSnapshot())

  let channel: BroadcastChannel | null = null
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(DISPLAY_CHANNEL)
      channel.onmessage = (event: MessageEvent) => {
        if (isValidDisplaySnapshot(event.data)) {
          lastSnapshot = event.data
          deliver(event.data)
        }
      }
    } catch {
      channel = null
    }
  }

  const onStorage = (event: StorageEvent) => {
    if (event.key !== DISPLAY_STORAGE_KEY) return
    if (event.newValue === null) {
      deliver(null)
      return
    }
    try {
      const parsed: unknown = JSON.parse(event.newValue)
      if (isValidDisplaySnapshot(parsed)) {
        lastSnapshot = parsed
        deliver(parsed)
      }
    } catch {
      /* ignore malformed storage updates */
    }
  }

  const onCustom = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail
    if (isValidDisplaySnapshot(detail)) {
      lastSnapshot = detail
      deliver(detail)
    }
  }

  const hasWindow = typeof window !== 'undefined'
  if (hasWindow) {
    window.addEventListener('storage', onStorage)
    window.addEventListener(DISPLAY_EVENT, onCustom)
  }

  return () => {
    closed = true
    if (hasWindow) {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(DISPLAY_EVENT, onCustom)
    }
    if (channel) {
      channel.onmessage = null
      try {
        channel.close()
      } catch {
        /* ignore */
      }
      channel = null
    }
  }
}

/**
 * Open (or focus) the customer display window.
 * Desktop: Rust `open_display_window` (second Tauri window).
 * Browser: a named popup at `/#/display`.
 */
export async function openCustomerDisplay(): Promise<boolean> {
  if (isDesktop()) {
    try {
      await invoke('open_display_window')
      return true
    } catch {
      return false
    }
  }

  if (typeof window === 'undefined') return false
  try {
    const href =
      typeof location !== 'undefined' && location.href
        ? location.href
        : 'http://127.0.0.1:8787/'
    const url = new URL('/#/display', href).href
    const opened = window.open(url, 'barhomnz-display', 'width=900,height=640')
    return opened !== null
  } catch {
    return false
  }
}

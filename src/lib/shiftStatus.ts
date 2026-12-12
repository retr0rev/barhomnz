/**
 * Shift status, shared across the shell.
 *
 * The top-bar `ShiftBar` owns opening/closing and publishes the result here
 * (see `publishShiftState` below). The App-level exit guard reads the same
 * store, so the window-close check never runs a second polling loop against
 * `/api/shifts/current`.
 *
 * `null` means "not known yet" (first paint, or the API is unreachable);
 * only an explicit `true` blocks a window close.
 */
import { useEffect, useState } from 'react'
import { fetchCurrentShift } from './api'

/**
 * Window event asking the top-bar ShiftBar to open its close-shift dialog.
 * Used by the exit guard ("close the shift first") and by shortcuts.
 */
export const CLOSE_SHIFT_EVENT = 'barhomnz:close-shift'

/** Fire {@link CLOSE_SHIFT_EVENT} — the ShiftBar opens the close dialog. */
export function requestCloseShift(): void {
  window.dispatchEvent(new CustomEvent(CLOSE_SHIFT_EVENT))
}

type ShiftListener = (open: boolean | null) => void

let shiftOpen: boolean | null = null
const listeners = new Set<ShiftListener>()

/** Last known shift state; `null` until the first successful read. */
export function getShiftOpen(): boolean | null {
  return shiftOpen
}

/** Publish a state change (ShiftBar calls this after load/open/close). */
export function setShiftOpen(open: boolean | null): void {
  if (shiftOpen === open) return
  shiftOpen = open
  for (const listener of listeners) listener(open)
}

/** Subscribe to changes; returns the unsubscribe function. */
export function subscribeShiftOpen(listener: ShiftListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Subscribe a component to the shared shift state. */
export function useShiftOpen(): boolean | null {
  const [value, setValue] = useState<boolean | null>(() => getShiftOpen())
  useEffect(() => subscribeShiftOpen(setValue), [])
  return value
}

/**
 * Re-read `/api/shifts/current` and publish the result. A failed request
 * keeps the last known value so a flaky server never unlocks the guard.
 */
export async function refreshShiftOpen(): Promise<boolean | null> {
  try {
    const response = await fetchCurrentShift()
    const open = response.open !== null && response.open !== undefined
    setShiftOpen(open)
    return open
  } catch {
    return shiftOpen
  }
}

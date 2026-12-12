/**
 * In-app updates, fed by GitHub Releases.
 *
 * The desktop shell is built with `createUpdaterArtifacts`, so every release
 * publishes `latest.json` + a signed `.nsis.zip`. `check()` reads
 * `.../releases/latest/download/latest.json`; when the shop PC is offline the
 * call fails quietly and the app keeps working.
 *
 * State lives in a module-level store (same pattern as `shiftStatus`) so the
 * startup banner and the About card agree without duplicate requests.
 */
import { useEffect, useState } from 'react'

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'current'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'error'

export interface UpdateState {
  phase: UpdatePhase
  /** Version being offered, when `phase === 'available'`. */
  version: string | null
  notes: string | null
  /** 0…1 download progress, or null when the size is unknown. */
  progress: number | null
}

/** Structural subset of the plugin's `Update` we rely on. */
interface PendingUpdate {
  version: string
  body?: string | null
  downloadAndInstall: (handler?: (event: DownloadEvent) => void) => Promise<void>
}

interface DownloadEvent {
  event: 'Started' | 'Progress' | 'Finished'
  data?: { contentLength?: number; chunkLength?: number }
}

type Listener = (state: UpdateState) => void

let state: UpdateState = { phase: 'idle', version: null, notes: null, progress: null }
let pending: PendingUpdate | null = null
const listeners = new Set<Listener>()

function emit(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch }
  for (const listener of listeners) listener(state)
}

export function getUpdateState(): UpdateState {
  return state
}

export function subscribeUpdates(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** `true` inside the Tauri shell, `false` in a plain browser tab. */
export function isDesktopShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/** Ask GitHub for the newest release. Never throws. */
export async function checkForUpdates(): Promise<UpdateState> {
  if (state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'installing') {
    return state
  }
  if (!isDesktopShell()) {
    emit({ phase: 'error' })
    return state
  }

  emit({ phase: 'checking', progress: null })
  try {
    const { check } = await import('@tauri-apps/plugin-updater')
    const update = await check()
    if (!update) {
      pending = null
      emit({ phase: 'current', version: null, notes: null })
      return state
    }
    pending = update as unknown as PendingUpdate
    emit({
      phase: 'available',
      version: update.version,
      notes: update.body ?? null,
    })
  } catch {
    emit({ phase: 'error' })
  }
  return state
}

/**
 * Download + install the offered release, then relaunch.
 *
 * NSIS replaces the files in place; the SQLite database lives outside the
 * install tree, so shop data is untouched. Callers are expected to have
 * checked that no shift is open before starting.
 */
export async function installUpdate(): Promise<void> {
  if (!pending) {
    await checkForUpdates()
    if (!pending) return
  }
  const target = pending
  emit({ phase: 'downloading', progress: 0 })

  let received = 0
  let total = 0
  try {
    await target.downloadAndInstall((event) => {
      if (event.event === 'Started') {
        total = event.data?.contentLength ?? 0
        emit({ phase: 'downloading', progress: total > 0 ? 0 : null })
      } else if (event.event === 'Progress') {
        received += event.data?.chunkLength ?? 0
        emit({
          phase: 'downloading',
          progress: total > 0 ? Math.min(1, received / total) : null,
        })
      } else {
        emit({ phase: 'installing', progress: null })
      }
    })
    const { relaunch } = await import('@tauri-apps/plugin-process')
    await relaunch()
  } catch {
    emit({ phase: 'error', progress: null })
  }
}

/** Subscribe a component to the shared update state. */
export function useUpdateState(): UpdateState {
  const [value, setValue] = useState<UpdateState>(() => getUpdateState())
  useEffect(() => subscribeUpdates(setValue), [])
  return value
}

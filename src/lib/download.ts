/**
 * Saving files to disk, in both the desktop app and a browser.
 *
 * Why this exists: inside Tauri the webview is a WebView2 control that
 * does not act on `anchor.download` blob URLs, so the classic
 * "createObjectURL + hidden anchor" trick silently does nothing — the
 * user clicks "Download PDF" and no file appears. Every export (receipt
 * PDF, report PDF, CSV) therefore goes through {@link saveBlob}, which
 * hands the bytes to a Rust command that opens a native Save dialog.
 *
 * In a plain browser (vite dev / `npm run local` in a browser tab) the
 * original anchor behaviour is used unchanged.
 */
import { invoke, isTauri } from '@tauri-apps/api/core'

/** True when running inside the packaged desktop app. */
export function isDesktop(): boolean {
  try {
    return isTauri()
  } catch {
    return false
  }
}

/** Browser fallback: the standard hidden-anchor download. */
function browserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  // Give the browser a moment to start the save before revoking.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * Save `blob` as `filename`.
 *
 * Desktop: opens a native "Save as" dialog; resolves `true` when written
 * and `false` when the user cancels.
 * Browser: triggers a normal download and resolves `true`.
 */
export async function saveBlob(blob: Blob, filename: string): Promise<boolean> {
  if (!isDesktop()) {
    browserDownload(blob, filename)
    return true
  }

  const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()))
  const savedPath = await invoke<string | null>('save_file', {
    name: filename,
    bytes,
  })
  return savedPath !== null
}

/**
 * Fetch a same-origin URL and save its body (used for the CSV export,
 * which the browser downloaded with a plain `<a download>`).
 */
export async function saveUrl(url: string, filename: string): Promise<boolean> {
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) {
    throw new Error(`Download failed (${response.status})`)
  }
  return saveBlob(await response.blob(), filename)
}

/**
 * Reveal a file in the OS file manager (desktop only: Rust `reveal_path`
 * command opens Explorer with the file selected). Resolves `false` in a
 * browser or when the command fails.
 */
export async function revealPath(path: string): Promise<boolean> {
  if (!path || !isDesktop()) return false
  try {
    const result = await invoke<boolean>('reveal_path', { path })
    return result !== false
  } catch {
    return false
  }
}

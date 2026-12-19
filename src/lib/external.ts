/**
 * Opening links outside the app (WhatsApp share, etc.).
 *
 * Desktop: Rust `open_external` command (only http/https; spawns the OS
 * browser). Browser: a normal new tab via `window.open`.
 */
import { invoke } from '@tauri-apps/api/core'
import { isDesktop } from './download'

function isHttpUrl(url: string): boolean {
  if (typeof url !== 'string') return false
  const trimmed = url.trim()
  if (!/^https?:\/\//i.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Open `url` in the user's default browser. Resolves `true` when the link
 * was handed off, `false` for non-http(s) URLs or when opening failed.
 */
export async function openExternal(url: string): Promise<boolean> {
  if (!isHttpUrl(url)) return false
  const target = url.trim()

  if (isDesktop()) {
    try {
      const opened = await invoke<boolean>('open_external', { url: target })
      return opened !== false
    } catch {
      return false
    }
  }

  if (typeof window === 'undefined') return false
  try {
    const opened = window.open(target, '_blank', 'noopener,noreferrer')
    return opened !== null
  } catch {
    return false
  }
}

/** Open the PDF shipped inside the application resources, without a network request. */
import { isDesktopShell } from './updates'

export const USER_GUIDE_PATH = '/docs/USER-GUIDE-ar.pdf'

export async function openUserGuide(): Promise<boolean> {
  if (!isDesktopShell()) {
    return window.open(USER_GUIDE_PATH, '_blank', 'noopener,noreferrer') !== null
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    return await invoke<boolean>('open_user_guide')
  } catch {
    return false
  }
}

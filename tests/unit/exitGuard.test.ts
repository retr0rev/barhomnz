// @vitest-environment jsdom
/**
 * Exit guard (v4.0.1): the desktop window close button always asks for
 * confirmation. When a shift is open the dialog keeps the stronger
 * close-shift-first options.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  onCloseRequested: vi.fn(),
  invoke: vi.fn(),
}))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ onCloseRequested: mocks.onCloseRequested }),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}))

vi.mock('../../src/lib/shiftStatus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/shiftStatus')>()
  return {
    ...actual,
    refreshShiftOpen: vi.fn().mockResolvedValue(null),
  }
})

import { ExitGuard } from '../../src/components/ExitGuard'
import { I18nProvider } from '../../src/i18n'
import { setShiftOpen } from '../../src/lib/shiftStatus'

let root: Root | null = null
let container: HTMLDivElement | null = null
let closeHandler: ((event: { preventDefault: () => void }) => void) | null = null

beforeEach(() => {
  ;(window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {}
  closeHandler = null
  mocks.onCloseRequested.mockImplementation(async (handler) => {
    closeHandler = handler
    return () => {}
  })
  mocks.invoke.mockResolvedValue(undefined)
  setShiftOpen(false)
})

afterEach(() => {
  if (root !== null) act(() => root?.unmount())
  container?.remove()
  root = null
  container = null
  closeHandler = null
  setShiftOpen(null)
  delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__
  vi.clearAllMocks()
})

async function mountGuard() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(createElement(I18nProvider, null, createElement(ExitGuard)))
  })
  await act(async () => {
    await Promise.resolve()
  })
  expect(closeHandler).toBeTypeOf('function')
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll('button')).find((button) =>
    button.textContent?.includes(text),
  )
}

describe('ExitGuard', () => {
  it('asks for confirmation on window close when no shift is open', async () => {
    await mountGuard()
    const preventDefault = vi.fn()
    await act(async () => {
      closeHandler?.({ preventDefault })
    })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    const dialog = document.body.querySelector('[role="alertdialog"]')
    expect(dialog).toBeTruthy()
    expect(dialog?.textContent).toContain('هل تريد إغلاق البرنامج؟')
    expect(dialog?.textContent).toContain('هل أنت متأكد من إغلاق البرنامج؟')
    expect(buttonByText('إلغاء')).toBeTruthy()
    expect(buttonByText('إغلاق البرنامج')).toBeTruthy()

    // Cancel keeps the app open.
    await act(async () => {
      buttonByText('إلغاء')?.click()
    })
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(mocks.invoke).not.toHaveBeenCalled()

    // Confirming exits through the Tauri shell.
    await act(async () => {
      closeHandler?.({ preventDefault })
    })
    await act(async () => {
      buttonByText('إغلاق البرنامج')?.click()
    })
    expect(mocks.invoke).toHaveBeenCalledWith('quit_app')
  })

  it('keeps the shift-open options when a shift is open', async () => {
    setShiftOpen(true)
    await mountGuard()
    const preventDefault = vi.fn()
    await act(async () => {
      closeHandler?.({ preventDefault })
    })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    const dialog = document.body.querySelector('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('الوردية ما زالت مفتوحة')
    expect(buttonByText('إغلاق الوردية أولاً')).toBeTruthy()
    expect(buttonByText('الخروج على أي حال')).toBeTruthy()
    expect(buttonByText('البقاء')).toBeTruthy()
  })
})

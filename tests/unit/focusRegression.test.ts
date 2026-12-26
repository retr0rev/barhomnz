// @vitest-environment jsdom
/**
 * Regression coverage for dialog keyboard focus:
 * - Modal restores/captures focus only when `open` changes, not when a
 *   submission toggles `dismissible`;
 * - Command Palette traps Tab and returns focus to its opener on close.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CommandPalette } from '../../src/components/CommandPalette'
import { Modal } from '../../src/components/kit/Modal'
import { I18nProvider } from '../../src/i18n'
import { useAppStore } from '../../src/store/useAppStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let container: HTMLDivElement | null = null
let offsetParentDescriptor: PropertyDescriptor | undefined
let scrollIntoViewDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  offsetParentDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      return this.parentElement
    },
  })
  scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollIntoView',
  )
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())

  useAppStore.setState({
    sessionUser: {
      username: 'owner',
      role: 'owner',
      permissions: ['*'],
      maxDiscountPercent: 100,
    },
    theme: 'light',
    pinEnabled: false,
  })
  localStorage.setItem('barhomnz-lang', 'en')
})

afterEach(() => {
  if (root !== null) act(() => root?.unmount())
  container?.remove()
  root = null
  container = null
  if (offsetParentDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParentDescriptor)
  } else {
    delete (HTMLElement.prototype as unknown as { offsetParent?: unknown }).offsetParent
  }
  if (scrollIntoViewDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor)
  } else {
    delete (HTMLElement.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView
  }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('Modal focus lifecycle', () => {
  it('keeps focus inside while dismissible changes and handles Escape with the latest value', async () => {
    const onClose = vi.fn()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    const render = (dismissible: boolean, open = true) => {
      root?.render(
        createElement(
          Fragment,
          null,
          createElement('button', { id: 'opener' }, 'Open dialog'),
          createElement(Modal, {
            open,
            onClose,
            dismissible,
            title: 'Test dialog',
            children: createElement('input', {
              'aria-label': 'Inside field',
              'data-autofocus': true,
            }),
          }),
        ),
      )
    }
    // Render the trigger first so it is a stable React-owned node; opening
    // the dialog then captures that focused trigger as its opener.
    await act(async () => render(true, false))
    const openerNode = document.getElementById('opener') as HTMLButtonElement
    openerNode.focus()
    await act(async () => render(true))
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Inside field"]')
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)
    const openerFocus = vi.spyOn(openerNode, 'focus')

    // A submit toggles dismissible; this must not restore focus behind the
    // still-open dialog.
    await act(async () => render(false))
    expect(openerFocus).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(input)

    // The handler must see the latest prop even though the focus effect did
    // not re-run when dismissible changed.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => render(true))
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    await act(async () => render(true, false))
    expect(document.activeElement).toBe(openerNode)
  })
})

describe('Command Palette focus containment', () => {
  it('traps Tab in both directions and restores focus to the opener on close', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const onClose = vi.fn()

    const render = (open: boolean) => {
      root?.render(
        createElement(
          I18nProvider,
          null,
          createElement(
            Fragment,
            null,
            createElement('button', { id: 'palette-opener' }, 'Open commands'),
            createElement(CommandPalette, { open, onClose }),
          ),
        ),
      )
    }
    await act(async () => render(false))
    const opener = document.getElementById('palette-opener') as HTMLButtonElement
    opener.focus()
    await act(async () => render(true))

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
    const input = dialog?.querySelector<HTMLInputElement>('input')
    expect(dialog).not.toBeNull()
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)

    const buttons = Array.from(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])
    expect(buttons.length).toBeGreaterThan(0)
    const last = buttons[buttons.length - 1]
    last.focus()
    const forward = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    last.dispatchEvent(forward)
    expect(forward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(input)

    input?.focus()
    const backward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    input?.dispatchEvent(backward)
    expect(backward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    await act(async () => render(false))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
})

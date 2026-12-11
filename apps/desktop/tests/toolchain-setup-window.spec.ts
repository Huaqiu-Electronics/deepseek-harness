/**
 * The dedicated toolchain setup window's lifecycle (`docs/tasks/dedicated-window.md` §4/§5).
 *
 * The behaviours pinned here are the ones that produce subtle bugs when they are
 * wrong: one window even when the handoff arrives twice, a closed window that is
 * simply gone rather than an empty shell, and a failed load that leaves no
 * half-rendered installation surface behind.
 */
import { describe, expect, it } from 'vitest'
import {
  DesktopToolchainSetupWindow, TOOLCHAIN_SETUP_ARG, TOOLCHAIN_SETUP_QUERY, type SetupWindowLike,
} from '../src/toolchain-setup-window.ts'

interface FakeWindow extends SetupWindowLike {
  readonly id: number
  readonly urls: string[]
  destroyed: boolean
  visible: boolean
  focused: number
  minimized: boolean
  failNextLoad: boolean
}

function fakeWindowFactory(): { create: () => SetupWindowLike; windows: FakeWindow[] } {
  const windows: FakeWindow[] = []
  return {
    windows,
    create: () => {
      const listeners = { closed: [] as (() => void)[], ready: [] as (() => void)[] }
      const window: FakeWindow = {
        id: windows.length + 1,
        urls: [],
        destroyed: false,
        visible: false,
        focused: 0,
        minimized: false,
        failNextLoad: false,
        isDestroyed: () => window.destroyed,
        isMinimized: () => window.minimized,
        restore: () => { window.minimized = false },
        show: () => { window.visible = true },
        focus: () => { window.focused += 1 },
        close: () => {
          window.destroyed = true
          for (const listener of listeners.closed) listener()
        },
        loadURL: async (url) => {
          if (window.failNextLoad) throw new Error(`load failed: ${url}`)
          window.urls.push(url)
          for (const listener of listeners.ready) listener()
        },
        on: (event, listener) => {
          if (event === 'closed') listeners.closed.push(listener)
          return window
        },
        once: (event, listener) => {
          if (event === 'ready-to-show') listeners.ready.push(listener)
          return window
        },
        webContents: { get id() { return window.id } },
      }
      windows.push(window)
      return window
    },
  }
}

describe('DesktopToolchainSetupWindow', () => {
  it('loads the workspace document with the setup flag the plugin keys on', () => {
    const factory = fakeWindowFactory()
    const window = new DesktopToolchainSetupWindow({ create: factory.create, applicationUrl: 'dsh-app://app/' })
    expect(window.url).toBe(`dsh-app://app/?${TOOLCHAIN_SETUP_QUERY}`)
  })

  it('opens the same frontend, so the window is another view and not another app', async () => {
    const factory = fakeWindowFactory()
    const window = new DesktopToolchainSetupWindow({ create: factory.create, applicationUrl: 'dsh-app://app/' })
    await window.open()
    expect(factory.windows[0]?.urls).toEqual([`dsh-app://app/?${TOOLCHAIN_SETUP_QUERY}`])
    expect(factory.windows[0]?.visible).toBe(true)
  })

  it('never stacks a second surface when the handoff arrives twice', async () => {
    const factory = fakeWindowFactory()
    const window = new DesktopToolchainSetupWindow({ create: factory.create, applicationUrl: 'dsh-app://app/' })
    await window.open()
    await window.open()
    expect(factory.windows).toHaveLength(1)
    // The second request reveals what is already there, which is what the user means.
    expect(factory.windows[0]?.focused).toBe(1)
  })

  it('coalesces a flag and a second launch that arrive during the first load', async () => {
    const factory = fakeWindowFactory()
    const window = new DesktopToolchainSetupWindow({ create: factory.create, applicationUrl: 'dsh-app://app/' })
    await Promise.all([window.open(), window.open(), window.open()])
    expect(factory.windows).toHaveLength(1)
    expect(factory.windows[0]?.urls).toHaveLength(1)
  })

  it('restores a minimised window instead of leaving it behind the workspace', async () => {
    const factory = fakeWindowFactory()
    const window = new DesktopToolchainSetupWindow({ create: factory.create, applicationUrl: 'dsh-app://app/' })
    await window.open()
    const created = factory.windows[0]!
    created.minimized = true
    window.reveal()
    expect(created.minimized).toBe(false)
    expect(created.focused).toBe(1)
  })

  it('closes without touching the application, and reopens as a new window', async () => {
    const factory = fakeWindowFactory()
    const window = new DesktopToolchainSetupWindow({ create: factory.create, applicationUrl: 'dsh-app://app/' })
    await window.open()
    window.close()
    expect(window.isOpen()).toBe(false)
    expect(factory.windows[0]?.destroyed).toBe(true)
    await window.open()
    expect(factory.windows).toHaveLength(2)
  })

  it('knows which web contents belongs to it, so IPC cannot be spoofed', async () => {
    const factory = fakeWindowFactory()
    const window = new DesktopToolchainSetupWindow({ create: factory.create, applicationUrl: 'dsh-app://app/' })
    expect(window.owns(1)).toBe(false)
    await window.open()
    expect(window.owns(factory.windows[0]!.id)).toBe(true)
    window.close()
    // A destroyed window owns nothing, whatever ids it used to have.
    expect(window.owns(factory.windows[0]!.id)).toBe(false)
  })

  it('leaves no half-rendered window behind when the document cannot load', async () => {
    const factory = fakeWindowFactory()
    const self = new DesktopToolchainSetupWindow({
      applicationUrl: 'dsh-app://app/',
      create: () => {
        const created = factory.create() as FakeWindow
        created.failNextLoad = true
        return created
      },
    })
    await expect(self.open()).rejects.toThrow('load failed')
    expect(self.isOpen()).toBe(false)
    expect(factory.windows[0]?.destroyed).toBe(true)
  })
})

describe('the installer flag', () => {
  it('is the argv token the NSIS handoff passes', () => {
    expect(TOOLCHAIN_SETUP_ARG).toBe('--hardware-toolchain-setup')
  })
})

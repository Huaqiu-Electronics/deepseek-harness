import type { FileSaveResult } from '@deepseek-ai/dsh-client-ui-file-actions/types'
/** Origin-scoped boot, native directory selection, host paths of picked files, and update presentation with native confirmation actions. */

import type { DesktopChannelState, DesktopChannelChangeResult } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import type { DesktopShortcutInput, ShortcutConfigSnapshot, ShortcutSaveResult } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { DESKTOP_IPC, SCHEME, type DesktopDfmBridge, type DesktopDfmResult, type DesktopDfmStatus, type DshDesktopProductApi, type DesktopUpdatePresentation } from './ipc.ts'
import { PLATFORM_IPC } from './platform-ipc.ts'
import { markDocumentPlatform, syncWindowFullscreen } from './preload-platform.ts'
import { syncNativeTheme } from './preload-theme.ts'
import { syncWindowsAppearance } from './preload-windows.ts'
import { installMandatoryUpdateOverlay } from './preload-mandatory-overlay.ts'
import { installDfmOverlaySync } from './preload-dfm-overlay.ts'
import { createDesktopBrowserBridge } from './preload-browser.ts'
import { registerPlaceOrderHandler } from './preload-place-order.ts'
import type { FileDragHandle } from '@deepseek-ai/dsh-util-file-drag'

/** Main-process switch for the under-test DFM UI entrypoints (see `main.ts`). */
const DFM_UI_ARGUMENT = '--dsh-dfm-ui=1'

function createDfmBridge(): DesktopDfmBridge {
  return {
    // Native window embedding is a Windows-only capability of this host, and
    // while the DFM integration is under test its UI entrypoints (the rail
    // destination and the HQDFM settings row) stay hidden unless the operator
    // launched the app with DSH_DESKTOP_DFM_UI=1.
    supported: process.platform === 'win32' && process.argv.includes(DFM_UI_ARGUMENT),
    start: options => ipcRenderer.invoke(DESKTOP_IPC.dfmStart, options) as Promise<DesktopDfmResult>,
    openGerber: path => ipcRenderer.invoke(DESKTOP_IPC.dfmOpenGerber, path) as Promise<DesktopDfmResult>,
    setBounds: (bounds) => { void ipcRenderer.invoke(DESKTOP_IPC.dfmBounds, bounds).catch(() => {}) },
    setVisible: (visible) => { void ipcRenderer.invoke(DESKTOP_IPC.dfmVisible, visible).catch(() => {}) },
    stop: () => ipcRenderer.invoke(DESKTOP_IPC.dfmStop) as Promise<void>,
    status: () => ipcRenderer.invoke(DESKTOP_IPC.dfmStatus) as Promise<DesktopDfmStatus>,
    subscribe(listener) {
      const handle = (_event: Electron.IpcRendererEvent, status: DesktopDfmStatus): void => { listener(status) }
      ipcRenderer.on(DESKTOP_IPC.dfmState, handle)
      return () => { ipcRenderer.off(DESKTOP_IPC.dfmState, handle) }
    },
  }
}

function createProductApi(options: { readonly setupWindow: boolean }): DshDesktopProductApi {
  return {
    protocolVersion: 1,
    fileActions: {
      save: request => ipcRenderer.invoke(DESKTOP_IPC.fileSave, request) as Promise<FileSaveResult>,
      readClipboardImage: url => ipcRenderer.invoke(DESKTOP_IPC.clipboardImageRead, url) as
        Promise<{ bytes: Uint8Array; mediaType: string }>,
    },
    browser: createDesktopBrowserBridge(),
    dfm: createDfmBridge(),
    fileDrag: {
      prepare: (source, requestId) => ipcRenderer.invoke(DESKTOP_IPC.fileDragPrepare, source, requestId) as
        Promise<FileDragHandle | undefined>,
      cancel: (requestId) => { void ipcRenderer.invoke(DESKTOP_IPC.fileDragCancel, requestId).catch((_error: unknown) => {
        // Main-process shutdown cancels any remaining preparations.
      }) },
      start: handle => ipcRenderer.invoke(DESKTOP_IPC.fileDragStart, handle) as Promise<boolean>,
      release: (handle) => { void ipcRenderer.invoke(DESKTOP_IPC.fileDragRelease, handle).catch((_error: unknown) => {
        // Main-process shutdown also releases every prepared file.
      }) },
    },
    deviceInfo: () => ipcRenderer.invoke(DESKTOP_IPC.deviceInfo) as Promise<string>,
    hideForExternalApp: () => ipcRenderer.invoke(DESKTOP_IPC.hideForExternalApp) as Promise<void>,
    registerPlaceOrder: handler => registerPlaceOrderHandler(handler),
    // The exits exist only in the setup document; the workspace window has its
    // own ways to close and focus, and offering it these would be a promise with
    // nothing behind it.
    ...(options.setupWindow
      ? {
        toolchainSetup: {
          close: () => ipcRenderer.invoke(DESKTOP_IPC.toolchainSetupClose) as Promise<void>,
          openWorkspace: () => ipcRenderer.invoke(DESKTOP_IPC.toolchainSetupOpenWorkspace) as Promise<void>,
        },
      }
      : {}),
    keyboard: {
      closeWindow: revision => ipcRenderer.invoke(DESKTOP_IPC.shortcutsCloseWindow, revision) as Promise<void>,
      subscribe: (listener) => {
        const handle = (_event: Electron.IpcRendererEvent, input: DesktopShortcutInput): void => {
          if (input.kind === 'iframe') {
            const element = document.activeElement
            if (!(element instanceof HTMLIFrameElement) || !element.isConnected
              || !element.matches('iframe[data-sidebar-browser-frame], iframe[data-html-preview]')) return
            if (input.frameName === '' || element.name !== input.frameName) return
          }
          if (input.kind === 'webview') {
            const element = document.activeElement
            if (element?.matches('webview[data-sidebar-browser-frame]') !== true || !element.isConnected
              || input.frameName === '' || element.getAttribute('name') !== input.frameName) return
          }
          listener(input)
        }
        ipcRenderer.on(DESKTOP_IPC.shortcutsInput, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.shortcutsInput, handle) }
      },
    },
    shortcuts: {
      get: definitions => ipcRenderer.invoke(DESKTOP_IPC.shortcutsGet, definitions) as Promise<ShortcutConfigSnapshot>,
      edit: (edit, revision) => ipcRenderer.invoke(DESKTOP_IPC.shortcutsEdit, edit, revision) as Promise<ShortcutSaveResult>,
      recording: active => ipcRenderer.invoke(DESKTOP_IPC.shortcutsRecording, active) as Promise<void>,
      subscribe(listener) {
        const handle = (_event: Electron.IpcRendererEvent, snapshot: ShortcutConfigSnapshot): void => { listener(snapshot) }
        ipcRenderer.on(DESKTOP_IPC.shortcutsChanged, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.shortcutsChanged, handle) }
      },
    },
    updates: {
      channels: {
        get: () => ipcRenderer.invoke(DESKTOP_IPC.updatesChannelGet) as Promise<DesktopChannelState>,
        set: channel => ipcRenderer.invoke(DESKTOP_IPC.updatesChannelSet, channel) as Promise<DesktopChannelChangeResult>,
        subscribe(listener) {
          const handle = (_event: Electron.IpcRendererEvent, state: DesktopChannelState): void => { listener(state) }
          ipcRenderer.on(DESKTOP_IPC.updatesChannelChanged, handle)
          return () => { ipcRenderer.off(DESKTOP_IPC.updatesChannelChanged, handle) }
        },
      },
      status: () => ipcRenderer.invoke(DESKTOP_IPC.updatesStatus) as Promise<DesktopUpdatePresentation>,
      open: () => ipcRenderer.invoke(DESKTOP_IPC.updatesOpen) as Promise<void>,
      subscribe(listener) {
        const handle = (_event: Electron.IpcRendererEvent, state: DesktopUpdatePresentation): void => { listener(state) }
        ipcRenderer.on(DESKTOP_IPC.updatesPresentation, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.updatesPresentation, handle) }
      },
    },
  }
}

// When subframe preloads are enabled for document-start website customization,
// this shell preload also evaluates inside embedded pages. Only the top
// application document owns the desktop bridge and appearance hooks; child
// frames keep the neutral carrier marker.
if (process.isMainFrame) {
  if (location.protocol === `${SCHEME}:` && location.hostname === 'app') {
    contextBridge.exposeInMainWorld('dshOnboarding', {
      hasApiKey: () => ipcRenderer.invoke(DESKTOP_IPC.onboardingApiKey) as Promise<boolean>,
      setActive: (active: boolean) => { ipcRenderer.send(DESKTOP_IPC.onboardingActive, active) },
    })
    ipcRenderer.on(DESKTOP_IPC.enterWorkspace, () => {
      const body = document.body
      const previous = body.getAttribute('tabindex')
      body.tabIndex = -1
      body.focus({ preventScroll: true })
      if (previous === null) body.removeAttribute('tabindex')
      else body.setAttribute('tabindex', previous)
    })
    syncWindowsAppearance()
    if (process.platform === 'win32') installMandatoryUpdateOverlay()
    if (process.platform === 'win32' && process.argv.includes(DFM_UI_ARGUMENT)) installDfmOverlaySync()
    contextBridge.exposeInMainWorld('__DSH_DIRECTORY_PICKER__', {
      pick: () => ipcRenderer.invoke(DESKTOP_IPC.directoryPick) as Promise<string | null>,
    })
    // The composer cites dropped, picked, and pasted files and folders that
    // have a real path as `@path` references instead of uploading them; a
    // File without one (pasted bytes) answers '' and uploads as before.
    contextBridge.exposeInMainWorld('__DSH_HOST_PATHS__', {
      pathFor: (file: File) => webUtils.getPathForFile(file),
    })
    contextBridge.exposeInMainWorld('dshDesktopBoot', {
      ready: () => ipcRenderer.invoke(DESKTOP_IPC.boot) as Promise<unknown>,
      failed: (message: string) => ipcRenderer.invoke(DESKTOP_IPC.bootFailed, message) as Promise<void>,
    })
    contextBridge.exposeInMainWorld('dshPlatform', {
      open: (page: 'usage' | 'top-up', bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke(PLATFORM_IPC.open, page, bounds),
      setBounds: (bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke(PLATFORM_IPC.bounds, bounds),
      close: () => ipcRenderer.invoke(PLATFORM_IPC.close),
    })
  }

  markDocumentPlatform()
  syncWindowFullscreen()
  syncNativeTheme()

  if (location.protocol === `${SCHEME}:` && location.hostname === 'app') {
    contextBridge.exposeInMainWorld('__DSH_LOCALE__', {
      read: () => ipcRenderer.invoke(DESKTOP_IPC.localeBootstrap),
      onChange: (locale: string) => { ipcRenderer.send(DESKTOP_IPC.localeChanged, locale) },
    })
  }
}

// Main-process IPC also verifies the owning window and top frame.
const setupDocument = process.isMainFrame && new URLSearchParams(location.search).get('hardware-toolchain-setup') === '1'
contextBridge.exposeInMainWorld('dshDesktop', process.isMainFrame && location.protocol === `${SCHEME}:` && location.hostname === 'app' ? createProductApi({ setupWindow: setupDocument }) : { protocolVersion: 1 })

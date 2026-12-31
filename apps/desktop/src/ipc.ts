import type { DesktopFileActions } from '@deepseek-ai/dsh-client-ui-file-actions/types'
/** Typed preload operations exposed only by the Electron shell. */

export type { DesktopChannelState, DesktopChannelChangeResult } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import type { DesktopChannelBridge, DesktopChannelState } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import type { DesktopKeyboardApi, DesktopShortcutsApi } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { IpcMainInvokeEvent } from 'electron'
import type { DesktopBrowserBridge } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { DesktopFileDrag } from '@deepseek-ai/dsh-util-file-drag'

/** IPC channel names kept private to the desktop application bundle. */
export const DESKTOP_IPC = {
  fileSave: 'dsh-desktop:file-save',
  clipboardImageRead: 'dsh-desktop:clipboard-image-read',
  shortcutsInput: 'dsh-desktop:shortcuts-input',
  shortcutsCloseWindow: 'dsh-desktop:shortcuts-close-window',
  shortcutsGet: 'dsh-desktop:shortcuts-get',
  shortcutsEdit: 'dsh-desktop:shortcuts-edit',
  shortcutsChanged: 'dsh-desktop:shortcuts-changed',
  shortcutsRecording: 'dsh-desktop:shortcuts-recording',
  boot: 'dsh-desktop:boot',
  enterWorkspace: 'dsh-desktop:enter-workspace',
  toolchainSetupClose: 'dsh-desktop:toolchain-setup-close',
  toolchainSetupOpenWorkspace: 'dsh-desktop:toolchain-setup-open-workspace',
  onboardingActive: 'dsh-desktop:onboarding-active',
  onboardingApiKey: 'dsh-desktop:onboarding-api-key',
  bootFailed: 'dsh-desktop:boot-failed',
  browserAcquire: 'dsh-desktop:browser-acquire',
  browserRelease: 'dsh-desktop:browser-release',
  browserOpenRequested: 'dsh-desktop:browser-open-requested',
  browserTabRequested: 'dsh-desktop:browser-tab-requested',
  browserCustomizationSource: 'dsh-desktop:browser-customization-source',
  dfmStart: 'dsh-desktop:dfm-start',
  dfmOpenGerber: 'dsh-desktop:dfm-open-gerber',
  dfmBounds: 'dsh-desktop:dfm-bounds',
  dfmVisible: 'dsh-desktop:dfm-visible',
  dfmOverlay: 'dsh-desktop:dfm-overlay',
  dfmStop: 'dsh-desktop:dfm-stop',
  dfmStatus: 'dsh-desktop:dfm-status',
  dfmState: 'dsh-desktop:dfm-state',
  directoryPick: 'dsh-desktop:directory-pick',
  fileDragPrepare: 'dsh-desktop:file-drag-prepare',
  fileDragCancel: 'dsh-desktop:file-drag-cancel',
  fileDragStart: 'dsh-desktop:file-drag-start',
  fileDragRelease: 'dsh-desktop:file-drag-release',
  deviceInfo: 'dsh-desktop:device-info',
  hideForExternalApp: 'dsh-desktop:hide-for-external-app',
  localeBootstrap: 'dsh-desktop:locale-bootstrap',
  localeChanged: 'dsh-desktop:locale-changed',
  updatesChannelGet: 'dsh-desktop:updates-channel-get',
  updatesChannelSet: 'dsh-desktop:updates-channel-set',
  updatesChannelChanged: 'dsh-desktop:updates-channel-changed',
  updatesStatus: 'dsh-desktop:updates-status',
  updatesOpen: 'dsh-desktop:updates-open',
  updatesPresentation: 'dsh-desktop:updates-presentation',
  nativeThemeSet: 'dsh-desktop:native-theme-set',
  windowFullscreen: 'dsh-desktop:window-fullscreen',
  windowsAppearance: 'dsh-desktop:windows-appearance',
  windowsMenu: 'dsh-desktop:windows-menu',
} as const

/** Desktop release update state rendered by desktop-owned UI. */
export type DesktopUpdatePreparationFailureKind = 'stop-failed' | 'tasks-changed' | 'tasks-unavailable' | 'fullscreen-timeout'

export interface DesktopUpdateState {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly message?: string
  /** Main-owned diagnostics without subprocess output or credentials; hidden until expanded. */
  readonly technicalDetails?: string
  readonly percent?: number
  readonly failedOperation?: 'check' | 'download' | 'install' | 'configuration'
  /** Main-owned preparation cause; UI wording is selected by the active locale. */
  readonly preparationFailure?: DesktopUpdatePreparationFailureKind
  /** Current filesystem failure, independent of previous cache cleanup attempts. */
  readonly downloadFailure?: 'space' | 'permission' | 'busy'
}

/** Classified failure copy selected by the Web locale without exposing raw updater diagnostics. */
export type DesktopUpdateFailureKind =
  | 'configuration'
  | 'check'
  | 'check-network'
  | 'download'
  | 'download-network'
  | 'download-space'
  | 'download-permission'
  | 'download-busy'
  | 'install'
  | 'install-network'
  | 'stop-failed'
  | 'tasks-changed'
  | 'tasks-unavailable'
  | 'fullscreen-timeout'

/** Semantic status content; actions open main-process confirmation dialogs only. */
export interface DesktopUpdatePresentation {
  readonly phase: DesktopUpdateState['phase']
  readonly version?: string
  readonly percent?: number
  readonly failure?: DesktopUpdateFailureKind
  readonly configurationError?: DesktopChannelState['error']
}

/** Rectangle of the DFM content area in CSS pixels relative to the window viewport. */
export interface DesktopDfmBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly devicePixelRatio: number
}

export type DesktopDfmHostState = 'idle' | 'starting' | 'attaching' | 'ready' | 'stopping'

/** What HQDFM last reported about the session it was handed (never includes a token). */
export interface DesktopDfmSession {
  readonly tokenProvided: boolean
  readonly tokenStatus: string
  readonly tokenDetail?: string
  readonly userId?: string
  readonly gerberPath?: string
  readonly gerberSource?: string
  readonly gerberOk: boolean
  readonly layerCount: number
  readonly fileCount: number
  readonly otherFileCount: number
  readonly totalBytes: number
  readonly error?: string
  readonly updatedAt: string
}

export interface DesktopDfmStatus {
  readonly state: DesktopDfmHostState
  readonly running: boolean
  readonly pid?: number
  readonly gerberPath?: string
  readonly error?: string
  readonly session?: DesktopDfmSession
}

export interface DesktopDfmResult {
  readonly ok: boolean
  readonly error?: string
  readonly layerCount?: number
  readonly status: DesktopDfmStatus
}

/**
 * DFM host bridge: lets the workbench embed a native HQDFM window in its content
 * area. The authentication token never crosses this bridge — the main process
 * supplies it from its own session file when it spawns HQDFM.
 */
export interface DesktopDfmBridge {
  /** Whether this desktop host can embed native windows (Windows with the native addon). */
  readonly supported: boolean
  start(options: { gerberPath: string; bounds: DesktopDfmBounds }): Promise<DesktopDfmResult>
  openGerber(path: string): Promise<DesktopDfmResult>
  setBounds(bounds: DesktopDfmBounds): void
  setVisible(visible: boolean): void
  stop(): Promise<void>
  status(): Promise<DesktopDfmStatus>
  subscribe(listener: (status: DesktopDfmStatus) => void): () => void
}

/** Product documents cannot supply update versions, package URLs, or installation authorization. */
export interface DshDesktopProductApi {
  readonly fileActions: DesktopFileActions
  readonly protocolVersion: 1
  readonly browser: DesktopBrowserBridge
  readonly dfm: DesktopDfmBridge
  readonly fileDrag: DesktopFileDrag
  readonly keyboard: DesktopKeyboardApi
  readonly shortcuts: DesktopShortcutsApi
  /**
   * Local machine description for the feedback questionnaire.
   * @returns `name=value` fields separated by `; `, with no hostname, user name, or serial number.
   */
  deviceInfo(): Promise<string>
  /**
   * Step the Desktop window back while another native application opens.
   *
   * On macOS a fullscreen workspace stays in its own Space and hides what was
   * just launched, so the shell leaves fullscreen and hides the application.
   * Other platforms keep the window where the user put it.
   */
  hideForExternalApp(): Promise<void>
  /**
   * Let the loaded plugin supply the caption menu's Place Order workflow.
   *
   * The shell has no order logic of its own: it stores the callback and runs it
   * when the entry is pressed. Declared here because a page global cannot cross
   * `contextIsolation`, while a bridged callback can.
   * @param handler - starts the plugin's own workflow; `false` when it could not.
   * @returns withdrawal of the registration, called when the plugin unloads.
   */
  registerPlaceOrder(handler: () => boolean): () => void
  /**
   * The Hardware Environment surface's two exits (`docs/tasks/stabilize-the-existing-post-installation-setup.md` §2).
   *
   * Both are window lifecycle only: neither cancels an installation, because a
   * closed surface must not interrupt a download. Rejected for any other window.
   * Absent outside the setup document: the workspace has no such exits to offer.
   */
  readonly toolchainSetup?: {
    /** Hide the setup surface, leaving the application and its jobs running. */
    close(): Promise<void>
    /** Navigate the same window to the workspace. */
    openWorkspace(): Promise<void>
  }
  readonly updates: {
    readonly channels: DesktopChannelBridge
    status(): Promise<DesktopUpdatePresentation>
    open(): Promise<void>
    subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
  }
}

/** Scheme of Desktop-owned application documents. */
export const SCHEME = 'dsh-app'

/**
 * Reject IPC outside the allowed Desktop document origins.
 * @param event - IPC caller whose frame URL supplies the origin.
 * @param hostnames - Desktop document hosts allowed for this operation.
 */
export function assertDesktopSender(event: IpcMainInvokeEvent, hostnames: readonly string[]): void {
  const senderFrame = event.senderFrame
  if (senderFrame === null) throw new Error('dsh desktop: rejected IPC without a sender frame')
  const url = new URL(senderFrame.url)
  if (url.protocol !== `${SCHEME}:` || !hostnames.includes(url.hostname)) {
    throw new Error('dsh desktop: rejected IPC from an unowned renderer')
  }
}

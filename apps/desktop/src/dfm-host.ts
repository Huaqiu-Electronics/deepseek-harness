/**
 * DfmHost — owns the HQDFM child process and the native host window that embeds
 * HQDFM inside the main BrowserWindow's client area (Windows only).
 *
 * Everything OS-specific about the DFM tab lives here: spawning the executable,
 * the JSON-lines control channel (docs/session-protocol.md in the POC repo), the
 * Win32 child window, bounds / visibility / z-order / focus, termination and
 * cleanup. The web layer only sees the small application-facing API below and
 * never a HWND, an addon method, or a process handle.
 *
 * The authentication token is written to the child's command line once at spawn
 * and is never logged, never stored in a status snapshot, and never sent back to
 * a renderer.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as readline from 'node:readline'
import { nativeTheme, type BrowserWindow } from 'electron'
import { existsSync } from 'node:fs'
import { handleToHex, win32Host, win32HostAvailable, type Win32HostApi } from './win32-host.ts'
import { resolveBundledHqdfm } from './native-tools-resolver.ts'

/** Bounds of the DFM content area in CSS pixels, relative to the window's viewport. */
export interface DfmBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly devicePixelRatio: number
}

/** Rectangle of a visible DOM overlay that must paint above the embedded HQDFM window. */
export interface DfmOverlayRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Location of the bundled HQDFM executable and its application working directory. */
export interface DfmExecutableLocation {
  readonly executablePath: string
  readonly workingDirectory: string
}

export interface DfmStartOptions {
  readonly token: string | null
  readonly userId: string | null
  readonly gerberPath: string
  readonly bounds: DfmBounds
}

export interface DfmOpenResult {
  readonly ok: boolean
  readonly error?: string
  readonly layerCount?: number
}

/** Lifecycle of the native host as reported to the renderer. */
export type DfmHostState = 'idle' | 'starting' | 'attaching' | 'ready' | 'stopping'

/** What HQDFM last reported about the session it was given (never includes the token itself). */
export interface DfmSessionReport {
  readonly tokenProvided: boolean
  readonly tokenStatus: string
  readonly tokenDetail?: string
  readonly userId?: string
  /** Host theme preference echoed back by HQDFM (`--theme light|dark`). */
  readonly theme?: HostTheme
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

export interface DfmHostStatus {
  readonly state: DfmHostState
  readonly running: boolean
  readonly pid?: number
  readonly gerberPath?: string
  readonly error?: string
  readonly session?: DfmSessionReport
}

/** Application-facing API (docs/tasks/integrate-HQDFM-as-a-workbench-tab.md §5). */
export interface DfmHost {
  readonly supported: boolean
  start(options: DfmStartOptions): Promise<void>
  openGerber(path: string): Promise<DfmOpenResult>
  setBounds(bounds: DfmBounds): void
  setVisible(visible: boolean): void
  stop(): Promise<void>
}

interface QtEvent {
  type: string
  [key: string]: unknown
}

interface PendingWaiter {
  event: string
  resolve: (event: QtEvent) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const HEX_HWND = /^0x[0-9A-Fa-f]{1,16}$/
const TOKEN_STATUSES: readonly string[] = ['not-supplied', 'checking', 'valid', 'invalid', 'unavailable']
const SOURCES: readonly string[] = ['launch', 'runtime', 'none', 'ui']

/** Theme preference HQDFM echoes back: what the host sent, or `unknown`/`not-supplied`. */
export type HostTheme = 'light' | 'dark' | 'unknown' | 'not-supplied'
const HOST_THEMES: readonly string[] = ['light', 'dark', 'unknown', 'not-supplied']

/**
 * Host theme preference: the same `nativeTheme.shouldUseDarkColors` the app's own
 * chrome and theme URL param read, so the embedded HQDFM sees the same mode.
 */
function hostTheme(): 'light' | 'dark' {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}
const AWAITABLE = new Set(['ready', 'attached', 'detached', 'gerber-opened', 'session-report', 'error'])
const Z_ORDER_INTERVAL_MS = 150
const READY_TIMEOUT_MS = 15_000
const ATTACH_TIMEOUT_MS = 8_000
const OPEN_GERBER_TIMEOUT_MS = 15_000

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function normalizeBounds(bounds: DfmBounds): DfmBounds {
  const dpr = Number.isFinite(bounds.devicePixelRatio) && bounds.devicePixelRatio > 0 ? bounds.devicePixelRatio : 1
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
    devicePixelRatio: dpr,
  }
}

function validBounds(bounds: DfmBounds): boolean {
  const values = [bounds.x, bounds.y, bounds.width, bounds.height]
  return values.every(value => typeof value === 'number' && Number.isFinite(value)) && bounds.width > 0 && bounds.height > 0
}

function validOverlayRect(rect: unknown): rect is DfmOverlayRect {
  if (rect === null || typeof rect !== 'object') return false
  const candidate = rect as Record<string, unknown>
  const values = [candidate.x, candidate.y, candidate.width, candidate.height]
  if (!values.every(value => typeof value === 'number' && Number.isFinite(value))) return false
  return (candidate.width as number) > 0 && (candidate.height as number) > 0
}

function overlaps(a: DfmOverlayRect, b: DfmBounds): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

export class DesktopDfmHost implements DfmHost {
  readonly #window: () => BrowserWindow | undefined
  readonly #onStatus: (status: DfmHostStatus) => void

  #native: Win32HostApi | undefined
  #nativeError: string | undefined
  #nativeChecked = false

  #state: DfmHostState = 'idle'
  #error: string | undefined
  #child: ChildProcessWithoutNullStreams | undefined
  #pid: number | undefined
  #hostHwnd: string | undefined
  #childHwnd: string | undefined
  #bounds: DfmBounds | undefined
  #visible = false
  #overlayRects: readonly DfmOverlayRect[] = []
  #overlaySuspended = false
  #zOrderTimer: NodeJS.Timeout | undefined
  #gerberPath: string | undefined
  #session: DfmSessionReport | undefined
  #expectedExit = false
  #waiter: PendingWaiter | undefined
  #buffer: QtEvent[] = []
  #stopping: Promise<void> | undefined
  #busy = false
  #exposeTimer: NodeJS.Timeout | undefined
  #exposeReasons = new Set<string>()
  #disposed = false

  readonly #resolveExecutable: () => DfmExecutableLocation

  constructor(options: {
    readonly window: () => BrowserWindow | undefined
    readonly onStatus?: (status: DfmHostStatus) => void
    readonly resolveExecutable?: () => DfmExecutableLocation
  }) {
    this.#window = options.window
    this.#onStatus = options.onStatus ?? (() => {})
    this.#resolveExecutable = options.resolveExecutable
      ?? (() => resolveBundledHqdfm({ resourcesPath: process.resourcesPath, isPackaged: true }))
  }

  get supported(): boolean {
    if (this.#disposed) return false
    if (process.platform !== 'win32') return false
    return this.#ensureNative() !== undefined
  }

  #ensureNative(): Win32HostApi | undefined {
    if (this.#nativeChecked) return this.#native
    this.#nativeChecked = true
    if (!win32HostAvailable()) {
      this.#nativeError = 'win32_host.node is unavailable; native window embedding is disabled on this machine'
      return undefined
    }
    try {
      this.#native = win32Host()
    } catch (error) {
      this.#nativeError = messageOf(error)
    }
    return this.#native
  }

  status(): DfmHostStatus {
    return {
      state: this.#state,
      running: this.isRunning(),
      ...(this.#pid === undefined ? {} : { pid: this.#pid }),
      ...(this.#gerberPath === undefined ? {} : { gerberPath: this.#gerberPath }),
      ...(this.#error === undefined ? {} : { error: this.#error }),
      ...(this.#session === undefined ? {} : { session: this.#session }),
    }
  }

  isRunning(): boolean {
    const child = this.#child
    return child !== undefined && child.exitCode === null && !child.killed
  }

  // -------------------------------------------------------------------------
  // DfmHost API
  // -------------------------------------------------------------------------

  async start(options: DfmStartOptions): Promise<void> {
    if (!this.supported) throw new Error(this.#nativeError ?? 'native window embedding is not supported on this platform')
    if (typeof options.gerberPath !== 'string' || options.gerberPath.trim() === '') throw new Error('Gerber directory is empty')
    if (!validBounds(options.bounds)) throw new Error('DFM workspace bounds are invalid')
    this.#bounds = normalizeBounds(options.bounds)

    if (this.isRunning()) {
      // One HQDFM process per desktop instance: a repeated activation reuses the
      // running process and asks it to load the new dataset.
      if (!this.#hostHwnd) this.#ensureHost()
      this.#applyBounds()
      this.#setHostVisible(true)
      const result = await this.openGerber(options.gerberPath)
      if (!result.ok) throw new Error(result.error ?? 'HQDFM rejected the Gerber directory')
      return
    }
    if (this.#busy) throw new Error('HQDFM is already starting')
    // Always resolved internally from the staged manifest, never from caller/renderer input.
    const resolved = this.#resolveExecutable()
    if (typeof resolved?.workingDirectory !== 'string' || !existsSync(resolved.workingDirectory)) {
      throw new Error(`HQDFM application directory not found: ${String(resolved?.workingDirectory)}`)
    }
    if (typeof resolved.executablePath !== 'string' || !existsSync(resolved.executablePath)) {
      throw new Error(`HQDFM executable not found: ${String(resolved.executablePath)}`)
    }

    this.#busy = true
    this.#error = undefined
    this.#session = undefined
    this.#buffer.length = 0
    try {
      this.#setState('starting')
      this.#ensureHost()
      const hostHwnd = this.#hostHwnd
      if (hostHwnd === undefined) throw new Error('the native host window could not be created')
      const args = this.#launchArguments(options)
      this.#spawn(resolved.executablePath, args, { DSH_EMBED_HOST: hostHwnd, QT_ENABLE_HIGHDPI_SCALING: '1' }, resolved.workingDirectory)
      this.#gerberPath = options.gerberPath
      this.#emitStatus()

      const ready = await this.#waitFor('ready', READY_TIMEOUT_MS)
      const reported = typeof ready.hwnd === 'string' && HEX_HWND.test(ready.hwnd) ? ready.hwnd : undefined

      this.#setState('attaching')
      if (!this.#send({ type: 'attach', parentHwnd: hostHwnd })) throw new Error('could not write the attach command to HQDFM stdin')
      const attached = await this.#waitFor('attached', ATTACH_TIMEOUT_MS)
      const childHwnd = typeof attached.hwnd === 'string' && HEX_HWND.test(attached.hwnd) ? attached.hwnd : reported
      if (childHwnd === undefined) throw new Error(`HQDFM reported an invalid HWND: ${String(attached.hwnd)}`)
      this.#childHwnd = childHwnd

      const native = this.#native
      if (native === undefined) throw new Error('win32_host.node is unavailable')
      // The parent/child relationship is verified natively, never taken on faith from the event.
      const verification = native.verify(hostHwnd, childHwnd)
      if (!verification.isChildOfHost) {
        throw new Error(`GetParent(${childHwnd}) = ${verification.parentHwnd}, expected host ${hostHwnd}`)
      }
      native.registerChild(hostHwnd, childHwnd)
      this.#applyBounds()
      this.#setHostVisible(this.#visible)
      this.#raiseQuietly()
      void this.#verifyHitTest()

      this.#setState('ready')
    } catch (error) {
      this.#fail('start', error)
      throw error instanceof Error ? error : new Error(messageOf(error))
    } finally {
      this.#busy = false
    }
  }

  async openGerber(path: string): Promise<DfmOpenResult> {
    const target = typeof path === 'string' ? path.trim() : ''
    if (target.length === 0) return { ok: false, error: 'Gerber directory is empty' }
    if (!this.isRunning()) return { ok: false, error: 'HQDFM is not running' }
    if (this.#waiter !== undefined) return { ok: false, error: `HQDFM is busy (waiting for ${this.#waiter.event})` }
    const previous = this.#gerberPath
    this.#gerberPath = target
    try {
      if (!this.#send({ type: 'open-gerber', path: target })) throw new Error('could not write open-gerber to HQDFM stdin')
      const event = await this.#waitFor('gerber-opened', OPEN_GERBER_TIMEOUT_MS)
      if (event.ok === true) return { ok: true, layerCount: countOf(event.layerCount) }
      // A rejected switch leaves the previous dataset loaded, so it stays the current one.
      this.#gerberPath = previous
      const code = nonEmpty(event.error) ?? 'error'
      const detail = nonEmpty(event.errorMessage)
      return { ok: false, error: detail === undefined ? code : `${code}: ${detail}` }
    } catch (error) {
      this.#gerberPath = previous
      return { ok: false, error: messageOf(error) }
    } finally {
      this.#emitStatus()
    }
  }

  setBounds(bounds: DfmBounds): void {
    if (!validBounds(bounds)) return
    this.#bounds = normalizeBounds(bounds)
    this.#applyBounds()
  }

  setVisible(visible: boolean): void {
    this.#visible = visible
    this.#setHostVisible(visible)
  }

  /**
   * Hide the native host while a DOM overlay (settings dialog, menu, tooltip)
   * overlaps the DFM area. The host is a WS_CHILD of the Electron window and
   * always paints above its parent's DOM regardless of z-order, so it has to be
   * hidden until the overlay is gone.
   */
  setOverlayRects(rects: readonly unknown[]): void {
    this.#overlayRects = Array.isArray(rects) ? rects.filter(validOverlayRect) : []
    this.#syncOverlaySuspension()
  }

  /** Puts focus on the embedded window (called when the user clicks into the DFM area). */
  focus(): void {
    const native = this.#native
    if (this.#overlaySuspended || native === undefined || this.#hostHwnd === undefined || this.#childHwnd === undefined) return
    try { native.raise(this.#hostHwnd) } catch { /* host gone; next call prunes it */ }
  }

  async stop(): Promise<void> {
    if (this.#stopping !== undefined) return this.#stopping
    this.#stopping = this.#doStop().finally(() => { this.#stopping = undefined })
    return this.#stopping
  }

  /**
   * Coalesced repaint request after the main window is shown or restored.
   * Focus changes are deliberately not treated as exposure: every click moves
   * focus and would force the whole embedded window to repaint.
   */
  notifyExposed(reason: string): void {
    if (!this.isRunning() || !this.#visible || this.#hostHwnd === undefined) return
    this.#exposeReasons.add(reason)
    if (this.#exposeTimer !== undefined) return
    this.#exposeTimer = setTimeout(() => {
      this.#exposeTimer = undefined
      const reasons = [...this.#exposeReasons].join('+')
      this.#exposeReasons.clear()
      if (!this.isRunning() || !this.#visible || this.#hostHwnd === undefined) return
      try {
        this.#raiseQuietly()
        this.#send({ type: 'expose', reason: reasons })
      } catch {
        // Best-effort repaint; the z-order guard keeps the host on top regardless.
      }
    }, 120)
    this.#exposeTimer.unref?.()
  }

  /** Synchronous safety net for application exit: never leave an orphaned HQDFM behind. */
  killRemainingProcesses(): void {
    const child = this.#child
    if (child === undefined) return
    this.#expectedExit = true
    if (this.isRunning() && child.pid !== undefined) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill('SIGKILL'))
    }
    this.#child = undefined
  }

  /** Final teardown used when the Electron app is quitting. */
  dispose(): void {
    this.#disposed = true
    this.killRemainingProcesses()
    if (this.#exposeTimer !== undefined) { clearTimeout(this.#exposeTimer); this.#exposeTimer = undefined }
    this.#stopZOrderGuard()
    try { this.#native?.shutdown() } catch { /* nothing useful left to do during teardown */ }
    this.#hostHwnd = undefined
    this.#childHwnd = undefined
    this.#overlaySuspended = false
  }

  // -------------------------------------------------------------------------
  // Process + protocol
  // -------------------------------------------------------------------------

  #launchArguments(options: DfmStartOptions): string[] {
    const args: string[] = []
    // The token travels as an argument array slot, never through a shell string.
    if (options.token !== null && options.token.trim() !== '') args.push('--dsh-token', options.token.trim())
    if (options.userId !== null && options.userId.trim() !== '') args.push('--dsh-user-id', options.userId.trim())
    args.push('--gerber-path', options.gerberPath)
    // The host's theme preference travels with the launch (docs/session-protocol.md
    // §2): light or dark, from the same nativeTheme the app's own UI follows.
    args.push('--theme', hostTheme())
    return args
  }

  #spawn(executable: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): void {
    this.#expectedExit = false
    const child = spawn(executable, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...env },
    })
    this.#child = child
    this.#pid = child.pid
    const stdout = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    stdout.on('line', (line: string) => this.#handleLine(line))
    const stderr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity })
    stderr.on('line', (line: string) => {
      const trimmed = line.trimEnd()
      // stderr is diagnostics only. It is dropped instead of logged so a child
      // that echoes its own command line can never leak the token into a log.
      if (trimmed.length > 0 && /error|fail|fatal/i.test(trimmed)) console.warn(`[dfm] hqdfm stderr: ${trimmed.slice(0, 200)}`)
    })
    child.on('error', (error: Error) => {
      this.#handleExit(null, `spawn failed: ${error.message}`)
    })
    child.on('exit', (code, signal) => {
      this.#handleExit(code, signal === null ? undefined : String(signal))
    })
    child.stdin.on('error', () => {
      // EPIPE when the child died while writing; the exit handler reacts to a dead process.
    })
  }

  #send(command: Record<string, unknown>): boolean {
    const child = this.#child
    if (child === undefined || child.stdin.destroyed || !this.isRunning()) return false
    try {
      child.stdin.write(`${JSON.stringify(command)}\n`)
      return true
    } catch {
      return false
    }
  }

  #handleLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object' || typeof (parsed as QtEvent).type !== 'string') return
    this.#handleEvent(parsed as QtEvent)
  }

  #handleEvent(event: QtEvent): void {
    const waiter = this.#waiter
    if (waiter !== undefined && waiter.event === event.type) {
      this.#waiter = undefined
      clearTimeout(waiter.timer)
      waiter.resolve(event)
    } else if (waiter === undefined && AWAITABLE.has(event.type)) {
      this.#buffer.push(event)
      if (this.#buffer.length > 16) this.#buffer.shift()
    }

    switch (event.type) {
      case 'session-report':
        this.#applySessionEvent(event, true)
        break
      case 'gerber-opened':
        this.#applySessionEvent(event, event.ok === true)
        break
      case 'error': {
        const code = nonEmpty(event.code) ?? 'UNKNOWN'
        const message = nonEmpty(event.message) ?? '(no message)'
        if (this.#state === 'starting' || this.#state === 'attaching') {
          this.#error = `${code}: ${message}`
        }
        break
      }
      default:
        break
    }
    this.#emitStatus()
  }

  #applySessionEvent(event: QtEvent, ok: boolean): void {
    const previous = this.#session
    const tokenStatusRaw = event.tokenStatus
    const tokenStatus = typeof tokenStatusRaw === 'string' && TOKEN_STATUSES.includes(tokenStatusRaw)
      ? tokenStatusRaw
      : (previous?.tokenStatus ?? 'not-supplied')
    const sourceOf = (value: unknown, fallback: string | undefined): string | undefined =>
      typeof value === 'string' && SOURCES.includes(value) ? value : fallback
    const tokenDetail = nonEmpty(event.tokenDetail) ?? previous?.tokenDetail
    const userId = nonEmpty(event.userId) ?? previous?.userId
    const themeRaw = event.theme
    const theme = typeof themeRaw === 'string' && HOST_THEMES.includes(themeRaw)
      ? (themeRaw as HostTheme)
      : previous?.theme
    const gerberPath = ok ? (nonEmpty(event.gerberPath) ?? previous?.gerberPath) : previous?.gerberPath
    const gerberSource = ok ? sourceOf(event.gerberSource, previous?.gerberSource) : previous?.gerberSource
    const gerberError = ok ? undefined : [nonEmpty(event.error) ?? 'error', nonEmpty(event.errorMessage)].filter(part => part !== undefined).join(': ')
    this.#session = {
      tokenProvided: event.tokenProvided === true || (previous?.tokenProvided ?? false),
      tokenStatus,
      ...(tokenDetail === undefined ? {} : { tokenDetail }),
      ...(userId === undefined ? {} : { userId }),
      ...(theme === undefined ? {} : { theme }),
      ...(gerberPath === undefined ? {} : { gerberPath }),
      ...(gerberSource === undefined ? {} : { gerberSource }),
      gerberOk: ok ? event.gerberOk === true : (previous?.gerberOk ?? false),
      layerCount: ok ? countOf(event.layerCount) : (previous?.layerCount ?? 0),
      fileCount: ok ? countOf(event.fileCount) : (previous?.fileCount ?? 0),
      otherFileCount: ok ? countOf(event.otherFileCount) : (previous?.otherFileCount ?? 0),
      totalBytes: ok ? countOf(event.totalBytes) : (previous?.totalBytes ?? 0),
      ...(gerberError === undefined ? {} : { error: gerberError }),
      updatedAt: new Date().toISOString(),
    }
  }

  #handleExit(code: number | null, detail: string | undefined): void {
    if (this.#child === undefined) return
    this.#child = undefined
    this.#pid = undefined
    const expected = this.#expectedExit
    this.#expectedExit = false

    if (this.#waiter !== undefined) {
      const waiter = this.#waiter
      this.#waiter = undefined
      clearTimeout(waiter.timer)
      waiter.reject(new Error(`HQDFM exited while waiting for '${waiter.event}'`))
    }
    this.#buffer.length = 0
    this.#childHwnd = undefined
    try {
      const native = this.#native
      if (native !== undefined && this.#hostHwnd !== undefined) native.unregisterChild(this.#hostHwnd)
    } catch {
      // The host window may already be gone.
    }
    this.#setHostVisible(false)

    if (expected || this.#state === 'stopping') {
      this.#setState('idle')
      return
    }
    // Unexpected exit: reset the host to a usable idle state and say why.
    const suffix = detail === undefined ? `code=${String(code)}` : detail
    this.#error = `HQDFM exited unexpectedly (${suffix})`
    this.#gerberPath = undefined
    this.#setState('idle')
    this.#emitStatus()
  }

  async #waitFor(event: string, timeoutMs: number): Promise<QtEvent> {
    if (this.#waiter !== undefined) throw new Error(`already waiting for '${this.#waiter.event}'`)
    const bufferedIndex = this.#buffer.findIndex(candidate => candidate.type === event)
    if (bufferedIndex >= 0) {
      const queued = this.#buffer.splice(bufferedIndex, 1)[0]
      if (queued !== undefined) return queued
    }
    return new Promise<QtEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiter = undefined
        reject(new Error(`timed out after ${timeoutMs}ms waiting for HQDFM '${event}'`))
      }, timeoutMs)
      this.#waiter = { event, resolve, reject, timer }
    })
  }

  async #doStop(): Promise<void> {
    if (this.#state !== 'idle') this.#setState('stopping')
    if (this.#waiter !== undefined) {
      const waiter = this.#waiter
      this.#waiter = undefined
      clearTimeout(waiter.timer)
      waiter.reject(new Error('HQDFM host stopped'))
    }
    const child = this.#child
    if (child !== undefined) {
      this.#expectedExit = true
      await new Promise<void>((resolve) => {
        let settled = false
        let killWait: NodeJS.Timeout | undefined
        const done = (): void => {
          if (settled) return
          settled = true
          clearTimeout(grace)
          if (killWait !== undefined) clearTimeout(killWait)
          child.off('exit', done)
          resolve()
        }
        child.once('exit', done)
        const grace = setTimeout(() => {
          // Forced termination is acceptable: HQDFM has no richer shutdown protocol.
          this.#forceKill(child)
          killWait = setTimeout(done, 800)
        }, 2000)
        if (!this.#send({ type: 'quit' })) this.#forceKill(child)
      })
      this.#child = undefined
      this.#pid = undefined
    }
    this.#buffer.length = 0
    this.#stopZOrderGuard()
    try {
      const native = this.#native
      if (native !== undefined && this.#hostHwnd !== undefined) {
        if (this.#childHwnd !== undefined) native.unregisterChild(this.#hostHwnd)
        native.destroy(this.#hostHwnd)
      }
    } catch {
      // Destroying a host whose native window already vanished is fine.
    }
    this.#hostHwnd = undefined
    this.#childHwnd = undefined
    this.#overlaySuspended = false
    this.#gerberPath = undefined
    this.#setState('idle')
    this.#emitStatus()
  }

  #forceKill(child: ChildProcessWithoutNullStreams): void {
    if (child.pid === undefined) { child.kill('SIGKILL'); return }
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill('SIGKILL'))
  }

  #fail(operation: string, error: unknown): void {
    const message = messageOf(error)
    this.#error = `${operation}: ${message}`
    // A failed start must not leave an orphaned process or host window behind.
    this.killRemainingProcesses()
    this.#buffer.length = 0
    this.#stopZOrderGuard()
    try {
      const native = this.#native
      if (native !== undefined && this.#hostHwnd !== undefined) native.destroy(this.#hostHwnd)
    } catch {
      // best effort
    }
    this.#hostHwnd = undefined
    this.#childHwnd = undefined
    this.#overlaySuspended = false
    this.#gerberPath = undefined
    this.#setState('idle')
    this.#emitStatus()
  }

  // -------------------------------------------------------------------------
  // Native host window
  // -------------------------------------------------------------------------

  #ensureHost(): void {
    const native = this.#native
    if (native === undefined) throw new Error('win32_host.node is unavailable')
    if (this.#hostHwnd !== undefined) return
    const bounds = this.#bounds
    if (bounds === undefined) throw new Error('the DFM workspace has not been measured yet')
    const window = this.#window()
    if (window === undefined || window.isDestroyed()) throw new Error('main window is not available')
    const parent = handleToHex(window.getNativeWindowHandle())
    const info = native.create(parent, { ...bounds })
    this.#hostHwnd = info.hostHwnd
    // A fresh host is never suspended; re-apply the current overlay state below.
    this.#overlaySuspended = false
    native.setVisible(info.hostHwnd, this.#visible)
    this.#syncOverlaySuspension()
  }

  #applyBounds(): void {
    const native = this.#native
    const bounds = this.#bounds
    if (native === undefined || this.#hostHwnd === undefined || bounds === undefined) return
    try {
      native.resize(this.#hostHwnd, { ...bounds })
    } catch {
      // A host that died behind our back is rebuilt on the next start.
    }
    this.#syncOverlaySuspension()
  }

  #setHostVisible(visible: boolean): void {
    const native = this.#native
    if (native === undefined || this.#hostHwnd === undefined) return
    try {
      native.setVisible(this.#hostHwnd, visible)
    } catch {
      // host gone
    }
    this.#syncOverlaySuspension()
    this.#updateZOrderGuard()
  }

  #shouldSuspend(): boolean {
    const bounds = this.#bounds
    if (!this.#visible || bounds === undefined) return false
    return this.#overlayRects.some(rect => overlaps(rect, bounds))
  }

  #syncOverlaySuspension(): void {
    const suspended = this.#shouldSuspend()
    if (this.#overlaySuspended === suspended) return
    this.#overlaySuspended = suspended
    const native = this.#native
    if (native !== undefined && this.#hostHwnd !== undefined) {
      try { native.setZOrderSuspended(this.#hostHwnd, suspended) } catch { /* host gone */ }
    }
    this.#updateZOrderGuard()
  }

  #updateZOrderGuard(): void {
    if (this.#visible && !this.#overlaySuspended && this.#childHwnd !== undefined) {
      this.#startZOrderGuard()
    } else {
      this.#stopZOrderGuard()
    }
  }

  #raiseQuietly(): void {
    const native = this.#native
    if (this.#overlaySuspended || native === undefined || this.#hostHwnd === undefined) return
    try { native.raise(this.#hostHwnd) } catch { /* host gone */ }
  }

  /**
   * Chromium recreates its web content child window on activation, navigation and
   * relayout; the fresh window lands above the host window. This cheap guard
   * re-asserts the z-order while the DFM area is on screen and no DOM overlay
   * needs the foreground.
   */
  #startZOrderGuard(): void {
    if (this.#zOrderTimer !== undefined) return
    this.#zOrderTimer = setInterval(() => {
      if (!this.#visible || this.#overlaySuspended || this.#hostHwnd === undefined) return
      this.#raiseQuietly()
    }, Z_ORDER_INTERVAL_MS)
    this.#zOrderTimer.unref?.()
  }

  #stopZOrderGuard(): void {
    if (this.#zOrderTimer !== undefined) {
      clearInterval(this.#zOrderTimer)
      this.#zOrderTimer = undefined
    }
  }

  async #verifyHitTest(): Promise<void> {
    const native = this.#native
    if (native === undefined || this.#hostHwnd === undefined) return
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const hit = native.hitTest(this.#hostHwnd)
        if (hit.isChild || hit.isHost) return
        await new Promise(resolve => setTimeout(resolve, 150))
        this.#raiseQuietly()
      } catch {
        return
      }
    }
  }

  #setState(state: DfmHostState): void {
    if (this.#state === state) return
    this.#state = state
    this.#emitStatus()
  }

  #emitStatus(): void {
    try {
      this.#onStatus(this.status())
    } catch {
      // listener failure must never break host bookkeeping
    }
  }
}

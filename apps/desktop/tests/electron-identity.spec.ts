/**
 * The packaged product's Electron shell identity: which profile directory it claims,
 * that it claims it before the single-instance lock, and that the uninstaller removes
 * only that directory.
 *
 * The bug this guards is silent: with a shared profile the second product exits through
 * `requestSingleInstanceLock()` before it can open a window, and an uninstaller that
 * resolves the profile from the package name deletes the other product's data.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DESKTOP_IDENTITY_DIRECTORY,
  DESKTOP_IDENTITY_SCOPE,
  bootstrapDesktopIdentity,
  hasExplicitUserDataDirectory,
  resolveDesktopIdentityDirectory,
} from '../src/electron-identity.ts'
import { claimDesktopSingleInstance } from '../src/single-instance.ts'

const MAIN_SOURCE = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8')
/** NSIS source without its comment lines: the cleanup statements are what must stay safe. */
const UNINSTALLER = readFileSync(fileURLToPath(new URL('../installer/uninstall.nsh', import.meta.url)), 'utf8')
  .split(/\r?\n/u)
  .filter(line => !line.trimStart().startsWith(';'))
  .join('\n')

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function temporaryAppData(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-identity-'))
  roots.push(root)
  return root
}

interface RecordedApplication {
  readonly isPackaged: boolean
  userDataAtLock: string
  readonly calls: string[]
  setPath(name: string, path: string): void
  getPath(name: string): string
  requestSingleInstanceLock(): boolean
  quit(): void
  on(event: 'second-instance', listener: (_event: unknown, argv: readonly string[]) => void): void
}

/** An Electron `app` stand-in that records the order of every identity-relevant call. */
function recordingApplication(appData: string, options: { packaged: boolean; ownsLock?: boolean }): RecordedApplication {
  const paths: Record<string, string> = { appData, userData: join(appData, '@deepseek-ai', 'dsh-desktop') }
  const calls: string[] = []
  const application: RecordedApplication = {
    isPackaged: options.packaged,
    userDataAtLock: '',
    calls,
    getPath: (name: string): string => {
      calls.push(`getPath:${name}`)
      const value = paths[name]
      if (value === undefined) throw new Error(`unknown path ${name}`)
      return value
    },
    setPath: (name: string, path: string): void => {
      calls.push(`setPath:${name}`)
      paths[name] = path
    },
    requestSingleInstanceLock: (): boolean => {
      calls.push('requestSingleInstanceLock')
      application.userDataAtLock = paths.userData!
      return options.ownsLock ?? true
    },
    quit: (): void => { calls.push('quit') },
    on: (): void => { calls.push('on:second-instance') },
  }
  return application
}

describe('product Electron profile directory', () => {
  it('nests the product directory under the platform appData root', () => {
    expect(resolveDesktopIdentityDirectory(join('C:', 'Users', 'someone', 'AppData', 'Roaming')))
      .toBe(join('C:', 'Users', 'someone', 'AppData', 'Roaming', DESKTOP_IDENTITY_SCOPE, DESKTOP_IDENTITY_DIRECTORY))
    expect(resolveDesktopIdentityDirectory('/home/someone/.config'))
      .toBe(join('/home/someone/.config', DESKTOP_IDENTITY_SCOPE, DESKTOP_IDENTITY_DIRECTORY))
    // Derived from the caller's appData, never hardcoded per platform.
    expect(DESKTOP_IDENTITY_SCOPE).toBe('@huaqiu')
    expect(DESKTOP_IDENTITY_DIRECTORY).toBe('dsh-desktop')
  })

  it('claims userData and sessionData for a packaged build and creates the directory', () => {
    const appData = temporaryAppData()
    const application = recordingApplication(appData, { packaged: true })

    const identity = bootstrapDesktopIdentity(application, { commandLine: ['app.exe'] })

    const expected = resolveDesktopIdentityDirectory(appData)
    expect(identity).toEqual({ userData: expected })
    expect(application.calls).toEqual(['getPath:appData', 'setPath:userData', 'setPath:sessionData'])
    expect(existsSync(expected)).toBe(true)
  })

  it('keeps the upstream defaults for an unpackaged (development) build', () => {
    const appData = temporaryAppData()
    const application = recordingApplication(appData, { packaged: false })

    const identity = bootstrapDesktopIdentity(application, { commandLine: ['electron', '.'] })

    expect(identity).toEqual({ reason: 'development' })
    expect(application.calls).toEqual([])
    expect(existsSync(resolveDesktopIdentityDirectory(appData))).toBe(false)
  })

  it.each([
    '--user-data-dir=C:\\scratch\\profile',
    '--user-data-dir',
  ])('keeps an explicitly requested profile (%s)', (argument) => {
    const appData = temporaryAppData()
    const application = recordingApplication(appData, { packaged: true })

    const identity = bootstrapDesktopIdentity(application, { commandLine: ['app.exe', argument] })

    expect(identity).toEqual({ reason: 'explicit-profile' })
    expect(application.calls).toEqual([])
  })

  it('recognizes the switch only in its own spellings', () => {
    expect(hasExplicitUserDataDirectory(['app.exe', '--user-data-dir=x'])).toBe(true)
    expect(hasExplicitUserDataDirectory(['app.exe', '--user-data-dir', 'x'])).toBe(true)
    expect(hasExplicitUserDataDirectory(['app.exe', '--user-data-dirx'])).toBe(false)
    expect(hasExplicitUserDataDirectory(['app.exe', '--inspect=9229'])).toBe(false)
  })
})

describe('shell bootstrap ordering', () => {
  it('applies the identity before the single-instance lock is claimed', () => {
    const appData = temporaryAppData()
    const application = recordingApplication(appData, { packaged: true })

    bootstrapDesktopIdentity(application, { commandLine: ['app.exe'] })
    const owns = claimDesktopSingleInstance(application, () => {})

    expect(owns).toBe(true)
    const expected = resolveDesktopIdentityDirectory(appData)
    // The lock is claimed against the product profile, not the package-derived default.
    expect(application.userDataAtLock).toBe(expected)
    expect(application.calls.indexOf('setPath:sessionData'))
      .toBeLessThan(application.calls.indexOf('requestSingleInstanceLock'))
    expect(application.calls).toContain('on:second-instance')
  })

  it('still releases a second instance that loses the product lock', () => {
    const appData = temporaryAppData()
    const application = recordingApplication(appData, { packaged: true, ownsLock: false })

    bootstrapDesktopIdentity(application, { commandLine: ['app.exe'] })

    expect(claimDesktopSingleInstance(application, () => {})).toBe(false)
    expect(application.calls).toContain('quit')
  })

  it('keeps the identity bootstrap first in the main module, before any profile read', () => {
    // Static imports evaluate first, so this module body must claim the profile before it
    // reads one: the locale cache, the logs path and the lock all resolve from userData.
    const identity = MAIN_SOURCE.indexOf('bootstrapDesktopIdentity(app, { commandLine: process.argv })')
    expect(identity).toBeGreaterThan(-1)
    for (const later of [
      "readDesktopLocaleCache(app.getPath('userData'))",
      'app.setAppLogsPath()',
      'claimDesktopSingleInstance(app,',
      'readDesktopSettings(app.getPath(\'userData\'))',
    ]) {
      const position = MAIN_SOURCE.indexOf(later)
      expect(position, `missing ${later}`).toBeGreaterThan(-1)
      expect(position, `${later} runs before the identity is applied`).toBeGreaterThan(identity)
    }
  })
})

describe('uninstaller data ownership', () => {
  it('removes only the product profile and its now-empty scope', () => {
    expect(UNINSTALLER).toContain('$APPDATA\\@huaqiu\\dsh-desktop')
    expect(UNINSTALLER).toContain('UninstallRemoveEmptyParents(w "$UnTarget", w "$APPDATA")')
  })

  it('never resolves a profile from the shared upstream package name', () => {
    // `APP_PACKAGE_NAME` expands to `@deepseek-ai\dsh-desktop`, which is the official
    // DeepSeek Harness profile on a machine that runs both products.
    expect(UNINSTALLER).not.toContain('APP_PACKAGE_NAME')
    expect(UNINSTALLER).not.toContain('@deepseek-ai')
    expect(UNINSTALLER).not.toContain('${PRODUCT_FILENAME}')
    // The updater cache is `%LOCALAPPDATA%\<package-derived name>-updater`, which the official
    // build downloads into as well, so the uninstaller leaves it alone.
    expect(UNINSTALLER).not.toContain('DSH_UPDATER_CACHE_NAME')
  })
})

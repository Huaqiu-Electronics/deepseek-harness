/**
 * The installer's handoff as a route: the flag, the URL, and the argv check.
 *
 * These three facts are what decide *which document* the primary window shows, so
 * they are tested without Electron. A mistake here is exactly the failure this
 * module replaced: a second ordinary workspace window instead of the setup
 * surface.
 */
import { describe, expect, it } from 'vitest'
import {
  isToolchainSetupLaunch, isToolchainSetupUrl, toolchainSetupUrl,
  TOOLCHAIN_SETUP_ARG, TOOLCHAIN_SETUP_QUERY,
} from '../src/toolchain-setup-route.ts'

describe('toolchain setup route', () => {
  it('names the flag the installer passes', () => {
    expect(TOOLCHAIN_SETUP_ARG).toBe('--hardware-toolchain-setup')
    expect(isToolchainSetupLaunch(['dsh-desktop.exe', TOOLCHAIN_SETUP_ARG])).toBe(true)
    expect(isToolchainSetupLaunch(['dsh-desktop.exe', '--updated'])).toBe(false)
    expect(isToolchainSetupLaunch([])).toBe(false)
  })

  it('builds the setup URL from the workspace URL, keeping origin and path', () => {
    const url = new URL(toolchainSetupUrl('dsh-app://app/'))
    expect(url.protocol).toBe('dsh-app:')
    expect(url.hostname).toBe('app')
    expect(url.pathname).toBe('/')
    expect(url.searchParams.get('hardware-toolchain-setup')).toBe('1')
    // Exactly the flag the client plugin and the preload read.
    expect(TOOLCHAIN_SETUP_QUERY).toBe('hardware-toolchain-setup=1')
  })

  it('replaces any query the workspace URL already had', () => {
    const url = new URL(toolchainSetupUrl('dsh-app://app/?theme=dark'))
    expect(url.searchParams.get('theme')).toBeNull()
    expect(url.searchParams.get('hardware-toolchain-setup')).toBe('1')
  })

  it('recognises the surface URL and nothing else', () => {
    expect(isToolchainSetupUrl(toolchainSetupUrl('dsh-app://app/'))).toBe(true)
    expect(isToolchainSetupUrl('dsh-app://app/')).toBe(false)
    expect(isToolchainSetupUrl('dsh-app://app/?hardware-toolchain-setup=0')).toBe(false)
    expect(isToolchainSetupUrl('not a url')).toBe(false)
  })

  it('agrees with the client plugin on what counts as the surface', () => {
    // The shell and the page must never disagree: one loads the URL, the other
    // decides what to render from it.
    const search = new URL(toolchainSetupUrl('dsh-app://app/')).search
    expect(new URLSearchParams(search).get('hardware-toolchain-setup')).toBe('1')
  })
})

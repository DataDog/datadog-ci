import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {loadOAuthSession, saveOAuthSession, storageInternals} from '../storage'

// Simulate a distribution without the native keychain binding, such as the standalone binary.
vi.mock('@napi-rs/keyring', () => {
  throw new Error('Cannot find module @napi-rs/keyring')
})

const session = {
  accessToken: 'access',
  clientId: 'client',
  expiresAt: 123,
  refreshToken: 'refresh',
  scopes: ['scope'],
  site: 'datadoghq.com',
  tokenType: 'Bearer',
}

describe('OAuth storage without a keychain binding', () => {
  let configHome: string
  const originalEnv = process.env

  beforeEach(() => {
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'datadog-ci-auth-'))
    process.env = {...originalEnv, APPDATA: configHome, XDG_CONFIG_HOME: configHome}
  })

  afterEach(() => {
    process.env = originalEnv
    fs.rmSync(configHome, {force: true, recursive: true})
  })

  test('saves and loads the session from the config file', async () => {
    if (process.platform === 'darwin') {
      return // the config file is always under the home directory
    }
    const warn = vi.fn()
    await saveOAuthSession(session, warn)

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('keychain is unavailable'))
    expect(storageInternals.getConfigFile().startsWith(configHome)).toBe(true)
    await expect(loadOAuthSession()).resolves.toEqual(session)
  })

  test('makes the config file readable only by the user', async () => {
    if (process.platform !== 'linux') {
      return // file modes don't apply on Windows, and macOS uses the home directory
    }
    await saveOAuthSession(session, vi.fn())

    expect(fs.statSync(storageInternals.getConfigFile()).mode.toString(8).slice(-3)).toBe('600')
  })
})

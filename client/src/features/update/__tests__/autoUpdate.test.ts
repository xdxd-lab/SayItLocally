import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  install: vi.fn(),
  recorder: vi.fn(),
  check: vi.fn(),
  verify: vi.fn(),
  download: vi.fn(),
}))
const pending = { version: '0.2.2', filePath: 'C:/Temp/SayIt-0.2.2.exe', sha512: 'verified' }

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }))
vi.mock('@/services/recorder', () => ({ getState: mocks.recorder }))
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: vi.fn() }))
vi.mock('@/services/store', () => ({
  getSetting: vi.fn(async (key: string, fallback: unknown) => key === 'pendingUpdate' ? pending : fallback),
  setSetting: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/services/bridge', () => ({
  verifyUpdatePackage: mocks.verify,
  downloadUpdate: mocks.download,
  installDownloadedUpdate: mocks.install,
}))
vi.mock('@/services/runtimeConfig', () => ({
  getUpdateBaseUrl: () => 'https://updates.test',
  getOfficialUpdateBaseUrl: () => 'https://updates.test',
  isOfficialUpdateChannel: () => true,
}))
vi.mock('../updateChecker', () => ({
  checkVersionUpdate: mocks.check,
  compareVersions: () => 1,
}))

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  mocks.recorder.mockReset().mockReturnValue('idle')
  mocks.install.mockReset().mockResolvedValue(undefined)
  mocks.verify.mockReset().mockResolvedValue(true)
  mocks.download.mockReset().mockResolvedValue('C:/Temp/new.exe')
  mocks.check.mockReset().mockResolvedValue({ hasUpdate: false, latestVersion: '0.2.1', downloadUrl: null })
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

async function service() {
  const update = await import('../autoUpdate')
  await update.startUpdateService()
  return update
}

/**
 * [自訂] 本 fork 停用更新，改由原始碼建置。設定裡仍可能留著先前版本下載好的安裝包（例如還原舊備份），
 * 這裡確認它不會被取用，也不會連網檢查。
 */
describe('updates stay disabled even with a leftover package in settings', () => {
  it('does not restore the package and never launches the installer', async () => {
    const update = await service()
    await update.installPendingUpdate()
    await update.installPendingUpdate()
    expect(mocks.verify).not.toHaveBeenCalled()
    expect(mocks.install).not.toHaveBeenCalled()
    expect(update.hasPendingUpdate()).toBe(false)
    expect(update.getAutoUpdateState()).toMatchObject({ phase: 'idle', pending: null })
  })

  it.each(['recording', 'processing'])('does not install or report an error while %s, including from About', async (state) => {
    const update = await service()
    mocks.recorder.mockReturnValue(state)
    await update.installPendingUpdate()
    expect(mocks.install).not.toHaveBeenCalled()
    expect(update.getAutoUpdateState().phase).toBe('idle')
    expect(update.getAutoUpdateState().installError).toBeFalsy()
  })

  it('does not check or download when asked manually', async () => {
    const update = await service()
    mocks.check.mockResolvedValue({ hasUpdate: true, latestVersion: '9.9.9', downloadUrl: 'https://updates.test/a' })
    await expect(update.checkForUpdateNow()).resolves.toBeNull()
    expect(mocks.check).not.toHaveBeenCalled()
    expect(mocks.download).not.toHaveBeenCalled()
    expect(update.getAutoUpdateState()).toMatchObject({ phase: 'idle', checkedAt: null, pending: null })
  })

  it('does not schedule periodic checks', async () => {
    const update = await service()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(mocks.check).not.toHaveBeenCalled()
    expect(update.getAutoUpdateState().phase).toBe('idle')
  })
})

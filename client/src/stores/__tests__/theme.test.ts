import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings = vi.hoisted(() => ({ values: {} as Record<string, unknown>, set: vi.fn() }))
vi.mock('@/services/store', () => ({
  getSetting: vi.fn(async (key: string, fallback: unknown) => settings.values[key] ?? fallback),
  setSetting: settings.set,
}))

import { getTheme, themeList } from '@/themes'
import { DEFAULT_THEME, initTheme } from '../theme'

beforeEach(() => {
  settings.values = {}
  settings.set.mockReset()
  vi.stubGlobal('document', {
    documentElement: { style: { setProperty: vi.fn() }, classList: { add: vi.fn(), remove: vi.fn() } },
    body: { style: {} },
  })
  return () => { vi.unstubAllGlobals() }
})

describe('主題預設值', () => {
  it('預設主題已登錄，沒有存過設定時就用它', async () => {
    expect(themeList.map((theme) => theme.id)).toContain(DEFAULT_THEME)
    expect(getTheme(DEFAULT_THEME).id).toBe(DEFAULT_THEME)
    await expect(initTheme()).resolves.toBe(DEFAULT_THEME)
  })

  it.each(themeList.map((theme) => theme.id))('存過 %s 就照用', async (id) => {
    settings.values.theme = id
    await expect(initTheme()).resolves.toBe(id)
  })

  it.each(['teal', 'teal-dark', 'no-such-theme', '', 3])('存的是選不到的主題 %s：退回 light，不改寫設定', async (saved) => {
    settings.values.theme = saved
    await expect(initTheme()).resolves.toBe('light')
    expect(settings.set).not.toHaveBeenCalled()
  })
})

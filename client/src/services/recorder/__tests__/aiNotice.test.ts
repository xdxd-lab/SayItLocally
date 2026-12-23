import { describe, expect, it } from 'vitest'
import { aiNoticeKey } from '../aiNotice'

describe('aiNoticeKey', () => {
  it('選取編輯沒有完成時，說明選取的文字沒變', () => {
    expect(aiNoticeKey('failed', true)).toBe('overlay.toastAiSelectionUnchanged')
    expect(aiNoticeKey('unavailable', false)).toBe('overlay.toastAiFailed')
  })

  it('略過、成功或沒有狀態時不提示', () => {
    for (const status of ['skipped', 'applied', undefined] as const) expect(aiNoticeKey(status, true)).toBeNull()
  })
})

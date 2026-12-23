import { describe, expect, it, vi } from 'vitest'
import { saveOrRevert } from '../saveOrRevert'

describe('saveOrRevert', () => {
  it('寫入成功時不還原', async () => {
    const revert = vi.fn()
    expect(await saveOrRevert(async () => {}, revert)).toBe(true)
    expect(revert).not.toHaveBeenCalled()
  })

  it('寫入失敗時還原並回報，不往外拋', async () => {
    const revert = vi.fn()
    expect(await saveOrRevert(async () => { throw new Error('disk full') }, revert)).toBe(false)
    expect(revert).toHaveBeenCalledOnce()
  })
})

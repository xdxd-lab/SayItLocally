import { describe, expect, it, vi } from 'vitest'
import { createSaveGuard, saveOrRevert } from '../saveOrRevert'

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

describe('createSaveGuard', () => {
  /** 模擬開關：畫面值、已存值，以及由測試決定成敗的寫入。 */
  function toggle(guard: ReturnType<typeof createSaveGuard>) {
    let shown = false
    const pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = []
    const click = (key = 'mute') => {
      const next = !shown
      return guard(key, {
        apply: () => { shown = next },
        save: () => new Promise<void>((resolve, reject) => { pending.push({ resolve, reject }) }),
        revert: () => { shown = !next },
      })
    }
    return { click, pending, shown: () => shown }
  }

  it('連點兩次且寫入失敗時，還原到真正存著的值', async () => {
    const { click, pending, shown } = toggle(createSaveGuard())
    const first = click()
    const second = click()
    expect(await second).toBe('ignored')
    expect(pending).toHaveLength(1)
    pending[0].reject(new Error('disk full'))
    expect(await first).toBe('failed')
    expect(shown()).toBe(false)
  })

  it('寫入結束後可以再改，不論前一次成敗', async () => {
    const { click, pending, shown } = toggle(createSaveGuard())
    const first = click()
    pending[0].reject(new Error('disk full'))
    await first
    const second = click()
    pending[1].resolve()
    expect(await second).toBe('saved')
    expect(shown()).toBe(true)
  })

  it('不同設定可以同時寫入', async () => {
    const guard = createSaveGuard()
    const a = toggle(guard)
    const b = toggle(guard)
    const first = a.click('mute')
    const second = b.click('clipboard')
    a.pending[0].resolve()
    b.pending[0].resolve()
    expect([await first, await second]).toEqual(['saved', 'saved'])
  })
})

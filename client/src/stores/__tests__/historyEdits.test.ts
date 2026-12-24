// @ts-expect-error 本專案沒裝 @types/node
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const update = vi.hoisted(() => vi.fn())
vi.mock('@/services/store', () => ({ updateHistoryRecord: update }))

let edits: typeof import('../historyEdits')
const onSaved = vi.fn<(id: string, patch: unknown) => void>()

beforeEach(async () => {
  vi.resetModules()
  update.mockReset().mockResolvedValue(undefined)
  edits = await import('../historyEdits')
  onSaved.mockReset()
  edits.onHistoryEditSaved(onSaved)
})

/** 由測試決定何時完成的寫入。 */
function heldWrite() {
  let finish!: () => void
  let fail!: (error: Error) => void
  update.mockImplementationOnce(() => new Promise<void>((resolve, reject) => { finish = resolve; fail = reject }))
  return { finish: () => finish(), fail: () => fail(new Error('disk full')) }
}

describe('歷史修改的暫存', () => {
  it('存好才通知列表，並清掉暫存', async () => {
    const write = heldWrite()
    const saving = edits.saveHistoryEdit('a', '新的字', 5)
    await Promise.resolve()
    expect(edits.getHistoryEdit('a')).toMatchObject({ text: '新的字', status: 'saving' })
    expect(onSaved).not.toHaveBeenCalled()

    write.finish()
    await saving
    const patch = { llmText: '新的字', charCount: 3, isEmpty: false, manualEditedAt: 5 }
    expect(update).toHaveBeenCalledExactlyOnceWith('a', patch)
    expect(onSaved).toHaveBeenCalledExactlyOnceWith('a', patch)
    expect(edits.getHistoryEdit('a')).toBeUndefined()
  })

  it('離開頁面後才失敗：文字還在，沒有當成已存，重試後才算存好', async () => {
    const write = heldWrite()
    const saving = edits.saveHistoryEdit('a', '差點不見的字', 5)
    await Promise.resolve()
    write.fail()
    await saving

    expect(onSaved).not.toHaveBeenCalled()
    expect(edits.getFailedHistoryEdit('a')?.text).toBe('差點不見的字')
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(1)

    await edits.retryHistoryEdits()
    expect(update).toHaveBeenLastCalledWith('a', expect.objectContaining({ llmText: '差點不見的字', manualEditedAt: 5 }))
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
  })

  it('重試又失敗：文字仍在', async () => {
    update.mockRejectedValue(new Error('locked'))
    await edits.saveHistoryEdit('a', '甲')
    await edits.saveHistoryEdit('b', '乙')
    await edits.retryHistoryEdits()
    expect(edits.getUnsavedHistoryEdits().map((edit) => edit.text)).toEqual(['甲', '乙'])
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('重試期間提醒不消失，並改用最新的文字；第一次存檔時還不提醒', async () => {
    update.mockRejectedValueOnce(new Error('locked'))
    const first = edits.saveHistoryEdit('a', '甲')
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
    await first

    const write = heldWrite()
    const retry = edits.saveHistoryEdit('a', '甲又改了')
    await Promise.resolve()
    expect(edits.getHistoryEdit('a')?.status).toBe('saving')
    expect(edits.getUnsavedHistoryEdits().map((edit) => edit.text)).toEqual(['甲又改了'])
    write.finish()
    await retry
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
  })

  it('前一次還在寫入就又修改：依序寫，前一次失敗不會蓋掉新的文字', async () => {
    const write = heldWrite()
    const first = edits.saveHistoryEdit('a', '舊')
    await Promise.resolve()
    const second = edits.saveHistoryEdit('a', '新')
    expect(update).toHaveBeenCalledTimes(1)
    write.fail()
    await Promise.all([first, second])
    expect(update.mock.calls.map((call) => call[1].llmText)).toEqual(['舊', '新'])
    expect(edits.getHistoryEdit('a')).toBeUndefined()
  })

  it('放棄修改只丟掉失敗的，不影響正在寫入的', async () => {
    const write = heldWrite()
    const saving = edits.saveHistoryEdit('a', '寫入中')
    await Promise.resolve()
    update.mockRejectedValueOnce(new Error('locked'))
    await edits.saveHistoryEdit('b', '失敗')
    edits.discardFailedHistoryEdit('a')
    edits.discardFailedHistoryEdits()
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
    expect(edits.getHistoryEdit('a')?.text).toBe('寫入中')
    write.finish()
    await saving
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('刪除或清除歷史後不留下文字，也不再寫回', async () => {
    update.mockRejectedValue(new Error('locked'))
    await edits.saveHistoryEdit('a', '甲')
    await edits.saveHistoryEdit('b', '乙')
    edits.forgetDeletedHistoryEdit('a')
    expect(edits.getHistoryEdit('a')).toBeUndefined()
    update.mockClear()
    await edits.saveHistoryEdit('a', '編輯框卸載時的自動儲存')
    expect(update).not.toHaveBeenCalled()

    edits.forgetAllHistoryEdits()
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
  })

  it('狀態沒變時回傳同一份快照，訂閱的元件不會無限重繪', async () => {
    update.mockRejectedValue(new Error('locked'))
    await edits.saveHistoryEdit('a', '甲')
    expect(edits.getUnsavedHistoryEdits()).toBe(edits.getUnsavedHistoryEdits())
    expect(edits.getFailedHistoryEdit('a')).toBe(edits.getFailedHistoryEdit('a'))
  })
})

it('修改的文字不寫進日誌', () => {
  const source = readFileSync('src/stores/historyEdits.ts', 'utf8') as string
  expect(source).not.toMatch(/console\.|addRuntimeEvent|debugLog|localStorage/)
})

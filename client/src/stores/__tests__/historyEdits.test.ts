// @ts-expect-error 本專案沒裝 @types/node
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import zhTW from '@/i18n/locales/zh-TW.json'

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
    await settle()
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

/** 打開編輯框、改字、失焦，而且存檔失敗。 */
async function failedEdit(id: string, text: string, savedText = '原文') {
  update.mockRejectedValueOnce(new Error('locked'))
  edits.openHistoryDraft(id, savedText)
  edits.changeHistoryDraft(id, text)
  edits.commitHistoryDraft(id, savedText)
  await settle()
  expect(edits.getFailedHistoryEdit(id)?.text).toBe(text)
  update.mockClear()
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve))

describe('編輯框', () => {
  it('失焦或卸載就存，沒改過不存', async () => {
    edits.openHistoryDraft('a', '原文')
    edits.commitHistoryDraft('a', '原文')
    expect(edits.getHistoryDraft('a')).toBeUndefined()
    expect(update).not.toHaveBeenCalled()

    edits.openHistoryDraft('a', '原文')
    edits.changeHistoryDraft('a', '新的')
    edits.commitHistoryDraft('a', '原文')
    edits.commitHistoryDraft('a', '原文') // 失焦之後又卸載
    await settle()
    expect(update.mock.calls.map((call) => call[1].llmText)).toEqual(['新的'])
  })

  it('失敗後資料庫已恢復，失焦與卸載仍不寫入，捨棄後維持原文', async () => {
    await failedEdit('a', '不要的字')
    edits.commitHistoryDraft('a', '原文') // 滑鼠按「捨棄」或用 Tab 離開編輯框
    await settle()
    expect(update).not.toHaveBeenCalled()
    expect(edits.getHistoryDraft('a')).toBe('不要的字')

    edits.requestHistoryDiscard()
    edits.discardHistoryEdits(edits.getHistoryDiscardRequest()!)
    expect(edits.getHistoryDraft('a')).toBeUndefined()
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
    edits.commitHistoryDraft('a', '原文') // 編輯框卸載
    await settle()
    expect(update).not.toHaveBeenCalled()
  })

  it('失敗後繼續打的字不會不見：取消捨棄後還在，重試存的是最新的', async () => {
    await failedEdit('a', '甲')
    edits.changeHistoryDraft('a', '甲乙')
    edits.commitHistoryDraft('a', '原文')
    edits.requestHistoryDiscard()
    edits.cancelHistoryDiscard()
    expect(edits.getHistoryDraft('a')).toBe('甲乙')
    expect(edits.getUnsavedHistoryEdits().map((edit) => edit.text)).toEqual(['甲乙'])
    await edits.retryHistoryEdits()
    expect(update).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({ llmText: '甲乙' }))
  })

  it('編輯框的重試會寫入；改回原文就不必存', async () => {
    await failedEdit('a', '甲')
    edits.submitHistoryDraft('a', '原文')
    await settle()
    expect(update).toHaveBeenCalledTimes(1)

    await failedEdit('a', '乙', '甲')
    edits.changeHistoryDraft('a', '甲')
    edits.commitHistoryDraft('a', '甲')
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
    expect(update).not.toHaveBeenCalled()
  })

  it('寫入期間接著改，那次寫入失敗時留下較新的文字', async () => {
    const write = heldWrite()
    void edits.saveHistoryEdit('a', '甲')
    await settle()
    edits.openHistoryDraft('a', '原文')
    expect(edits.getHistoryDraft('a')).toBe('甲')
    edits.changeHistoryDraft('a', '甲乙')
    write.fail()
    await settle()
    expect(edits.getFailedHistoryEdit('a')?.text).toBe('甲乙')
    expect(edits.getHistoryDraft('a')).toBe('甲乙')
  })

  it('Esc 放棄打開中的與失敗的文字', async () => {
    edits.openHistoryDraft('a', '原文')
    edits.changeHistoryDraft('a', '甲')
    edits.cancelHistoryDraft('a')
    await failedEdit('b', '乙')
    edits.cancelHistoryDraft('b')
    for (const id of ['a', 'b']) {
      expect(edits.getHistoryDraft(id)).toBeUndefined()
      edits.commitHistoryDraft(id, '原文')
    }
    await settle()
    expect(update).not.toHaveBeenCalled()
  })

  it('刪除記錄後，還開著的編輯框不再寫回', async () => {
    edits.openHistoryDraft('a', '原文')
    edits.changeHistoryDraft('a', '甲')
    edits.forgetDeletedHistoryEdit('a')
    edits.commitHistoryDraft('a', '原文')
    await settle()
    expect(update).not.toHaveBeenCalled()
  })
})

describe('捨棄的確認', () => {
  it.each(['成功', '失敗'])('重試寫入中不能捨棄，寫入%s後照實際結果', async (result) => {
    await failedEdit('a', '甲')
    const write = heldWrite()
    void edits.retryHistoryEdits()
    await settle()
    edits.requestHistoryDiscard()
    expect(edits.getHistoryDiscardRequest()).toBeNull()

    if (result === '成功') write.finish()
    else write.fail()
    await settle()
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(result === '成功' ? 0 : 1)
    edits.requestHistoryDiscard()
    expect(edits.getHistoryDiscardRequest()).toEqual(result === '成功' ? null : ['a'])
  })

  it('問的那幾筆存好後就不再問，下次失敗也不會自己跳出來', async () => {
    await failedEdit('a', '甲')
    edits.requestHistoryDiscard()
    expect(edits.getHistoryDiscardRequest()).toEqual(['a'])
    await failedEdit('b', '乙')
    await edits.saveHistoryEdit('a', '甲')
    expect(edits.getHistoryDiscardRequest()).toBeNull() // b 還沒存好，但沒有問過它

    await failedEdit('a', '甲又改了')
    expect(edits.getHistoryDiscardRequest()).toBeNull()
  })

  it('確認框開著時才失敗的那一筆不會一起捨棄', async () => {
    await failedEdit('a', '甲')
    edits.requestHistoryDiscard()
    await failedEdit('b', '乙')
    edits.discardHistoryEdits(edits.getHistoryDiscardRequest()!)
    expect(edits.getUnsavedHistoryEdits().map((edit) => edit.text)).toEqual(['乙'])
  })
})

describe('重新辨識', () => {
  const result = { asrText: '新辨識', llmText: '新辨識' }

  /** 由測試決定何時辨識完。 */
  function heldRecognition() {
    let finish!: () => void
    let fail!: () => void
    const recognized = new Promise<typeof result>((resolve, reject) => {
      finish = () => resolve(result)
      fail = () => reject(new Error('model crashed'))
    })
    return { recognize: () => recognized, finish, fail }
  }

  it('成功後，之前沒存進去的修改不再寫回', async () => {
    await failedEdit('a', '舊修改')
    await edits.reprocessHistory('a', async () => result)
    expect(edits.getHistoryDraft('a')).toBeUndefined()
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
    await edits.retryHistoryEdits()
    edits.submitHistoryDraft('a', '新辨識')
    edits.commitHistoryDraft('a', '新辨識')
    await settle()
    expect(update.mock.calls).toEqual([['a', result]])
    expect(onSaved).toHaveBeenLastCalledWith('a', result)
  })

  it.each(['成功', '失敗'])('之前的修改還在寫入，那次%s都以辨識結果為準', async (outcome) => {
    const write = heldWrite()
    void edits.saveHistoryEdit('a', '舊修改')
    await settle()
    const done = edits.reprocessHistory('a', async () => result)
    await settle()
    expect(update).toHaveBeenCalledTimes(1) // 等前一次寫完
    if (outcome === '成功') write.finish()
    else write.fail()
    await done
    expect(update).toHaveBeenLastCalledWith('a', result)
    expect(edits.getHistoryEdit('a')).toBeUndefined()
  })

  it('結果寫入期間才按重試，排在後面的舊文字不會寫回', async () => {
    await failedEdit('a', '舊修改')
    const write = heldWrite()
    const done = edits.reprocessHistory('a', async () => result)
    await settle()
    const retry = edits.retryHistoryEdits()
    write.finish()
    await Promise.all([done, retry])
    expect(update.mock.calls).toEqual([['a', result]])
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
  })

  it('辨識失敗或結果寫不進去，修改都保留，之後仍可重試', async () => {
    await failedEdit('a', '舊修改')
    const recognition = heldRecognition()
    const failed = edits.reprocessHistory('a', recognition.recognize)
    recognition.fail()
    await expect(failed).rejects.toThrow('model crashed')
    expect(edits.getHistoryDraft('a')).toBe('舊修改')

    update.mockRejectedValueOnce(new Error('disk full'))
    await expect(edits.reprocessHistory('a', async () => result)).rejects.toThrow('disk full')
    expect(edits.getHistoryDraft('a')).toBe('舊修改')
    expect(edits.isHistoryReprocessing('a')).toBe(false)

    await edits.retryHistoryEdits()
    expect(update).toHaveBeenLastCalledWith('a', expect.objectContaining({ llmText: '舊修改' }))
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(0)
  })

  it('進行期間不能打字、開編輯框或重複執行，其他記錄不受影響', async () => {
    await failedEdit('a', '舊修改')
    const recognition = heldRecognition()
    const done = edits.reprocessHistory('a', recognition.recognize)
    expect(edits.isHistoryReprocessing('a')).toBe(true)
    edits.changeHistoryDraft('a', '辨識期間打的字')
    expect(edits.getHistoryDraft('a')).toBe('舊修改')
    const again = vi.fn(async () => result)
    await edits.reprocessHistory('a', again)
    expect(again).not.toHaveBeenCalled()

    const other = heldRecognition()
    const otherDone = edits.reprocessHistory('b', other.recognize)
    edits.openHistoryDraft('b', '原文')
    expect(edits.getHistoryDraft('b')).toBeUndefined()
    edits.openHistoryDraft('c', '原文')
    expect(edits.getHistoryDraft('c')).toBe('原文')

    recognition.finish()
    other.finish()
    await Promise.all([done, otherDone])
    edits.openHistoryDraft('a', '新辨識')
    expect(edits.getHistoryDraft('a')).toBe('新辨識')
  })

  it('還開著的編輯框先存，再寫入辨識結果', async () => {
    edits.openHistoryDraft('a', '原文')
    edits.changeHistoryDraft('a', '開始前打的字')
    await edits.reprocessHistory('a', async () => result)
    expect(update.mock.calls.map((call) => call[1].llmText)).toEqual(['開始前打的字', '新辨識'])
    expect(edits.getHistoryDraft('a')).toBeUndefined()
  })

  it('結果沒有文字時留著沒存進去的修改，按重試才寫入', async () => {
    await failedEdit('a', '舊修改')
    await edits.reprocessHistory('a', async () => ({ asrText: '嗯', llmText: '', isEmpty: true }))
    expect(edits.getUnsavedHistoryEdits().map((edit) => edit.text)).toEqual(['舊修改'])
    edits.commitHistoryDraft('a', '嗯')
    await settle()
    expect(update).toHaveBeenCalledTimes(1)
    await edits.retryHistoryEdits()
    expect(update).toHaveBeenLastCalledWith('a', expect.objectContaining({ llmText: '舊修改', isEmpty: false }))
  })

  it('期間刪除了記錄就不寫入', async () => {
    const recognition = heldRecognition()
    const done = edits.reprocessHistory('a', recognition.recognize)
    edits.forgetDeletedHistoryEdit('a')
    recognition.finish()
    await done
    expect(update).not.toHaveBeenCalled()
  })
})

describe('列表的編輯框', () => {
  const render = async () => {
    const { default: HistoryRecordList } = await import('@/components/history/HistoryRecordList')
    const record = {
      id: 'a', timestamp: 1, asrText: '原文', llmText: '原文', asrMs: 0, llmMs: 0, durationSec: 1, charCount: 2, isEmpty: false,
    }
    return renderToStaticMarkup(createElement(HistoryRecordList, { records: [record], onDelete: () => {}, editable: true }))
  }

  it('存檔失敗的文字留在編輯框，重新辨識期間唯讀，都有說明', async () => {
    expect(await render()).not.toContain('<textarea')
    await failedEdit('a', '沒存進去的字')
    const failed = await render()
    expect(failed).toMatch(/<textarea[^>]*>沒存進去的字</)
    expect(failed).toContain(zhTW['record.editHintUnsaved'])
    expect(failed).not.toMatch(/<textarea[^>]*readOnly/i)

    void edits.reprocessHistory('a', () => new Promise(() => {}))
    const locked = await render()
    expect(locked).toMatch(/<textarea[^>]*readOnly/i)
    expect(locked).toContain(zhTW['record.editLocked'])
  })
})

describe('提醒的畫面', () => {
  const render = async () => {
    const { default: UnsavedHistoryEdits } = await import('@/components/UnsavedHistoryEdits')
    return renderToStaticMarkup(createElement(UnsavedHistoryEdits))
  }

  it('重試中停用「捨棄」並說明原因，有結果後恢復', async () => {
    await failedEdit('a', '甲')
    expect(await render()).not.toMatch(/disabled=""/)
    const write = heldWrite()
    void edits.retryHistoryEdits()
    await settle()
    const html = await render()
    expect(html).toContain(zhTW['history.unsavedRetrying'])
    expect(html).toMatch(new RegExp(`disabled=""[^>]*>${zhTW['history.unsavedDiscard']}<`))
    write.fail()
    await settle()
    expect(await render()).not.toMatch(/disabled=""/)
  })
})

it('修改的文字不寫進日誌', () => {
  const source = readFileSync('src/stores/historyEdits.ts', 'utf8') as string
  expect(source).not.toMatch(/console\.|addRuntimeEvent|debugLog|localStorage/)
})

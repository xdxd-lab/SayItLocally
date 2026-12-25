// @ts-expect-error 本專案沒裝 @types/node
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import zhTW from '@/i18n/locales/zh-TW.json'
import type { HeldHistoryEdit, HistoryEditSync } from '@/services/bridge'

const update = vi.hoisted(() => vi.fn())
const sync = vi.hoisted(() => vi.fn())
const invoke = vi.hoisted(() => vi.fn())
const listen = vi.hoisted(() => vi.fn())
vi.mock('@/services/store', () => ({ updateHistoryRecord: update }))
vi.mock('@/services/bridge', () => ({ syncHistoryEdits: sync, listen }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

let edits: typeof import('../historyEdits')
let backup: typeof import('@/services/backup')
const onSaved = vi.fn<(id: string, patch: unknown) => void>()

const NOTHING: HistoryEditSync = { held: null, saved: [], warned: [], latest: 0 }
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

/** 載入一次頁面。 */
async function load() {
  vi.resetModules()
  edits = await import('../historyEdits')
  backup = await import('@/services/backup')
  onSaved.mockReset()
  edits.onHistoryEditSaved(onSaved)
  edits.connectHistoryExitGuard()
  await flush()
}

beforeEach(async () => {
  vi.useRealTimers()
  update.mockReset().mockResolvedValue(undefined)
  sync.mockReset().mockResolvedValue(NOTHING)
  invoke.mockReset().mockResolvedValue(undefined)
  listen.mockReset().mockResolvedValue(() => {})
  await load()
  sync.mockClear()
})

const sent = () => sync.mock.lastCall![1] as HeldHistoryEdit[]
/** 原生端最後收到的內容。 */
const native = () => sent().map(({ id, patch }) => [id, patch.llmText])
const editedAt = (id: string) => sent().find((edit) => edit.id === id)!.editedAt
/** 結束 App 時的寫入有結果，原生端通知重新對齊。 */
async function exitChecked(reply: Partial<HistoryEditSync>) {
  sync.mockResolvedValueOnce({ ...NOTHING, ...reply })
  const [event, handler] = listen.mock.lastCall as [string, () => void]
  expect(event).toBe('history-exit-checked')
  handler()
  await flush()
}
function heldCall(mock: typeof update) {
  let finish!: (value?: unknown) => void
  let fail!: () => void
  mock.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = () => reject(new Error('x')) }))
  return { finish: (value?: unknown) => finish(value), fail: () => fail() }
}
function type(id: string, text: string) {
  edits.openHistoryDraft(id, '原文')
  edits.changeHistoryDraft(id, text)
}
const reminder = async () => {
  const { default: UnsavedHistoryEdits } = await import('@/components/UnsavedHistoryEdits')
  return renderToStaticMarkup(createElement(UnsavedHistoryEdits))
}
const message = (key: 'history.unsavedEdits' | 'history.unsavedExitBlocked', count: number) =>
  zhTW[key].replace('{count}', String(count))

describe('交給原生端的內容', () => {
  it('打開沒改不送；改了就送完整欄位，存好後清掉', async () => {
    edits.openHistoryDraft('a', '原文')
    await flush()
    expect(sync).not.toHaveBeenCalled()

    edits.changeHistoryDraft('a', '新的字')
    await flush()
    const at = editedAt('a')
    expect(sent()).toEqual([{ id: 'a', editedAt: at, patch: { llmText: '新的字', charCount: 3, isEmpty: false, manualEditedAt: at } }])
    edits.commitHistoryDraft('a')
    await flush()
    expect(update).toHaveBeenCalledExactlyOnceWith('a', { llmText: '新的字', charCount: 3, isEmpty: false, manualEditedAt: at })
    expect(native()).toEqual([])
  })

  it('失敗過的也送；編輯框的文字比寫入中的新', async () => {
    update.mockRejectedValueOnce(new Error('disk full'))
    await edits.saveHistoryEdit('a', '存不進去')
    await flush()
    const at = editedAt('a')
    expect(native()).toEqual([['a', '存不進去']])
    heldCall(update)
    void edits.retryHistoryEdits()
    await flush()
    expect(editedAt('a')).toBe(at) // 重試仍是同一份，不會再提醒一次
    type('a', '重試時又打的字')
    await flush()
    expect(native()).toEqual([['a', '重試時又打的字']])
  })

  it('同時只有一個同步在途，期間的變動合併成最新一份', async () => {
    const first = heldCall(sync)
    type('a', '一')
    edits.changeHistoryDraft('a', '一二')
    edits.changeHistoryDraft('a', '一二三')
    await flush()
    expect(sync).toHaveBeenCalledTimes(1)
    first.finish(NOTHING)
    await flush()
    expect(sync).toHaveBeenCalledTimes(2)
    expect(native()).toEqual([['a', '一二三']])
  })

  it('沒送成功時不空轉，下次變動再送完整內容', async () => {
    sync.mockRejectedValue(new Error('closed'))
    type('a', '新')
    await flush()
    expect(sync).toHaveBeenCalledTimes(1)
    sync.mockResolvedValue(NOTHING)
    edits.openHistoryDraft('b', '乙') // 內容沒變，但上次沒送成功
    await flush()
    expect(sync).toHaveBeenCalledTimes(2)
    expect(native()).toEqual([['a', '新']])
  })

  it('刪除與清除歷史後，原生端也不留文字', async () => {
    type('a', '新')
    type('b', '新')
    edits.forgetDeletedHistoryEdit('a')
    await flush()
    expect(native()).toEqual([['b', '新']])
    edits.forgetAllHistoryEdits()
    await flush()
    expect(native()).toEqual([])
  })
})

describe('結束被取消', () => {
  it('編輯框的文字列在提醒裡並說明再結束就捨棄，失焦不會自動重寫', async () => {
    type('a', '新')
    await flush()
    expect(await reminder()).toBe('')
    await exitChecked({ warned: [['a', editedAt('a')]] })
    expect(await reminder()).toContain(message('history.unsavedExitBlocked', 1))
    edits.commitHistoryDraft('a')
    await flush()
    expect(update).not.toHaveBeenCalled()
    expect(edits.getHistoryDraft('a')).toBe('新')
    await edits.retryHistoryEdits()
    expect(update).toHaveBeenCalledTimes(1)
    expect(await reminder()).toBe('')
    expect(edits.isHistoryExitBlocked()).toBe(false)
  })

  it('提醒後又改過、或又有別筆失敗，就不說再結束會捨棄', async () => {
    type('a', '新')
    await flush()
    const warned: [string, number][] = [['a', editedAt('a')]]
    sync.mockResolvedValue({ ...NOTHING, warned })
    await exitChecked({ warned })
    update.mockRejectedValueOnce(new Error('disk full'))
    await edits.saveHistoryEdit('b', '乙')
    await flush()
    expect(await reminder()).toContain(message('history.unsavedEdits', 2))
    await edits.retryHistoryEdits()
    type('a', '一')
    await flush()
    await exitChecked({ warned: [['a', editedAt('a')]] })
    edits.changeHistoryDraft('a', '二')
    await flush()
    expect(await reminder()).toContain(message('history.unsavedEdits', 1))
  })

  it('最後幾個字還沒同步就結束：仍要列出來，否則看不到為什麼沒有結束', async () => {
    type('a', '舊的一份')
    await flush()
    const warned: [string, number][] = [['a', editedAt('a')]]
    edits.changeHistoryDraft('a', '最後幾個字')
    await flush()
    await exitChecked({ warned })
    expect(edits.getUnsavedHistoryEdits()).toEqual([{ text: '最後幾個字', status: 'failed', locked: false }])
    expect(edits.isHistoryExitBlocked()).toBe(false)
  })

  it('正在存的先列為存檔中，由它自己的結果決定；沒改過的編輯框不動', async () => {
    const write = heldCall(update)
    void edits.saveHistoryEdit('a', '甲')
    edits.openHistoryDraft('b', '乙')
    await flush()
    await exitChecked({ warned: [['a', editedAt('a')]] })
    expect(edits.getUnsavedHistoryEdits()).toEqual([{ text: '甲', status: 'saving', locked: false }])
    expect(edits.getFailedHistoryEdit('b')).toBeUndefined()
    write.finish()
    await flush()
    expect(edits.getUnsavedHistoryEdits()).toEqual([])
  })

  it('回覆途中已經改回原樣的，不再列出來', async () => {
    const pending = heldCall(sync)
    type('a', '新')
    await flush()
    const at = editedAt('a')
    edits.changeHistoryDraft('a', '原文')
    pending.finish({ ...NOTHING, warned: [['a', at]] })
    await flush()
    expect(edits.getUnsavedHistoryEdits()).toEqual([])
    expect(native()).toEqual([])
  })

  it('同步在途時收到通知，之後還會再對齊一次', async () => {
    const pending = heldCall(sync)
    type('a', '新')
    await flush()
    const at = editedAt('a')
    sync.mockResolvedValueOnce({ ...NOTHING, warned: [['a', at]] })
    ;(listen.mock.lastCall![1] as () => void)()
    pending.finish(NOTHING)
    await flush()
    expect(edits.isHistoryExitBlocked()).toBe(true)
  })
})

describe('結束時已經存好', () => {
  it.each(['通知', '下一次同步'])('從%s得知後，不再顯示未存並更新列表', async (how) => {
    update.mockRejectedValue(new Error('disk full'))
    await edits.saveHistoryEdit('a', '甲')
    type('b', '乙')
    await flush()
    const saved: [string, number][] = [['a', editedAt('a')], ['b', editedAt('b')]]
    if (how === '通知') await exitChecked({ saved })
    else {
      sync.mockResolvedValueOnce({ ...NOTHING, saved }) // 通知漏掉了
      type('c', '丙')
      await flush()
    }
    expect(edits.getUnsavedHistoryEdits()).toEqual([])
    expect(onSaved.mock.calls).toEqual([
      ['a', { llmText: '甲', charCount: 1, isEmpty: false, manualEditedAt: saved[0][1] }],
      ['b', { llmText: '乙', charCount: 1, isEmpty: false, manualEditedAt: saved[1][1] }],
    ])
    // 編輯框還開著，沒有再改就不必存
    edits.commitHistoryDraft('b')
    await flush()
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('存好後改回最初的文字，也要存', async () => {
    type('a', '新')
    await flush()
    const saved: [string, number][] = [['a', editedAt('a')]]
    edits.changeHistoryDraft('a', '新的')
    await flush()
    await exitChecked({ saved })
    edits.changeHistoryDraft('a', '原文')
    await flush()
    expect(native()).toEqual([['a', '原文']])
    edits.commitHistoryDraft('a')
    await flush()
    expect(update).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({ llmText: '原文' }))
  })

  it('較舊的那份還在寫入時：以較新的為準，舊的失敗也不再提醒', async () => {
    const write = heldCall(update)
    void edits.saveHistoryEdit('a', '舊')
    type('a', '新')
    await flush()
    await exitChecked({ saved: [['a', editedAt('a')]] })
    write.fail()
    await flush()
    expect(edits.getUnsavedHistoryEdits()).toEqual([])
    expect(edits.getHistoryEdit('a')).toBeUndefined()
  })

  it('空的重新辨識結果不洗掉剛存好的文字', async () => {
    const empty = { id: 'a', timestamp: 1, asrText: '', llmText: '', asrMs: 0, llmMs: 0, durationSec: 1, charCount: 0, isEmpty: true }
    type('a', '新')
    await flush()
    await exitChecked({ saved: [['a', editedAt('a')]] })
    await edits.reprocessHistory(empty, async () => ({ asrText: '', llmText: '', isEmpty: true }))
    expect(update).not.toHaveBeenCalled()
  })
})

describe('頁面重新載入', () => {
  const held: HeldHistoryEdit[] = [
    { id: 'a', editedAt: 9e12, patch: { llmText: '留著的字', charCount: 4, isEmpty: false, manualEditedAt: 9e12 } },
  ]

  it('接手原生端留著的文字，列在提醒裡，再送回同一份', async () => {
    sync.mockReset().mockResolvedValueOnce({ ...NOTHING, held, latest: 9e12 }).mockResolvedValue({ ...NOTHING, warned: [['a', 9e12]] })
    await load()
    expect(sync).toHaveBeenCalledTimes(2)
    expect(sent()).toEqual(held)
    expect(sync.mock.calls[0][0]).toBe(sync.mock.calls[1][0])
    expect(await reminder()).toContain(message('history.unsavedExitBlocked', 1))
    // 之後的編輯一定比接手的新，即使時鐘往回調過
    edits.changeHistoryDraft('a', '再改')
    await flush()
    expect(editedAt('a')).toBeGreaterThan(9e12)
  })

  it('每次載入的代號不同', async () => {
    const before = sync.mock.lastCall?.[0] ?? null
    await load()
    const first = sync.mock.lastCall![0]
    await load()
    expect(sync.mock.lastCall![0]).not.toBe(first)
    expect(first).not.toBe(before)
  })

  it('接手前已經在改的那一筆，以新的為準；只是打開的讓位', async () => {
    const reply = heldCall(sync)
    await load()
    type('a', '剛打的字')
    edits.openHistoryDraft('b', '原文')
    reply.finish({ ...NOTHING, held: [...held, { ...held[0], id: 'b' }] })
    await flush()
    expect(edits.getHistoryDraft('a')).toBe('剛打的字')
    expect(edits.getHistoryDraft('b')).toBe('留著的字')
    expect(native()).toEqual([['b', '留著的字'], ['a', '剛打的字']])
  })

  it('第一次同步沒有採用，內容相同也要再送一次', async () => {
    heldCall(listen) // 還沒開始同步就先打字
    await load()
    sync.mockReset().mockResolvedValueOnce({ ...NOTHING, held: [] }).mockResolvedValue(NOTHING)
    heldCall(update)
    void edits.saveHistoryEdit('a', '新')
    await flush()
    expect(sync).toHaveBeenCalledTimes(2)
    expect(sent()).toHaveLength(1)
    expect(sync.mock.calls[1]).toEqual(sync.mock.calls[0])
  })

  it('接手時不蓋掉正在存的那一筆', async () => {
    const reply = heldCall(sync)
    await load()
    heldCall(update)
    void edits.saveHistoryEdit('a', '正在存的')
    reply.finish({ ...NOTHING, held })
    await flush()
    expect(native()).toEqual([['a', '正在存的']])
  })

  it('別的視窗載入這個模組時不同步', async () => {
    vi.resetModules()
    const other = await import('../historyEdits')
    sync.mockClear()
    void other.saveHistoryEdit('a', '新')
    await flush()
    expect(sync).not.toHaveBeenCalled()
  })

  it('監聽好了才開始同步', async () => {
    const listening = heldCall(listen)
    sync.mockClear()
    await load()
    expect(sync).not.toHaveBeenCalled()
    listening.finish(() => {})
    await flush()
    expect(sync).toHaveBeenCalledTimes(1)
  })
})

it('提醒列掛載時就接上原生端', () => {
  const source: string = readFileSync('src/components/UnsavedHistoryEdits.tsx', 'utf8')
  expect(source.indexOf('useEffect(connectHistoryExitGuard, [])')).toBeGreaterThan(0)
  expect(source.indexOf('useEffect(connectHistoryExitGuard, [])')).toBeLessThan(source.indexOf('return null'))
})

describe('編輯時間分得出新舊', () => {
  it('同一毫秒連續輸入、時鐘往回調，都比前一次新', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const times: number[] = []
      for (const [clock, text] of [[1000, '一'], [1000, '二'], [500, '三']] as const) {
        now.mockReturnValue(clock)
        type('a', text)
        await flush()
        times.push(editedAt('a'))
      }
      expect(times[0]).toBeLessThan(times[1])
      expect(times[1]).toBeLessThan(times[2])
    } finally {
      now.mockRestore()
    }
  })

  it('寫入期間又打開而沒改字，失敗時沿用原本的時間', async () => {
    const write = heldCall(update)
    void edits.saveHistoryEdit('a', '新')
    await flush()
    const at = editedAt('a')
    edits.openHistoryDraft('a', '')
    write.fail()
    await flush()
    expect(edits.getFailedHistoryEdit('a')).toMatchObject({ text: '新', editedAt: at })
  })
})

describe('匯入前', () => {
  const importing = () => invoke.mock.calls.map(([command]) => command)

  it('先存好編輯中的文字再匯入，成功後不再接受編輯', async () => {
    const write = heldCall(update)
    type('a', '新')
    const done = backup.runImport('full', '/backup.zip')
    await flush()
    expect(update).toHaveBeenCalledTimes(1)
    expect(importing()).toEqual([])
    write.finish()
    await done
    expect(importing()).toEqual(['import_full'])
    edits.openHistoryDraft('b', '乙')
    expect(edits.getHistoryDraft('b')).toBeUndefined()
  })

  it('有存不進去的就不匯入，之後仍可編輯', async () => {
    update.mockRejectedValueOnce(new Error('disk full'))
    type('a', '新')
    await expect(backup.runImport('config', '/config.json', 'token')).rejects.toThrow()
    expect(importing()).toEqual([])
    expect(edits.getUnsavedHistoryEdits()).toHaveLength(1)
    await expect(backup.runImport('full', '/backup.zip')).rejects.toThrow()
    expect(importing()).toEqual([])
    edits.openHistoryDraft('b', '乙')
    expect(edits.getHistoryDraft('b')).toBe('乙')
  })

  it('存檔一直沒結果時，等到時限就不匯入', async () => {
    vi.useFakeTimers()
    heldCall(update)
    type('a', '新')
    const done = expect(backup.runImport('full', '/backup.zip')).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(2000)
    await done
    expect(importing()).toEqual([])
  })

  it('匯入失敗後恢復編輯，並重新同步', async () => {
    invoke.mockRejectedValueOnce(new Error('bad file'))
    await expect(backup.runImport('full', '/backup.zip')).rejects.toThrow('bad file')
    sync.mockClear()
    type('a', '之後的修改')
    await flush()
    expect(native()).toEqual([['a', '之後的修改']])
  })
})

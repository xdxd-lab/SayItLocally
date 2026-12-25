// @ts-expect-error 本專案沒裝 @types/node
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zhTW from '@/i18n/locales/zh-TW.json'
import { reprocessedHistoryPatch } from '@/lib/historyText'
import { composingTextHandlers } from '@/lib/imeKey'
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

const NOTHING: HistoryEditSync = { held: null, warned: [], latest: 0, cancels: 0 }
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
/** 和 History.tsx 寫回的相同。 */
const recognized = (text: string) => reprocessedHistoryPatch({ asrText: text, llmText: text, asrMs: 1, llmMs: 0, workMode: 'local' })
const blank = { id: 'a', timestamp: 1, asrText: '', llmText: '', asrMs: 0, llmMs: 0, durationSec: 1, charCount: 0, isEmpty: true }
/** 沒有提醒時只剩給報讀軟體的空區塊。 */
const SILENT = '<div><div role="alert" class="sr-only"></div></div>'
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
    expect(await reminder()).toBe(SILENT)
    await exitChecked({ warned: [['a', editedAt('a')]] })
    expect(await reminder()).toContain(message('history.unsavedExitBlocked', 1))
    edits.commitHistoryDraft('a')
    await flush()
    expect(update).not.toHaveBeenCalled()
    expect(edits.getHistoryDraft('a')).toBe('新')
    await edits.retryHistoryEdits()
    expect(update).toHaveBeenCalledTimes(1)
    expect(await reminder()).toBe(SILENT)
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

describe('取消結束時一筆都沒有存', () => {
  /** 打到一半的字擋住結束，改由提醒列處理。 */
  async function blocked(text = '半途') {
    type('a', text)
    await flush()
    await exitChecked({ warned: [['a', editedAt('a')]] })
  }

  it.each([
    ['Esc', () => edits.cancelHistoryDraft('a')],
    ['捨棄', () => edits.discardHistoryEdits(['a'])],
    ['改回原文再失焦', () => { edits.changeHistoryDraft('a', '原文'); edits.commitHistoryDraft('a') }],
  ])('%s就沒有要存的，不寫入也不擋匯入', async (_name, giveUp) => {
    await blocked()
    giveUp()
    await flush()
    expect(edits.getUnsavedHistoryEdits()).toEqual([])
    expect(edits.getHistoryDraft('a')).toBeUndefined()
    expect(native()).toEqual([])
    expect(await edits.settleHistoryEdits()).toBe(true)
    expect(update).not.toHaveBeenCalled()
  })

  it('改回原文後編輯框還開著，再打的字和平常一樣失焦就存', async () => {
    await blocked()
    edits.changeHistoryDraft('a', '原文')
    expect(edits.getHistoryDraft('a')).toBe('原文')
    edits.changeHistoryDraft('a', '重打')
    edits.commitHistoryDraft('a')
    await flush()
    expect(update).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({ llmText: '重打' }))
  })

  it('重試又失敗，改回原文仍算沒有修改', async () => {
    await blocked()
    update.mockRejectedValueOnce(new Error('disk full'))
    await edits.retryHistoryEdits()
    edits.changeHistoryDraft('a', '原文')
    await flush()
    expect(native()).toEqual([])
  })

  it('前一份還在寫入時不知道資料庫是哪一份：改回去仍要存', async () => {
    const write = heldCall(update)
    void edits.saveHistoryEdit('a', '送出')
    edits.openHistoryDraft('a', '原文')
    edits.changeHistoryDraft('a', '送出又打')
    await flush()
    await exitChecked({ warned: [['a', editedAt('a')]] })
    edits.changeHistoryDraft('a', '送出')
    await flush()
    expect(native()).toEqual([['a', '送出']])
    write.fail()
    await flush()
    expect(edits.getUnsavedHistoryEdits()).toEqual([{ text: '送出', status: 'failed', locked: false }])
  })

  it('重試還在寫入時又存了一次：前一份存好後，改回最初的文字仍要存', async () => {
    await blocked()
    const retry = heldCall(update)
    void edits.retryHistoryEdits()
    await flush()
    edits.openHistoryDraft('a', '原文')
    edits.changeHistoryDraft('a', '再改')
    edits.commitHistoryDraft('a')
    update.mockRejectedValueOnce(new Error('disk full'))
    retry.finish() // 資料庫已經是半途的字
    await flush()
    edits.changeHistoryDraft('a', '原文')
    await flush()
    expect(native()).toEqual([['a', '原文']])
  })

  it('那一列消失時不自動存；再出現時按 Esc 仍回到原文', async () => {
    await blocked()
    edits.commitHistoryDraft('a') // 依搜尋重讀後，那一列卸載
    await flush()
    expect(edits.getHistoryDraft('a')).toBe('半途')
    edits.cancelHistoryDraft('a')
    await flush()
    expect(update).not.toHaveBeenCalled()
  })

  it('以前存過又重新辨識的，打了字再改回來也不寫入', async () => {
    type('a', '甲')
    edits.commitHistoryDraft('a')
    await flush()
    await edits.reprocessHistory({ ...blank, llmText: '甲', isEmpty: false }, async () => recognized('原文'))
    update.mockClear()
    await blocked()
    edits.changeHistoryDraft('a', '原文')
    edits.commitHistoryDraft('a')
    await flush()
    expect(update).not.toHaveBeenCalled()
  })
})

describe('輸入法選字中', () => {
  const event = (value: string) => ({ currentTarget: { value } })
  let ime: ReturnType<typeof composingTextHandlers>
  const leave = vi.fn()
  const box = { currentTarget: {} }
  beforeEach(() => {
    leave.mockReset().mockImplementation(() => edits.commitHistoryDraft('a'))
    ime = composingTextHandlers((text, selecting) => edits.changeHistoryDraft('a', text, selecting), leave)
    type('a', '確定')
    ime.onFocus(box)
  })
  function select(text: string) {
    ime.onCompositionStart(box)
    ime.onChange(event(text))
  }

  it('畫面照常顯示，交給原生端的是選字前的文字；選定後才交新的', async () => {
    await flush()
    const at = editedAt('a')
    const redraw = vi.fn()
    edits.subscribeHistoryEdits(redraw)
    edits.changeHistoryDraft('a', '確定ㄋㄧˇ', true)
    expect(redraw).toHaveBeenCalled()
    await flush()
    edits.openHistoryDraft('b', '乙')
    expect(edits.getHistoryDraft('b')).toBe('乙')
    expect(edits.getHistoryDraft('a')).toBe('確定ㄋㄧˇ')
    expect(native()).toEqual([['a', '確定']])
    expect(editedAt('a')).toBe(at)
    edits.changeHistoryDraft('a', '確定你')
    await flush()
    expect(edits.getHistoryDraft('a')).toBe('確定你')
    expect(native()).toEqual([['a', '確定你']])
  })

  it('最後的 input 在 compositionend 之前或之後，都以選定的為準', async () => {
    select('確定ㄋㄧˇ')
    ime.onChange(event('確定你'))
    ime.onCompositionEnd(event('確定你'))
    await flush()
    expect(native()).toEqual([['a', '確定你']])
    select('確定你ㄏㄠˇ')
    ime.onCompositionEnd(event('確定你'))
    ime.onChange(event('確定你好'))
    await flush()
    expect(native()).toEqual([['a', '確定你好']])
  })

  it('取消選字等於沒有改過', async () => {
    await flush()
    const at = editedAt('a')
    select('確定ㄋ')
    ime.onCompositionEnd(event('確定'))
    await flush()
    expect(edits.getHistoryDraft('a')).toBe('確定')
    expect(editedAt('a')).toBe(at)
  })

  it('選字中失焦先不存，等選定了才存', async () => {
    select('確定ㄋㄧˇ')
    ime.onBlur()
    expect(leave).not.toHaveBeenCalled()
    expect(edits.getHistoryDraft('a')).toBe('確定ㄋㄧˇ')
    ime.onCompositionEnd(event('確定你'))
    await flush()
    expect(leave).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({ llmText: '確定你' }))
  })

  it('選定後才失焦：照常存一次', async () => {
    select('確定ㄋㄧˇ')
    ime.onCompositionEnd(event('確定你'))
    ime.onBlur()
    await flush()
    expect(leave).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('切換 App 再回來接著選字，選定後不會關掉編輯框', async () => {
    select('確定ㄋ')
    ime.onBlur()
    ime.onFocus(box)
    ime.onCompositionUpdate(box)
    ime.onChange(event('確定ㄋㄧˇ'))
    await flush()
    expect(native()).toEqual([['a', '確定']])
    ime.onCompositionEnd(event('確定你'))
    expect(leave).not.toHaveBeenCalled()
    // 系統沒有說選字結束，重新點進來打字也不會一直當成選字
    select('確定你ㄋ')
    ime.onBlur()
    ime.onFocus(box)
    ime.onChange(event('確定你們'))
    await flush()
    expect(native()).toEqual([['a', '確定你們']])
  })

  it('選字中切走、切回，沒打字又切走：編輯框和還沒選定的字都留著', async () => {
    select('確定ㄋㄧˇ')
    for (let i = 0; i < 2; i++) {
      ime.onBlur()
      ime.onFocus(box)
    }
    ime.onBlur()
    await flush()
    expect(leave).not.toHaveBeenCalled()
    expect(edits.getHistoryDraft('a')).toBe('確定ㄋㄧˇ')
    expect(native()).toEqual([['a', '確定']])
    ime.onCompositionEnd(event('確定你'))
    await flush()
    expect(leave).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({ llmText: '確定你' }))
  })

  it('系統沒有說選字結束：切回來打的字算數，失焦就存', async () => {
    select('確定ㄋ')
    ime.onBlur()
    ime.onFocus(box)
    ime.onChange(event('確定你們'))
    ime.onBlur()
    await flush()
    expect(leave).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({ llmText: '確定你們' }))
  })

  it('選字中關掉的編輯框，重新打開後沒打字也關得掉', () => {
    select('確定ㄋ')
    ime.onBlur()
    edits.cancelHistoryDraft('a')
    edits.openHistoryDraft('a', '原文')
    ime.onFocus({ currentTarget: {} })
    ime.onBlur()
    expect(leave).toHaveBeenCalledTimes(1)
    expect(edits.getHistoryDraft('a')).toBeUndefined()
  })

  it('選字中那一列消失：只存確定的文字，再打開不會看到選字中的', async () => {
    select('確定ㄋㄧˇ')
    update.mockRejectedValueOnce(new Error('disk full'))
    edits.commitHistoryDraft('a')
    await flush()
    expect(update).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({ llmText: '確定' }))
    expect(edits.getHistoryDraft('a')).toBe('確定')
    // 已經失敗過的也一樣
    select('確定ㄋㄧˇ')
    edits.commitHistoryDraft('a')
    expect(edits.getHistoryDraft('a')).toBe('確定')
    // 放棄後再打開
    select('確定ㄋㄧˇ')
    edits.cancelHistoryDraft('a')
    edits.openHistoryDraft('a', '原文')
    expect(edits.getHistoryDraft('a')).toBe('原文')
  })

  it('選字中結束被取消：不打斷選字，提醒列的是確定的文字', async () => {
    select('確定ㄋㄧˇ')
    await flush()
    await exitChecked({ warned: [['a', editedAt('a')]] })
    expect(edits.getHistoryDraft('a')).toBe('確定ㄋㄧˇ')
    expect(edits.getUnsavedHistoryEdits()).toEqual([{ text: '確定', status: 'failed', locked: false }])
    expect(edits.isHistoryExitBlocked()).toBe(true)
    ime.onCompositionEnd(event('確定你'))
    await flush()
    expect(native()).toEqual([['a', '確定你']])
  })

  it('編輯框接上這些事件', () => {
    const source: string = readFileSync('src/components/history/HistoryRecordList.tsx', 'utf8')
    const box = source.slice(source.indexOf('<textarea'), source.indexOf('/>', source.indexOf('<textarea')))
    expect(box).toContain('{...editHandlers}')
    expect(box).not.toMatch(/onChange=|onBlur=|onComposition/)
    expect(source).toContain('(value, selecting) => changeHistoryDraft(record.id, value, selecting)')
  })
})

describe('重新辨識遇到歷史暫停修改', () => {
  const notice = () => edits.getHistoryReprocessNotice('a')
  const start = () => {
    const done = edits.reprocessHistory(blank, async () => recognized('辨識結果'))
    done.catch(() => {})
    return done
  }
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('等重新開放後寫入', async () => {
    update.mockRejectedValueOnce('HISTORY_CLOSED').mockRejectedValueOnce('HISTORY_CLOSED')
    const done = start()
    await vi.advanceTimersByTimeAsync(600)
    expect(update).toHaveBeenCalledTimes(2)
    expect(edits.isHistoryReprocessing('a')).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    await done
    expect(onSaved).toHaveBeenCalledExactlyOnceWith('a', recognized('辨識結果'))
    expect(notice()).toBeUndefined()
  })

  it('約 30 秒後放棄：解除鎖定，說明看得懂而不是代碼', async () => {
    update.mockRejectedValue('HISTORY_CLOSED')
    const failed = expect(start()).rejects.toThrow(zhTW['record.reprocessNotSaved'])
    await vi.advanceTimersByTimeAsync(29_000)
    expect(edits.isHistoryReprocessing('a')).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    await failed
    expect(edits.isHistoryReprocessing('a')).toBe(false)
    const calls = update.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(update).toHaveBeenCalledTimes(calls)
  })

  it.each([
    ['刪除', () => edits.forgetDeletedHistoryEdit('a')],
    ['清除歷史', () => edits.forgetAllHistoryEdits()],
  ])('等待期間%s：不再寫入', async (_name, forget) => {
    update.mockRejectedValueOnce('HISTORY_CLOSED')
    const done = start()
    await vi.advanceTimersByTimeAsync(100)
    forget()
    await vi.advanceTimersByTimeAsync(60_000)
    await done
    expect(update).toHaveBeenCalledTimes(1)
    expect(notice()).toBeUndefined()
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

it('每次取消結束，報讀軟體都會再唸一次，即使內容相同', async () => {
  const spoken = (html: string) => html.match(/<div role="alert" class="sr-only">(.*?)<\/div>/)![1]
  type('a', '新')
  await flush()
  const warned: [string, number][] = [['a', editedAt('a')]]
  await exitChecked({ warned, cancels: 1 })
  // 和沒有提醒時在同一個位置，才是同一個區塊換了文字，而不是整塊重新掛載
  expect(await reminder()).toMatch(/^<div[^>]*><div role="alert" class="sr-only"><p>/)
  expect(spoken(await reminder())).toBe(`<p>${message('history.unsavedExitBlocked', 1)}</p>`)
  expect(edits.getHistoryExitCancels()).toBe(1)
  await exitChecked({ warned, cancels: 2 })
  expect(edits.getHistoryExitCancels()).toBe(2)
  sync.mockResolvedValue({ ...NOTHING, cancels: 2 })
  await edits.retryHistoryEdits()
  expect(await reminder()).toBe(SILENT)
  // key 不會出現在畫面輸出裡，只確認有照次數換掉那段文字
  expect(readFileSync('src/components/UnsavedHistoryEdits.tsx', 'utf8')).toContain('<p key={exitCancels}>{message}</p>')
})

it('提醒列在捲動區外面，捲到哪裡都看得到', () => {
  const app: string = readFileSync('src/App.tsx', 'utf8')
  expect(app.indexOf('<UnsavedHistoryEdits />')).toBeGreaterThan(0)
  expect(app.indexOf('<UnsavedHistoryEdits />')).toBeLessThan(app.indexOf('<main className="custom-scrollbar flex-1 overflow-y-auto'))
})

it('提醒列掛載時就接上原生端', () => {
  const source: string = readFileSync('src/components/UnsavedHistoryEdits.tsx', 'utf8')
  expect(source.indexOf('useEffect(connectHistoryExitGuard, [])')).toBeGreaterThan(0)
  expect(source.indexOf('useEffect(connectHistoryExitGuard, [])')).toBeLessThan(source.indexOf('return <div>'))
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

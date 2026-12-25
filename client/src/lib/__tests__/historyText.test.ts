import { expect, it, vi } from 'vitest'
import { historyEmptyReason, historyReprocessTimeoutMs, historyTextStats, reprocessedHistoryPatch, retryWhileHistoryClosed } from '../historyText'
import reprocessedPatches from './reprocessedPatches.json'

it.each([
  ['你好世界', 4, false],
  [' 前後空白 ', 6, false],
  ['  \n', 0, true],
  ['', 0, true],
  [undefined, 0, true],
])('%j：%i 字', (text, charCount, isEmpty) => {
  expect(historyTextStats(text)).toEqual({ charCount, isEmpty })
})

it.each([
  ['有文字', '原文', undefined],
  ['  ', '原文', 'empty_after_processing'],
  ['', '', 'no_transcript'],
  ['', ' ', 'no_transcript'],
])('文字 %j、辨識原文 %j 的原因是 %s', (text, asrText, code) => {
  expect(historyEmptyReason(text, asrText).failReasonCode).toBe(code)
  expect(Boolean(historyEmptyReason(text, asrText).failReason)).toBe(Boolean(code))
})

/** 資料庫把收到的 JSON 逐欄蓋上去，和 Rust 的 history_update 一樣。 */
const store = (record: object, patch: object) => ({ ...record, ...JSON.parse(JSON.stringify(patch)) })
const timing = { asrMs: 1, llmMs: 0, workMode: 'local' as const, asrProvider: 'm' }

it('重新辨識成功時，清掉上一次的原因、AI 資訊與已編輯標記', () => {
  const before = {
    id: 'a', failReason: '逾時', failReasonCode: 'processing_timeout', manualEditedAt: 5,
    aiSource: 'custom', aiStatus: 'applied', aiProvider: 'ollama', aiModel: 'x',
  }
  expect(store(before, reprocessedHistoryPatch({ ...timing, asrText: '你好', llmText: '你好' }))).toEqual({
    id: 'a', ...timing, asrText: '你好', llmText: '你好', charCount: 2, isEmpty: false, manualEditedAt: null,
    failReason: null, failReasonCode: null, aiSource: null, aiStatus: null, aiProvider: null, aiModel: null,
  })
})

it('Rust 測試用的樣本，和真正送出的形狀相同', () => {
  for (const patch of Object.values(reprocessedPatches)) {
    const sent = store({}, reprocessedHistoryPatch({ ...timing, asrText: patch.asrText, llmText: patch.llmText }))
    expect(patch).toEqual({ ...sent, failReason: sent.failReason && '（原因）' })
  }
})

it('歷史暫停修改時才重試，次數用完就把錯誤交出去', async () => {
  vi.useFakeTimers()
  try {
    const write = vi.fn().mockRejectedValue('HISTORY_CLOSED')
    const done = expect(retryWhileHistoryClosed(write, 2)).rejects.toBe('HISTORY_CLOSED')
    await vi.advanceTimersByTimeAsync(499)
    expect(write).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    await done
    expect(write).toHaveBeenCalledTimes(3)
    write.mockReset().mockRejectedValue('HISTORY_RECORD_NOT_FOUND')
    await expect(retryWhileHistoryClosed(write)).rejects.toBe('HISTORY_RECORD_NOT_FOUND')
    expect(write).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

it('重新辨識有出字但被規則清空時，換成新的原因', () => {
  const before = { failReason: '逾時', failReasonCode: 'processing_timeout' }
  expect(store(before, reprocessedHistoryPatch({ ...timing, asrText: '嗯', llmText: '' }))).toMatchObject({
    asrText: '嗯', isEmpty: true, charCount: 0, failReasonCode: 'empty_after_processing',
  })
})

it.each([
  [1, undefined, 182_000],
  [300, 299, 780_000], // 最長的錄音等 13 分鐘
  [0, 60, 300_000],
  [0, undefined, 780_000], // 不知道多長時當成最長
])('錄音 %s／%s 秒的重新辨識時限', (durationSec, audioDurationSec, expected) => {
  expect(historyReprocessTimeoutMs({ durationSec, audioDurationSec })).toBe(expected)
})

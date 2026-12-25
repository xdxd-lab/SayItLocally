import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  save: vi.fn(),
  add: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  deleteAudio: vi.fn(),
}))
vi.mock('../../bridge', () => ({ deleteAudioFile: mocks.deleteAudio, emit: vi.fn(async () => {}) }))
vi.mock('../../audioFileService', () => ({ saveRecordingAudio: mocks.save }))
vi.mock('../../debugLog', () => ({ addRuntimeEvent: vi.fn() }))
vi.mock('../../store', () => ({
  addHistory: mocks.add,
  updateHistoryRecord: mocks.update,
  deleteHistory: mocks.remove,
  getSetting: vi.fn(async (key: string, fallback: unknown) => mocks.settings[key] ?? fallback),
}))

import { AudioArchiveService } from '../AudioArchiveService'
import { HistoryWriter } from '../HistoryWriter'

const PATH = 'late.wav'
const onAttached = vi.fn()
let audio: AudioArchiveService
let writer: HistoryWriter
let finishSaving: () => void

beforeEach(() => {
  vi.useFakeTimers()
  for (const mock of [mocks.save, mocks.add, mocks.update, mocks.remove, mocks.deleteAudio, onAttached]) mock.mockReset().mockResolvedValue(undefined)
  mocks.settings = { historyEnabled: true, audioRetentionEnabled: true }
  mocks.save.mockImplementation(() => new Promise<string>((resolve) => { finishSaving = () => resolve(PATH) }))
  audio = new AudioArchiveService(onAttached)
  writer = new HistoryWriter(audio)
})
afterEach(() => { vi.useRealTimers() })

function writeFinal() {
  return writer.writeFinalRun({
    runId: 1,
    result: { asrText: '文字', llmText: '文字', asrMs: 0, llmMs: 0, durationSec: 1 },
    textToPaste: '文字',
    selectionNotApplied: false,
    audioDurationSec: 1,
    wallTimeSec: 1,
    mode: () => 'local',
    isRunCurrent: () => true,
    metadata: () => ({}),
  })
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0)
}

describe('錄音比歷史記錄晚存好', () => {
  async function writtenBeforeAudio() {
    audio.begin(1, [new ArrayBuffer(2)])
    const writing = writeFinal()
    await vi.advanceTimersByTimeAsync(30_000)
    await writing
    expect(mocks.add).toHaveBeenCalledTimes(1)
  }

  it('記錄還在：補上路徑，不刪檔', async () => {
    await writtenBeforeAudio()
    finishSaving()
    await settle()
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith(expect.any(String), { audioFilePath: PATH })
    expect(onAttached).toHaveBeenCalledWith(1)
    expect(mocks.deleteAudio).not.toHaveBeenCalled()
  })

  it('記錄已被刪除：錄音也刪掉', async () => {
    await writtenBeforeAudio()
    mocks.update.mockRejectedValue('HISTORY_RECORD_NOT_FOUND')
    finishSaving()
    await settle()
    expect(mocks.deleteAudio).toHaveBeenCalledExactlyOnceWith(PATH)
    expect(onAttached).not.toHaveBeenCalled()
  })

  it('歷史暫停修改：等重新開放後補上路徑，不刪檔', async () => {
    await writtenBeforeAudio()
    mocks.update.mockRejectedValueOnce('HISTORY_CLOSED').mockRejectedValueOnce('HISTORY_CLOSED')
    finishSaving()
    await settle()
    expect(onAttached).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.update).toHaveBeenCalledTimes(3)
    expect(onAttached).toHaveBeenCalledWith(1)
    expect(mocks.deleteAudio).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(mocks.update).toHaveBeenCalledTimes(3)
  })

  it('資料庫的其他錯誤：保留錄音', async () => {
    await writtenBeforeAudio()
    mocks.update.mockRejectedValue('database is locked')
    finishSaving()
    await settle()
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.deleteAudio).not.toHaveBeenCalled()
  })

  it('歷史沒有寫成：錄音也刪掉，不去更新不存在的記錄', async () => {
    mocks.add.mockRejectedValue(new Error('disk full'))
    await writtenBeforeAudio()
    finishSaving()
    await settle()
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.deleteAudio).toHaveBeenCalledExactlyOnceWith(PATH)
  })

  it('錄音存好時記錄還在寫：等記錄寫完再補路徑，不會誤刪', async () => {
    let finishAdding!: () => void
    mocks.add.mockImplementation(() => new Promise<void>((resolve) => { finishAdding = resolve }))
    audio.begin(1, [new ArrayBuffer(2)])
    const writing = writeFinal()
    await vi.advanceTimersByTimeAsync(30_000)
    finishSaving()
    await settle()
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.deleteAudio).not.toHaveBeenCalled()

    finishAdding()
    await writing
    await settle()
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.deleteAudio).not.toHaveBeenCalled()
  })

  it('等待期間使用者取消：記錄與錄音都不留', async () => {
    audio.begin(1, [new ArrayBuffer(2)])
    const writing = writeFinal()
    await settle()
    writer.markRunCanceled(1)
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(writing).resolves.toEqual({ aborted: true })
    finishSaving()
    await settle()
    expect(mocks.add).not.toHaveBeenCalled()
    expect(mocks.deleteAudio).toHaveBeenCalledExactlyOnceWith(PATH)
  })
})

describe('錄音開始存檔後才關閉歷史', () => {
  it.each(['有結果', '辨識失敗'])('%s：不寫記錄，錄音也不留', async (kind) => {
    audio.begin(1, [new ArrayBuffer(2)])
    await settle()
    mocks.settings.historyEnabled = false
    if (kind === '有結果') await writeFinal()
    else await writer.writeFailedRun({ runId: 1, audioDurationSec: 1, wallTimeSec: 1, historyMeta: {} })
    finishSaving()
    await settle()
    expect(mocks.add).not.toHaveBeenCalled()
    expect(mocks.deleteAudio).toHaveBeenCalledExactlyOnceWith(PATH)
  })
})

it('準時存好的錄音直接寫進記錄，不走補路徑', async () => {
  audio.begin(1, [new ArrayBuffer(2)])
  await settle()
  finishSaving()
  await writeFinal()
  expect(mocks.add).toHaveBeenCalledWith(expect.objectContaining({ audioFilePath: PATH, charCount: 2, isEmpty: false }))
  expect(mocks.update).not.toHaveBeenCalled()
  expect(mocks.deleteAudio).not.toHaveBeenCalled()
})

describe('辨識期間刪除了所有錄音', () => {
  it('記錄照寫，但不再說錄音在歷史裡', async () => {
    mocks.save.mockResolvedValue(PATH)
    mocks.add.mockResolvedValue(false)
    audio.begin(1, [new ArrayBuffer(2)])
    const result = await writeFinal()
    expect(result).toMatchObject({ aborted: false })
    expect('artifact' in result && result.artifact?.audioFilePath).toBeUndefined()

    audio.begin(2, [new ArrayBuffer(2)])
    expect(await writer.writeFailedRun({ runId: 2, audioDurationSec: 1, wallTimeSec: 1, historyMeta: {} })).toBe('none')
    expect(mocks.remove).not.toHaveBeenCalled()
  })

  it('錄音還在時，失敗的那次仍說可到歷史找', async () => {
    mocks.save.mockResolvedValue(PATH)
    mocks.add.mockResolvedValue(true)
    audio.begin(1, [new ArrayBuffer(2)])
    expect(await writer.writeFailedRun({ runId: 1, audioDurationSec: 1, wallTimeSec: 1, historyMeta: {} })).toBe('history')
  })

  it('晚到的錄音已被刪除時，不說補進歷史，也不刪記錄', async () => {
    mocks.update.mockRejectedValue('RECORDING_NOT_FOUND')
    audio.begin(1, [new ArrayBuffer(2)])
    const writing = writeFinal()
    await vi.advanceTimersByTimeAsync(30_000)
    await writing
    finishSaving()
    await settle()
    expect(mocks.update).toHaveBeenCalledOnce()
    expect(onAttached).not.toHaveBeenCalled()
    expect(mocks.remove).not.toHaveBeenCalled()
    expect(mocks.deleteAudio).not.toHaveBeenCalled()
  })
})

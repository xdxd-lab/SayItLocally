import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// [自訂] 本機即時字幕：錄音中推送音訊並轉發字幕，放開按鍵後用字幕工作階段的最終結果。
// 任何一步出問題都用完整錄音整段辨識一次，不報錯、不漏字、只送出一次結果。

type Handler = (event: { payload: unknown }) => void

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  events: vi.fn(),
  listeners: new Set<Handler>(),
  settings: {} as Record<string, unknown>,
  settingReads: [] as string[],
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => mocks.invoke(...args) }))
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(),
  listen: async (_name: string, handler: Handler) => {
    mocks.listeners.add(handler)
    return () => { mocks.listeners.delete(handler) }
  },
}))
vi.mock('../../store', () => ({
  getSetting: async (key: string, fallback: unknown) => {
    mocks.settingReads.push(key)
    return key in mocks.settings ? mocks.settings[key] : fallback
  },
}))
vi.mock('../../debugLog', () => ({
  addRuntimeEvent: (...args: unknown[]) => mocks.events(...args),
  AI_LOG_SOURCE: 'ai',
  AI_EVENT_REQUEST: 'request',
  AI_EVENT_OUTCOME: 'outcome',
}))
vi.mock('../clientAiPolish', () => ({
  polishWithClientAi: async ({ asrText }: { asrText: string }) => ({ llmText: asrText, llmMs: 0 }),
}))

import { getDefault } from '../../defaults'
import { LocalProvider } from '../LocalProvider'
import { captionFinishTimeoutMs } from '../localCaptions'
import type { StartOptions } from '../types'

const MODEL = 'sensevoice-small-gguf'
const CAPTIONED = '字幕的最終結果'
const WHOLE = '整段辨識的結果'
const PARTIAL = '說到一半的內容'

type Native = Partial<Record<string, (args: never) => unknown>>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 拆開二進位請求：4 位元組長度、JSON 參數、音訊。 */
function unframe(body: Uint8Array) {
  const length = new DataView(body.buffer, body.byteOffset).getUint32(0, true)
  return {
    meta: JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length))),
    audio: body.subarray(4 + length),
  }
}

/** 每個取樣的值都不同，順序錯了或漏了都比對得出來。 */
function audio(samples: number, from = 0): ArrayBuffer {
  return Int16Array.from({ length: samples }, (_, i) => (from + i) % 30_000).buffer
}

const calls = (command: string) => mocks.invoke.mock.calls.filter(([name]) => name === command)
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }

function caption(sessionId: number, text: string) {
  for (const handler of mocks.listeners) handler({ payload: { sessionId, text } })
}

function sentAudio(): Uint8Array {
  return Uint8Array.from(calls('local_stream_feed').flatMap(([, body]) => [...unframe(body).audio]))
}

async function connect(native: Native = {}) {
  let nextSession = 7
  const defaults: Native = {
    list_downloaded_models: () => [{ id: MODEL, complete: true }],
    local_stream_open: () => nextSession++,
    local_stream_feed: () => true,
    local_stream_finish: () => ({ text: CAPTIONED, elapsed_ms: 40 }),
    local_transcribe_raw: () => ({ text: WHOLE, elapsed_ms: 900 }),
  }
  mocks.invoke.mockImplementation(async (command: string, args: never) => (
    (native[command] ?? defaults[command])?.(args)
  ))
  const callbacks = {
    onFinal: vi.fn(),
    onError: vi.fn(),
    onDone: vi.fn(),
    onPartialASR: vi.fn(),
    onCaptionsLost: vi.fn(),
  }
  const provider = new LocalProvider()
  await provider.connect(callbacks)
  mocks.invoke.mockClear()
  mocks.settingReads = []
  return { provider, ...callbacks }
}

type Connected = Awaited<ReturnType<typeof connect>>

async function start(provider: LocalProvider, options: Partial<StartOptions> = {}) {
  expect(provider.start({ runId: 1, localCaptions: true, ...options })).toBe(true)
  await flush()
}

/** 用完整錄音辨識剛好一次，結果只送一次，也沒有報錯。 */
function expectWholeRecording({ onFinal, onError, onDone }: Connected, samples: number) {
  expect(calls('local_transcribe_raw')).toHaveLength(1)
  expect(unframe(calls('local_transcribe_raw')[0][1]).audio.byteLength).toBe(samples * 2)
  expect(onFinal).toHaveBeenCalledTimes(1)
  expect(onFinal.mock.calls[0][0]).toMatchObject({ asrText: WHOLE })
  expect(onDone).toHaveBeenCalledTimes(1)
  expect(onError).not.toHaveBeenCalled()
  expect(mocks.listeners.size).toBe(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  mocks.invoke.mockReset()
  mocks.events.mockReset()
  mocks.listeners.clear()
  mocks.settings = { 'localAsr.modelId': MODEL }
})
afterEach(() => { vi.useRealTimers() })

describe('字幕正常時', () => {
  it('推送每一段音訊、只轉發自己的字幕，並採用字幕工作階段的最終結果', async () => {
    const c = await connect()
    c.provider.start({ runId: 1, localCaptions: true })
    // 工作階段還沒開好就到的音訊也要推過去
    c.provider.sendAudio(audio(4000))
    await flush()
    expect(calls('local_stream_open')).toEqual([[
      'local_stream_open', { modelId: MODEL, language: 'auto', accelerator: 'auto', gpuDevice: '' },
    ]])
    caption(7, PARTIAL)
    caption(3, '別的工作階段')
    expect(c.onPartialASR.mock.calls).toEqual([[PARTIAL]])

    c.provider.sendAudio(audio(5000, 4000))
    // 不到一批的零頭，放開按鍵時要補送
    c.provider.sendAudio(audio(10, 9000))
    c.provider.stop()
    await flush()

    expect(sentAudio()).toEqual(new Uint8Array(audio(9010)))
    expect(calls('local_stream_finish')).toEqual([['local_stream_finish', { sessionId: 7, samples: 9010 }]])
    expect(calls('local_transcribe_raw')).toHaveLength(0)
    expect(c.onFinal).toHaveBeenCalledTimes(1)
    expect(c.onFinal.mock.calls[0][0]).toMatchObject({ asrText: CAPTIONED, asrMs: 40 })
    expect(c.onDone).toHaveBeenCalledTimes(1)
    expect(mocks.listeners.size).toBe(0)
  })

  it('同時最多推送一批，忙的時候累積成下一批，順序不變', async () => {
    const gates: Array<ReturnType<typeof deferred<boolean>>> = []
    const c = await connect({
      local_stream_feed: () => { gates.push(deferred<boolean>()); return gates[gates.length - 1].promise },
    })
    await start(c.provider)
    for (let i = 0; i < 5; i++) c.provider.sendAudio(audio(4000, i * 4000))
    await flush()
    expect(calls('local_stream_feed')).toHaveLength(1)
    gates[0].resolve(true)
    await flush()
    expect(calls('local_stream_feed')).toHaveLength(2)
    c.provider.stop()
    await flush()
    expect(calls('local_stream_finish'), '最後一批還沒送到就不能收尾').toHaveLength(0)
    gates[1].resolve(true)
    await flush()
    expect(sentAudio()).toEqual(new Uint8Array(audio(20_000)))
    expect(calls('local_stream_finish')).toHaveLength(1)
  })

  it('字幕文字不寫進執行記錄', async () => {
    const c = await connect()
    await start(c.provider)
    c.provider.sendAudio(audio(16_000))
    caption(7, PARTIAL)
    c.provider.stop()
    await flush()
    const logged = JSON.stringify(mocks.events.mock.calls)
    expect(logged).toContain('Live captions finished')
    expect(logged).not.toContain(PARTIAL)
    expect(logged).not.toContain(CAPTIONED)
  })
})

describe('沒開字幕時與原本相同', () => {
  it('預設關閉', () => {
    expect(getDefault('localCaptionsEnabled')).toBe(false)
  })

  it.each<[string, Partial<StartOptions>]>([
    ['沒有開啟', { localCaptions: undefined }],
    ['重新辨識歷史錄音', { source: 'history_reprocess' }],
  ])('%s：不開工作階段、不訂閱事件，也不多讀設定', async (_name, options) => {
    const c = await connect()
    await start(c.provider, options)
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(mocks.settingReads).toEqual([])
    expect(mocks.listeners.size).toBe(0)
    c.provider.sendAudio(audio(16_000))
    c.provider.stop()
    await flush()
    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual(['local_transcribe_raw'])
    expect(mocks.settingReads).toEqual([
      'localAsr.modelId', 'localAsr.language', 'localAsr.accelerator', 'localAsr.gpuDevice',
    ])
    expectWholeRecording(c, 16_000)
  })
})

describe('字幕出問題時用完整錄音辨識一次', () => {
  async function record(c: Connected) {
    await start(c.provider)
    c.provider.sendAudio(audio(16_000))
    await flush()
    c.provider.stop()
    await flush()
  }

  it('開啟失敗', async () => {
    const c = await connect({ local_stream_open: () => Promise.reject(new Error('open boom')) })
    await start(c.provider)
    expect(c.onCaptionsLost).toHaveBeenCalledTimes(1)
    c.provider.sendAudio(audio(16_000))
    c.provider.stop()
    await flush()
    expect(calls('local_stream_feed')).toHaveLength(0)
    expectWholeRecording(c, 16_000)
  })

  it.each<[string, () => unknown]>([
    ['工作階段已經結束', () => false],
    ['推送失敗', () => Promise.reject(new Error('ipc boom'))],
  ])('錄音途中%s：通知一次、不再推送', async (_name, feed) => {
    const c = await connect({ local_stream_feed: feed })
    await start(c.provider)
    c.provider.sendAudio(audio(8000))
    await flush()
    expect(c.onCaptionsLost).toHaveBeenCalledTimes(1)
    expect(calls('local_stream_cancel')).toEqual([['local_stream_cancel', { sessionId: 7 }]])
    c.provider.sendAudio(audio(8000))
    await flush()
    expect(calls('local_stream_feed')).toHaveLength(1)
    caption(7, PARTIAL)
    expect(c.onPartialASR).not.toHaveBeenCalled()
    c.provider.stop()
    await flush()
    expect(calls('local_stream_finish')).toHaveLength(0)
    expect(c.onCaptionsLost).toHaveBeenCalledTimes(1)
    expectWholeRecording(c, 16_000)
  })

  it.each<[string, () => unknown]>([
    ['收尾失敗', () => Promise.reject(new Error('received 1 of 2 samples'))],
    ['結果是空的', () => ({ text: '  ', elapsed_ms: 5 })],
  ])('%s', async (_name, finish) => {
    const c = await connect({ local_stream_finish: finish })
    await record(c)
    expect(c.onCaptionsLost, '已經離開錄音，不必再通知').not.toHaveBeenCalled()
    expectWholeRecording(c, 16_000)
  })

  it('收尾逾時：先叫停原生端，晚到的結果不採用', async () => {
    const late = deferred<{ text: string; elapsed_ms: number }>()
    const c = await connect({ local_stream_finish: () => late.promise })
    await record(c)
    await vi.advanceTimersByTimeAsync(captionFinishTimeoutMs(1) - 1)
    expect(calls('local_transcribe_raw')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    const order = mocks.invoke.mock.calls.map(([command]) => command)
    expect(order.indexOf('local_stream_cancel')).toBeGreaterThan(-1)
    expect(order.indexOf('local_stream_cancel')).toBeLessThan(order.indexOf('local_transcribe_raw'))
    late.resolve({ text: CAPTIONED, elapsed_ms: 1 })
    await flush()
    expectWholeRecording(c, 16_000)
  })

  it.each([
    ['模型', 'localAsr.modelId', 'qwen3-asr-0.6b-gguf'],
    ['語言', 'localAsr.language', 'en'],
    ['加速器', 'localAsr.accelerator', 'cpu'],
    ['顯示卡', 'localAsr.gpuDevice', 'PCI:1'],
  ])('錄音途中換了%s：用新設定辨識', async (_name, key, value) => {
    const c = await connect()
    await start(c.provider)
    c.provider.sendAudio(audio(16_000))
    mocks.settings[key] = value
    c.provider.stop()
    await flush()
    expect(calls('local_stream_finish')).toHaveLength(0)
    expect(calls('local_stream_cancel')).toHaveLength(1)
    expect(Object.values(unframe(calls('local_transcribe_raw')[0][1]).meta)).toContain(value)
    expectWholeRecording(c, 16_000)
  })

  it('還沒開好就放開按鍵：不等它，開好之後立刻關掉', async () => {
    const opening = deferred<number>()
    const c = await connect({ local_stream_open: () => opening.promise })
    await record(c)
    expectWholeRecording(c, 16_000)
    opening.resolve(9)
    await flush()
    expect(calls('local_stream_cancel')).toEqual([['local_stream_cancel', { sessionId: 9 }]])
    expect(calls('local_stream_feed')).toHaveLength(0)
  })

  it('整段辨識也失敗時只報一次錯', async () => {
    const c = await connect({
      local_stream_finish: () => Promise.reject(new Error('finish boom')),
      local_transcribe_raw: () => Promise.reject(new Error('engine boom')),
    })
    await record(c)
    expect(c.onError.mock.calls).toEqual([['engine boom']])
    expect(c.onFinal).not.toHaveBeenCalled()
  })
})

describe('取消與連續按鍵', () => {
  it.each<[string, (provider: LocalProvider) => void]>([
    ['取消', (provider) => provider.cancel()],
    ['斷開連線', (provider) => provider.disconnect()],
  ])('錄音中%s：關閉工作階段，不辨識也不再出字', async (_name, leave) => {
    const c = await connect()
    await start(c.provider)
    c.provider.sendAudio(audio(16_000))
    leave(c.provider)
    caption(7, PARTIAL)
    await flush()
    expect(calls('local_stream_cancel')).toEqual([['local_stream_cancel', { sessionId: 7 }]])
    expect(mocks.listeners.size).toBe(0)
    for (const callback of [c.onPartialASR, c.onCaptionsLost, c.onFinal, c.onError]) {
      expect(callback).not.toHaveBeenCalled()
    }
    expect(calls('local_transcribe_raw')).toHaveLength(0)
  })

  it('收尾中按 Esc：叫停原生端，不再辨識，也不送結果', async () => {
    const finishing = deferred<never>()
    const c = await connect({ local_stream_finish: () => finishing.promise })
    await start(c.provider)
    c.provider.sendAudio(audio(16_000))
    c.provider.stop()
    await flush()
    expect(calls('local_stream_finish')).toHaveLength(1)
    c.provider.cancel()
    expect(calls('local_stream_cancel')).toHaveLength(1)
    finishing.reject(new Error('Inference aborted'))
    await flush()
    expect(calls('local_transcribe_raw')).toHaveLength(0)
    expect(c.onFinal).not.toHaveBeenCalled()
    expect(c.onError).not.toHaveBeenCalled()
  })

  it.each([
    ['沒有音訊', 0],
    ['太短', 1600],
  ])('%s時也會關閉工作階段', async (_name, samples) => {
    const c = await connect()
    await start(c.provider)
    if (samples) c.provider.sendAudio(audio(samples))
    c.provider.stop()
    await flush()
    expect(c.onDone).toHaveBeenCalledTimes(1)
    expect(calls('local_stream_cancel')).toHaveLength(1)
    expect(calls('local_transcribe_raw')).toHaveLength(0)
    expect(mocks.listeners.size).toBe(0)
  })

  it('連續快速按鍵：每次只用自己的工作階段，舊的都關掉', async () => {
    const opening = deferred<number>()
    let opened = 0
    const c = await connect({ local_stream_open: () => (++opened === 1 ? opening.promise : 8) })
    await start(c.provider, { runId: 1 })
    c.provider.sendAudio(audio(16_000))
    c.provider.cancel()
    await start(c.provider, { runId: 2 })
    // 第一次的工作階段這時才開好
    opening.resolve(7)
    await flush()
    expect(calls('local_stream_cancel')).toEqual([['local_stream_cancel', { sessionId: 7 }]])
    caption(7, '上一次的')
    caption(8, PARTIAL)
    expect(c.onPartialASR.mock.calls).toEqual([[PARTIAL]])
    c.provider.sendAudio(audio(9000))
    c.provider.stop()
    await flush()
    expect(sentAudio().byteLength).toBe(18_000)
    expect(calls('local_stream_finish')).toEqual([['local_stream_finish', { sessionId: 8, samples: 9000 }]])
    expect(c.onFinal).toHaveBeenCalledTimes(1)
  })
})

it('收尾時限隨錄音長度增加，但替整段辨識留下時間', () => {
  expect(captionFinishTimeoutMs(0)).toBe(10_000)
  expect(captionFinishTimeoutMs(50)).toBe(15_000)
  expect(captionFinishTimeoutMs(300)).toBe(20_000)
})

/**
 * RecorderOrchestrator 主路徑的行為測試（模組 6.1：拆分之前先把現有行為釘住）。
 *
 * 不是讀原始碼斷言寫法，而是真的把一次錄音跑完：bridge 換成事件匯流排（可以發「按下 / 鬆開 / Esc」），
 * provider 換成可控的假物件，麥克風換成手動喂 PCM 幀的假採集。OverlayService、helpers、
 * 提示詞路由這些用真的，這樣拆分時它們被搬走也照樣受這些測試約束。
 *
 * 斷言的是使用者能感知到的結果：狀態回到哪、歷史裡記了什麼、插沒插字、彈的是卡片還是提示、
 * provider 收到了什麼呼叫。拆分前後這些必須原樣一致。
 *
 * [自訂] 本 fork 只用本機模式，歷史與錄音預設不保存。這裡預設開啟保存，才驗得到「取消後不留記錄」
 * 這類行為；預設關閉的情況另有一組測試。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (payload?: unknown) => void

const h = vi.hoisted(() => {
  const handlers: Record<string, Handler[]> = {}
  const on = (name: string) => (cb: Handler) => {
    ;(handlers[name] ||= []).push(cb)
    return () => {}
  }
  const state = {
    handlers,
    pcm: null as null | ((frame: Int16Array) => void),
    data: null as null | ((buffer: ArrayBuffer) => void),
    probe: {
      editable: true,
      hwnd: '100',
      focusHwnd: '101',
      process: 'notepad.exe',
      probeId: 1,
      verdict: 'editable',
      detail: 'test',
    } as Record<string, unknown>,
    pasteResult: { ok: true, strategy: 'clipboard' } as Record<string, unknown>,
    settings: {} as Record<string, unknown>,
  }
  return { state, on }
})

vi.mock('../../bridge', () => {
  const fn = () => vi.fn(() => Promise.resolve(undefined))
  return {
    presentOverlay: fn(),
    showOverlay: fn(),
    hideOverlay: fn(),
    updateOverlay: fn(),
    setEscapeActionMode: fn(),
    setCardHotkeys: fn(),
    copyText: fn(),
    emit: fn(),
    listen: vi.fn(() => Promise.resolve(() => {})),
    muteSystemOutput: fn(),
    restoreSystemOutput: fn(),
    deleteAudioFile: fn(),
    getClientRuntimeInfo: vi.fn(() => Promise.resolve({ deviceId: 'test' })),
    getRecordingContext: vi.fn(() => Promise.resolve({
      appContext: { processName: 'notepad.exe', windowTitle: 'Untitled', reason: 'test' },
      probe: h.state.probe,
    })),
    getProbeResult: vi.fn(() => Promise.resolve(h.state.probe)),
    pasteText: vi.fn(() => Promise.resolve(h.state.pasteResult)),
    getOverlayHealth: fn(),
    onPTTDown: h.on('ptt-down'),
    onPTTUp: h.on('ptt-up'),
    onPTTToggle: h.on('ptt-toggle'),
    onToggleHandsFree: h.on('hands-free'),
    onPTTTimeoutWarning: h.on('timeout-warning'),
    onEscapeAction: h.on('escape'),
    onCardDismissed: h.on('card-dismissed'),
    onCardHotkey: h.on('card-hotkey'),
    notifyCardDismissed: fn(),
    framedBody: vi.fn((meta: unknown, audio: Uint8Array) => ({ meta, audio })),
    localTranscribeRaw: vi.fn(async () => ({ text: '整段辨識', elapsed_ms: 5 })),
  }
})

vi.mock('../../audio', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  startCapture: vi.fn(async (
    _mic: unknown,
    onData: (buffer: ArrayBuffer) => void,
    _onVolume: unknown,
    onPcm: (frame: Int16Array) => void,
  ) => {
    h.state.data = onData
    h.state.pcm = onPcm
    return { label: 'Test Mic', deviceId: 'default', groupId: 'g1', devices: [] }
  }),
  stopCapture: vi.fn(async () => {
    h.state.data = null
    h.state.pcm = null
  }),
}))

const provider = vi.hoisted(() => ({
  mode: 'local' as string,
  callbacks: null as null | Record<string, (...args: unknown[]) => void>,
  ready: true,
  stopAccepted: true,
  calls: [] as string[],
  connect: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  cancel: vi.fn(),
  sendAudio: vi.fn(),
  disconnect: vi.fn(),
  isReady: vi.fn(),
}))

/** 設了就改用它，讓測試走真的 LocalProvider。 */
const real = vi.hoisted(() => ({ provider: null as unknown }))
vi.mock('../../transcription', () => ({
  getProvider: () => real.provider ?? provider,
  MID_SESSION_DISCONNECT_ERROR: 'mid_session_disconnect',
}))
vi.mock('../../transcription/serverAiSource', () => ({ getRuntimeServerAiSource: () => 'managed' }))

const store = vi.hoisted(() => ({
  history: [] as Array<Record<string, unknown>>,
}))
vi.mock('../../store', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSetting: vi.fn(async (key: string, fallback: unknown) => (key in h.state.settings ? h.state.settings[key] : fallback)),
  addHistory: vi.fn(async (record: Record<string, unknown>) => { store.history.push(record) }),
  updateHistoryRecord: vi.fn(async (id: string, patch: Record<string, unknown>) => {
    const rec = store.history.find((r) => r.id === id)
    if (rec) Object.assign(rec, patch)
  }),
  deleteHistory: vi.fn(async (id: string) => {
    store.history = store.history.filter((r) => r.id !== id)
  }),
  getPromptPresets: vi.fn(async () => []),
  getActivePresetId: vi.fn(async () => 'intent'),
  setActivePresetId: vi.fn(async () => {}),
}))
vi.mock('../../debugLog', () => ({
  addRuntimeEvent: vi.fn(),
  AI_LOG_SOURCE: 'ai',
  AI_EVENT_REQUEST: 'ai.request',
  AI_EVENT_OUTCOME: 'ai.outcome',
}))
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(), listen: vi.fn(async () => () => {}) }))
vi.mock('../../audioFileService', () => ({
  saveRecordingAudio: vi.fn(async (id: string) => `C:/audio/${id}.wav`),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }))
vi.mock('../../textInsertion', () => ({
  captureActiveInsertionTarget: vi.fn(() => 'external'),
  clearCapturedInsertionTarget: vi.fn(),
  startInsertionTargetTracking: vi.fn(),
  stopInsertionTargetTracking: vi.fn(),
  insertTextIntoCapturedOrActiveElement: vi.fn(() => ({ ok: false })),
}))
vi.mock('../../personalization/store', async () => ({
  getAppPromptRules: vi.fn(async () => []),
  getUserStats: vi.fn(async () => (await import('../../personalization/defaults')).createDefaultUserStats()),
  recordSessionStats: vi.fn(async () => (await import('../../personalization/defaults')).createDefaultUserStats()),
}))
vi.mock('../../../stores/activePreset', () => ({ setActivePresetKnown: vi.fn() }))
vi.mock('@/i18n', () => ({ t: (key: string) => key, getLocale: () => 'zh-TW' }))

import { invoke } from '@tauri-apps/api/core'
import * as bridge from '../../bridge'
import { startCapture, stopCapture } from '../../audio'
import { addRuntimeEvent } from '../../debugLog'
import { saveRecordingAudio } from '../../audioFileService'
import { LocalProvider } from '../../transcription/LocalProvider'
import { RecorderOrchestrator } from '../RecorderOrchestrator'

/** 本機模式處理 2 秒錄音最多等這麼久。 */
const LOCAL_TIMEOUT_MS = 30_000

// ── 驅動工具 ──

function emit(name: string, payload?: unknown) {
  for (const cb of h.state.handlers[name] ?? []) cb(payload)
}

/** 讓排隊的 Promise 和 0ms 定時器都跑完。用真實定時器時會讓出一次事件迴圈。 */
async function flush(times = 20) {
  for (let i = 0; i < times; i++) await Promise.resolve()
  if (!vi.isFakeTimers()) await new Promise((resolve) => setTimeout(resolve, 0))
  for (let i = 0; i < times; i++) await Promise.resolve()
}

/** 喂 n 秒 16 kHz 的音訊幀（每幀 128 取樣，與 AudioWorklet 一致）。 */
function feedAudio(seconds: number, amplitude = 3000) {
  const frames = Math.round((seconds * 16000) / 128)
  for (let i = 0; i < frames; i++) {
    const frame = new Int16Array(128)
    for (let s = 0; s < frame.length; s++) frame[s] = s % 2 === 0 ? amplitude : -amplitude
    h.state.data?.(frame.buffer.slice(0))
    h.state.pcm?.(frame)
  }
}

function overlayStates(): string[] {
  const calls = [
    ...vi.mocked(bridge.presentOverlay).mock.calls,
    ...vi.mocked(bridge.updateOverlay).mock.calls,
  ]
  return calls.map((c) => String((c[0] as { state?: string })?.state ?? ''))
}

/** 最後一次要求懸浮窗顯示的狀態（overlayStates 把兩種呼叫接在一起，不是時間順序）。 */
function lastPresented(): string | undefined {
  const calls = vi.mocked(bridge.presentOverlay).mock.calls
  return (calls[calls.length - 1]?.[0] as { state?: string } | undefined)?.state
}

/** 懸浮視窗現在的內容：不分 present 或 update，取最後送出的那一次。 */
function overlayNow(): Record<string, unknown> {
  const sent = [vi.mocked(bridge.presentOverlay), vi.mocked(bridge.updateOverlay)]
    .flatMap(({ mock }) => mock.calls.map((call, i) => ({ order: mock.invocationCallOrder[i], payload: call[0] })))
    .sort((a, b) => a.order - b.order)
  return sent[sent.length - 1].payload as Record<string, unknown>
}

function finalResult(text: string, extra: Record<string, unknown> = {}) {
  return {
    asrText: text,
    llmText: text,
    text,
    asrMs: 120,
    llmMs: 0,
    durationSec: 2,
    ...extra,
  }
}

let orch: RecorderOrchestrator

async function startedOrchestrator() {
  orch = new RecorderOrchestrator()
  await orch.init()
  await flush()
  return orch
}

/** 按下 → 喂音訊 → 鬆開，停在 processing。 */
async function recordAndRelease(seconds = 2) {
  emit('ptt-down')
  await flush()
  if (orch.getState() !== 'recording') {
    const events = vi.mocked(addRuntimeEvent).mock.calls.map((c) => `${c[0]} ${c[1]} ${c[2]} ${JSON.stringify(c[3] ?? '').slice(0, 160)}`)
    throw new Error(`not recording; events:\n${events.slice(-15).join('\n')}`)
  }
  feedAudio(seconds)
  emit('ptt-up')
  await flush()
}

beforeEach(() => {
  for (const key of Object.keys(h.state.handlers)) delete h.state.handlers[key]
  store.history = []
  h.state.settings = { historyEnabled: true, audioRetentionEnabled: true }
  h.state.probe = {
    editable: true, hwnd: '100', focusHwnd: '101', process: 'notepad.exe', probeId: 1, verdict: 'editable', detail: 'test',
  }
  h.state.pasteResult = { ok: true, strategy: 'clipboard' }
  provider.mode = 'local'
  provider.ready = true
  provider.stopAccepted = true
  provider.callbacks = null
  provider.connect.mockReset().mockImplementation(async (cbs: Record<string, (...args: unknown[]) => void>) => { provider.callbacks = cbs })
  provider.start.mockReset().mockImplementation(() => true)
  provider.stop.mockReset().mockImplementation(() => provider.stopAccepted)
  provider.cancel.mockReset()
  provider.sendAudio.mockReset()
  provider.disconnect.mockReset()
  provider.isReady.mockReset().mockImplementation(() => provider.ready)
  vi.mocked(bridge.pasteText).mockClear()
  vi.mocked(bridge.presentOverlay).mockClear()
  vi.mocked(bridge.updateOverlay).mockClear()
  vi.mocked(bridge.hideOverlay).mockClear()
  vi.mocked(bridge.deleteAudioFile).mockClear()
  vi.mocked(saveRecordingAudio).mockClear()
})

afterEach(() => {
  orch?.cleanup()
  vi.useRealTimers()
})

describe('RecorderOrchestrator 主路徑', () => {
  it('正常一次：按住說話 → 識別 → 插字 → 存歷史 → 回到空閒', async () => {
    await startedOrchestrator()
    await recordAndRelease(2)

    expect(orch.getState()).toBe('processing')
    expect(provider.start).toHaveBeenCalledTimes(1)
    expect(provider.stop).toHaveBeenCalledTimes(1)
    expect(provider.sendAudio).toHaveBeenCalled()

    provider.callbacks!.onFinal(finalResult('你好世界'))
    await flush(60)
    provider.callbacks!.onDone()
    await flush(60)

    expect(bridge.pasteText).toHaveBeenCalledTimes(1)
    expect(vi.mocked(bridge.pasteText).mock.calls[0][0]).toBe('你好世界')
    expect(store.history).toHaveLength(1)
    expect(store.history[0]).toMatchObject({ asrText: '你好世界' })
    expect(store.history[0].audioFilePath).toMatch(/\.wav$/)
    expect(orch.getState()).toBe('idle')
    expect(overlayStates()).toContain('listening')
    expect(overlayStates()).toContain('thinking')
  })
})

describe('[自訂] 歷史與錄音的保存設定', () => {
  async function finishOne() {
    await startedOrchestrator()
    await recordAndRelease(2)
    provider.callbacks!.onFinal(finalResult('只插入不留存'))
    await flush(60)
    provider.callbacks!.onDone()
    await flush(60)
    expect(bridge.pasteText).toHaveBeenCalledTimes(1)
    expect(orch.getState()).toBe('idle')
  }

  it('預設不保存：照常插入文字，不寫歷史也不存錄音', async () => {
    h.state.settings = {}
    await finishOne()
    expect(store.history).toHaveLength(0)
    expect(saveRecordingAudio).not.toHaveBeenCalled()
  })

  it('預設不保存：辨識失敗時也不留下記錄或錄音', async () => {
    h.state.settings = {}
    await startedOrchestrator()
    await recordAndRelease(2)
    provider.callbacks!.onError('local engine crashed')
    await flush(60)
    expect(overlayStates()).toContain('failure')
    expect(store.history).toHaveLength(0)
    expect(saveRecordingAudio).not.toHaveBeenCalled()
    expect(orch.getState()).toBe('idle')
  })

  it('只保存歷史：記下文字，不存錄音', async () => {
    h.state.settings = { historyEnabled: true }
    await finishOne()
    expect(store.history).toHaveLength(1)
    expect(store.history[0].audioFilePath).toBeUndefined()
    expect(saveRecordingAudio).not.toHaveBeenCalled()
  })

  it('只開啟保存錄音、沒有開啟歷史：兩者都不存', async () => {
    h.state.settings = { audioRetentionEnabled: true }
    await finishOne()
    expect(store.history).toHaveLength(0)
    expect(saveRecordingAudio).not.toHaveBeenCalled()
  })
})

describe('RecorderOrchestrator 失敗與邊界路徑', () => {
  it('按住不到 0.5 秒：取消會話，不存歷史，不插字', async () => {
    await startedOrchestrator()
    await recordAndRelease(0.2)

    expect(provider.cancel).toHaveBeenCalled()
    expect(provider.stop).not.toHaveBeenCalled()
    expect(store.history).toHaveLength(0)
    expect(bridge.pasteText).not.toHaveBeenCalled()
    expect(orch.getState()).toBe('idle')
  })

  it('識別沒出文字：只給提示不彈卡片，歷史記一條空記錄（no_transcript）', async () => {
    await startedOrchestrator()
    await recordAndRelease(2)

    provider.callbacks!.onASR({ text: '', asrMs: 90, durationSec: 2 })
    await flush(60)

    expect(overlayStates()).toContain('toast')
    expect(overlayStates()).not.toContain('failure')
    expect(store.history).toHaveLength(1)
    expect(store.history[0]).toMatchObject({ isEmpty: true, failReasonCode: 'no_transcript' })
    expect(store.history[0].audioFilePath).toMatch(/\.wav$/)
    expect(bridge.pasteText).not.toHaveBeenCalled()
    expect(orch.getState()).toBe('idle')
  })

  it('處理中報錯：彈失敗卡，歷史保留音訊和失敗原因', async () => {
    await startedOrchestrator()
    await recordAndRelease(2)

    provider.callbacks!.onError('quota exceeded')
    await flush(60)

    expect(overlayStates()).toContain('failure')
    expect(store.history).toHaveLength(1)
    expect(store.history[0].isEmpty).toBe(true)
    expect(store.history[0].failReasonCode).toBeTruthy()
    expect(store.history[0].audioFilePath).toMatch(/\.wav$/)
    expect(bridge.pasteText).not.toHaveBeenCalled()
    expect(orch.getState()).toBe('idle')
  })

  it('stop 沒送出去（連線已斷）：當場判失敗，不進一分鐘的等待', async () => {
    provider.stopAccepted = false
    await startedOrchestrator()
    await recordAndRelease(2)
    await flush(60)

    expect(overlayStates()).toContain('failure')
    expect(store.history).toHaveLength(1)
    expect(store.history[0]).toMatchObject({ failReasonCode: 'connection_lost' })
    expect(orch.getState()).toBe('idle')
  })

  it('錄音中按 Esc：取消，不存歷史，不插字，提示「已取消」', async () => {
    await startedOrchestrator()
    emit('ptt-down')
    await flush()
    expect(orch.getState()).toBe('recording')
    feedAudio(1)
    emit('escape', { mode: 'cancel_recording', token: 1 })
    await flush(60)

    expect(provider.cancel).toHaveBeenCalled()
    expect(provider.stop).not.toHaveBeenCalled()
    expect(store.history).toHaveLength(0)
    expect(overlayStates()).toContain('toast')
    expect(orch.getState()).toBe('idle')

    // 取消之後的 PTT up 不應該再觸發 stop
    emit('ptt-up')
    await flush()
    expect(provider.stop).not.toHaveBeenCalled()
  })

  it('目標不可編輯：不插字，彈兜底卡片讓使用者複製，歷史照存', async () => {
    h.state.probe = { ...h.state.probe, editable: false, verdict: 'not_editable' }
    await startedOrchestrator()
    await recordAndRelease(2)

    provider.callbacks!.onFinal(finalResult('請幫我複製'))
    await flush(60)

    expect(bridge.pasteText).not.toHaveBeenCalled()
    expect(overlayStates()).toContain('fallback')
    const fallback = [...vi.mocked(bridge.presentOverlay).mock.calls, ...vi.mocked(bridge.updateOverlay).mock.calls]
      .map((c) => c[0] as Record<string, unknown>)
      .find((p) => p.state === 'fallback')
    expect(JSON.stringify(fallback)).toContain('請幫我複製')
    expect(store.history).toHaveLength(1)
    expect(store.history[0]).toMatchObject({ asrText: '請幫我複製' })
  })

  it('重複的 final 只處理一次', async () => {
    await startedOrchestrator()
    await recordAndRelease(2)

    provider.callbacks!.onFinal(finalResult('一次'))
    provider.callbacks!.onFinal(finalResult('一次'))
    await flush(60)

    expect(bridge.pasteText).toHaveBeenCalledTimes(1)
    expect(store.history).toHaveLength(1)
  })

  it('初始化還沒完成就鬆開（伺服器模式）：建好後立刻停，時長不足按取消處理', async () => {
    provider.mode = 'server'
    await startedOrchestrator()
    emit('ptt-down')
    emit('ptt-up')
    await flush(60)

    expect(provider.start).toHaveBeenCalledTimes(1)
    expect(provider.cancel).toHaveBeenCalled()
    expect(store.history).toHaveLength(0)
    expect(orch.getState()).toBe('idle')
  })

  it('[自訂] 開麥之前就鬆開（本機模式）：麥克風完全不開，也不開始辨識', async () => {
    await startedOrchestrator()
    // 先錄過一次：不能拿上一次的長度判斷這一次
    await recordAndRelease()
    provider.callbacks!.onFinal(finalResult('上一次'))
    await flush(60)
    vi.mocked(startCapture).mockClear()
    vi.mocked(bridge.hideOverlay).mockClear()
    provider.start.mockClear()
    emit('ptt-down')
    emit('ptt-up')
    expect(orch.getState()).toBe('idle')
    expect(bridge.hideOverlay).toHaveBeenCalled()
    await flush(60)

    expect(startCapture).not.toHaveBeenCalled()
    expect(provider.start).not.toHaveBeenCalled()
    expect(store.history).toHaveLength(1)
    await recordAndRelease()
    expect(provider.stop).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('[自訂] 啟動失敗（麥克風還在開 %s）：麥克風最後一定關掉', async (opening) => {
    await startedOrchestrator()
    vi.mocked(startCapture).mockClear()
    const open = vi.mocked(startCapture).getMockImplementation()!
    let fail!: (error: Error) => void
    let opened = () => {}
    provider.connect.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    if (opening) {
      vi.mocked(startCapture).mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => { opened = resolve })
        return open(...args)
      })
    }
    emit('ptt-down')
    await flush()
    expect(startCapture).toHaveBeenCalledTimes(1)
    fail(new Error('connect failed'))
    await flush()
    expect(lastPresented()).toBe('error')
    opened()
    await flush()
    expect(h.state.data).toBeNull()
    expect(orch.getState()).toBe('idle')
  })

  it('[自訂] 連線失敗與麥克風開好幾乎同時：不論先後，麥克風都會關掉', async () => {
    await startedOrchestrator()
    for (let gap = -12; gap <= 12; gap++) {
      const open = vi.mocked(startCapture).getMockImplementation()!
      let fail!: (error: Error) => void
      let opened!: () => void
      provider.connect.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
      vi.mocked(startCapture).mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => { opened = resolve })
        return open(...args)
      })
      emit('ptt-down')
      await flush()
      const steps = [() => fail(new Error('connect failed')), opened]
      if (gap < 0) steps.reverse()
      steps[0]()
      for (let i = 0; i < Math.abs(gap); i++) await Promise.resolve()
      steps[1]()
      await flush()
      expect([gap, h.state.data, orch.getState()]).toEqual([gap, null, 'idle'])
      emit('ptt-up')
    }
  })

  it('[自訂] 按 Esc 後再按一次，前一次的連線才失敗：不影響這一次的麥克風', async () => {
    await startedOrchestrator()
    let failFirst!: (error: Error) => void
    provider.connect.mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject }))
    emit('ptt-down')
    await flush()
    emit('escape', { mode: 'cancel_recording', token: 1 })
    emit('ptt-up')
    emit('ptt-down')
    await flush()
    expect(orch.getState()).toBe('recording')
    failFirst(new Error('late'))
    await flush()
    expect(h.state.data).not.toBeNull()
    expect(orch.getState()).toBe('recording')
  })

  it('provider 沒就緒：不進錄音，提示錯誤並重新建連', async () => {
    await startedOrchestrator()
    provider.ready = false
    provider.connect.mockClear()
    emit('ptt-down')
    await flush()

    expect(orch.getState()).toBe('idle')
    expect(provider.start).not.toHaveBeenCalled()
    expect(overlayStates()).toContain('error')
    expect(provider.connect).toHaveBeenCalled()
  })

  it.each([
    ['\u9ea6\u514b\u98ce無法開啟', 'recorder.microphoneUnavailable'],
    ['麥克風無法開啟', 'recorder.microphoneUnavailable'],
    ['microphone unavailable', 'recorder.microphoneUnavailable'],
    ['audio device not found', 'recorder.microphoneUnavailable'],
    ['unexpected startup failure', 'recorder.startFailed'],
  ])('shows the matching recording error for %s', async (message, errorMessage) => {
    await startedOrchestrator()
    vi.mocked(startCapture).mockRejectedValueOnce(new Error(message))
    emit('ptt-down')
    await flush()

    expect(vi.mocked(startCapture)).toHaveBeenCalled()
    expect(bridge.presentOverlay).toHaveBeenCalledWith(expect.objectContaining({ state: 'error', errorMessage }))
    expect(orch.getState()).toBe('idle')
  })
})

describe('RecorderOrchestrator AI 未完成的提示', () => {
  const toasts = () => vi.mocked(bridge.presentOverlay).mock.calls
    .map((c) => c[0] as { state?: string; toastText?: string })
    .filter((p) => p.state === 'toast').map((p) => p.toastText)

  async function finish(extra: Record<string, unknown>) {
    await startedOrchestrator()
    await recordAndRelease(2)
    provider.callbacks!.onFinal(finalResult('你好世界', extra))
    await flush(60)
    provider.callbacks!.onDone()
    await flush(60)
  }

  it.each(['failed', 'unavailable'])('AI 狀態為 %s：照常插入原文，插入後才提示，且不送出收起指令', async (aiStatus) => {
    await finish({ aiStatus })
    expect(vi.mocked(bridge.pasteText).mock.calls[0][0]).toBe('你好世界')
    expect(toasts()).toEqual(['overlay.toastAiFailed'])
    const shownAt = Math.max(...vi.mocked(bridge.presentOverlay).mock.invocationCallOrder)
    expect(shownAt).toBeGreaterThan(vi.mocked(bridge.pasteText).mock.invocationCallOrder[0])
    // 收起與顯示是兩個不保證順序的指令，只要送過收起，提示就可能被蓋掉
    expect(bridge.hideOverlay).not.toHaveBeenCalled()
    expect(orch.getState()).toBe('idle')
  })

  it.each(['skipped', 'applied', undefined])('AI 狀態為 %s：不提示', async (aiStatus) => {
    await finish({ aiStatus })
    expect(bridge.pasteText).toHaveBeenCalledTimes(1)
    expect(toasts()).toEqual([])
    expect(bridge.hideOverlay).toHaveBeenCalled()
  })

  it('沒插進去而顯示結果卡時，不用提示蓋掉卡片', async () => {
    h.state.probe = { ...h.state.probe, editable: false }
    await finish({ aiStatus: 'failed' })
    expect(lastPresented()).toBe('fallback')
    expect(toasts()).toEqual([])
  })
})

describe('RecorderOrchestrator 遲到結果的 AI 提示', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  async function finishLate(aiStatus: string) {
    await startedOrchestrator()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.stubGlobal('window', globalThis)
    await recordAndRelease(2)
    await vi.advanceTimersByTimeAsync(LOCAL_TIMEOUT_MS + 100)
    expect(orch.getState()).toBe('idle')
    vi.mocked(bridge.hideOverlay).mockClear()
    provider.callbacks!.onFinal(finalResult('遲到了', { aiStatus }))
    await vi.advanceTimersByTimeAsync(100)
    await flush(60)
    expect(bridge.pasteText).toHaveBeenCalledTimes(1)
  }

  it('AI 失敗：提示直接接手懸浮窗，不送收起', async () => {
    await finishLate('failed')
    expect(lastPresented()).toBe('toast')
    expect(bridge.hideOverlay).not.toHaveBeenCalled()
  })

  it('AI 正常：照常收起「仍在等待」的提示', async () => {
    await finishLate('applied')
    expect(lastPresented()).not.toBe('toast')
    expect(bridge.hideOverlay).toHaveBeenCalled()
  })
})

describe('RecorderOrchestrator 超時與遲到結果', () => {
  // 只假造定時器和 Date；performance.now 保持真實，錄音時長按喂進去的取樣數算。
  // 超時兜底裡用的是 window.setTimeout；測試環境沒有 window，指向全域性物件即可拿到假定時器。
  const fake = () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.stubGlobal('window', globalThis)
  }
  afterEach(() => { vi.unstubAllGlobals() })

  it('超時後寬限期內等到遲到結果：照樣存歷史並插字', async () => {
    await startedOrchestrator()
    fake()
    await recordAndRelease(2)

    await vi.advanceTimersByTimeAsync(LOCAL_TIMEOUT_MS + 100)
    expect(orch.getState()).toBe('idle')
    expect(overlayStates()).toContain('thinking') // 寬限期提示「仍在獲取結果」

    provider.callbacks!.onFinal(finalResult('遲到了'))
    await vi.advanceTimersByTimeAsync(100)
    await flush(60)

    expect(bridge.pasteText).toHaveBeenCalledTimes(1)
    expect(store.history).toHaveLength(1)
    expect(store.history[0]).toMatchObject({ asrText: '遲到了' })

    // 寬限期結束後不應再補一條超時記錄
    await vi.advanceTimersByTimeAsync(16_000)
    expect(store.history).toHaveLength(1)
  })

  it('超時且寬限期內沒等到：彈超時卡，歷史記 processing_timeout', async () => {
    await startedOrchestrator()
    fake()
    await recordAndRelease(2)

    await vi.advanceTimersByTimeAsync(LOCAL_TIMEOUT_MS + 100 + 15_100)
    await flush(60)

    expect(overlayStates()).toContain('failure')
    expect(store.history).toHaveLength(1)
    expect(store.history[0]).toMatchObject({ failReasonCode: 'processing_timeout' })
    expect(bridge.pasteText).not.toHaveBeenCalled()
  })

  it('寬限期裡按 Esc 放棄：遲到結果只存歷史，不插字', async () => {
    await startedOrchestrator()
    fake()
    await recordAndRelease(2)

    await vi.advanceTimersByTimeAsync(LOCAL_TIMEOUT_MS + 100)
    emit('escape', { mode: 'abandon_late_result', token: 1 })
    provider.callbacks!.onFinal(finalResult('不要插'))
    await vi.advanceTimersByTimeAsync(100)
    await flush(60)

    expect(bridge.pasteText).not.toHaveBeenCalled()
    expect(store.history).toHaveLength(1)
    expect(store.history[0]).toMatchObject({ asrText: '不要插' })
  })
})

describe('RecorderOrchestrator 免持與中途出錯', () => {
  it('免持：按一下開始、期間的按住說話事件被忽略、再按一下結束並正常出字', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    await startedOrchestrator()
    emit('hands-free')
    await flush()
    expect(orch.getState()).toBe('recording')

    feedAudio(2)
    // 免持期間的 PTT 鬆開不能把錄音停掉
    emit('ptt-up')
    await flush()
    expect(orch.getState()).toBe('recording')

    await vi.advanceTimersByTimeAsync(600) // 過 500ms 冷卻
    emit('hands-free')
    await flush()
    expect(orch.getState()).toBe('processing')
    expect(provider.stop).toHaveBeenCalledTimes(1)

    provider.callbacks!.onFinal(finalResult('免提一句'))
    await vi.advanceTimersByTimeAsync(50)
    await flush(60)
    expect(bridge.pasteText).toHaveBeenCalledTimes(1)
    expect(store.history).toHaveLength(1)
  })

  it('錄音中途辨識引擎報錯：立刻報失敗，已經說的那段音訊存進歷史', async () => {
    await startedOrchestrator()
    emit('ptt-down')
    await flush()
    feedAudio(3)
    provider.callbacks!.onError('local engine crashed')
    await flush(60)

    expect(overlayStates()).toContain('failure')
    expect(store.history).toHaveLength(1)
    expect(store.history[0]).toMatchObject({ workMode: 'local', isEmpty: true, failReasonCode: 'provider_failed' })
    expect(store.history[0].audioFilePath).toMatch(/\.wav$/)
    expect(orch.getState()).toBe('idle')

    // 失敗收尾之後再鬆開，不能再發 stop
    emit('ptt-up')
    await flush()
    expect(provider.stop).not.toHaveBeenCalled()
  })
})

describe('RecorderOrchestrator 麥克風電平提醒', () => {
  function warnings(): string[] {
    return vi.mocked(bridge.updateOverlay).mock.calls
      .map((c) => (c[0] as { warning?: string }).warning)
      .filter((w): w is string => Boolean(w))
  }

  it('從開始就全是 0：2 秒後提示「未檢測到聲音」，停止時統計帶 peakAmplitude=0', async () => {
    await startedOrchestrator()
    emit('ptt-down')
    await flush()
    feedAudio(2.5, 0)
    expect(warnings()).toContain('overlay.warnNoSignal')
    expect(warnings()).not.toContain('overlay.warnLowVolume')

    emit('ptt-up')
    await flush()
    const stopOpts = provider.stop.mock.calls[0][0] as { audioStats?: { peakAmplitude: number; silenceRatio: number } }
    expect(stopOpts.audioStats).toMatchObject({ peakAmplitude: 0, silenceRatio: 1 })
  })

  it('有聲音但很小：只提示「請靠近麥克風」，不說「未檢測到聲音」', async () => {
    await startedOrchestrator()
    emit('ptt-down')
    await flush()
    feedAudio(2.5, 40)
    expect(warnings()).toContain('overlay.warnLowVolume')
    expect(warnings()).not.toContain('overlay.warnNoSignal')
  })

  it('正常說話後停頓：不報任何電平提醒', async () => {
    await startedOrchestrator()
    emit('ptt-down')
    await flush()
    feedAudio(1)
    feedAudio(1.5, 0)
    expect(warnings()).not.toContain('overlay.warnNoSignal')
  })

  it('系統報靜音且音訊確實全 0：紅色高警，3 秒後自動取消錄音，不存歷史', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const { invoke } = await import('@tauri-apps/api/core')
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === 'get_mic_mute_state' ? { matched: true, muted: true } : undefined)
    await startedOrchestrator()
    emit('ptt-down')
    await flush()
    expect(orch.getState()).toBe('recording')
    feedAudio(0.5, 0)
    expect(warnings()).toContain('overlay.warnMicMuted')

    await vi.advanceTimersByTimeAsync(3100)
    await flush(40)
    expect(orch.getState()).toBe('idle')
    expect(provider.cancel).toHaveBeenCalled()
    expect(store.history).toHaveLength(0)
    vi.mocked(invoke).mockImplementation(async () => undefined)
  })

  it('系統報靜音但音訊在流動：忽略這個標誌，不彈紅色高警', async () => {
    const { invoke } = await import('@tauri-apps/api/core')
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === 'get_mic_mute_state' ? { matched: true, muted: true } : undefined)
    await startedOrchestrator()
    emit('ptt-down')
    await flush()
    feedAudio(1)
    expect(warnings()).not.toContain('overlay.warnMicMuted')
    expect(orch.getState()).toBe('recording')
    vi.mocked(invoke).mockImplementation(async () => undefined)
  })
})

describe('RecorderOrchestrator 插入卡住與各模式超時', () => {
  const fake = () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.stubGlobal('window', globalThis)
  }
  afterEach(() => { vi.unstubAllGlobals() })

  it('插入一直不返回：15 秒後把文字交還給使用者（兜底卡片），回到空閒，能開始下一次', async () => {
    vi.mocked(bridge.pasteText).mockImplementationOnce(() => new Promise(() => {}))
    await startedOrchestrator()
    fake()
    await recordAndRelease(2)
    provider.callbacks!.onFinal(finalResult('卡住的這句'))
    await vi.advanceTimersByTimeAsync(100)
    expect(bridge.pasteText).toHaveBeenCalledTimes(1)
    expect(overlayStates()).not.toContain('fallback')

    await vi.advanceTimersByTimeAsync(15_100)
    expect(overlayStates()).toContain('fallback')
    const fallback = [...vi.mocked(bridge.presentOverlay).mock.calls, ...vi.mocked(bridge.updateOverlay).mock.calls]
      .map((c) => c[0] as Record<string, unknown>)
      .find((p) => p.state === 'fallback')
    expect(JSON.stringify(fallback)).toContain('卡住的這句')
    expect(orch.getState()).toBe('idle')
    expect(store.history).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(600)
    emit('ptt-down')
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(20)
      await flush(60)
    }
    if (orch.getState() !== 'recording') {
      const events = vi.mocked(addRuntimeEvent).mock.calls.slice(-8).map((c) => `${c[1]} ${c[2]} ${JSON.stringify(c[3] ?? '').slice(0, 200)}`)
      throw new Error(events.join(' | '))
    }
  })

  it.each([
    ['server', 16_000],
    ['local', 30_000],
    ['cloud_api', 31_000],
  ])('%s 模式 2 秒音訊的處理超時是 %i ms', async (mode, timeoutMs) => {
    provider.mode = mode
    await startedOrchestrator()
    fake()
    await recordAndRelease(2)
    await vi.advanceTimersByTimeAsync(timeoutMs - 200)
    expect(orch.getState()).toBe('processing')
    await vi.advanceTimersByTimeAsync(400)
    expect(orch.getState()).toBe('idle')
  })
})

describe('RecorderOrchestrator 開始錄音時出錯', () => {
  it('取上下文和路由那一段拋錯：報「開始錄音失敗」，鎖釋放，下一次能正常開始', async () => {
    const personalization = await import('../../personalization/store')
    const defaults = await import('../../personalization/defaults')
    // 統計資料格式壞掉時，提示詞路由會拋錯（2026-10 補測試時撞到的真實路徑）
    vi.mocked(personalization.getUserStats).mockResolvedValueOnce({} as never)
    await startedOrchestrator()

    emit('ptt-down')
    await flush(40)
    expect(orch.getState()).toBe('idle')
    expect(overlayStates()).toContain('error')

    vi.mocked(personalization.getUserStats).mockResolvedValue(defaults.createDefaultUserStats())
    await orch.refreshRuntimeSettings()
    emit('ptt-down')
    await flush(40)
    expect(orch.getState()).toBe('recording')
  })
})

describe('[自訂] 本機即時字幕', () => {
  const SPOKEN = '說到一半的內容'
  const payloads = () => vi.mocked(bridge.updateOverlay).mock.calls.map((call) => call[0] as Record<string, unknown>)

  async function recording(settings: Record<string, unknown>) {
    h.state.settings = settings
    await startedOrchestrator()
    emit('ptt-down')
    await flush()
    expect(orch.getState()).toBe('recording')
  }

  async function recordingWithTimers(localCaptionsEnabled: boolean) {
    await recording({ localCaptionsEnabled })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.stubGlobal('window', globalThis)
    feedAudio(2)
    emit('ptt-up')
    await flush()
    expect(orch.getState()).toBe('processing')
  }

  afterEach(() => { vi.unstubAllGlobals() })

  it.each<[string, Record<string, unknown>]>([
    ['新使用者', {}],
    ['以前開過雲端串流字幕的使用者', { streamingDisplayEnabled: true }],
    ['存檔的值不是布林', { localCaptionsEnabled: 'false' }],
  ])('%s預設不開，懸浮視窗也沒有字幕', async (_name, settings) => {
    await recording(settings)
    expect(provider.start.mock.calls[0][0]).not.toHaveProperty('localCaptions')
    feedAudio(1)
    expect(payloads().some((payload) => 'streaming' in payload || 'streamingText' in payload)).toBe(false)
  })

  it('不是本機模式時不開', async () => {
    provider.mode = 'server'
    await recording({ localCaptionsEnabled: true })
    expect(provider.start.mock.calls[0][0]).not.toHaveProperty('localCaptions')
  })

  it('開啟時從一開始就顯示氣泡；設定頁切換後從下一次錄音生效', async () => {
    await recording({ localCaptionsEnabled: true })
    expect(provider.start.mock.calls[0][0]).toMatchObject({ localCaptions: true })
    expect(payloads().find((payload) => payload.state === 'listening')).toMatchObject({ streaming: true })
    orch.setLocalCaptionsCache(false)
    feedAudio(2)
    emit('ptt-up')
    await flush()
    provider.callbacks!.onFinal(finalResult('第一次'))
    await flush(60)
    provider.callbacks!.onDone()
    await flush(60)
    emit('ptt-down')
    await flush()
    expect(provider.start).toHaveBeenCalledTimes(2)
    expect(provider.start.mock.calls[1][0]).not.toHaveProperty('localCaptions')
  })

  it('字幕只用來顯示：離開錄音後不再送出，貼上與歷史只有最終結果', async () => {
    vi.useFakeTimers()
    await recording({ localCaptionsEnabled: true, historyEnabled: true, audioRetentionEnabled: true })
    provider.callbacks!.onPartialASR(SPOKEN)
    vi.advanceTimersByTime(40)
    feedAudio(2)
    expect(JSON.stringify(payloads())).toContain(SPOKEN)

    emit('ptt-up')
    await flush()
    expect(orch.getState()).toBe('processing')
    vi.mocked(bridge.updateOverlay).mockClear()
    vi.mocked(bridge.presentOverlay).mockClear()
    // 晚到的字幕，以及麥克風提示 3 秒後的重新整理，都不能把內容帶回來
    provider.callbacks!.onPartialASR(SPOKEN)
    provider.callbacks!.onCaptionsLost()
    await vi.advanceTimersByTimeAsync(4000)
    provider.callbacks!.onFinal(finalResult('最終結果'))
    await flush(60)
    provider.callbacks!.onDone()
    await vi.advanceTimersByTimeAsync(4000)

    const shown = JSON.stringify([vi.mocked(bridge.updateOverlay).mock.calls, vi.mocked(bridge.presentOverlay).mock.calls])
    expect(shown).not.toContain(SPOKEN)
    expect(shown).not.toContain('streaming')
    expect(vi.mocked(bridge.pasteText).mock.calls.map((call) => call[0])).toEqual(['最終結果'])
    expect(store.history).toHaveLength(1)
    expect(JSON.stringify(store.history)).not.toContain(SPOKEN)
    expect(JSON.stringify(vi.mocked(addRuntimeEvent).mock.calls)).not.toContain(SPOKEN)
  })

  it('錄音中按 Esc：字幕跟著清掉', async () => {
    vi.useFakeTimers()
    await recording({ localCaptionsEnabled: true })
    provider.callbacks!.onPartialASR(SPOKEN)
    feedAudio(1)
    vi.mocked(bridge.updateOverlay).mockClear()
    vi.mocked(bridge.presentOverlay).mockClear()
    emit('escape', { mode: 'cancel_recording', token: 1 })
    await vi.advanceTimersByTimeAsync(4000)
    expect(provider.cancel).toHaveBeenCalled()
    expect(JSON.stringify([
      vi.mocked(bridge.updateOverlay).mock.calls, vi.mocked(bridge.presentOverlay).mock.calls,
    ])).not.toContain(SPOKEN)
  })

  it.each([[true, 10_200], [false, 0]])('字幕開啟為 %s 時，處理時限多 %d 毫秒，慢的機器仍有完整的辨識時間', async (on, extra) => {
    await recordingWithTimers(on)
    await vi.advanceTimersByTimeAsync(LOCAL_TIMEOUT_MS + extra - 200)
    expect(orch.getState()).toBe('processing')
    await vi.advanceTimersByTimeAsync(300)
    expect(orch.getState()).toBe('idle')
  })

  it('錄音途中字幕失效：收起氣泡，錄音照常進行', async () => {
    await recording({ localCaptionsEnabled: true })
    provider.callbacks!.onPartialASR(SPOKEN)
    provider.callbacks!.onCaptionsLost()
    expect(payloads().slice(-1)[0]).toMatchObject({ state: 'listening', streaming: false, streamingText: '' })
    expect(orch.getState()).toBe('recording')
    feedAudio(2)
    emit('ptt-up')
    await flush()
    expect(orch.getState()).toBe('processing')
    expect(provider.stop).toHaveBeenCalledTimes(1)
  })
})

describe('[自訂] 本機處理超過 2 分鐘，Esc 仍可取消', () => {
  const MODEL = 'sensevoice-small-gguf'
  /** 與 keyboard/mod.rs 的 set_escape_action_mode 相同：每次設定都從頭計時，過期就當作沒有接管。 */
  const NATIVE_TTL_MS: Record<string, number> = {
    cancel_recording: 11 * 60_000, cancel_processing: 2 * 60_000, dismiss_fallback: 30_000, abandon_late_result: 60_000,
  }
  let native = { mode: 'off', token: 0, until: 0 }
  let log: Array<[string, number]> = []
  let recognize: (text: string) => void
  let fail: (error: Error) => void

  beforeEach(() => {
    log = []
    native = { mode: 'off', token: 0, until: 0 }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    vi.stubGlobal('window', globalThis)
    vi.mocked(bridge.setEscapeActionMode).mockImplementation(async (mode, token = 0) => {
      log.push([mode, token])
      native = { mode, token, until: Date.now() + (NATIVE_TTL_MS[mode] ?? 0) }
    })
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'list_downloaded_models') return [{ id: MODEL, complete: true }]
      if (command === 'local_stream_open') return 7
      if (command === 'local_stream_feed') return true
      if (command === 'local_stream_finish') return new Promise(() => {})
      return undefined
    })
    vi.mocked(bridge.localTranscribeRaw).mockImplementation(() => new Promise((resolve, reject) => {
      recognize = (text) => resolve({ text, elapsed_ms: 5 } as never)
      fail = reject
    }))
    real.provider = new LocalProvider()
  })
  afterEach(() => {
    real.provider = null
    vi.unstubAllGlobals()
    vi.mocked(invoke).mockReset().mockResolvedValue(undefined)
    vi.mocked(bridge.setEscapeActionMode).mockReset().mockResolvedValue(undefined)
    vi.mocked(bridge.localTranscribeRaw).mockReset().mockResolvedValue({ text: '整段辨識', elapsed_ms: 5 } as never)
  })

  const active = () => (Date.now() <= native.until ? native.mode : 'off')
  /** 與原生端相同：接管還有效才送出事件。 */
  const pressEsc = () => {
    if (active() !== 'off') emit('escape', { mode: native.mode, token: native.token })
  }
  /** 錄滿 5 分鐘，處理時限是 135 秒；開了字幕再加 20 秒。 */
  async function processLongRecording(localCaptionsEnabled = false) {
    h.state.settings = { historyEnabled: true, audioRetentionEnabled: true, 'localAsr.modelId': MODEL, localCaptionsEnabled }
    await startedOrchestrator()
    await recordAndRelease(300)
    expect(orch.getState()).toBe('processing')
    log = []
  }

  it.each([[false, 134_000], [true, 154_000]])('快到處理時限時按 Esc（字幕 %s，%i 毫秒）：取消，之後不再接管', async (captions, waited) => {
    await processLongRecording(captions)
    await vi.advanceTimersByTimeAsync(waited)
    expect(active()).toBe('cancel_processing')
    pressEsc()
    await flush(60)
    expect(orch.getState()).toBe('idle')
    expect(active()).toBe('off')
    log = []
    recognize('不要貼上')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(bridge.pasteText).not.toHaveBeenCalled()
    expect(store.history).toHaveLength(0)
    // 只剩「已取消」收起時的解除
    expect(log.filter(([mode]) => mode !== 'off')).toEqual([])
    expect(active()).toBe('off')
  })

  it('辨識完成：貼上前就解除，之後不再續期', async () => {
    await processLongRecording()
    await vi.advanceTimersByTimeAsync(130_000)
    let whilePasting = ''
    vi.mocked(bridge.pasteText).mockImplementationOnce(async () => {
      whilePasting = active()
      return h.state.pasteResult as never
    })
    recognize('長錄音')
    await flush(60)
    expect(bridge.pasteText).toHaveBeenCalledTimes(1)
    expect(whilePasting).toBe('off')
    log = []
    await vi.advanceTimersByTimeAsync(300_000)
    expect(log).toEqual([])
    expect(active()).toBe('off')
  })

  it.each([
    ['逾時後等遲到結果', 'abandon_late_result', () => vi.advanceTimersByTimeAsync(135_500)],
    ['辨識失敗的卡片', 'dismiss_fallback', async () => { fail(new Error('engine crashed')); await flush(60) }],
  ])('%s：Esc 換成新的用途，續期不會蓋回來', async (_name, mode, leave) => {
    await processLongRecording()
    await leave()
    expect(active()).toBe(mode)
    log = []
    await vi.advanceTimersByTimeAsync(300_000)
    expect(log.map(([used]) => used)).not.toContain('cancel_processing')
  })

  it('取消後馬上錄下一次：續期不會蓋掉新的 token', async () => {
    await processLongRecording()
    await vi.advanceTimersByTimeAsync(125_000)
    const previous = native.token
    pressEsc()
    await flush(60)
    emit('ptt-down')
    await flush()
    expect(orch.getState()).toBe('recording')
    log = []
    await vi.advanceTimersByTimeAsync(60_000)
    expect(log).toEqual([])
    expect([native.mode, native.token]).toEqual(['cancel_recording', previous + 1])
  })
})

describe('[自訂] 開始錄音時模型還在載入', () => {
  const MODEL = 'sensevoice-small-gguf'
  let finishLoading: () => void
  let failLoading: (reason: Error) => void
  let loading: Promise<void>
  /** 依時間順序：提示音、靜音、恢復。 */
  let sounds: string[] = []
  const speakerMuted = () => sounds.lastIndexOf('mute') > sounds.lastIndexOf('restore')

  beforeEach(async () => {
    loading = Promise.resolve()
    sounds = []
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      currentTime = 0
      destination = {}
      suspend = async () => {}
      createOscillator = () => ({ connect() {}, frequency: {}, start: () => { sounds.push('tone') }, stop() {} })
      createGain = () => ({ connect() {}, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } })
    })
    vi.mocked(bridge.muteSystemOutput).mockImplementation(async () => { sounds.push('mute'); return true })
    vi.mocked(bridge.restoreSystemOutput).mockImplementation(async () => { sounds.push('restore'); return true })
    vi.mocked(bridge.localTranscribeRaw).mockClear()
    vi.mocked(startCapture).mockClear()
    vi.mocked(stopCapture).mockClear()
    vi.mocked(bridge.setEscapeActionMode).mockClear()
    vi.mocked(invoke).mockClear()
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'list_downloaded_models') return [{ id: MODEL, complete: true }]
      if (command === 'preload_local_model') return loading
      if (command === 'local_stream_open') return 7
      if (command === 'local_stream_feed') return true
      if (command === 'local_stream_finish') return { text: '字幕的最終結果', elapsed_ms: 5 }
      return undefined
    })
    real.provider = new LocalProvider()
  })

  afterEach(() => {
    real.provider = null
    vi.unstubAllGlobals()
    vi.mocked(invoke).mockReset().mockResolvedValue(undefined)
  })

  async function ready(settings: Record<string, unknown> = {}) {
    h.state.settings = { historyEnabled: true, audioRetentionEnabled: true, 'localAsr.modelId': MODEL, ...settings }
    await startedOrchestrator()
    vi.mocked(invoke).mockClear()
  }

  /** 按下快捷鍵，停在載入模型。麥克風已經開了。 */
  async function pressWhileLoading(key = 'ptt-down') {
    loading = new Promise((resolve, reject) => { finishLoading = resolve; failLoading = reject })
    const before = calls('preload_local_model').length
    emit(key)
    await flush()
    expect(calls('preload_local_model')).toHaveLength(before + 1)
    expect(lastPresented()).toBe('waiting')
    expect(h.state.data).not.toBeNull()
  }

  async function loaded() {
    finishLoading()
    await flush()
  }

  async function release() {
    emit('ptt-up')
    await flush(60)
  }

  const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command)
  const join = (chunks: ArrayBuffer[]) => new Int16Array(chunks.flatMap((chunk) => [...new Int16Array(chunk)]))
  const samplesOf = (pcm: Uint8Array) => new Int16Array(pcm.slice().buffer)
  const recognized = () => vi.mocked(bridge.localTranscribeRaw).mock.calls.map(([pcm]) => samplesOf(pcm))
  const archived = () => vi.mocked(saveRecordingAudio).mock.calls.map(([, chunks]) => join(chunks))
  /** 各段的音量不同，用取樣的絕對值看出是哪一段、有多長、順序對不對。 */
  const segments = (samples: Int16Array) => {
    const out: Array<[number, number]> = []
    for (const sample of samples) {
      const level = Math.abs(sample)
      const last = out[out.length - 1]
      if (last?.[0] === level) last[1] += 1 / 16000
      else out.push([level, 1 / 16000])
    }
    return out.map(([level, seconds]) => [level, Math.round(seconds * 100) / 100])
  }

  /** 麥克風關掉之後仍送來聲音：直接呼叫關掉前拿到的回呼，不靠假採集擋下。 */
  const lateAudio = () => {
    const { data, pcm } = h.state
    return (seconds: number, amplitude: number) => {
      const now = { data: h.state.data, pcm: h.state.pcm }
      Object.assign(h.state, { data, pcm })
      feedAudio(seconds, amplitude)
      Object.assign(h.state, now)
    }
  }
  /** 讓下一次開麥停在途中，由測試決定何時開好。 */
  const holdCapture = () => {
    const open = vi.mocked(startCapture).getMockImplementation()!
    let opened!: () => void
    vi.mocked(startCapture).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { opened = resolve })
      return open(...args)
    })
    return async () => { opened(); await flush() }
  }
  const escape = () => {
    const { calls } = vi.mocked(bridge.setEscapeActionMode).mock
    return calls[calls.length - 1]
  }
  /** 與原生端相同：有接管才會送出，帶的是接管時的 token。 */
  function pressEsc() {
    const [mode, token] = escape()
    expect(mode).toBe('cancel_recording')
    emit('escape', { mode, token })
  }
  const nothingKept = () => {
    expect(recognized()).toHaveLength(0)
    expect(calls('local_stream_open')).toHaveLength(0)
    expect(vi.mocked(bridge.pasteText)).not.toHaveBeenCalled()
    expect(saveRecordingAudio).not.toHaveBeenCalled()
    expect(store.history).toHaveLength(0)
    expect(orch.getState()).toBe('idle')
    expect(h.state.data).toBeNull()
    expect(escape()[0]).toBe('off')
  }

  it('載入時說 3 秒、之後再說 1 秒：4 秒都辨識，與存檔的錄音相同', async () => {
    await ready()
    await pressWhileLoading()
    feedAudio(3, 1000)
    await flush()
    await loaded()
    expect(orch.getState()).toBe('recording')
    feedAudio(1, 2000)
    await release()

    expect(recognized()).toHaveLength(1)
    expect(segments(recognized()[0])).toEqual([[1000, 3], [2000, 1]])
    expect(archived()).toEqual(recognized())
    expect(calls('local_stream_open')).toHaveLength(0)
    // 處理時限用的長度也是 4 秒
    expect(addRuntimeEvent).toHaveBeenCalledWith('info', 'recorder', 'Entered processing', expect.objectContaining({ audioSec: 4 }))
    expect(vi.mocked(bridge.pasteText).mock.calls.map(([text]) => text)).toEqual(['整段辨識'])
    expect(orch.getState()).toBe('idle')
  })

  it('開了字幕：先載回模型才開工作階段，推送的聲音與取樣數都包含載入期間', async () => {
    await ready({ localCaptionsEnabled: true })
    await pressWhileLoading()
    feedAudio(3, 1000)
    await flush()
    expect(calls('local_stream_open')).toHaveLength(0)
    await loaded()
    expect(calls('local_stream_open')).toHaveLength(1)
    feedAudio(1, 2000)
    await release()

    const fed = calls('local_stream_feed').map(([, body]) => (body as unknown as { audio: Uint8Array }).audio)
    const sent = join(fed.map((audio) => audio.slice().buffer))
    expect(segments(sent)).toEqual([[1000, 3], [2000, 1]])
    expect(archived()).toEqual([sent])
    expect(calls('local_stream_finish')[0][1]).toEqual({ sessionId: 7, samples: sent.length })
    expect(recognized()).toHaveLength(0)
    expect(vi.mocked(bridge.pasteText).mock.calls.map(([text]) => text)).toEqual(['字幕的最終結果'])
  })

  it.each([false, true])('載入中就放開（字幕 %s）：載入完才辨識一次', async (localCaptionsEnabled) => {
    await ready({ localCaptionsEnabled })
    await pressWhileLoading()
    feedAudio(3, 1000)
    await release()
    expect(recognized()).toHaveLength(0)
    expect(calls('local_stream_open')).toHaveLength(0)

    await loaded()
    await flush(60)
    expect(archived().map(segments)).toEqual([[[1000, 3]]])
    expect(vi.mocked(bridge.pasteText)).toHaveBeenCalledTimes(1)
    expect(recognized().length + calls('local_stream_finish').length).toBe(1)
    for (const samples of recognized()) expect(segments(samples)).toEqual([[1000, 3]])
    expect(orch.getState()).toBe('idle')
  })

  it('載入中就放開，而且不到 0.5 秒：照原本的規則略過', async () => {
    await ready()
    await pressWhileLoading()
    feedAudio(0.3)
    await release()
    await loaded()
    await flush(60)
    expect(recognized()).toHaveLength(0)
    expect(store.history).toHaveLength(0)
    expect(orch.getState()).toBe('idle')
  })

  it.each([false, true])('載入中 provider 被關掉（字幕 %s）：不辨識，也不開工作階段', async (localCaptionsEnabled) => {
    await ready({ localCaptionsEnabled })
    await pressWhileLoading()
    feedAudio(3)
    orch.cleanup()
    await loaded()
    await release()
    expect(recognized()).toHaveLength(0)
    expect(calls('local_stream_open')).toHaveLength(0)
    expect(vi.mocked(bridge.pasteText)).not.toHaveBeenCalled()
    expect(orch.getState()).toBe('idle')
  })

  it('載入完按 Esc：連同載入期間的聲音一起取消，字幕工作階段也關掉', async () => {
    await ready({ localCaptionsEnabled: true })
    await pressWhileLoading()
    feedAudio(3)
    await loaded()
    emit('escape', { mode: 'cancel_recording', token: 1 })
    await release()
    expect(calls('local_stream_cancel').map(([, args]) => args)).toEqual([{ sessionId: 7 }])
    expect(calls('local_stream_finish')).toHaveLength(0)
    expect(recognized()).toHaveLength(0)
    expect(vi.mocked(bridge.pasteText)).not.toHaveBeenCalled()
    expect(store.history).toHaveLength(0)
  })

  it('預載失敗：照樣補送，整段辨識一次', async () => {
    await ready()
    await pressWhileLoading()
    feedAudio(1, 1000)
    failLoading(new Error('load failed'))
    await flush()
    feedAudio(1, 2000)
    await release()
    expect(recognized().map(segments)).toEqual([[[1000, 1], [2000, 1]]])
  })

  it('連續兩次錄音：第二次只有自己的聲音', async () => {
    await ready()
    for (const [before, after] of [[1000, 1500], [2000, 2500]]) {
      vi.mocked(invoke).mockClear()
      await pressWhileLoading()
      feedAudio(1, before)
      await loaded()
      feedAudio(1, after)
      await release()
      expect(orch.getState()).toBe('idle')
    }
    expect(recognized().map(segments)).toEqual([[[1000, 1], [1500, 1]], [[2000, 1], [2500, 1]]])
    expect(archived()).toEqual(recognized())
  })

  it.each([false, true])('載入中放開後仍有聲音進來（字幕 %s）：辨識、存檔與時長都只到放開為止', async (localCaptionsEnabled) => {
    await ready({ localCaptionsEnabled })
    await pressWhileLoading()
    feedAudio(1.5, 1000)
    const late = lateAudio()
    emit('ptt-up')
    // 不等載入完，放開的當下就關，畫面也換成「正在完成上一段」
    expect(stopCapture).toHaveBeenCalledTimes(1)
    expect(overlayNow()).toMatchObject({ state: 'thinking', thinkingNote: 'finishing' })
    await flush()
    late(3.5, 2000)
    vi.mocked(bridge.presentOverlay).mockClear()
    vi.mocked(bridge.updateOverlay).mockClear()
    await loaded()
    late(1, 2000)
    await flush(60)
    // 載入完直接辨識：不閃過聆聽畫面、不響提示音，也不回到「等待中」
    expect(new Set(overlayStates())).toEqual(new Set(['thinking']))
    expect(overlayNow().thinkingNote).toBeUndefined()
    expect(sounds).toEqual([])

    const fed = calls('local_stream_feed').map(([, body]) => (body as unknown as { audio: Uint8Array }).audio.slice().buffer)
    expect(localCaptionsEnabled ? [segments(join(fed))] : recognized().map(segments)).toEqual([[[1000, 1.5]]])
    expect(archived().map(segments)).toEqual([[[1000, 1.5]]])
    expect(store.history).toHaveLength(1)
    expect(store.history[0].durationSec).toBeGreaterThanOrEqual(1.5)
    expect(store.history[0].durationSec).toBeLessThan(1.8)
    expect(startCapture).toHaveBeenCalledTimes(1)
    expect(escape()[0]).toBe('off')
  })

  describe('放開時麥克風還沒開好', () => {
    let opened: () => Promise<void>
    let failed: (error: Error) => Promise<void>
    beforeEach(async () => {
      await ready({ muteSystemAudioWhileRecording: true })
      loading = new Promise((resolve) => { finishLoading = resolve })
      const open = vi.mocked(startCapture).getMockImplementation()!
      let settle!: { resolve: () => void; reject: (error: Error) => void }
      vi.mocked(startCapture).mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve, reject) => { settle = { resolve, reject } })
        const result = await open(...args)
        feedAudio(1, 2000) // 實際上 startCapture 返回前就會開始送聲音
        return result
      })
      opened = async () => { settle.resolve(); await flush() }
      failed = async (error) => { settle.reject(error); await flush() }
      emit('ptt-down')
      await flush()
      expect(startCapture).toHaveBeenCalledTimes(1)
    })
    const denied = () => new DOMException('The request is not allowed by the user agent.', 'NotAllowedError')

    it('開好：立刻關，不收聲音也不等模型，依太短處理', async () => {
      await release()
      // 開到一半也當下就關，不等它開好
      expect(stopCapture).toHaveBeenCalled()
      expect(overlayNow()).toMatchObject({ state: 'thinking', thinkingNote: 'finishing' })
      vi.mocked(bridge.hideOverlay).mockClear()
      await opened()
      nothingKept()
      expect(bridge.hideOverlay).toHaveBeenCalled()
      await loaded()
      nothingKept()
      expect(overlayStates()).not.toContain('error')
      expect(sounds).toEqual([])
      // 下一次照常
      loading = Promise.resolve()
      emit('ptt-down')
      await flush()
      expect(orch.getState()).toBe('recording')
    })

    it.each([true, false])('開不起來（先放開 %s）：顯示麥克風無法使用，不等模型', async (releasedFirst) => {
      if (releasedFirst) await release()
      await failed(denied())
      expect(overlayNow()).toMatchObject({ state: 'error', errorMessage: 'recorder.microphoneUnavailable' })
      nothingKept()
      await loaded()
      await release()
      nothingKept()
      expect(overlayNow()).toMatchObject({ state: 'error' })
      expect(sounds).toEqual([])
    })

    it.each([true, false])('按 Esc 取消後（先放開 %s）：不論開好或失敗，都不再有動作或錯誤', async (fails) => {
      await release()
      pressEsc()
      expect(overlayNow()).toMatchObject({ toastText: 'overlay.toastCanceled' })
      if (fails) await failed(denied())
      else await opened()
      await loaded()
      nothingKept()
      expect(overlayNow()).toMatchObject({ toastText: 'overlay.toastCanceled' })
      expect(sounds).toEqual([])
    })

    it('按 Esc 後馬上再按、又放開：這一次還在排隊，不開麥克風，當下就結束', async () => {
      pressEsc()
      emit('ptt-up')
      emit('ptt-down')
      await flush()
      expect(escape()[0]).toBe('cancel_recording')
      vi.mocked(bridge.hideOverlay).mockClear()
      emit('ptt-up')
      expect(bridge.hideOverlay).toHaveBeenCalled()
      expect(escape()[0]).toBe('off')
      await failed(denied())
      await loaded()
      nothingKept()
      expect(startCapture).toHaveBeenCalledTimes(1)
      expect(overlayStates()).not.toContain('error')
      // 前一次處理完，第三次照常
      loading = Promise.resolve()
      emit('ptt-down')
      await flush()
      expect(startCapture).toHaveBeenCalledTimes(2)
      expect(orch.getState()).toBe('recording')
    })

    it('放開後又按：不開新的一次，提示不變，結果出來後才能再錄', async () => {
      await release()
      emit('ptt-down')
      await release()
      expect(overlayNow()).toMatchObject({ thinkingNote: 'finishing' })
      await opened()
      nothingKept()
      expect(startCapture).toHaveBeenCalledTimes(1)
      await loaded()
      loading = Promise.resolve()
      emit('ptt-down')
      await flush()
      expect(orch.getState()).toBe('recording')
    })
  })

  describe('開麥途中離開（真的 audio.ts）', () => {
    interface Mic { live: boolean; device: unknown; answer: () => Promise<void>; deny: () => Promise<void> }
    let mics: Mic[]
    let contexts: Array<{ closed: boolean; load: () => void }>
    let script: { onaudioprocess: null | ((event: unknown) => void) } | null
    let holdWorklet: boolean
    let devices: Array<Record<string, string>>
    const fakeStart = vi.mocked(startCapture).getMockImplementation()!
    const fakeStop = vi.mocked(stopCapture).getMockImplementation()!
    const live = () => mics.map((mic) => mic.live)

    beforeEach(async () => {
      const audio = await vi.importActual<typeof import('../../audio')>('../../audio')
      vi.mocked(startCapture).mockImplementation(audio.startCapture)
      vi.mocked(stopCapture).mockImplementation(audio.stopCapture)
      h.state.data = null
      mics = []
      contexts = []
      script = null
      holdWorklet = true
      devices = []
      vi.stubGlobal('navigator', { mediaDevices: {
        enumerateDevices: async () => devices,
        getUserMedia: ({ audio: wanted }: { audio: { deviceId?: { exact: string } } }) => new Promise((resolve, reject) => {
          const mic: Mic = {
            live: false,
            device: wanted.deviceId?.exact,
            answer: async () => {
              mic.live = true
              const track = { label: 'Mic', getSettings: () => ({ deviceId: 'mic' }), stop: () => { mic.live = false } }
              resolve({ getAudioTracks: () => [track], getTracks: () => [track] })
              await flush()
            },
            deny: async () => { reject(new DOMException('denied', 'NotAllowedError')); await flush() },
          }
          mics.push(mic)
        }),
      } })
      vi.stubGlobal('window', { AudioContext: class {
        state = 'running'
        sampleRate = 16000
        destination = {}
        closed = false
        load = () => {}
        audioWorklet = { addModule: () => holdWorklet ? new Promise<void>((resolve) => { this.load = resolve }) : Promise.resolve() }
        constructor() { contexts.push(this) }
        createMediaStreamSource = () => ({ connect() {}, disconnect() {} })
        createScriptProcessor = () => (script = { onaudioprocess: null, ...{ connect() {}, disconnect() {} } })
        close = async () => { this.closed = true }
      } })
      vi.stubGlobal('AudioWorkletNode', class extends EventTarget { port = { onmessage: null }; disconnect() {} })
      await ready({ muteSystemAudioWhileRecording: true })
      loading = new Promise((resolve) => { finishLoading = resolve })
    })

    afterEach(() => {
      orch.cleanup()
      vi.mocked(startCapture).mockImplementation(fakeStart)
      vi.mocked(stopCapture).mockImplementation(fakeStop)
    })

    async function press() {
      emit('ptt-down')
      await flush()
    }
    const silent = () => {
      nothingKept()
      expect(overlayStates()).not.toContain('error')
      expect(sounds).toEqual([])
      expect(contexts.every((ctx) => ctx.closed)).toBe(true)
    }
    const leaving: Array<[string, () => void]> = [
      ['放開', () => emit('ptt-up')],
      ['Esc', () => pressEsc()],
      ['關閉服務', () => orch.cleanup()],
    ]

    it.each(leaving)('AudioWorklet 載入中%s：麥克風當下關閉，可以馬上再錄', async (name, leave) => {
      await press()
      await mics[0].answer()
      expect(live()).toEqual([true])
      leave()
      expect(live()).toEqual([false])
      await flush()
      silent()
      emit('ptt-up')
      holdWorklet = false
      if (name === '關閉服務') await press() // 服務已斷開，第一次按下只會重新連線
      await press()
      expect(mics).toHaveLength(2)
      await mics[1].answer()
      contexts[0].load()
      await loaded()
      expect(live()).toEqual([false, true])
      expect(orch.getState()).toBe('recording')
    })

    it.each(leaving)('詢問權限時%s，之後才同意：一開就關，不做後續設定', async (_name, leave) => {
      await press()
      leave()
      await flush()
      await mics[0].answer()
      expect(live()).toEqual([false])
      expect(contexts).toHaveLength(0)
      await loaded()
      silent()
    })

    it('詢問權限時放開、又按放一次，之後被拒：仍顯示麥克風無法使用', async () => {
      await press()
      emit('ptt-up')
      await flush()
      await press()
      emit('ptt-up')
      await flush()
      await mics[0].deny()
      expect(overlayNow()).toMatchObject({ state: 'error', errorMessage: 'recorder.microphoneUnavailable' })
      expect(mics).toHaveLength(1)
      nothingKept()
    })

    it('詢問權限時按 Esc 再錄：回答之後才開下一次，前一次不會關掉它', async () => {
      holdWorklet = false
      await press()
      pressEsc()
      emit('ptt-up')
      await press()
      expect(mics).toHaveLength(1)
      await mics[0].answer()
      expect(mics).toHaveLength(2)
      await mics[1].answer()
      await loaded()
      expect(live()).toEqual([false, true])
      expect(orch.getState()).toBe('recording')
    })

    it('正在挑麥克風時關閉服務：完全不開', async () => {
      const invokeNow = vi.mocked(invoke).getMockImplementation()!
      let listed!: (endpoints: unknown[]) => void
      vi.mocked(invoke).mockImplementation(async (command, args) => command === 'list_capture_endpoints'
        ? new Promise((resolve) => { listed = resolve })
        : invokeNow(command, args))
      await press()
      orch.cleanup()
      listed([])
      await loaded()
      expect(mics).toHaveLength(0)
      expect(sounds).toEqual([])
      // 沒有放開的事件也能再錄：第一次按下重新連線，第二次開始
      vi.mocked(invoke).mockImplementation(invokeNow)
      await press()
      await press()
      expect(mics).toHaveLength(1)
    })

    it('AudioWorklet 卡住、備援已收到 1 秒聲音時放開：當下關閉，那 1 秒照常辨識', async () => {
      vi.useFakeTimers()
      await press()
      await mics[0].answer()
      await vi.advanceTimersByTimeAsync(1600)
      const pcm = new Float32Array(4000).fill(1000 / 32767)
      for (let i = 0; i < 4; i++) script!.onaudioprocess!({ inputBuffer: { getChannelData: () => pcm } })
      emit('ptt-up')
      expect(live()).toEqual([false])
      expect(script!.onaudioprocess).toBeNull()
      await flush()
      expect(overlayNow()).toMatchObject({ state: 'thinking', thinkingNote: 'finishing' })
      await loaded()
      await flush(60)
      expect(recognized()).toHaveLength(1)
      expect(recognized()[0]).toHaveLength(16000)
      expect(store.history).toHaveLength(1)
      expect(sounds).toEqual([])
    })

    it.each([true, false])('改用真實麥克風重開的途中離開（放開 %s）：兩次的麥克風都關掉，不顯示錯誤', async (releases) => {
      const cable = 'CABLE Output (VB-Audio Virtual Cable)'
      const invokeNow = vi.mocked(invoke).getMockImplementation()!
      vi.mocked(invoke).mockImplementation(async (command, args) => command === 'list_capture_endpoints'
        ? [
          { name: cable, enumerator: 'ROOT', isVirtual: true, isDefault: true, isDefaultCommunications: true },
          { name: 'Built-in Microphone', enumerator: 'USB', isVirtual: false, isDefault: false, isDefaultCommunications: false },
        ]
        : invokeNow(command, args))
      await press()
      // 開著麥克風才看得到裝置名稱，這時才知道要換
      devices = [
        { kind: 'audioinput', deviceId: 'default', groupId: 'g1', label: `Default - ${cable}` },
        { kind: 'audioinput', deviceId: 'cable', groupId: 'g1', label: cable },
        { kind: 'audioinput', deviceId: 'real', groupId: 'g2', label: 'Built-in Microphone' },
      ]
      holdWorklet = false
      await mics[0].answer()
      expect(mics.map((mic) => mic.device)).toEqual([undefined, 'real'])
      holdWorklet = true
      await mics[1].answer()
      expect(live()).toEqual([false, true])
      if (releases) emit('ptt-up')
      else pressEsc()
      expect(live()).toEqual([false, false])
      await flush()
      silent()
      await loaded()
      silent()
    })
  })

  describe('錄音時靜音系統聲音', () => {
    const MUTE = { muteSystemAudioWhileRecording: true }
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
      vi.advanceTimersByTime(1000)
    })
    const later = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flush() }

    it('麥克風一開好就先響提示音，響完才靜音，不等模型；載入完不再響也不再排', async () => {
      await ready(MUTE)
      await pressWhileLoading()
      expect(sounds).toEqual(['tone'])
      await later(200) // 提示音長 150 毫秒
      expect(sounds).toEqual(['tone'])
      await later(60)
      expect(sounds).toEqual(['tone', 'mute'])
      feedAudio(1)
      await loaded()
      expect(orch.getState()).toBe('recording')
      await later(1000)
      expect(sounds).toEqual(['tone', 'mute'])
      await release()
      expect(sounds).toEqual(['tone', 'mute', 'restore'])
    })

    it('載入在提示音響完之前就好了：照樣只靜音一次', async () => {
      await ready(MUTE)
      await pressWhileLoading()
      await later(100)
      await loaded()
      await later(160)
      expect(sounds).toEqual(['tone', 'mute'])
      await later(1000)
      expect(sounds).toEqual(['tone', 'mute'])
    })

    describe.each([['已經靜音', 300], ['還沒靜音', 100]])('%s時離開', (_name, waited) => {
      it.each<[string, () => void]>([
        ['放開', () => { feedAudio(1); emit('ptt-up') }],
        ['太短', () => { feedAudio(0.2); emit('ptt-up') }],
        ['Esc', () => { feedAudio(1); pressEsc() }],
        ['清理', () => { feedAudio(1); orch.cleanup() }],
      ])('%s：當下恢復，載入完也不再靜音或響提示音', async (_exit, leave) => {
        await ready(MUTE)
        await pressWhileLoading()
        await later(waited)
        expect(speakerMuted()).toBe(waited > 250)
        leave()
        expect(speakerMuted()).toBe(false)
        const before = [...sounds]
        await later(1000)
        await loaded()
        await later(1000)
        expect(sounds).toEqual(before)
        expect(sounds.filter((sound) => sound === 'tone')).toHaveLength(1)
      })

      it('模型不見了，開始不了：恢復', async () => {
        await ready(MUTE)
        const invokeNow = vi.mocked(invoke).getMockImplementation()!
        let listed!: (models: unknown[]) => void
        vi.mocked(invoke).mockImplementation(async (command, args) => command === 'list_downloaded_models'
          ? new Promise((resolve) => { listed = resolve })
          : invokeNow(command, args))
        emit('ptt-down')
        await later(waited)
        expect(speakerMuted()).toBe(waited > 250)
        listed([])
        await flush()
        expect(overlayNow()).toMatchObject({ state: 'error', errorMessage: 'recorder.startFailed' })
        expect(speakerMuted()).toBe(false)
        await later(1000)
        expect(speakerMuted()).toBe(false)
      })
    })

    it('取消後馬上再錄：前一次載入完不會解除這一次的靜音，前一次晚到的失敗也不影響恢復', async () => {
      await ready(MUTE)
      let rejectFirst!: (error: Error) => void
      vi.mocked(bridge.muteSystemOutput).mockImplementationOnce(() => {
        sounds.push('mute')
        return new Promise((_resolve, reject) => { rejectFirst = reject })
      })
      await pressWhileLoading()
      await later(300)
      feedAudio(1)
      const finishFirst = finishLoading
      pressEsc()
      emit('ptt-up')
      expect(speakerMuted()).toBe(false)
      await pressWhileLoading()
      await later(300)
      expect(speakerMuted()).toBe(true)
      finishFirst()
      rejectFirst(new Error('late'))
      await later(1000)
      expect(speakerMuted()).toBe(true)
      feedAudio(1)
      await loaded()
      expect(speakerMuted()).toBe(true)
      await release()
      expect(speakerMuted()).toBe(false)
      expect(sounds).toEqual(['tone', 'mute', 'restore', 'tone', 'mute', 'restore'])
    })

    it('設定關閉：提示音照舊等錄音開始才響，不靜音', async () => {
      await ready(MUTE)
      await pressWhileLoading()
      pressEsc()
      emit('ptt-up')
      h.state.settings.muteSystemAudioWhileRecording = false
      await orch.refreshRuntimeSettings()
      sounds = []
      await pressWhileLoading()
      await later(1000)
      expect(sounds).toEqual([])
      await loaded()
      await later(1000)
      expect(sounds).toEqual(['tone'])
    })

    it('伺服器模式：照舊等錄音開始才響提示音，之後才靜音', async () => {
      real.provider = null
      provider.mode = 'server'
      h.state.settings = MUTE
      await startedOrchestrator()
      let connected!: () => void
      provider.connect.mockImplementation((cbs) => {
        provider.callbacks = cbs
        return new Promise<void>((resolve) => { connected = resolve })
      })
      emit('ptt-down')
      await later(1000)
      expect(sounds).toEqual([])
      connected()
      await later(200)
      expect(sounds).toEqual(['tone'])
      await later(100)
      expect(sounds).toEqual(['tone', 'mute'])
    })
  })

  it('等待時就知道開的是虛擬音效卡：沒聲音的提醒直接說出來', async () => {
    await ready({ selectedMic: 'v1' })
    const invokeNow = vi.mocked(invoke).getMockImplementation()!
    vi.mocked(invoke).mockImplementation(async (command, args) => command === 'list_capture_endpoints'
      ? [{ enumerator: '', isDefaultCommunications: false, name: 'BlackHole 2ch', isVirtual: true, isDefault: false }]
      : invokeNow(command, args))
    const open = vi.mocked(startCapture).getMockImplementation()!
    vi.mocked(startCapture).mockImplementationOnce(async (...args) => ({
      ...await open(...args), label: 'BlackHole 2ch', deviceId: 'v1',
      devices: [{ deviceId: 'v1', groupId: 'g1', label: 'BlackHole 2ch' }],
    }))
    await pressWhileLoading()
    feedAudio(2.5, 0)
    expect(vi.mocked(bridge.updateOverlay).mock.calls.map(([payload]) => (payload as { warning?: string }).warning))
      .toContain('overlay.warnNoSignalVirtual')
  })

  it.each([[false, 2], [true, 1]])('開好才發現是虛擬麥克風，要換一支重開（這時放開 %s）：共開 %s 次', async (releasedNow, times) => {
    await ready({ muteSystemAudioWhileRecording: true })
    const invokeNow = vi.mocked(invoke).getMockImplementation()!
    const endpoint = { enumerator: '', isDefaultCommunications: false }
    vi.mocked(invoke).mockImplementation(async (command, args) => command === 'list_capture_endpoints'
      ? [
        { ...endpoint, name: 'BlackHole 2ch', isVirtual: true, isDefault: true },
        { ...endpoint, name: 'Real Mic', isVirtual: false, isDefault: false },
      ]
      : invokeNow(command, args))
    const open = vi.mocked(startCapture).getMockImplementation()!
    vi.mocked(startCapture).mockImplementationOnce(async (...args) => {
      const result = await open(...args)
      feedAudio(1, 1000)
      if (releasedNow) emit('ptt-up')
      return { ...result, devices: [
        { deviceId: 'v1', groupId: 'g1', label: 'BlackHole 2ch' },
        { deviceId: 'r1', groupId: 'g2', label: 'Real Mic' },
      ] }
    })
    loading = new Promise((resolve) => { finishLoading = resolve })
    emit('ptt-down')
    await flush()
    expect(startCapture).toHaveBeenCalledTimes(times)
    if (releasedNow) expect(h.state.data).toBeNull()
    expect(sounds).toEqual(releasedNow ? [] : ['tone'])
    await loaded()
    await release()
    expect(overlayStates()).not.toContain('error')
    expect(recognized().map(segments)).toEqual([[[1000, 1]]])
  })

  it.each([
    ['預載失敗仍可辨識', false],
    ['模型不見了，開始不了', true],
  ])('放開後載入失敗（%s）', async (_name, missing) => {
    await ready()
    let listed!: (models: unknown[]) => void
    if (missing) {
      const invokeNow = vi.mocked(invoke).getMockImplementation()!
      vi.mocked(invoke).mockImplementation(async (command, args) => command === 'list_downloaded_models'
        ? new Promise((resolve) => { listed = resolve })
        : invokeNow(command, args))
      emit('ptt-down')
      await flush()
    } else await pressWhileLoading()
    feedAudio(1.5, 1000)
    const late = lateAudio()
    await release()
    late(2, 2000)
    if (missing) listed([])
    else failLoading(new Error('load failed'))
    await flush(60)
    if (missing) {
      expect(lastPresented()).toBe('error')
      nothingKept()
    } else expect(recognized().map(segments)).toEqual([[[1000, 1.5]]])
    expect(h.state.data).toBeNull()
    expect(orch.getState()).toBe('idle')
    expect(escape()[0]).toBe('off')
  })

  it.each([
    ['ptt-down', false], ['ptt-down', true], ['hands-free', false], ['hands-free', true],
  ] as const)('「等待中」按 Esc（%s，字幕 %s）：麥克風立刻關，載入完與之後放開都不再有動作', async (key, localCaptionsEnabled) => {
    await ready({ localCaptionsEnabled })
    await pressWhileLoading(key)
    feedAudio(2, 1000)
    const late = lateAudio()
    pressEsc()
    expect(h.state.data).toBeNull()
    expect(escape()[0]).toBe('off')
    expect(vi.mocked(bridge.presentOverlay)).toHaveBeenLastCalledWith(expect.objectContaining({ toastText: 'overlay.toastCanceled' }))
    late(1, 2000)
    await loaded()
    await release()
    nothingKept()
  })

  describe.each(['hands-free', 'ptt-toggle'])('「等待中」再按一次就結束（%s）', (key) => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
      vi.advanceTimersByTime(1000)
    })
    /** 過了 500ms 的冷卻才算使用者的另一次按鍵。 */
    const pressAgain = async (event = key) => {
      await vi.advanceTimersByTimeAsync(600)
      emit(event)
      await flush()
    }

    it('之後的聲音不收，載入中按第三次也不會重新開始或辨識兩次', async () => {
      await ready()
      await pressWhileLoading(key)
      feedAudio(2, 1000)
      const late = lateAudio()
      await pressAgain()
      expect(stopCapture).toHaveBeenCalledTimes(1)
      late(2, 2000)
      await pressAgain()
      late(1, 2000)
      expect(startCapture).toHaveBeenCalledTimes(1)
      await loaded()
      late(1, 2000)
      await flush(60)
      expect(recognized().map(segments)).toEqual([[[1000, 2]]])
      expect(archived()).toEqual(recognized())
      expect(store.history).toMatchObject([{ durationSec: 2 }])
      expect(orch.getState()).toBe('idle')

      // 之後照常：按一次開始，再按一次結束
      await pressAgain()
      expect(orch.getState()).toBe('recording')
      feedAudio(1, 3000)
      await pressAgain()
      await flush(60)
      expect(recognized().map(segments)).toEqual([[[1000, 2]], [[3000, 1]]])
    })

    it('不到 0.5 秒就結束：當下取消，第三次按下是新的錄音', async () => {
      await ready()
      await pressWhileLoading(key)
      feedAudio(0.3, 1000)
      await pressAgain()
      nothingKept()
      await vi.advanceTimersByTimeAsync(600)
      await pressWhileLoading(key)
      feedAudio(1, 2000)
      await loaded()
      await pressAgain()
      await flush(60)
      expect(recognized().map(segments)).toEqual([[[2000, 1]]])
    })

    it('同一次按鍵重複送來的事件不算結束', async () => {
      await ready()
      await pressWhileLoading(key)
      feedAudio(1, 1000)
      emit(key)
      await vi.advanceTimersByTimeAsync(400)
      emit(key)
      await flush()
      expect(h.state.data).not.toBeNull()
      await loaded()
      expect(orch.getState()).toBe('recording')
    })
  })

  it('「等待中」從按住說話改成免持：不算結束，放開後繼續錄', async () => {
    await ready()
    await pressWhileLoading()
    feedAudio(1, 1000)
    emit('hands-free')
    await release()
    expect(h.state.data).not.toBeNull()
    feedAudio(1, 2000)
    await loaded()
    expect(orch.getState()).toBe('recording')
    expect(segments(join(h.state.data ? orch['run'].recordedChunks : []))).toEqual([[1000, 1], [2000, 1]])
  })

  it('載入中放開之後，仍可按 Esc 取消', async () => {
    await ready()
    await pressWhileLoading()
    feedAudio(2)
    await release()
    pressEsc()
    await loaded()
    await flush(60)
    nothingKept()
  })

  it('按 Esc 後立刻再按一次：前一次載入完不會關掉這一次的麥克風，聲音也不混入', async () => {
    await ready()
    await pressWhileLoading()
    feedAudio(1, 1000)
    const late = lateAudio()
    const finishFirst = finishLoading
    pressEsc()
    emit('ptt-up')
    await pressWhileLoading()
    feedAudio(1, 2000)
    late(1, 1000)
    finishFirst()
    await flush()
    expect(h.state.data).not.toBeNull()
    expect(orch.getState()).toBe('idle')
    feedAudio(1, 2500)
    await loaded()
    expect(orch.getState()).toBe('recording')
    feedAudio(1, 3000)
    await release()
    expect(recognized().map(segments)).toEqual([[[2000, 1], [2500, 1], [3000, 1]]])
    expect(archived()).toEqual(recognized())
    expect(store.history).toHaveLength(1)
  })

  it('按 Esc 時麥克風還在開：等它開好並關掉，才開下一次的', async () => {
    await ready({ muteSystemAudioWhileRecording: true })
    loading = new Promise((resolve) => { finishLoading = resolve })
    const opened = holdCapture()
    emit('ptt-down')
    await flush()
    pressEsc()
    emit('ptt-up')
    emit('ptt-down')
    await flush()
    expect(startCapture).toHaveBeenCalledTimes(1)
    await opened()
    expect(startCapture).toHaveBeenCalledTimes(2)
    expect(vi.mocked(stopCapture).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(startCapture).mock.invocationCallOrder[1])
    expect(sounds).toEqual(['tone']) // 只有這一次的
    expect(h.state.data).not.toBeNull()
    feedAudio(1, 2000)
    await loaded()
    await release()
    expect(recognized().map(segments)).toEqual([[[2000, 1]]])
  })

  it('按 Esc 時正在挑麥克風：前一次不再開，也不會關掉下一次的', async () => {
    await ready()
    const invokeNow = vi.mocked(invoke).getMockImplementation()!
    let listed: ((endpoints: unknown[]) => void) | undefined
    vi.mocked(invoke).mockImplementation(async (command, args) => command === 'list_capture_endpoints' && !listed
      ? new Promise((resolve) => { listed = resolve })
      : invokeNow(command, args))
    loading = new Promise((resolve) => { finishLoading = resolve })
    emit('ptt-down')
    await flush()
    pressEsc()
    emit('ptt-up')
    emit('ptt-down')
    await flush()
    expect(startCapture).not.toHaveBeenCalled()
    listed!([])
    await flush()
    expect(startCapture).toHaveBeenCalledTimes(1)
    expect(h.state.data).not.toBeNull()
    feedAudio(1, 2000)
    await loaded()
    await release()
    expect(recognized().map(segments)).toEqual([[[2000, 1]]])
  })

  it.each([false, true])('取錄音情境時按 Esc 再按一次（查詢失敗 %s）：晚到的結果不影響新的一次', async (fails) => {
    await ready()
    let settle!: () => void
    vi.mocked(bridge.getRecordingContext).mockImplementationOnce(() => new Promise((resolve, reject) => {
      settle = () => fails ? reject(new Error('late')) : resolve({
        appContext: { processName: 'old.exe', windowTitle: 'Old', reason: 'test' },
        probe: { ...h.state.probe, hwnd: '999', focusHwnd: '999' },
      } as never)
    }))
    emit('ptt-down')
    await flush()
    pressEsc()
    emit('ptt-up')
    await pressWhileLoading()
    feedAudio(1, 2000)
    settle()
    await flush()
    expect(startCapture).toHaveBeenCalledTimes(1)
    await loaded()
    await release()
    expect(recognized().map(segments)).toEqual([[[2000, 1]]])
    expect(vi.mocked(bridge.pasteText).mock.calls.map(([, target]) => target)).toEqual(['100'])
  })

  it('Esc 的接管：錄音開始時沿用同一個 token，太短與正常結束後都解除', async () => {
    await ready()
    await pressWhileLoading()
    const waiting = escape()
    await loaded()
    expect(escape()).toEqual(waiting)
    feedAudio(1)
    await release()
    expect(escape()[0]).toBe('off')

    await pressWhileLoading()
    expect(escape()).toEqual(['cancel_recording', Number(waiting[1]) + 1])
    feedAudio(0.3)
    emit('ptt-up')
    expect(escape()[0]).toBe('off')
    expect(orch.getState()).toBe('idle')
    await loaded()
    expect(recognized()).toHaveLength(1)
  })

  it.each(['AI 整理', '潤飾模式'])('「等待中」切換%s：不顯示提示，Esc 仍可取消', async (kind) => {
    await ready()
    await pressWhileLoading()
    if (kind === 'AI 整理') orch.showAiEnabledToast(true)
    else {
      orch.setPromptPresetsCache([{ id: 'other', name: 'Other', prompt: '' } as never])
      await orch['handlePresetSwitch']('other')
      expect(orch['settings'].activePresetId).toBe('other')
    }
    expect(lastPresented()).toBe('waiting')
    pressEsc()
    await loaded()
    nothingKept()
  })

  it('放開後還在載入時又按下：忽略，不影響前一次的結果', async () => {
    await ready()
    await pressWhileLoading()
    feedAudio(1, 1000)
    await release()
    const finishing = expect.objectContaining({ state: 'thinking', thinkingNote: 'finishing' })
    expect(overlayNow()).toEqual(finishing)
    emit('ptt-down')
    await flush()
    expect(startCapture).toHaveBeenCalledTimes(1)
    expect(overlayNow()).toEqual(finishing)
    await release()
    expect(overlayNow()).toEqual(finishing)
    await loaded()
    await flush(60)
    expect(recognized().map(segments)).toEqual([[[1000, 1]]])
    // 下一次照常，上一次的「已放開」不會留下來
    await pressWhileLoading()
    feedAudio(1, 2000)
    await loaded()
    feedAudio(1, 3000)
    await release()
    expect(recognized().map(segments)).toEqual([[[1000, 1]], [[2000, 1], [3000, 1]]])
  })

  describe('時長', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
      vi.advanceTimersByTime(1000)
    })

    it('畫面計時與歷史都包含補送的 3 秒', async () => {
      await ready()
      await pressWhileLoading()
      feedAudio(3)
      await vi.advanceTimersByTimeAsync(5000)
      vi.mocked(bridge.updateOverlay).mockClear()
      await loaded()
      expect(vi.mocked(bridge.updateOverlay).mock.calls[0][0]).toMatchObject({ state: 'listening', elapsedSec: 3 })
      await vi.advanceTimersByTimeAsync(1000)
      feedAudio(1)
      await release()
      expect(store.history).toMatchObject([{ durationSec: 4 }])
    })

    it('載入中放開：時長是放開前的 2 秒，不含等待載入的時間', async () => {
      await ready()
      await pressWhileLoading()
      feedAudio(2)
      await release()
      await vi.advanceTimersByTimeAsync(5000)
      await loaded()
      await flush(60)
      expect(store.history).toMatchObject([{ durationSec: 2 }])
    })

    it('沒有補送時，時長與原來相同', async () => {
      await ready()
      emit('ptt-down')
      await flush()
      expect(orch.getState()).toBe('recording')
      await vi.advanceTimersByTimeAsync(2000)
      feedAudio(2)
      await release()
      expect(store.history).toMatchObject([{ durationSec: 2 }])
    })

    it.each([[60, 240], [270, 30]])('免持的 5 分鐘上限包含補送的 %s 秒', async (before, after) => {
      await ready()
      await pressWhileLoading('hands-free')
      feedAudio(before)
      await loaded()
      await vi.advanceTimersByTimeAsync((after - 1) * 1000)
      expect(orch.getState()).toBe('recording')
      await vi.advanceTimersByTimeAsync(1000)
      await flush(60)
      expect(recognized()).toHaveLength(1)
    })
  })

  it('伺服器模式：「等待中」不接管 Esc，放開後照舊等連線完成，時長不加補送', async () => {
    real.provider = null
    provider.mode = 'server'
    let connected!: () => void
    await startedOrchestrator()
    provider.connect.mockImplementation((cbs) => {
      provider.callbacks = cbs
      return new Promise<void>((resolve) => { connected = resolve })
    })
    emit('ptt-down')
    await flush()
    expect(escape()[0]).toBe('off')
    feedAudio(1)
    emit('ptt-toggle')
    emit('ptt-up')
    await flush()
    expect(stopCapture).not.toHaveBeenCalled()
    feedAudio(1)
    connected()
    await flush(60)
    expect(orch.getState()).toBe('processing')
    expect(provider.stop).toHaveBeenCalledTimes(1)
    expect(provider.stop.mock.calls[0][0].pttHoldMs).toBeLessThan(500)
  })

  it('伺服器模式不補送', async () => {
    real.provider = null
    provider.mode = 'server'
    let connected!: () => void
    await startedOrchestrator()
    provider.connect.mockImplementation((cbs) => {
      provider.callbacks = cbs
      return new Promise<void>((resolve) => { connected = resolve })
    })
    emit('ptt-down')
    await flush()
    feedAudio(1)
    const sent = provider.sendAudio.mock.calls.length
    connected()
    await flush()
    expect(orch.getState()).toBe('recording')
    expect(provider.sendAudio).toHaveBeenCalledTimes(sent)
  })
})

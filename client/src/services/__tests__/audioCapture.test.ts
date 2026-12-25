import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const runtimeEvents = vi.hoisted(() => [] as Array<[string, string, string]>)
vi.mock('../debugLog', () => ({
  addRuntimeEvent: (level: string, source: string, message: string) => { runtimeEvents.push([level, source, message]) },
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('../store', () => ({ getSetting: vi.fn(async (_k: string, d: unknown) => d), setSetting: vi.fn(async () => { }) }))

import { CLOSE_WAIT_MS, startCapture, stopCapture } from '../audio'
import { resolveMicPlan, type CaptureEndpoint } from '../micRouting'

// [自訂] SC-62：開錄時端點快照與 AudioContext 並行；停止時不等 AudioContext 關閉，
// 但音訊不遺失、停止後不再交出音訊、下一次開錄前一定先等關閉完成。

interface FakeContext {
  closeResolve: () => void
  closed: boolean
  addModule: ReturnType<typeof vi.fn>
}

const named = { kind: 'audioinput', deviceId: 'live', groupId: 'g', label: 'Local mic' }

let events: string[]
let contexts: FakeContext[]
let nodes: Array<{ port: { onmessage: ((event: { data: unknown }) => void) | null } }>
let trackStops: ReturnType<typeof vi.fn>
let enumerate: ReturnType<typeof vi.fn>
let enumerated: (list: unknown[]) => void
let scriptNodes: Array<{ onaudioprocess: unknown }>

function deferredEnumerate() {
  enumerate.mockImplementation(() => {
    events.push('enumerate')
    return new Promise(resolve => { enumerated = resolve })
  })
}

beforeEach(() => {
  events = []
  contexts = []
  nodes = []
  scriptNodes = []
  runtimeEvents.length = 0
  trackStops = vi.fn(() => { events.push('track.stop') })
  enumerate = vi.fn(async () => { events.push('enumerate'); return [named] })
  const track = { label: 'Local mic', getSettings: () => ({ deviceId: 'live', groupId: 'g' }), stop: trackStops }
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: vi.fn(async () => {
        events.push('getUserMedia')
        return { getAudioTracks: () => [track], getTracks: () => [track] }
      }),
      enumerateDevices: enumerate,
    },
  })
  vi.stubGlobal('window', {
    AudioContext: function () {
      const index = contexts.length
      events.push(`context${index}`)
      const fake: FakeContext & Record<string, unknown> = {
        state: 'running',
        sampleRate: 16000,
        closed: false,
        closeResolve: () => { },
        addModule: vi.fn(async () => { events.push(`addModule${index}`) }),
        createMediaStreamSource: () => ({ connect: () => { }, disconnect: () => { } }),
        destination: {},
        createScriptProcessor: () => {
          events.push(`scriptProcessor${index}`)
          const node = { onaudioprocess: null, connect: () => { }, disconnect: () => { } }
          scriptNodes.push(node)
          return node
        },
        close: () => {
          events.push(`close${index}`)
          return new Promise<void>(resolve => {
            fake.closeResolve = () => { fake.closed = true; resolve() }
          })
        },
      }
      fake.audioWorklet = { addModule: fake.addModule }
      contexts.push(fake)
      return fake
    },
  })
  vi.stubGlobal('AudioWorkletNode', class extends EventTarget {
    port = { onmessage: null }
    constructor() { super(); nodes.push(this) }
    disconnect() { }
  })
})

afterEach(async () => {
  vi.useRealTimers()
  contexts.forEach(ctx => ctx.closeResolve())
  await stopCapture()
  contexts.forEach(ctx => ctx.closeResolve())
  vi.unstubAllGlobals()
})

function frame(samples: number[]) {
  return { data: { pcm: new Int16Array(samples).buffer, rms: 0.1 } }
}

describe('startCapture', () => {
  it('builds the AudioContext while the endpoint snapshot is still pending, and returns the snapshot', async () => {
    deferredEnumerate()
    const started = startCapture(undefined, vi.fn())
    await vi.waitFor(() => expect(events).toContain('addModule0'))
    expect(events.indexOf('enumerate')).toBeLessThan(events.indexOf('context0'))
    let settled = false
    void started.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(settled).toBe(false)
    enumerated([named, { kind: 'videoinput', deviceId: 'cam', groupId: '', label: 'Cam' }])
    const info = await started
    expect(info).toMatchObject({ deviceId: 'live', groupId: 'g', label: 'Local mic' })
    expect(info.devices).toEqual([{ deviceId: 'live', groupId: 'g', label: 'Local mic' }])
  })

  it('returns the endpoint snapshot on the ScriptProcessor fallback, so a virtual default is still avoided', async () => {
    const cable = 'CABLE Output (VB-Audio Virtual Cable)'
    const real = 'Built-in Microphone'
    enumerate.mockImplementation(async () => {
      events.push('enumerate')
      return [
        { kind: 'audioinput', deviceId: 'default', groupId: 'g0', label: `Default - ${cable}` },
        { kind: 'audioinput', deviceId: 'cable', groupId: 'g1', label: cable },
        { kind: 'audioinput', deviceId: 'mic', groupId: 'g2', label: real },
      ]
    })
    const origCtor = (window as unknown as { AudioContext: new () => FakeContext }).AudioContext
    vi.stubGlobal('window', {
      AudioContext: function () {
        const ctx = new origCtor()
        ctx.addModule.mockRejectedValue(new Error('worklet unavailable'))
        return ctx
      },
    })
    const info = await startCapture(undefined, vi.fn())
    expect(events).toContain('scriptProcessor0')
    expect(nodes).toHaveLength(0)
    expect(info.devices.map(device => device.deviceId)).toEqual(['default', 'cable', 'mic'])
    const ep = (name: string, extra: Partial<CaptureEndpoint> = {}): CaptureEndpoint => ({
      name, enumerator: extra.isVirtual ? 'ROOT' : 'USB', isVirtual: false, isDefault: false, isDefaultCommunications: false, ...extra,
    })
    const endpoints = [ep(cable, { isVirtual: true, isDefault: true }), ep(real)]
    const retry = await resolveMicPlan('', { endpoints, webDevices: info.devices })
    expect(retry.plan).toMatchObject({ deviceId: 'mic', reason: 'virtual_avoided' })
  })

  it('[自訂] releases the microphone when the audio graph cannot be built', async () => {
    vi.stubGlobal('AudioWorkletNode', class { constructor() { throw new Error('unsupported') } })
    const started = startCapture(undefined, vi.fn())
    started.catch(() => { })
    await vi.waitFor(() => expect(events).toContain('close0'))
    contexts[0].closeResolve()
    await expect(started).rejects.toThrow('unsupported')
    expect(trackStops).toHaveBeenCalledOnce()
  })

  it('returns an empty snapshot when enumeration fails', async () => {
    enumerate.mockRejectedValue(new Error('denied'))
    const info = await startCapture(undefined, vi.fn())
    expect(info.devices).toEqual([])
  })
})

describe('stopCapture', () => {
  it('delivers every frame received before stop, none after, and does not wait for the context to close', async () => {
    const received: number[][] = []
    await startCapture(undefined, buffer => received.push([...new Int16Array(buffer)]))
    const port = nodes[0].port
    port.onmessage!(frame([1, 2]))
    port.onmessage!(frame([3]))
    await stopCapture()
    expect(contexts[0].closed).toBe(false)
    expect(trackStops).toHaveBeenCalledOnce()
    expect(port.onmessage).toBeNull()
    expect(received).toEqual([[1, 2], [3]])
  })

  it('waits for the previous close before opening the microphone again', async () => {
    await startCapture(undefined, vi.fn())
    await stopCapture()
    events.length = 0
    let restarted = false
    const restart = startCapture(undefined, vi.fn()).then(() => { restarted = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(events).toEqual([])
    expect(restarted).toBe(false)
    contexts[0].closeResolve()
    await restart
    expect(events.slice(0, 2)).toEqual(['getUserMedia', 'enumerate'])
    expect(contexts).toHaveLength(2)
  })

  it('starts anyway once the wait for a close that never finishes runs out, without reviving the old capture', async () => {
    const first: ArrayBuffer[] = []
    await startCapture(undefined, buffer => first.push(buffer))
    const oldPort = nodes[0].port
    await stopCapture()
    vi.useFakeTimers()
    events.length = 0
    const second: number[][] = []
    let restarted = false
    const restart = startCapture(undefined, buffer => second.push([...new Int16Array(buffer)])).then(() => { restarted = true })
    await vi.advanceTimersByTimeAsync(CLOSE_WAIT_MS - 1)
    expect(events).toEqual([])
    expect(restarted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await restart
    expect(events.slice(0, 2)).toEqual(['getUserMedia', 'enumerate'])
    expect(runtimeEvents).toContainEqual(['warn', 'audio', 'Previous AudioContext close timed out; starting capture anyway'])
    // 舊的一輪已切斷：只停過一次麥克風、舊 port 不再有處理器，新的音訊只交給新的一輪。
    expect(trackStops).toHaveBeenCalledOnce()
    expect(oldPort.onmessage).toBeNull()
    nodes[1].port.onmessage!(frame([7]))
    expect(second).toEqual([[7]])
    expect(first).toEqual([])
    // 卡住的 close 不再拖住之後的開錄。
    await stopCapture()
    contexts[1].closeResolve()
    events.length = 0
    let third = false
    const again = startCapture(undefined, vi.fn()).then(() => { third = true })
    await vi.advanceTimersByTimeAsync(0)
    expect(events[0]).toBe('getUserMedia')
    await again
    expect(third).toBe(true)
  })

  it('a failed close does not block the next capture', async () => {
    await startCapture(undefined, vi.fn())
    ;(contexts[0] as unknown as { close: () => Promise<void> }).close = () => Promise.reject(new Error('busy'))
    await stopCapture()
    await startCapture(undefined, vi.fn())
    expect(contexts).toHaveLength(2)
  })
})

describe('[自訂] 開啟途中就停止', () => {
  interface Mic { live: boolean; answer: () => Promise<void>; deny: (error: Error) => Promise<void> }
  let mics: Mic[]
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))

  /** 每次開麥各有自己的音軌，由測試決定何時回傳。 */
  function manualMicrophone() {
    mics = []
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementation(() => new Promise((resolve, reject) => {
      const mic: Mic = {
        live: false,
        answer: async () => {
          mic.live = true
          const track = { label: 'Local mic', getSettings: () => ({ deviceId: 'live' }), stop: () => { mic.live = false } }
          resolve({ getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream)
          await settle()
        },
        deny: async (error) => { reject(error); await settle() },
      }
      mics.push(mic)
    }))
  }

  /** 下一個 AudioContext 停在指定的步驟，回傳讓它繼續的函式。 */
  function holdContext(step: 'addModule' | 'resume') {
    const Original = (window as unknown as { AudioContext: new () => FakeContext }).AudioContext
    const gate = { pass: () => { }, fail: (_error: Error) => { } }
    let held = false
    vi.stubGlobal('window', {
      AudioContext: function () {
        const ctx = new Original() as FakeContext & Record<string, unknown>
        if (held) return ctx
        held = true
        const wait = () => new Promise<void>((resolve, reject) => { gate.pass = resolve; gate.fail = reject })
        if (step === 'addModule') ctx.addModule.mockImplementation(wait)
        else Object.assign(ctx, { state: 'suspended', resume: wait })
        return ctx
      },
    })
    return gate
  }

  function start(onData = vi.fn()) {
    const result = { settled: false, onData, promise: Promise.resolve() as Promise<unknown> }
    result.promise = startCapture(undefined, onData)
    result.promise.then(() => { result.settled = true }, () => { result.settled = true })
    return result
  }

  beforeEach(manualMicrophone)

  it.each(['addModule', 'resume'] as const)('停在 %s：麥克風當下就關，不必等它；之後才完成或失敗也不留下東西', async (step) => {
    for (const late of ['pass', 'fail'] as const) {
      const index = contexts.length
      const nodesBefore = nodes.length
      const gate = holdContext(step)
      const first = start()
      await settle()
      await mics[mics.length - 1].answer()
      expect([mics[mics.length - 1].live, first.settled]).toEqual([true, false])

      void stopCapture()
      expect(mics[mics.length - 1].live).toBe(false)
      expect(events).toContain(`close${index}`)
      await settle()
      expect(first.settled).toBe(true)
      await expect(first.promise).resolves.toMatchObject({ label: 'Local mic' })

      gate[late](new Error('late'))
      await settle()
      expect(nodes).toHaveLength(nodesBefore)
      expect(scriptNodes).toHaveLength(0)
      // 已關閉的 context 不再試第二種載入方式
      if (step === 'addModule') expect(contexts[index].addModule).toHaveBeenCalledTimes(1)
      contexts[index].closeResolve()
    }
    expect(runtimeEvents.filter(([level]) => level !== 'info')).toEqual([])
  })

  it('停在列舉裝置：當下關閉並返回', async () => {
    deferredEnumerate()
    const first = start()
    await settle()
    await mics[0].answer()
    expect(nodes).toHaveLength(1)
    expect(first.settled).toBe(false)
    void stopCapture()
    expect(mics[0].live).toBe(false)
    expect(nodes[0].port.onmessage).toBeNull()
    await settle()
    expect(first.settled).toBe(true)
    enumerated([])
  })

  it('AudioWorklet 逾時、已改用備援收音時：當下關閉，不再收，備援也不會再啟動', async () => {
    vi.useFakeTimers()
    holdContext('addModule')
    const first = start()
    await vi.advanceTimersByTimeAsync(0)
    void mics[0].answer()
    await vi.advanceTimersByTimeAsync(1600)
    expect(scriptNodes).toHaveLength(1)
    void stopCapture()
    expect(mics[0].live).toBe(false)
    expect(scriptNodes[0].onaudioprocess).toBeNull()
    await vi.advanceTimersByTimeAsync(0)
    expect(first.settled).toBe(true)

    contexts[0].closeResolve()
    holdContext('addModule')
    start()
    await vi.advanceTimersByTimeAsync(0)
    void mics[1].answer()
    await vi.advanceTimersByTimeAsync(1000)
    void stopCapture()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(scriptNodes).toHaveLength(1)
  })

  it('權限詢問中停止：等回答才返回，同意後立刻關，不做後續設定', async () => {
    const first = start()
    await settle()
    await stopCapture()
    await settle()
    expect(first.settled).toBe(false)
    await mics[0].answer()
    expect(mics[0].live).toBe(false)
    expect(first.settled).toBe(true)
    expect(contexts).toHaveLength(0)
    expect(enumerate).not.toHaveBeenCalled()
  })

  it('權限詢問中停止後被拒：照樣拋出原本的錯誤', async () => {
    const first = start()
    await settle()
    await stopCapture()
    const denied = new DOMException('denied', 'NotAllowedError')
    await mics[0].deny(denied)
    await expect(first.promise).rejects.toBe(denied)
  })

  it('還在等前一個 AudioContext 關閉就停止：完全不開麥克風', async () => {
    const first = start()
    await settle()
    await mics[0].answer()
    await first.promise
    await stopCapture()
    const second = start()
    await settle()
    await stopCapture()
    contexts[0].closeResolve()
    await settle()
    expect(second.settled).toBe(true)
    expect(mics).toHaveLength(1)
  })

  it.each(['pass', 'fail'] as const)('停止後立刻再開：舊的一次晚到的 addModule（%s）不影響新的麥克風', async (late) => {
    const gate = holdContext('addModule')
    const first = start()
    await settle()
    await mics[0].answer()
    void stopCapture()
    contexts[0].closeResolve()
    const second = start()
    await settle()
    await mics[1].answer()
    await second.promise
    gate[late](new Error('late'))
    await settle()
    expect(mics.map(mic => mic.live)).toEqual([false, true])
    nodes[nodes.length - 1].port.onmessage!(frame([5]))
    expect(second.onData).toHaveBeenCalledTimes(1)
    expect(first.onData).not.toHaveBeenCalled()
  })

  it.each([true, false])('沒有先停止就又開一次：前一次晚到的結果（同意 %s）不關掉新的麥克風', async (granted) => {
    const first = start()
    await settle()
    const second = start()
    await settle()
    await mics[1].answer()
    await second.promise
    if (granted) await mics[0].answer()
    else await mics[0].deny(new DOMException('denied', 'NotAllowedError'))
    expect(first.settled).toBe(true)
    expect(mics.map(mic => mic.live)).toEqual([false, true])
    nodes[0].port.onmessage!(frame([5]))
    expect(second.onData).toHaveBeenCalledTimes(1)
  })
})

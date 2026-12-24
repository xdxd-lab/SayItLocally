// [自訂] 本機即時字幕的前端：錄音期間把音訊分批推給 Rust 的字幕工作階段
// （models/local_stream.rs），收到的文字只用來顯示；放開按鍵後向它要最終結果。
//
// 任何一步出問題都只代表「沒有字幕結果」，由 LocalProvider 用完整錄音重新辨識，
// 不會當成錯誤，也不會漏字。文字與音訊只留在記憶體，執行記錄只寫長度與耗時。

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import * as bridge from '../bridge'
import { addRuntimeEvent } from '../debugLog'

export interface LocalEngineSettings {
  modelId: string
  language: string
  accelerator: string
  gpuDevice: string
}

export interface LocalCaptionHandlers {
  /** 到目前為止的字幕，Rust 端已轉成台灣正體。 */
  onText: (text: string) => void
  /** 錄音途中字幕失效（開啟失敗、模型被換掉、機器出錯等）。主動取消時不會呼叫。 */
  onLost: () => void
}

/** 累積到約 0.2 秒的音訊才推送一次。依音訊量而不用計時器，沒有聲音進來就不會空轉。 */
const SEND_BYTES = 6400

const PARTIAL_EVENT = 'local-asr-partial'

/** 最多等字幕收尾多久。要替後面的整段辨識留時間，所以比處理逾時短得多。 */
export function captionFinishTimeoutMs(durationSec: number): number {
  return Math.min(10_000 + Math.max(0, durationSec) * 100, 20_000)
}

export class LocalCaptions {
  /** 0 表示還沒開好。 */
  private sessionId = 0
  private closed = false
  private unlisten: UnlistenFn | null = null
  private pending: ArrayBuffer[] = []
  private pendingBytes = 0
  /** 正在推送的那一批。同時最多一批，順序才不會亂，機器忙的時候也會自然合併成大批。 */
  private sending: Promise<void> | null = null
  private engine: LocalEngineSettings | null = null

  constructor(
    private readonly loadEngine: () => Promise<LocalEngineSettings>,
    private readonly handlers: LocalCaptionHandlers,
  ) {
    void this.open()
  }

  private async open(): Promise<void> {
    try {
      const engine = await this.loadEngine()
      if (this.closed) return
      // 先訂閱再開啟，才不會漏掉第一句
      const unlisten = await listen<{ sessionId: number; text: string }>(PARTIAL_EVENT, ({ payload }) => {
        if (this.closed || !this.sessionId || payload.sessionId !== this.sessionId) return
        this.handlers.onText(payload.text)
      })
      if (this.closed) {
        unlisten()
        return
      }
      this.unlisten = unlisten
      const sessionId = await invoke<number>('local_stream_open', { ...engine })
      if (this.closed) {
        // 開啟期間已經取消或放開按鍵
        cancelNative(sessionId)
        return
      }
      this.engine = engine
      this.sessionId = sessionId
      this.send(SEND_BYTES)
    } catch (err) {
      this.lose('open failed', err)
    }
  }

  push(buffer: ArrayBuffer): void {
    if (this.closed) return
    this.pending.push(buffer.slice(0))
    this.pendingBytes += buffer.byteLength
    this.send(SEND_BYTES)
  }

  private send(minBytes: number): void {
    if (this.closed || !this.sessionId || this.sending || this.pendingBytes < minBytes) return
    const batch = new Uint8Array(this.pendingBytes)
    let offset = 0
    for (const chunk of this.pending) {
      batch.set(new Uint8Array(chunk), offset)
      offset += chunk.byteLength
    }
    this.pending = []
    this.pendingBytes = 0
    this.sending = invoke<boolean>('local_stream_feed', bridge.framedBody({ sessionId: this.sessionId }, batch))
      .then(
        (accepted) => { if (!accepted) this.lose('session ended') },
        (err) => this.lose('send failed', err),
      )
      .then(() => {
        this.sending = null
        this.send(SEND_BYTES)
      })
  }

  /**
   * 錄音結束後要最終結果。傳回 null 時，呼叫端用完整錄音重新辨識。
   * @param engine 停止時的設定。錄音途中換了模型或語言，就不能用字幕的結果。
   * @param samples 錄到的取樣數，Rust 端用它確認音訊一點都沒少。
   */
  async finish(
    engine: LocalEngineSettings,
    samples: number,
    timeoutMs: number,
  ): Promise<{ text: string; elapsed_ms: number } | null> {
    if (this.closed) return null
    if (!this.sessionId || !this.engine || !sameEngine(this.engine, engine)) {
      this.close()
      return null
    }
    const startedAt = performance.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        this.lose('finish timed out')
        resolve(null)
      }, timeoutMs)
    })
    const result = await Promise.race([this.finishNative(samples), timeout])
    clearTimeout(timer)
    const usable = !this.closed && result?.text.trim() ? result : null
    addRuntimeEvent('info', 'local', 'Live captions finished', {
      usable: Boolean(usable),
      textLen: result?.text.length ?? 0,
      waitMs: Math.round(performance.now() - startedAt),
    })
    this.release()
    return usable
  }

  private async finishNative(samples: number) {
    // 最後一段音訊要先送到，才能收尾
    while (!this.closed && (this.sending || this.pendingBytes > 0)) {
      this.send(1)
      await this.sending
    }
    if (this.closed) return null
    try {
      return await invoke<{ text: string; elapsed_ms: number }>('local_stream_finish', {
        sessionId: this.sessionId,
        samples,
      })
    } catch (err) {
      this.lose('finish failed', err)
      return null
    }
  }

  /** 取消，不要結果。收尾中也可以呼叫。 */
  close(): void {
    if (this.closed) return
    this.release()
    if (this.sessionId) cancelNative(this.sessionId)
  }

  private lose(reason: string, err?: unknown): void {
    if (this.closed) return
    addRuntimeEvent('warn', 'local', 'Live captions unavailable; the complete recording will be recognized instead', {
      reason,
      ...(err !== undefined && { error: String(err) }),
    })
    this.close()
    this.handlers.onLost()
  }

  private release(): void {
    this.closed = true
    this.unlisten?.()
    this.unlisten = null
    this.pending = []
    this.pendingBytes = 0
  }
}

function sameEngine(a: LocalEngineSettings, b: LocalEngineSettings): boolean {
  return a.modelId === b.modelId
    && a.language === b.language
    && a.accelerator === b.accelerator
    && a.gpuDevice === b.gpuDevice
}

function cancelNative(sessionId: number): void {
  // 取消失敗也沒關係：Rust 端收不到音訊時會自行結束
  void invoke('local_stream_cancel', { sessionId }).catch(() => { })
}

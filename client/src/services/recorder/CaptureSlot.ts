import { stopCapture } from '../audio'

/**
 * [自訂] 麥克風的使用權。audio.ts 只有一路採集：開到一半就關，startCapture 會出錯；兩次同時開，
 * 會有一路沒人關；晚到的關閉會關掉下一次錄音的麥克風。所以前一次處理完才輪到下一次，
 * 開到一半要關就等它開好，而且每一次錄音只關自己開的。
 */
export class CaptureSlot {
  private owner = 0
  private opening = false
  private previous: Promise<unknown> = Promise.resolve()

  /** 等前一次錄音的 task 結束再執行。 */
  queue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.previous.then(task)
    this.previous = result.catch(() => { })
    return result
  }

  /** 只能在 queue 的 task 裡呼叫。還沒開就已結束的不開；開啟途中結束的，開好立刻關。 */
  async open<T>(runId: number, ended: () => boolean, start: () => Promise<T>): Promise<T> {
    if (ended()) throw new Error('Recording ended before capture started')
    this.owner = runId
    this.opening = true
    try {
      return await start()
    } finally {
      this.opening = false
      if (ended()) await this.close(runId)
    }
  }

  /** 這一次的麥克風正在開啟，還不知道開不開得起來。 */
  isOpening(runId: number): boolean {
    return this.opening && this.owner === runId
  }

  /** 正在開啟時不動作，由 open 收尾：呼叫前要先讓 ended() 成立。 */
  async close(runId: number): Promise<void> {
    if (this.owner !== runId || this.opening) return
    this.owner = 0
    await stopCapture()
  }
}

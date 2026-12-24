import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { HistoryRecord } from '@/services/store'

/**
 * 窮舉短操作序列，每一步都檢查不變條件。交錯情況靠一項一項想，已經漏過兩輪。
 * 下面的假資料庫與帳本只看使用者做了什麼、哪些寫入成功，不看 store 內部怎麼做。
 */
const update = vi.hoisted(() => vi.fn())
vi.mock('@/services/store', () => ({ updateHistoryRecord: update }))

import * as edits from '../historyEdits'

type Patch = Partial<HistoryRecord>
interface Held { finish: () => void; fail: () => void }

const SHOWN = '畫面上的字'
const LONG_AFTER = 24 * 3600_000
/** 只推進微任務。每步都等真正的計時器會慢上十倍。 */
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }
/** 遠超過任何時限。 */
const waitLong = () => { vi.advanceTimersByTime(LONG_AFTER) }

class World {
  readonly record: HistoryRecord
  readonly db: { llmText: string; asrText: string; isEmpty: boolean }
  /** 使用者最後要留的文字；放棄、刪除，或被有文字的辨識結果取代後是 null。 */
  mine: string | null = null
  readonly abandoned = new Set<string>()
  /** 不能再寫入的辨識結果：逾時或刪除後才到的。 */
  readonly lateResults = new Set<string>()
  write: (Held & { patch: Patch }) | null = null
  recognition: (Held & { empty: () => void; result: string }) | null = null
  current: string | null = null
  deleted = false
  serial = 0
  readonly problems: string[] = []

  constructor(readonly id: string, seed: Patch) {
    this.db = { llmText: '原本的字', asrText: '辨識原文', isEmpty: false, ...seed }
    this.record = { id, timestamp: 1, asrMs: 0, llmMs: 0, durationSec: 1, charCount: 1, ...this.db }
    update.mockImplementation((_id: string, patch: Patch) => this.startWrite(patch))
  }

  check(ok: boolean, problem: string) {
    if (!ok) this.problems.push(problem)
  }

  startWrite(patch: Patch): Promise<void> {
    const text = patch.llmText ?? ''
    this.check(!this.deleted, '刪除後還寫入')
    this.check(!this.write, '同一筆同時寫兩次')
    this.check(!this.abandoned.has(text), `寫入已捨棄的文字 ${text}`)
    this.check(!this.lateResults.has(text), '寫入晚到的辨識結果')
    const lost = patch.isEmpty && 'asrText' in patch && (!this.db.isEmpty || (this.db.asrText && !patch.asrText))
    this.check(!lost, '空的辨識結果洗掉已有的內容')
    return new Promise((resolve, reject) => {
      this.write = {
        patch,
        finish: () => {
          Object.assign(this.db, patch)
          if ('asrText' in patch && !patch.isEmpty) this.mine = null
          this.write = null
          resolve()
        },
        fail: () => { this.write = null; reject(new Error('disk full')) },
      }
    })
  }

  recognize = (): Promise<Patch> => {
    this.check(!this.recognition, '前一次辨識還沒結束就開始新的')
    const result = `辨識結果${++this.serial}`
    this.current = result
    return new Promise((resolve, reject) => {
      const end = (action: () => void) => () => { this.recognition = null; action() }
      this.recognition = {
        result,
        finish: end(() => resolve({ asrText: result, llmText: result, isEmpty: false })),
        empty: end(() => resolve({ asrText: '', llmText: '', isEmpty: true })),
        fail: end(() => reject(new Error('model crashed'))),
      }
    })
  }

  /** 使用者放棄後，還在寫入的那一份（放棄之前就送出的）仍然算數。 */
  abandon() {
    if (this.mine === null) return
    const sending = edits.getHistoryEdit(this.id)
    const kept = sending?.status === 'saving' ? sending.text : null
    if (kept !== this.mine) {
      if (this.db.llmText !== this.mine) this.abandoned.add(this.mine)
      this.mine = kept
    }
  }

  snapshot = () => JSON.stringify([edits.getHistoryDraft(this.id), edits.getHistoryEdit(this.id)])

  verify() {
    const { id, mine } = this
    const draft = edits.getHistoryDraft(id)
    const edit = edits.getHistoryEdit(id)
    if (mine !== null) {
      const saved = this.db.llmText === mine
      this.check(draft === mine || edit?.text === mine || saved, `文字不見了：${mine}`)
      if (edit?.status === 'failed') {
        this.check(edits.getUnsavedHistoryEdits().some((item) => item.text === mine), '存檔失敗卻沒有提醒')
      }
    }
    if (edits.isHistoryReprocessing(id)) {
      this.check(Boolean(this.recognition || this.write), '沒有事情在進行卻仍鎖住')
    }
  }
}

/** 使用者在畫面上能做的。鎖住時也照樣呼叫，store 要自己擋。 */
const USER_OPS: Record<string, (world: World) => void> = {
  open: ({ id }) => edits.openHistoryDraft(id, SHOWN),
  type: (world) => {
    const text = `輸入${++world.serial}`
    const before = edits.getHistoryDraft(world.id)
    edits.changeHistoryDraft(world.id, text)
    if (edits.getHistoryDraft(world.id) === text && before !== undefined) world.mine = text
  },
  // 失敗後改成和畫面上的文字一樣，仍然是還沒存的修改
  typeShown: (world) => {
    if (!edits.getFailedHistoryEdit(world.id)) return
    edits.changeHistoryDraft(world.id, SHOWN)
    if (edits.getHistoryDraft(world.id) === SHOWN) world.mine = SHOWN
  },
  blur: ({ id }) => edits.commitHistoryDraft(id),
  submit: ({ id }) => edits.submitHistoryDraft(id),
  retryAll: () => { void edits.retryHistoryEdits() },
  esc: (world) => {
    const editing = edits.getHistoryDraft(world.id) !== undefined && !edits.isHistoryReprocessing(world.id)
    edits.cancelHistoryDraft(world.id)
    if (editing) world.abandon()
  },
  askDiscard: () => edits.requestHistoryDiscard(),
  cancelDiscard: () => edits.cancelHistoryDiscard(),
  confirmDiscard: (world) => {
    const ids = edits.getHistoryDiscardRequest()
    if (!ids) return
    edits.discardHistoryEdits(ids)
    if (ids.includes(world.id)) world.abandon()
  },
  reprocess: (world) => { void edits.reprocessHistory(world.record, world.recognize).catch(() => {}) },
  delete: (world) => {
    world.deleted = true
    world.mine = null
    if (world.current) world.lateResults.add(world.current)
    edits.forgetDeletedHistoryEdit(world.id)
  },
}

const LOCKED_OPS = new Set(['open', 'type', 'typeShown', 'blur', 'submit', 'retryAll', 'esc', 'confirmDiscard'])

/** 外界的結果，有事情在等時才會發生。 */
const outcomes = (world: World): Record<string, () => void> => ({
  ...(world.write && { writeOk: world.write.finish, writeFail: world.write.fail }),
  ...(world.recognition && {
    recognized: world.recognition.finish,
    recognizedEmpty: world.recognition.empty,
    recognizeFail: world.recognition.fail,
    timeout: () => {
      if (!world.write) world.lateResults.add(world.recognition!.result)
      waitLong()
    },
  }),
})

async function step(world: World, op: string) {
  const locked = edits.isHistoryReprocessing(world.id)
  const before = world.snapshot()
  const asking = edits.getHistoryDiscardRequest()
  if (USER_OPS[op]) USER_OPS[op](world)
  else outcomes(world)[op]()
  if (locked && LOCKED_OPS.has(op)) world.check(world.snapshot() === before, '重新辨識期間改動了這一筆')
  await flush()
  if (op !== 'askDiscard' && !asking) world.check(!edits.getHistoryDiscardRequest(), '確認框自己打開')
  world.verify()
}

/** 序列結束後讓外界都有結果，鎖一定要解除。 */
async function drain(world: World) {
  for (let i = 0; i < 6; i++) {
    if (world.write) world.write.finish()
    else if (world.recognition) waitLong()
    else break
    await flush()
    if (!world.write && world.recognition && !edits.isHistoryReprocessing(world.id)) {
      if (world.current) world.lateResults.add(world.current)
      world.recognition.finish()
      await flush()
    }
  }
  world.verify()
  world.check(!edits.isHistoryReprocessing(world.id), '全部結束後仍鎖住')
  edits.forgetDeletedHistoryEdit(world.id)
}

const EMPTY = { asrText: '', llmText: '', isEmpty: true }
const FAILED = ['open', 'type', 'blur', 'writeFail']
/** 從已經走到一半的狀態開始，短序列才碰得到要好幾步才會發生的情況。 */
const SEEDS: Array<[name: string, depth: number, record: Patch, start: string[]]> = [
  ['有文字的記錄', 5, {}, []],
  ['編輯中', 4, {}, ['open', 'type']],
  ['存檔失敗', 4, {}, FAILED],
  ['沒有文字的記錄存檔失敗', 4, EMPTY, FAILED],
  ['存檔失敗後重新辨識', 4, {}, [...FAILED, 'reprocess']],
  ['沒有文字的記錄在重新辨識', 4, EMPTY, [...FAILED, 'reprocess']],
  ['重試中就重新辨識', 4, EMPTY, [...FAILED, 'submit', 'reprocess']],
  ['正在確認捨棄', 4, {}, [...FAILED, 'askDiscard']],
  ['逾時而舊的還沒結束', 4, {}, [...FAILED, 'reprocess', 'timeout']],
]

beforeAll(() => { vi.useFakeTimers() })
afterAll(() => { vi.useRealTimers() })

let nextId = 0
it.each(SEEDS)('%s：往下 %i 步的所有操作都守住不變條件', async (_name, depth, record, start) => {
  let count = 0
  const visit = async (sequence: string[], remaining: number): Promise<void> => {
    const world = new World(`r${nextId++}`, record)
    for (const op of sequence) await step(world, op)
    const next = remaining > 0 ? [...Object.keys(USER_OPS), ...Object.keys(outcomes(world))] : []
    await drain(world)
    count++
    expect(world.problems, sequence.join(' → ')).toEqual([])
    if (!world.deleted) for (const op of next) await visit([...sequence, op], remaining - 1)
  }
  await visit(start, depth)
  expect(count).toBeGreaterThan(1000)
}, 60_000)

import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { HistoryRecord } from '@/services/store'

/**
 * 窮舉短操作序列，每一步都檢查不變條件。交錯情況靠一項一項想，已經漏過兩輪。
 * 下面的假資料庫與帳本只看使用者做了什麼、哪些寫入成功，不看 store 內部怎麼做。
 */
const update = vi.hoisted(() => vi.fn())
vi.mock('@/services/store', () => ({ updateHistoryRecord: update }))

/** 照 Rust commands/exit_guard.rs 的規則寫的假原生端。 */
interface Version { id: string; editedAt: number }
type HeldText = Version & { patch: { llmText: string; keepUnedited?: boolean } }
const native = vi.hoisted(() => ({
  page: '',
  held: [] as HeldText[],
  warned: [] as Array<[string, number]>,
  saved: new Map<string, number>(),
  /** 結束時自己存好、還沒告訴前端的。 */
  own: new Set<string>(),
  cancels: 0,
  /** 剛取消過結束，還在緩衝時間內。 */
  quiet: false,
  /** 逾時後還停在提交途中的那一筆。 */
  late: null as HeldText | null,
  tell: () => {},
}))
vi.mock('@/services/bridge', () => ({
  listen: async (_event: string, handler: () => void) => { native.tell = handler; return () => {} },
  syncHistoryEdits: async (page: string, held: HeldText[]) => {
    if (native.page !== page) {
      native.page = page
      return { held: native.held, saved: [], own: [], warned: [], latest: 0, cancels: 0 }
    }
    const own = [...native.own]
    const ids = new Set([...held.map(({ id }) => id), ...own]) // 以前就存好的也會回，不只結束時存的
    native.own.clear()
    const saved = [...ids].filter((id) => native.saved.has(id)).map((id) => [id, native.saved.get(id)])
    native.held = held.filter(({ id, editedAt }) => editedAt > (native.saved.get(id) ?? 0))
    native.warned = native.warned.filter(([id]) => native.held.some((item) => item.id === id))
    return { held: null, saved, own, warned: native.warned, latest: 0, cancels: native.cancels }
  },
}))
function nativeSaved(id: string, at: number) {
  native.saved.set(id, Math.max(at, native.saved.get(id) ?? 0))
  native.held = native.held.filter((item) => item.id !== id || item.editedAt > at)
  native.warned = native.warned.filter(([other, warned]) => other !== id || warned > at)
}

import { reprocessedHistoryPatch } from '@/lib/historyText'
import * as edits from '../historyEdits'

type Patch = Partial<HistoryRecord> & { keepUnedited?: boolean }
interface Held { finish: () => void; fail: () => void }

const SHOWN = '畫面上的字'
const LONG_AFTER = 24 * 3600_000
/** 只推進微任務。每步都等真正的計時器會慢上十倍。 */
const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve() }
/** 遠超過任何時限。 */
const waitLong = () => { vi.advanceTimersByTime(LONG_AFTER) }

/** 和 History.tsx 送出的形狀相同，並經過 JSON。 */
const recognized = (text: string): Patch =>
  JSON.parse(JSON.stringify(reprocessedHistoryPatch({ asrText: text, llmText: text, asrMs: 1, llmMs: 0, workMode: 'local' })))

class World {
  readonly record: HistoryRecord
  readonly db: { llmText: string; asrText: string; isEmpty: boolean; manualEditedAt?: number | null }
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
  /** 結束 App 時提醒過的文字。 */
  readonly reminded = new Set<string>()
  /** App 已經結束。 */
  left = false
  savedAt = 0
  /** 打開編輯框時的文字，復原會回到這裡。 */
  opened = ''
  /** 辨識結果因為歷史暫停修改而沒寫進去，正在等著重試。 */
  waiting = false
  /** 放棄全部修改後應有的樣子：最後一次自己存好的，或辨識結果，不然就是原本的。 */
  base: { text: string; edited: boolean }
  /** 正在編輯框裡打字，還沒送出。 */
  typing = false

  constructor(readonly id: string, seed: Patch) {
    this.db = { llmText: '原本的字', asrText: '辨識原文', isEmpty: false, ...seed }
    this.base = { text: this.db.llmText, edited: Boolean(this.db.manualEditedAt) }
    this.record = { id, timestamp: 1, asrMs: 0, llmMs: 0, durationSec: 1, charCount: 1, ...this.db }
    update.mockImplementation((_id: string, patch: Patch) => this.startWrite(patch))
  }

  check(ok: boolean, problem: string) {
    if (!ok) this.problems.push(problem)
  }

  /** 沒有文字的記錄打開時顯示的是別的字，沒改就等於原本的。 */
  isBase = (text: string) => text === this.base.text || (!this.base.text && text === SHOWN)

  /** 使用者送出的文字已經存好。改回一樣的字不算編輯過。 */
  accept(text: string) {
    if (!this.isBase(text)) this.base = { text, edited: true }
  }

  /** 沒有開著的編輯框，也沒有還沒存的：資料庫要符合使用者最後的意思。 */
  settled(moment: string) {
    if (this.deleted || edits.getHistoryDraft(this.id) !== undefined || edits.getHistoryEdit(this.id)) return
    const { text, edited } = this.mine === null || this.isBase(this.mine) ? this.base : { text: this.mine, edited: true }
    this.check(this.db.llmText === text, `${moment}應該是「${text}」，卻是「${this.db.llmText}」`)
    this.check(Boolean(this.db.manualEditedAt) === edited, `${moment}「已編輯」標錯`)
    this.check(!native.held.some(({ id }) => id === this.id), `${moment}沒有修改卻列為未存`)
  }

  startWrite(patch: Patch): Promise<void> {
    const text = patch.llmText ?? ''
    this.check(!this.deleted, '刪除後還寫入')
    this.check(!this.write, '同一筆同時寫兩次')
    this.check(!this.abandoned.has(text) || this.isBase(text), `寫入已捨棄的文字 ${text}`)
    this.check(!this.lateResults.has(text), '寫入晚到的辨識結果')
    const lost = patch.isEmpty && 'asrText' in patch && (!this.db.isEmpty || (this.db.asrText && !patch.asrText))
    this.check(!lost, '空的辨識結果洗掉已有的內容')
    this.waiting = false
    return new Promise((resolve, reject) => {
      this.write = {
        patch,
        finish: () => {
          this.write = null
          const at = patch.manualEditedAt
          if (native.late || (at && at < (native.saved.get(this.id) ?? 0))) {
            this.waiting = !at
            return reject(new Error('HISTORY_CLOSED'))
          }
          if (patch.isEmpty && !at && this.db.manualEditedAt && !this.db.isEmpty) return reject(new Error('HISTORY_TEXT_KEPT'))
          this.store(patch)
          native.own.delete(this.id)
          if (at) this.accept(text)
          else if ('asrText' in patch) this.base = { text, edited: false }
          if ('asrText' in patch && !patch.isEmpty) this.mine = null
          const held = native.held.find((item) => item.id === this.id)
          if (at) nativeSaved(this.id, at)
          else if (held && !patch.isEmpty) nativeSaved(this.id, held.editedAt)
          resolve()
        },
        fail: () => { this.write = null; reject(new Error('disk full')) },
      }
    })
  }

  store(patch: Patch) {
    const at = patch.manualEditedAt ?? this.savedAt
    this.check(at >= this.savedAt, `舊文字蓋掉新文字：${patch.llmText}`)
    this.savedAt = at
    const { keepUnedited, ...fields } = patch
    Object.assign(this.db, fields, keepUnedited && { manualEditedAt: null })
  }

  /**
   * 結束 App。ok：資料庫正常；fail：寫不進去；late：逾時，但有一筆已經在提交；
   * partly：這一筆存好了，因為別筆存不進去而取消。meanwhile：檢查完、前端收到通知之前使用者做的事。
   */
  quit(result: 'ok' | 'fail' | 'late' | 'partly', meanwhile = () => {}) {
    native.quiet = false
    if (native.held.length > 0 && !native.late) {
      if (result === 'late') native.late = native.held[0]
      if (result === 'ok' || result === 'partly') for (const item of [...native.held]) this.storeNative(item)
    }
    if (result === 'partly') {
      meanwhile()
      this.keep()
      return native.tell()
    }
    const known = native.held.every(({ id, editedAt }) => native.warned.some(([other, at]) => other === id && at === editedAt))
    if (known) {
      const { mine } = this
      this.left = true
      this.check(mine === null || this.db.llmText === mine || this.reminded.has(mine), `沒有提醒就丟掉：${mine}`)
      if (native.held.length === 0 && !native.late) this.settled('結束時')
      return
    }
    native.warned = native.held.map(({ id, editedAt }) => [id, editedAt])
    native.cancels++
    native.quiet = true
    for (const { patch } of native.held) this.reminded.add(patch.llmText)
    meanwhile()
    native.tell()
  }

  /** 剛取消就又來的結束，例如等寫入時又按的 ⌘Q。提醒過的還在就只取消。 */
  quitAgain() {
    if (!native.quiet || !native.held.some(({ id }) => native.warned.some(([other]) => other === id))) return this.quit('fail')
    native.cancels++
    native.tell()
  }

  storeNative(item: HeldText) {
    const waiting = edits.getHistoryDraft(this.id) === item.patch.llmText || edits.getHistoryEdit(this.id)?.text === item.patch.llmText
    this.check(waiting || item === native.late || Boolean(item.patch.keepUnedited), `結束 App 時寫入已捨棄的文字 ${item.patch.llmText}`)
    const sent = edits.getHistoryEdit(this.id)
    if (sent && sent.editedAt < item.editedAt) this.accept(sent.text) // 送出過的那份被之後打的字取代
    this.store(item.patch)
    nativeSaved(item.id, item.editedAt)
    native.own.add(item.id)
  }

  /** 送出過、還沒放棄的字已經存好。 */
  keep() {
    if (!this.typing && this.mine !== null && this.mine === this.db.llmText) this.accept(this.mine)
  }

  /** 逾時的那一筆終於提交成功。記錄已刪除時不會復活。 */
  land() {
    if (native.late && !this.deleted) this.storeNative(native.late)
    native.late = null
    this.keep()
    native.tell()
  }

  recognize = (): Promise<Patch> => {
    this.check(!this.recognition, '前一次辨識還沒結束就開始新的')
    const result = `辨識結果${++this.serial}`
    this.current = result
    return new Promise((resolve, reject) => {
      const end = (action: () => void) => () => { this.recognition = null; action() }
      this.recognition = {
        result,
        finish: end(() => resolve(recognized(result))),
        empty: end(() => resolve(recognized(''))),
        fail: end(() => reject(new Error('model crashed'))),
      }
    })
  }

  /** 使用者放棄後，還在寫入的那一份（放棄之前就送出的）仍然算數。 */
  abandon() {
    this.typing = false
    if (this.mine === null) return
    const sending = edits.getHistoryEdit(this.id)
    const kept = sending?.status === 'saving' ? sending.text : null
    if (kept !== this.mine) {
      if (this.db.llmText !== this.mine) this.abandoned.add(this.mine)
      this.mine = kept === null || this.isBase(kept) ? null : kept // 存回原文的寫入不算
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
      this.check(saved || native.held.some((item) => item.id === id && item.patch.llmText === mine), `現在結束 App 會丟掉：${mine}`)
    }
    if (!this.write && !this.waiting && !native.late && !this.recognition) this.settled('')
    this.check(!this.deleted || !native.held.some((item) => item.id === id), '刪除後原生端還留著')
    this.check(!edit?.unsaved || edit.editedAt !== this.savedAt, '已經存好卻仍顯示未存')
    if (edits.isHistoryReprocessing(id)) {
      this.check(Boolean(this.recognition || this.write || this.waiting), '沒有事情在進行卻仍鎖住')
    }
  }
}

/** 離開編輯框或要求存檔，就是要留下這些字；結束時已經存好的不會再寫一次。 */
function leave(world: World) {
  if (edits.isHistoryReprocessing(world.id)) return
  world.typing = false
  world.keep()
}

/** 使用者在畫面上能做的。鎖住時也照樣呼叫，store 要自己擋。 */
const USER_OPS: Record<string, (world: World) => void> = {
  open: (world) => {
    if (edits.getHistoryDraft(world.id) !== undefined) return
    edits.openHistoryDraft(world.id, world.db.llmText || SHOWN, { ...world.record, ...world.db })
    world.opened = edits.getHistoryDraft(world.id) ?? ''
  },
  type: (world) => {
    const text = `輸入${++world.serial}`
    const before = edits.getHistoryDraft(world.id)
    edits.changeHistoryDraft(world.id, text)
    if (edits.getHistoryDraft(world.id) === text && before !== undefined) Object.assign(world, { mine: text, typing: true })
  },
  undo: (world) => {
    const before = edits.getHistoryDraft(world.id)
    if (before === undefined || world.mine === null) return
    edits.changeHistoryDraft(world.id, world.opened)
    if (edits.getHistoryDraft(world.id) !== world.opened) return
    // 畫面上的字不是記錄裡的，復原後就沒有要存的東西
    world.mine = world.opened === SHOWN ? null : world.opened
    world.typing = true
  },
  // 失敗後改成和畫面上的文字一樣，仍然是還沒存的修改
  typeShown: (world) => {
    if (!edits.getFailedHistoryEdit(world.id)) return
    edits.changeHistoryDraft(world.id, SHOWN)
    if (edits.getHistoryDraft(world.id) === SHOWN) Object.assign(world, { mine: world.isBase(SHOWN) ? null : SHOWN, typing: true })
  },
  blur: (world) => {
    edits.commitHistoryDraft(world.id)
    leave(world)
  },
  submit: (world) => {
    edits.submitHistoryDraft(world.id)
    leave(world)
  },
  retryAll: (world) => {
    if (edits.getFailedHistoryEdit(world.id)) leave(world)
    void edits.retryHistoryEdits()
  },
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
    const failed = edits.getFailedHistoryEdit(world.id)
    edits.discardHistoryEdits(ids)
    if (failed && !edits.getFailedHistoryEdit(world.id)) world.abandon() // 已經在重試的收不回來，也就沒有捨棄
  },
  reprocess: (world) => {
    if (!edits.isHistoryReprocessing(world.id)) edits.commitHistoryDraft(world.id) // 開始前本來就會先離開編輯框
    leave(world)
    void edits.reprocessHistory(world.record, world.recognize).catch(() => {})
  },
  delete: (world) => {
    world.deleted = true
    world.mine = null
    if (world.current) world.lateResults.add(world.current)
    edits.forgetDeletedHistoryEdit(world.id)
  },
}

const LOCKED_OPS = new Set(['open', 'type', 'undo', 'typeShown', 'blur', 'submit', 'retryAll', 'esc', 'confirmDiscard'])

/** 外界的結果，有事情在等時才會發生。 */
const outcomes = (world: World): Record<string, () => void> => ({
  ...(world.write && { writeOk: world.write.finish, writeFail: world.write.fail }),
  ...(world.recognition && {
    recognized: world.recognition.finish,
    recognizedEmpty: world.recognition.empty,
    recognizeFail: world.recognition.fail,
    timeout: () => {
      world.lateResults.add(world.recognition!.result)
      waitLong()
    },
  }),
  ...(native.late && { land: () => world.land() }),
  ...(world.waiting && { waitRetry: () => { vi.advanceTimersByTime(500) } }),
})

const EXIT_OPS: Record<string, (world: World) => void> = {
  quit: (world) => world.quit('ok'),
  quitFail: (world) => world.quit('fail'),
  quitLate: (world) => world.quit('late'),
  quitAgain: (world) => world.quitAgain(),
}
const undoAndLeave = (world: World) => { USER_OPS.undo(world); USER_OPS.blur(world) }
/** 這一筆存好了，結束卻因為別筆取消；或檢查完、前端還沒收到通知，使用者就復原或放棄了。 */
const UNDO_OPS: Record<string, (world: World) => void> = {
  quitPartly: (world) => world.quit('partly'),
  quitPartlyEsc: (world) => world.quit('partly', () => USER_OPS.esc(world)),
  quitPartlyUndo: (world) => world.quit('partly', () => USER_OPS.undo(world)),
  quitPartlyUndoBlur: (world) => world.quit('partly', () => undoAndLeave(world)),
  quitLateUndoBlur: (world) => world.quit('late', () => undoAndLeave(world)),
}

async function step(world: World, op: string) {
  const locked = edits.isHistoryReprocessing(world.id)
  const before = world.snapshot()
  const asking = edits.getHistoryDiscardRequest()
  if (EXIT_OPS[op]) EXIT_OPS[op](world)
  else if (UNDO_OPS[op]) UNDO_OPS[op](world)
  else if (USER_OPS[op]) USER_OPS[op](world)
  else outcomes(world)[op]()
  if (locked && LOCKED_OPS.has(op)) world.check(world.snapshot() === before, '重新辨識期間改動了這一筆')
  await flush()
  if (world.left) return
  if (EXIT_OPS[op]) {
    const explained = op === 'quitAgain' ? edits.getUnsavedHistoryEdits().length > 0 : edits.isHistoryExitBlocked()
    world.check(explained, '取消了結束，卻沒有說明原因')
    world.check(edits.getHistoryExitCancels() === native.cancels, '又取消了一次，卻沒有再說一次')
  }
  if (op !== 'askDiscard' && !asking) world.check(!edits.getHistoryDiscardRequest(), '確認框自己打開')
  world.verify()
}

/** 序列結束後讓外界都有結果，鎖一定要解除。 */
async function drain(world: World) {
  if (world.left) return forget(world)
  if (native.late) await step(world, 'land')
  for (let i = 0; i < 8; i++) {
    if (world.write) world.write.finish()
    else if (world.waiting) vi.advanceTimersByTime(500)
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
  world.settled('最後')
  // 沒有再打字時，第二次結束一定要放行
  if (!world.left) await step(world, 'quitFail')
  if (!world.left) await step(world, 'quitFail')
  world.check(world.left, '關不掉 App')
  await forget(world)
}

async function forget(world: World) {
  native.late = null
  native.quiet = false
  edits.forgetDeletedHistoryEdit(world.id)
  // 重新辨識一次只跑一筆，留著會卡住下一個序列
  for (let i = 0; i < 6; i++) {
    vi.advanceTimersByTime(500)
    world.write?.fail()
    world.recognition?.fail()
    await flush()
  }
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

/** 結束 App 的各種時機，和編輯、存檔、重新辨識交錯。 */
const EXIT_USER_OPS = ['open', 'type', 'undo', 'blur', 'retryAll', 'esc', 'askDiscard', 'confirmDiscard', 'reprocess', 'delete']
const EXIT_SEEDS: Array<[name: string, depth: number, record: Patch, start: string[]]> = [
  ['編輯中結束', 4, {}, ['open', 'type']],
  ['存檔途中又在編輯時結束', 4, {}, ['open', 'type', 'blur', 'open', 'type']],
  ['存檔失敗後結束', 4, {}, FAILED],
  ['提醒過之後', 4, {}, ['open', 'type', 'quitFail']],
  ['逾時而還在提交', 4, {}, ['open', 'type', 'quitLate']],
  ['存檔與結束同時沒有結果', 4, {}, ['open', 'type', 'blur', 'quitLate']],
  ['沒有文字的記錄在重新辨識時結束', 4, EMPTY, [...FAILED, 'reprocess']],
  ['結束逾時又重新辨識', 4, {}, [...FAILED, 'quitLate', 'reprocess', 'recognized']],
]
/** 復原和通知交錯。 */
const SAVED = ['open', 'type', 'blur', 'writeOk']
const UNDO_SEEDS: typeof EXIT_SEEDS = [
  ['以前存過、重新辨識後又編輯', 3, {}, [...SAVED, 'reprocess', 'recognized', 'writeOk', 'open', 'type']],
  ['以前存過又編輯', 3, {}, [...SAVED, 'open', 'type']],
  ['結束時存好半途的字', 4, {}, ['open', 'type', 'quitPartly']],
  ['提醒過又繼續打', 3, {}, ['open', 'type', 'quitFail', 'type']],
  ['逾時後才存好', 3, {}, ['open', 'type', 'quitLate', 'land']],
  ['存檔途中又編輯時存好', 3, {}, ['open', 'type', 'blur', 'open', 'type', 'quitPartly']],
  ['原本就編輯過', 3, { manualEditedAt: 1 }, ['open', 'type']],
  ['編輯中結束又復原', 4, {}, ['open', 'type']],
  ['沒有文字的記錄結束又復原', 3, EMPTY, ['open', 'type']],
]

beforeAll(() => {
  vi.useFakeTimers()
  edits.connectHistoryExitGuard()
})
afterAll(() => { vi.useRealTimers() })

let nextId = 0
it.each([
  ...SEEDS.map((seed) => [...seed, Object.keys(USER_OPS)] as const),
  ...EXIT_SEEDS.map((seed) => [...seed, [...EXIT_USER_OPS, ...Object.keys(EXIT_OPS)]] as const),
  ...UNDO_SEEDS.map((seed) => [...seed, ['open', 'type', 'undo', 'blur', 'retryAll', 'esc', 'reprocess', 'quitFail', 'quitLate', ...Object.keys(UNDO_OPS)]] as const),
])('%s：往下 %i 步的所有操作都守住不變條件', async (_name, depth, record, start, ops) => {
  let count = 0
  const visit = async (sequence: string[], remaining: number): Promise<void> => {
    const world = new World(`r${nextId++}`, record)
    for (const op of sequence) await step(world, op)
    const next = remaining > 0 ? [...ops, ...Object.keys(outcomes(world))] : []
    const gone = world.left
    await drain(world)
    count++
    expect(world.problems, sequence.join(' → ')).toEqual([])
    if (!world.deleted && !gone) for (const op of next) await visit([...sequence, op], remaining - 1)
  }
  await visit(start, depth)
  expect(count).toBeGreaterThan(500)
}, 60_000)

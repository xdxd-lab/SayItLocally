import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { HistoryRecord } from '@/services/store'

/**
 * 窮舉短操作序列，每一步都檢查不變條件。交錯情況靠一項一項想，已經漏過兩輪。
 * 起點分成幾組，各由一個 `historyEditSequences.*.test.ts` 執行，才能平行跑。
 * 下面的假資料庫與帳本只看使用者做了什麼、哪些寫入成功，不看 store 內部怎麼做。
 */
const update = vi.hoisted(() => vi.fn())
vi.mock('@/services/store', () => ({ updateHistoryRecord: update }))

/** 照 Rust commands/exit_guard.rs 的規則寫的假原生端。 */
interface Version { id: string; editedAt: number }
type HeldText = Version & { patch: { llmText: string } }
const native = vi.hoisted(() => ({
  page: '',
  held: [] as HeldText[],
  warned: [] as Array<[string, number]>,
  saved: new Map<string, number>(),
  latest: 0,
  cancels: 0,
  /** 剛取消過結束，還在緩衝時間內。 */
  quiet: false,
  /** 逾時作廢的寫入還卡在資料庫，之後不會再寫進去；期間前端的寫入一律回絕。 */
  stuck: false,
  tell: () => {},
}))
vi.mock('@/services/bridge', () => ({
  listen: async (_event: string, handler: () => void) => { native.tell = handler; return () => {} },
  syncHistoryEdits: async (page: string, held: HeldText[]) => {
    const { latest } = native
    if (native.page !== page) {
      native.page = page
      return { held: native.held, warned: [], latest, cancels: 0 }
    }
    for (const { editedAt } of held) native.latest = Math.max(native.latest, editedAt)
    native.held = held.filter(({ id, editedAt }) => editedAt > (native.saved.get(id) ?? 0))
    native.warned = native.warned.filter(([id]) => native.held.some((item) => item.id === id))
    return { held: null, warned: native.warned, latest, cancels: native.cancels }
  },
}))
function nativeSaved(id: string, at: number) {
  native.latest = Math.max(native.latest, at)
  native.saved.set(id, Math.max(at, native.saved.get(id) ?? 0))
  native.held = native.held.filter((item) => item.id !== id || item.editedAt > at)
  native.warned = native.warned.filter(([other, warned]) => other !== id || warned > at)
}

import { reprocessedHistoryPatch } from '@/lib/historyText'
import { composingTextHandlers } from '@/lib/imeKey'

/** 重新載入頁面時換成新的一份。 */
let edits: typeof import('../historyEdits')

type Patch = Partial<HistoryRecord>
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
  record: HistoryRecord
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
  /** 放棄全部修改後應有的樣子：最後一次存好的，不然就是原本的。 */
  base: { text: string; edited: boolean }
  /** 存檔失敗過，或接手自重新載入前的頁面：不知道資料庫裡是什麼，改回一樣的字也會存。 */
  unsure = false
  /** 輸入法正在選字，畫面上顯示的文字。 */
  selecting: string | null = null
  /** 選字前的文字，取消選字就回到這裡。 */
  confirmed = ''
  /** 選字中失焦了，等選定才離開。 */
  blurred = false
  /** 目前的編輯框，每次打開都是新的。 */
  box = { currentTarget: {} }
  ime = this.editor()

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

  editor() {
    return composingTextHandlers(
      (text, selecting) => edits.changeHistoryDraft(this.id, text, selecting),
      () => edits.commitHistoryDraft(this.id),
    )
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
          if (native.stuck) {
            this.waiting = !at
            this.unsure = true
            return reject(new Error('HISTORY_CLOSED'))
          }
          this.store(patch)
          if ('asrText' in patch && !patch.isEmpty) this.mine = null
          const held = native.held.find((item) => item.id === this.id)
          if (at) nativeSaved(this.id, at)
          else if (held && !patch.isEmpty) nativeSaved(this.id, held.editedAt)
          resolve()
        },
        fail: () => { this.write = null; this.unsure = true; reject(new Error('disk full')) },
      }
    })
  }

  store(patch: Patch) {
    const at = patch.manualEditedAt ?? this.savedAt
    this.check(at >= this.savedAt, `舊文字蓋掉新文字：${patch.llmText}`)
    this.check(!patch.manualEditedAt || this.unsure || Boolean(this.db.manualEditedAt) || patch.llmText !== (this.db.llmText || SHOWN), '沒有修改卻寫入，會標成已編輯')
    this.savedAt = at
    if (!patch.isEmpty) this.unsure = false
    Object.assign(this.db, patch)
    this.base = { text: this.db.llmText, edited: Boolean(this.db.manualEditedAt) }
  }

  /**
   * 結束 App，照 Rust 的 plan：沒提醒過的一起存，全部存好才逐筆存提醒過的。ok：都存得進去；fail：這一筆存不進去；
   * late：逾時；other：這一筆存得進去，但另有一筆沒提醒過的存不進去。meanwhile：檢查完、前端收到通知之前使用者做的事。
   */
  quit(result: 'ok' | 'fail' | 'late' | 'other', meanwhile = () => {}) {
    native.quiet = false
    const before = JSON.stringify(this.db)
    if (result === 'ok' && !native.stuck) for (const item of [...native.held]) this.storeNative(item)
    if (result === 'late' && native.held.length > 0) native.stuck = true
    const known = native.held.every(({ id, editedAt }) => native.warned.some(([other, at]) => other === id && at === editedAt))
    if (known && result !== 'other') {
      const { mine } = this
      this.left = true
      this.check(mine === null || this.db.llmText === mine || this.isBase(mine) || this.reminded.has(mine), `沒有提醒就丟掉：${mine}`)
      this.check(this.db.llmText === this.base.text && Boolean(this.db.manualEditedAt) === this.base.edited, '結束後資料庫不對')
      return
    }
    this.check(JSON.stringify(this.db) === before, '取消了結束，資料庫卻變了')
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
    const waiting = this.selecting !== null || edits.getHistoryDraft(this.id) === item.patch.llmText || edits.getHistoryEdit(this.id)?.text === item.patch.llmText
    this.check(waiting, `結束 App 時寫入已捨棄的文字 ${item.patch.llmText}`)
    this.store(item.patch)
    nativeSaved(item.id, item.editedAt)
  }

  /** 網頁當掉後重新載入。原本送出的寫入已經排在前面，先有結果；頁面裡的計時器與狀態都沒了。 */
  async reload() {
    this.write?.finish()
    await flush()
    const held = JSON.stringify(native.held)
    vi.clearAllTimers()
    this.write = null
    if (this.current) this.lateResults.add(this.current)
    this.recognition = null
    this.waiting = false
    this.unsure = true
    this.closed()
    this.record = { ...this.record, ...this.db }
    await loadPage()
    await flush()
    this.check(JSON.stringify(native.held) === held, `接手後內容變了：${held} → ${JSON.stringify(native.held)}`)
  }

  /** 編輯框不在了，選字也跟著結束。 */
  closed() {
    this.selecting = null
    this.blurred = false
    this.ime = this.editor()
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
      this.check(draft === mine || edit?.text === mine || saved || this.selecting !== null, `文字不見了：${mine}`)
      if (edit?.status === 'failed') {
        this.check(edits.getUnsavedHistoryEdits().some((item) => item.text === mine), '存檔失敗卻沒有提醒')
      }
      this.check(saved || native.held.some((item) => item.id === id && item.patch.llmText === mine), `現在結束 App 會丟掉：${mine}`)
    }
    if (!this.write && !this.waiting && !this.recognition) this.settled('')
    this.check(this.selecting === null || draft === this.selecting, `選字中的文字沒有顯示：${this.selecting}`)
    this.check(!JSON.stringify([this.db, native.held, edit]).includes('選字中'), '還沒選定的字交出去了')
    this.check(!this.deleted || !native.held.some((item) => item.id === id), '刪除後原生端還留著')
    this.check(!edit?.unsaved || edit.editedAt !== this.savedAt, '已經存好卻仍顯示未存')
    if (edits.isHistoryReprocessing(id)) {
      this.check(Boolean(this.recognition || this.write || this.waiting), '沒有事情在進行卻仍鎖住')
    }
  }
}

const event = (value: string) => ({ currentTarget: { value } })
const editable = (world: World) => edits.getHistoryDraft(world.id) !== undefined && !edits.isHistoryReprocessing(world.id)

/** 使用者在畫面上能做的。鎖住時也照樣呼叫，store 要自己擋。 */
const USER_OPS: Record<string, (world: World) => void> = {
  open: (world) => {
    if (edits.getHistoryDraft(world.id) !== undefined) return
    edits.openHistoryDraft(world.id, world.db.llmText || SHOWN)
    world.opened = edits.getHistoryDraft(world.id) ?? ''
    world.box = { currentTarget: {} }
    world.ime.onFocus(world.box)
  },
  type: (world) => {
    if (world.selecting !== null) return
    const text = `輸入${++world.serial}`
    const before = edits.getHistoryDraft(world.id)
    edits.changeHistoryDraft(world.id, text)
    if (edits.getHistoryDraft(world.id) === text && before !== undefined) world.mine = text
  },
  undo: (world) => {
    const before = edits.getHistoryDraft(world.id)
    if (before === undefined || world.mine === null || world.selecting !== null) return
    edits.changeHistoryDraft(world.id, world.opened)
    if (edits.getHistoryDraft(world.id) !== world.opened) return
    // 畫面上的字不是記錄裡的，復原後就沒有要存的東西；不確定時會存成使用者打的字
    world.mine = world.opened === SHOWN && !edits.getHistoryEdit(world.id) ? null : world.opened
  },
  // 失敗後改成和畫面上的文字一樣，仍然是還沒存的修改
  typeShown: (world) => {
    if (!edits.getFailedHistoryEdit(world.id)) return
    edits.changeHistoryDraft(world.id, SHOWN)
    if (edits.getHistoryDraft(world.id) === SHOWN) world.mine = SHOWN
  },
  blur: (world) => {
    if (world.selecting === null) return edits.commitHistoryDraft(world.id)
    world.blurred = true
    const open = editable(world)
    world.ime.onBlur()
    world.check(editable(world) === open, '選字中失焦不該關掉編輯框')
  },
  submit: (world) => edits.submitHistoryDraft(world.id),
  retryAll: () => { void edits.retryHistoryEdits() },
  esc: (world) => {
    if (world.selecting !== null) return // 是取消選字
    const editing = editable(world)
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
    if (editable(world)) world.closed() // 按下按鈕前就離開編輯框了
    void edits.reprocessHistory(world.record, world.recognize).catch(() => {})
  },
  delete: (world) => {
    world.deleted = true
    world.mine = null
    if (world.current) world.lateResults.add(world.current)
    edits.forgetDeletedHistoryEdit(world.id)
  },
}

/** 輸入法選字，以及那一列因為搜尋或重讀而消失（卸載）。 */
const SELECT_OPS: Record<string, (world: World) => void> = {
  select: (world) => {
    if (!editable(world)) return
    if (world.blurred) world.ime.onFocus(world.box)
    if (world.selecting === null) {
      world.confirmed = edits.getHistoryDraft(world.id)!
      world.ime.onCompositionStart(world.box)
    } else world.ime.onCompositionUpdate(world.box)
    world.blurred = false
    world.selecting = `選字中${++world.serial}`
    world.ime.onChange(event(world.selecting))
  },
  refocus: (world) => {
    if (!world.blurred || !editable(world)) return
    world.ime.onFocus(world.box)
    world.blurred = false
  },
  // WebKit：最後的 input 在 compositionend 之前
  choose: (world) => {
    if (world.selecting === null) return
    const text = `選定${++world.serial}`
    if (editable(world)) world.mine = text
    world.selecting = null
    world.ime.onChange(event(text))
    world.ime.onCompositionEnd(event(text))
  },
  cancelSelect: (world) => {
    if (world.selecting === null) return
    world.selecting = null
    world.ime.onCompositionEnd(event(world.confirmed))
  },
  vanish: (world) => {
    world.closed()
    edits.commitHistoryDraft(world.id)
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
  ...(native.stuck && { release: () => { native.stuck = false } }),
  ...(world.waiting && { waitRetry: () => { vi.advanceTimersByTime(500) } }),
})

const EXIT_OPS: Record<string, (world: World) => void> = {
  quit: (world) => world.quit('ok'),
  quitFail: (world) => world.quit('fail'),
  quitLate: (world) => world.quit('late'),
  quitAgain: (world) => world.quitAgain(),
}
const undoAndLeave = (world: World) => { USER_OPS.undo(world); USER_OPS.blur(world) }
/** 因為別筆而取消；或檢查完、前端還沒收到通知，使用者就復原或放棄了。 */
const OTHER_OPS: Record<string, (world: World) => void> = {
  quitOther: (world) => world.quit('other'),
  quitOtherEsc: (world) => world.quit('other', () => USER_OPS.esc(world)),
  quitOtherUndo: (world) => world.quit('other', () => USER_OPS.undo(world)),
  quitOtherUndoBlur: (world) => world.quit('other', () => undoAndLeave(world)),
  quitLateUndoBlur: (world) => world.quit('late', () => undoAndLeave(world)),
}

async function step(world: World, op: string) {
  const locked = edits.isHistoryReprocessing(world.id)
  const before = world.snapshot()
  const asking = edits.getHistoryDiscardRequest()
  if (EXIT_OPS[op]) EXIT_OPS[op](world)
  else if (OTHER_OPS[op]) OTHER_OPS[op](world)
  else if (SELECT_OPS[op]) SELECT_OPS[op](world)
  else if (op === 'reload') await world.reload()
  else if (USER_OPS[op]) USER_OPS[op](world)
  else outcomes(world)[op]()
  if (locked && LOCKED_OPS.has(op)) world.check(world.snapshot() === before, '重新辨識期間改動了這一筆')
  await flush()
  if (world.left) return
  if (edits.getHistoryDraft(world.id) === undefined) world.closed()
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
  native.stuck = false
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
  native.stuck = false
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
const SAVED = ['open', 'type', 'blur', 'writeOk']
/** 取消結束後復原、放棄，和通知交錯。 */
const UNDO_USER_OPS = ['open', 'type', 'undo', 'blur', 'retryAll', 'esc', 'reprocess', 'quitFail', 'quitLate', ...Object.keys(OTHER_OPS)]
const UNDO_SEEDS: typeof EXIT_SEEDS = [
  ['以前存過、重新辨識後又編輯', 3, {}, [...SAVED, 'reprocess', 'recognized', 'writeOk', 'open', 'type']],
  ['以前存過又編輯', 3, {}, [...SAVED, 'open', 'type']],
  ['因為別筆而取消', 4, {}, ['open', 'type', 'quitOther']],
  ['提醒過又繼續打', 3, {}, ['open', 'type', 'quitFail', 'type']],
  ['逾時作廢後', 3, {}, ['open', 'type', 'quitLate', 'release']],
  ['存檔途中又編輯時取消', 3, {}, ['open', 'type', 'blur', 'open', 'type', 'quitOther']],
  ['原本就編輯過', 3, { manualEditedAt: 1 }, ['open', 'type']],
  ['編輯中結束又復原', 4, {}, ['open', 'type']],
  ['沒有文字的記錄結束又復原', 3, EMPTY, ['open', 'type']],
]
/** 選字、那一列消失與重新載入。 */
const PAGE_USER_OPS = ['open', 'type', 'undo', 'blur', 'retryAll', 'esc', 'reprocess', 'quit', 'quitFail', 'quitOther', ...Object.keys(SELECT_OPS)]
const PAGE_SEEDS: typeof EXIT_SEEDS = [
  ['選字中', 4, {}, ['open', 'select']],
  ['打過字又選字', 3, {}, ['open', 'type', 'select']],
  ['存檔失敗後選字', 3, {}, [...FAILED, 'select']],
  ['取消結束後選字', 3, {}, ['open', 'type', 'quitOther', 'select']],
  ['選字中取消結束', 3, {}, ['open', 'type', 'select', 'quitOther']],
  ['寫入途中選字', 3, {}, ['open', 'type', 'blur', 'open', 'select']],
]
const RELOAD_SEEDS: typeof EXIT_SEEDS = [
  ['編輯中重新載入', 3, {}, ['open', 'type', 'reload']],
  ['取消結束後重新載入', 3, {}, ['open', 'type', 'quitOther', 'reload']],
  ['寫入途中又編輯時重新載入', 3, {}, ['open', 'type', 'blur', 'open', 'type', 'reload']],
  ['取消結束後可能重新載入', 3, {}, ['open', 'type', 'quitFail']],
  ['沒有文字的記錄重新載入', 3, EMPTY, ['open', 'type', 'quitOther', 'reload']],
]

async function loadPage() {
  vi.resetModules()
  edits = await import('../historyEdits')
  edits.connectHistoryExitGuard()
}

const RELOAD_OPS = ['open', 'type', 'undo', 'blur', 'retryAll', 'esc', 'reprocess', 'quit', 'quitFail', 'quitOther', 'vanish', 'reload']
const GROUPS = {
  edit: SEEDS.map((seed) => [...seed, Object.keys(USER_OPS)] as const),
  exit: EXIT_SEEDS.map((seed) => [...seed, [...EXIT_USER_OPS, ...Object.keys(EXIT_OPS)]] as const),
  undo: UNDO_SEEDS.map((seed) => [...seed, UNDO_USER_OPS] as const),
  page: [
    ...PAGE_SEEDS.map((seed) => [...seed, PAGE_USER_OPS] as const),
    ...RELOAD_SEEDS.map((seed) => [...seed, RELOAD_OPS] as const),
  ],
}

let nextId = 0
export function checkSequences(group: keyof typeof GROUPS): void {
  beforeAll(async () => {
    await loadPage()
    vi.useFakeTimers()
  })
  afterAll(() => { vi.useRealTimers() })

  it.each(GROUPS[group])('%s：往下 %i 步的所有操作都守住不變條件', async (_name, depth, record, start, ops) => {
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
}

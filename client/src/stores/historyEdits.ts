import { t } from '@/i18n'
import { historyReprocessTimeoutMs, historyTextStats, retryWhileHistoryClosed } from '@/lib/historyText'
import { listen, syncHistoryEdits, type HeldHistoryEdit, type HistoryEditSync } from '@/services/bridge'
import { updateHistoryRecord, type HistoryRecord } from '@/services/store'

/**
 * [自訂] 歷史記錄的手動修改，在資料庫確認存好之前都留在這裡。
 *
 * 編輯框離開頁面、換篩選條件時會跟著卸載，元件自己的狀態留不住存檔失敗的文字，所以放在模組裡。
 * 只放記憶體，不寫檔也不寫日誌。每次變動都和原生端對齊一次（SC-102），結束 App 時由原生端試著寫入，
 * 寫不進去的提醒一次。強制結束或當機時，還沒存入的修改仍會消失。
 *
 * 第一次存檔由失焦或卸載觸發。失敗過之後只有使用者按重試或結束 App 才再寫入：失焦可能正是因為要去按「捨棄」，
 * 自動重寫會存進使用者不要的文字。
 *
 * 失敗的修改只有四種情況會消失：寫入成功、使用者放棄、記錄刪除，或被有文字的重新辨識結果取代。
 * 不拿畫面上的文字判斷「和原本一樣，不必存」：畫面可能是代替顯示的辨識原文，也可能還沒更新。
 */
export interface HistoryEdit {
  text: string
  editedAt: number
  status: 'saving' | 'failed'
  /** 失敗過、還沒確定存好，包括正在重試的。 */
  unsaved: boolean
  /** 還在編輯框裡打，沒有送出過。 */
  typing?: boolean
}

/** 提醒用的一筆。locked：正在重新辨識，只能看與拷貝。 */
export interface UnsavedHistoryEdit {
  text: string
  status: HistoryEdit['status']
  locked: boolean
}

/** kept：結果沒有文字，為了不洗掉已有的內容而沒有寫入。 */
export type HistoryReprocessNotice =
  | { kind: 'failed'; error: unknown }
  | { kind: 'kept'; reason: Pick<HistoryRecord, 'failReason' | 'failReasonCode'> }

type SavedPatch = HeldHistoryEdit['patch']

/** 開著的編輯框裡還沒送出的文字。base 是已經存好的文字，相同就不必存；null 表示一定要存。沒打過字時 editedAt 是 0。 */
interface HistoryDraft {
  text: string
  base: string | null
  editedAt: number
}

const drafts = new Map<string, HistoryDraft>()
/**
 * 放棄修改時要回到的文字：打開編輯框時的，自己存過之後以那次為準。
 * unedited：記錄原本沒編輯過，存回它的欄位，不標「已編輯」。
 * exitAt：結束時存了使用者沒送出的字，放棄就要把原文存回；0 表示沒有。
 */
const originals = new Map<string, { text: string; unedited: Omit<SavedPatch, 'manualEditedAt'> | null; exitAt: number }>()
const edits = new Map<string, HistoryEdit>()
const queues = new Map<string, Promise<void>>()
const reprocessing = new Map<string, object>()
const notices = new Map<string, HistoryReprocessNotice>()
/** 這次開啟期間寫入成功後，記錄裡有沒有文字。只記有無，不留文字。 */
const written = new Map<string, { hasText: boolean; hasAsrText?: boolean }>()
/** 重新辨識一次只跑一筆，後面的等這個。 */
let turn: Promise<void> = Promise.resolve()
/** 已逾時但還沒結束的那一次辨識。 */
let overdue: Promise<void> | null = null
const deletedIds = new Set<string>()
const listeners = new Set<() => void>()
const savedListeners = new Set<(id: string, patch: Partial<HistoryRecord>) => void>()
let unsaved: readonly UnsavedHistoryEdit[] = []
let discardRequest: readonly string[] | null = null
/** 結束 App 時已經提醒過的修改，再結束一次就會捨棄。 */
let warned = new Map<string, number>()
let exitBlocked = false
let exitCancels = 0
/** 正在匯入，不接受新的編輯。 */
let frozen = false

/** 編輯時間同時用來分辨新舊，所以只增不減也不重複，即使在同一毫秒或時鐘被往回調。 */
let lastEditTime = 0
function editTime(): number {
  lastEditTime = Math.max(Date.now(), lastEditTime + 1)
  return lastEditTime
}

function savedPatch(id: string, text: string, manualEditedAt: number): SavedPatch {
  const { text: original, unedited } = originals.get(id) ?? {}
  if (unedited && text === original) return { ...unedited, manualEditedAt, keepUnedited: true }
  return { llmText: text, ...historyTextStats(text), manualEditedAt }
}

/** 還沒存的全部內容。編輯框裡的文字比正在寫入的新。 */
function unsavedSnapshot(): HeldHistoryEdit[] {
  const held = new Map<string, { text: string; editedAt: number }>(edits)
  for (const [id, draft] of drafts) if (draft.text !== draft.base) held.set(id, draft)
  return [...held].map(([id, { text, editedAt }]) => ({ id, editedAt, patch: savedPatch(id, text, editedAt) }))
}

/** 分辨是不是重新載入過的頁面。 */
const page = `${Date.now()}-${Math.random()}`
let connected = false
let syncing = false
/** 上次送出的內容；null 表示一定要再送。 */
let synced: string | null = null

/** 同時只有一個同步在途，期間的變動合併成最新一份，不會亂序。 */
async function syncExitGuard(): Promise<void> {
  if (!connected || syncing) return
  const snapshot = unsavedSnapshot()
  const key = JSON.stringify(snapshot)
  if (key === synced) return
  syncing = true
  synced = key
  const reply = await syncHistoryEdits(page, snapshot).catch(() => null)
  syncing = false
  if (reply) return align(reply)
  synced = null // 沒送成功時不原地重試，內容又變了才再送
  if (JSON.stringify(unsavedSnapshot()) !== key) void syncExitGuard()
}

function align(reply: HistoryEditSync): void {
  lastEditTime = Math.max(lastEditTime, reply.latest)
  if (reply.held) synced = null // 這次沒有採用，接手後再送
  for (const { id, editedAt, patch } of reply.held ?? []) {
    const draft = drafts.get(id)
    if (deletedIds.has(id) || edits.has(id) || (draft && draft.text !== draft.base)) continue
    drafts.delete(id)
    edits.set(id, { text: patch.llmText, editedAt, status: 'failed', unsaved: true })
  }
  for (const [id, at] of reply.saved) {
    const edit = edits.get(id)
    const draft = drafts.get(id)
    const stored = [draft, edit].find((item) => item?.editedAt === at)
    if (stored) reportSaved(id, savedPatch(id, stored.text, at))
    const original = originals.get(id)
    const own = reply.own.includes(id) // 以前就存好的時間也會回，只有結束時存的才算
    if (original && own) original.exitAt = stored?.text === original.text ? 0 : at
    if (edit && edit.editedAt <= at) {
      edits.delete(id)
      if (edit === stored && edit.typing) drafts.set(id, { text: edit.text, base: edit.text, editedAt: at }) // 編輯框維持開著
      else acceptText(id, edit)
    }
    if (draft && draft === stored) draft.base = draft.text
    else if (draft && own && !stored && !edits.has(id)) { // 存的那份已經復原，或又改過
      if (!draft.editedAt) Object.assign(draft, { text: original?.text ?? draft.text, editedAt: editTime() })
      draft.base = null // 改回原文也要存
    } else if (own && !stored) restoreOriginal(id)
  }
  exitCancels = reply.cancels
  warned = new Map(reply.warned)
  for (const [id, at] of warned) {
    const edit = edits.get(id)
    const draft = drafts.get(id)
    // 改由提醒列處理，失焦時不自動重寫。提醒後又改過的也列出來，否則看不到為什麼沒有結束
    if (draft && draft.text !== draft.base && (draft.editedAt === at || !edit)) keepFailedEdit(id, draft)
    else if (edit) edit.unsaved = true
  }
  notify()
}

/** 主視窗呼叫。結束 App 時的寫入有結果就重新對齊，剛開始監聽時也先對齊一次。 */
export function connectHistoryExitGuard(): () => void {
  connected = true
  const check = () => { synced = null; void syncExitGuard() }
  const listening = listen('history-exit-checked', check)
  void listening.then(check, check)
  return () => { void listening.then((stop) => stop()) }
}

function notify(): void {
  const next = [...edits].filter(([, edit]) => edit.unsaved)
    .map(([id, { text, status }]) => ({ text, status, locked: reprocessing.has(id) }))
  const same = (a: UnsavedHistoryEdit, b: UnsavedHistoryEdit) =>
    a.text === b.text && a.status === b.status && a.locked === b.locked
  if (next.length !== unsaved.length || next.some((edit, index) => !same(edit, unsaved[index]))) unsaved = next
  // 確認框問的那幾筆都不能捨棄了，就不必再問，也不能留到下次失敗時自己跳出來
  if (discardRequest && !discardRequest.some((id) => edits.get(id)?.unsaved && !reprocessing.has(id))) discardRequest = null
  exitBlocked = unsaved.length > 0 && [...edits].every(([id, edit]) => !edit.unsaved || warned.get(id) === edit.editedAt)
  void syncExitGuard()
  for (const listener of listeners) listener()
}

/** 提醒列上的每一筆都在結束 App 時提醒過。 */
export function isHistoryExitBlocked(): boolean {
  return exitBlocked
}

/** 取消過幾次結束。每次都要再說一次原因，即使內容相同。 */
export function getHistoryExitCancels(): number {
  return exitCancels
}

export function subscribeHistoryEdits(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 確實寫進資料庫之後才呼叫，列表用它更新畫面。 */
export function onHistoryEditSaved(listener: (id: string, patch: Partial<HistoryRecord>) => void): () => void {
  savedListeners.add(listener)
  return () => { savedListeners.delete(listener) }
}

/** 還沒存好的修改，包括正在寫入的。 */
export function getHistoryEdit(id: string): HistoryEdit | undefined {
  return edits.get(id)
}

export function getFailedHistoryEdit(id: string): HistoryEdit | undefined {
  const edit = edits.get(id)
  return edit?.status === 'failed' ? edit : undefined
}

/** 提醒用的清單。重試期間仍列在裡面，結果確定才消失。 */
export function getUnsavedHistoryEdits(): readonly UnsavedHistoryEdit[] {
  return unsaved
}

/** 編輯框目前的文字；undefined 表示沒有在編輯。存檔失敗的那一筆會一直開著。 */
export function getHistoryDraft(id: string): string | undefined {
  return drafts.get(id)?.text ?? getFailedHistoryEdit(id)?.text
}

/** 打開編輯框，從畫面上的文字開始改。上一次修改還在寫入時，從那份文字接著改。 */
export function openHistoryDraft(id: string, shownText: string, record?: HistoryRecord): void {
  if (frozen || deletedIds.has(id) || reprocessing.has(id) || getHistoryDraft(id) !== undefined) return
  const unedited = record && !record.manualEditedAt
    ? { llmText: record.llmText ?? '', charCount: record.charCount, isEmpty: Boolean(record.isEmpty) } : null
  // 已經有的不覆蓋：原生端可能剛存好放棄的字，畫面上的不一定是原文
  if (!originals.has(id)) originals.set(id, { text: shownText, unedited, exitAt: 0 })
  const base = edits.get(id)?.text ?? shownText
  drafts.set(id, { text: base, base, editedAt: 0 })
  notices.delete(id)
  notify()
}

export function changeHistoryDraft(id: string, text: string): void {
  if (reprocessing.has(id)) return
  const failed = getFailedHistoryEdit(id)
  const draft = drafts.get(id)
  if (failed) edits.set(id, { ...failed, text, editedAt: editTime(), typing: true })
  else if (draft) drafts.set(id, { ...draft, text, editedAt: editTime() })
  else return
  notify()
}

/** 失焦或卸載。打開後沒改過就不必存；失敗過的文字留著等使用者決定，不在這裡重寫。 */
export function commitHistoryDraft(id: string): void {
  const draft = drafts.get(id)
  const failed = getFailedHistoryEdit(id)
  if (failed) failed.typing = false
  if (!draft) return
  drafts.delete(id)
  if (draft.text !== draft.base) return void saveHistoryEdit(id, draft.text, draft.editedAt)
  if (draft.editedAt && !edits.has(id)) acceptText(id, draft) // 結束時已經存好，失焦就是要留下
  notify()
}

/** 使用者明確要求存檔：編輯框的「重試」與快捷鍵。 */
export function submitHistoryDraft(id: string): void {
  commitHistoryDraft(id)
  const failed = getFailedHistoryEdit(id)
  if (failed) void saveHistoryEdit(id, failed.text, failed.editedAt)
}

/** Esc 或捨棄：放棄還沒存的文字。正在寫入的不受影響，重新辨識中的不能放棄。 */
export function cancelHistoryDraft(id: string): void {
  if (reprocessing.has(id)) return
  drafts.delete(id)
  if (getFailedHistoryEdit(id)) edits.delete(id)
  restoreOriginal(id)
  notify()
}

/** 使用者已經放棄修改。結束時存過的話，把原文存回；還有別份在等結果時由那一份決定。 */
function restoreOriginal(id: string): void {
  const original = originals.get(id)
  if (!original?.exitAt || edits.has(id)) return
  if (reprocessing.has(id)) keepFailedEdit(id, { text: original.text, editedAt: editTime() }) // 辨識中不能寫，先留著
  else void saveHistoryEdit(id, original.text)
}

/** 使用者送出的文字已經存好，或被結束時存的更新的字取代：之後放棄就回到這裡。 */
function acceptText(id: string, { text, editedAt }: { text: string; editedAt: number }): void {
  const original = originals.get(id)
  if (original && text !== original.text) Object.assign(original, { text, unedited: null })
  if (original && editedAt >= original.exitAt) original.exitAt = 0
}

/** 同一筆記錄的寫入一律排隊。前一次失敗不影響後面的。 */
function enqueue(id: string, write: () => Promise<void>): Promise<void> {
  const run = (queues.get(id) ?? Promise.resolve()).then(write)
  const tail = run.catch(() => {}).finally(() => {
    if (queues.get(id) === tail) queues.delete(id)
  })
  queues.set(id, tail)
  return run
}

/** 沒存成功。寫入期間又打開編輯框時，那裡的文字比較新。 */
function keepFailedEdit(id: string, edit: { text: string; editedAt: number }): void {
  const draft = drafts.get(id) ?? edit
  const typing = drafts.has(id) && draft.editedAt > 0 // 只是打開而沒打字的不算
  edits.set(id, { text: draft.text, editedAt: draft.editedAt || edit.editedAt, status: 'failed', unsaved: true, typing })
  drafts.delete(id)
}

function reportSaved(id: string, { keepUnedited, ...patch }: SavedPatch): void {
  if (!deletedIds.has(id)) written.set(id, { ...written.get(id), hasText: !patch.isEmpty })
  for (const listener of savedListeners) listener(id, keepUnedited ? { ...patch, manualEditedAt: null } : patch)
}

/**
 * 存一筆修改。不會拋錯，失敗時文字留著等重試。同一筆依序寫入，只有最後的內容算數。
 * 重新辨識期間不接受：存好之後會被辨識結果蓋掉。原本沒存成功的文字仍留著。
 */
export function saveHistoryEdit(id: string, text: string, editedAt = editTime()): Promise<void> {
  if (deletedIds.has(id) || reprocessing.has(id)) return Promise.resolve()
  const edit: HistoryEdit = { text, editedAt, status: 'saving', unsaved: edits.get(id)?.unsaved ?? false }
  edits.set(id, edit)
  notify()

  return enqueue(id, async () => {
    if (edits.get(id) !== edit) return // 排隊時又改了一次，或這筆已刪除
    const patch = savedPatch(id, text, editedAt)
    try {
      await updateHistoryRecord(id, patch)
    } catch {
      if (edits.get(id) !== edit) return
      keepFailedEdit(id, edit)
      notify()
      return
    }
    if (edits.get(id) === edit) {
      edits.delete(id)
      notify()
    }
    acceptText(id, edit)
    reportSaved(id, patch)
  })
}

export function isHistoryReprocessing(id: string): boolean {
  return reprocessing.has(id)
}

/** 上一次重新辨識沒有寫入結果的原因。離開頁面再回來仍看得到，再辨識一次或開始編輯時清掉。 */
export function getHistoryReprocessNotice(id: string): HistoryReprocessNotice | undefined {
  return notices.get(id)
}

/** 沒有文字的結果會不會洗掉已有的內容：不只正文，僅剩的辨識原文也算。 */
function wouldLoseText(record: HistoryRecord, patch: Partial<HistoryRecord>): boolean {
  if (!patch.isEmpty) return false
  const { hasText, hasAsrText } = {
    hasText: !record.isEmpty && Boolean((record.llmText || record.asrText)?.trim()),
    hasAsrText: Boolean(record.asrText?.trim()),
    ...written.get(record.id), // 列表可能還是舊的，以這次開啟期間最後寫入的為準
  }
  return hasText || (hasAsrText && !patch.asrText?.trim())
}

/**
 * 重新辨識一筆記錄並寫入結果。寫入有文字的結果後，之前的修改不再有效；
 * 結果沒有文字而記錄已有文字時不寫入，只留下原因。失敗時照樣拋錯，修改保留。
 *
 * 進行期間不能修改這一筆：否則辨識期間存好的新文字，會無聲地被辨識結果蓋掉。
 * 狀態放在這裡而不是元件，離開頁面再回來仍然有效。
 *
 * 有時限：逾時就解鎖，晚到的結果不寫入。本機推論無法取消，逾時後仍占用模型；此時再開始一次只會
 * 跟著等，中途換過模型還可能用錯模型，所以舊的結束前不開始新的。同理一次只跑一筆，輪到才計時。
 */
export async function reprocessHistory(
  record: HistoryRecord,
  recognize: () => Promise<Partial<HistoryRecord>>,
): Promise<void> {
  const { id } = record
  if (reprocessing.has(id) || deletedIds.has(id)) return
  commitHistoryDraft(id)
  const job = { expired: false }
  const active = () => reprocessing.get(id) === job && !job.expired // 刪除、清除歷史或逾時後不再寫入
  reprocessing.set(id, job)
  notices.delete(id)
  notify()

  const previous = turn
  let endTurn!: () => void
  turn = new Promise((resolve) => { endTurn = resolve })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await previous
    if (!active()) return
    if (overdue) throw new Error(t('record.reprocessBusy'))

    const run = async () => {
      const patch = await recognize()
      await enqueue(id, async () => {
        if (!active()) return
        clearTimeout(timer) // 寫入送出後收不回來，要等它的結果
        const stored = await retryWhileHistoryClosed(async () => {
          if (!active()) return false
          if (wouldLoseText(record, patch)) throw new Error('HISTORY_TEXT_KEPT')
          await updateHistoryRecord(id, patch)
          return active()
        }, 60).catch((error: unknown) => {
          if (String(error).includes('HISTORY_CLOSED')) throw new Error(t('record.reprocessNotSaved')) // 等了約 30 秒
          if (!String(error).includes('HISTORY_TEXT_KEPT')) throw error
          if (active()) notices.set(id, { kind: 'kept', reason: { failReason: patch.failReason, failReasonCode: patch.failReasonCode } })
          return false
        })
        if (!stored) return
        written.set(id, { hasText: !patch.isEmpty, hasAsrText: Boolean(patch.asrText?.trim()) })
        // 結果沒有文字時留著修改，那可能是這一筆僅剩的內容
        if (!patch.isEmpty) for (const state of [originals, edits]) state.delete(id)
        for (const listener of savedListeners) listener(id, patch)
      })
    }
    await new Promise<void>((resolve, reject) => {
      const running = run()
      running.then(resolve, reject)
      timer = setTimeout(() => {
        job.expired = true
        overdue = running
        const clear = () => { overdue = null }
        running.then(clear, clear)
        reject(new Error(t('record.reprocessTimedOut')))
      }, historyReprocessTimeoutMs(record))
    })
  } catch (error) {
    if (reprocessing.get(id) === job) notices.set(id, { kind: 'failed', error })
    throw error
  } finally {
    clearTimeout(timer)
    endTurn()
    if (reprocessing.get(id) === job) reprocessing.delete(id)
    notify()
  }
}

/** 全部重試。重新辨識中的那幾筆略過，等辨識結束再決定。 */
export async function retryHistoryEdits(): Promise<void> {
  const pending = [...edits].filter(([, edit]) => edit.status === 'failed')
  await Promise.all(pending.map(([id, edit]) => saveHistoryEdit(id, edit.text, edit.editedAt)))
}

/** 等使用者確認捨棄的那幾筆；null 表示沒有在問。 */
export function getHistoryDiscardRequest(): readonly string[] | null {
  return discardRequest
}

/** 要求捨棄。重新辨識中的不算在內；寫入送出後就收不回來，所以有任何一筆在重試時不接受。 */
export function requestHistoryDiscard(): void {
  const pending = [...edits].filter(([id, edit]) => edit.unsaved && !reprocessing.has(id))
  if (pending.length === 0 || pending.some(([, edit]) => edit.status === 'saving')) return
  discardRequest = pending.map(([id]) => id)
  notify()
}

export function cancelHistoryDiscard(): void {
  discardRequest = null
  notify()
}

/** 使用者確認捨棄：只丟掉確認框問的那幾筆，之後才失敗的不算在內。 */
export function discardHistoryEdits(ids: readonly string[]): void {
  for (const id of ids) if (getFailedHistoryEdit(id)) cancelHistoryDraft(id)
  notify()
}

/** 等所有存檔有結果的上限。 */
const SETTLE_TIMEOUT_MS = 2000

/**
 * 匯入前先把修改存好，並停止新的編輯：匯入後的歷史不能再被舊的文字改寫。
 * 有存不進去或等不到結果的就回 false，不匯入。匯入失敗時呼叫 resumeHistoryEdits。
 */
export async function settleHistoryEdits(): Promise<boolean> {
  frozen = true
  for (const id of [...drafts.keys()]) commitHistoryDraft(id)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, SETTLE_TIMEOUT_MS) })
  await Promise.race([Promise.all(queues.values()), timeout])
  clearTimeout(timer)
  if (edits.size === 0 && queues.size === 0) return true
  resumeHistoryEdits()
  return false
}

export function resumeHistoryEdits(): void {
  frozen = false
  synced = null // 匯入時原生端已清空
  notify()
}

/** 記錄已刪除：丟掉還沒存的修改，之後編輯框卸載時也不再寫回。 */
export function forgetDeletedHistoryEdit(id: string): void {
  deletedIds.add(id)
  for (const state of [drafts, originals, edits, reprocessing, notices, written]) state.delete(id)
  notify()
}

/** 歷史已全部清除：修改的文字也不留，進行中的重新辨識不再寫入。 */
export function forgetAllHistoryEdits(): void {
  for (const state of [drafts, originals, edits, reprocessing, notices, written]) state.clear()
  notify()
}

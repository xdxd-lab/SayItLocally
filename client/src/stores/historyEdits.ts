import { t } from '@/i18n'
import { historyReprocessTimeoutMs, historyTextStats } from '@/lib/historyText'
import { updateHistoryRecord, type HistoryRecord } from '@/services/store'

/**
 * [自訂] 歷史記錄的手動修改，在資料庫確認存好之前都留在這裡。
 *
 * 編輯框離開頁面、換篩選條件時會跟著卸載，元件自己的狀態留不住存檔失敗的文字，所以放在模組裡。
 * 只放記憶體，不寫檔也不寫日誌：結束 App 後，還沒存入的修改會消失。
 *
 * 第一次存檔由失焦或卸載觸發。失敗過之後只有使用者按重試才再寫入：失焦可能正是因為要去按「捨棄」，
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

export type SavedHistoryEdit = Pick<HistoryRecord, 'llmText' | 'charCount' | 'isEmpty' | 'manualEditedAt'>

/** 開著的編輯框裡還沒送出的文字。base 是打開時的文字，沒改就不必存。 */
interface HistoryDraft {
  text: string
  base: string
}

const drafts = new Map<string, HistoryDraft>()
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

function notify(): void {
  const next = [...edits].filter(([, edit]) => edit.unsaved)
    .map(([id, { text, status }]) => ({ text, status, locked: reprocessing.has(id) }))
  const same = (a: UnsavedHistoryEdit, b: UnsavedHistoryEdit) =>
    a.text === b.text && a.status === b.status && a.locked === b.locked
  if (next.length !== unsaved.length || next.some((edit, index) => !same(edit, unsaved[index]))) unsaved = next
  // 確認框問的那幾筆都不能捨棄了，就不必再問，也不能留到下次失敗時自己跳出來
  if (discardRequest && !discardRequest.some((id) => edits.get(id)?.unsaved && !reprocessing.has(id))) discardRequest = null
  for (const listener of listeners) listener()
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
export function openHistoryDraft(id: string, shownText: string): void {
  if (deletedIds.has(id) || reprocessing.has(id) || getHistoryDraft(id) !== undefined) return
  const base = edits.get(id)?.text ?? shownText
  drafts.set(id, { text: base, base })
  notices.delete(id)
  notify()
}

export function changeHistoryDraft(id: string, text: string): void {
  if (reprocessing.has(id)) return
  const failed = getFailedHistoryEdit(id)
  const draft = drafts.get(id)
  if (failed) edits.set(id, { ...failed, text, editedAt: Date.now() })
  else if (draft) drafts.set(id, { ...draft, text })
  else return
  notify()
}

/** 失焦或卸載。打開後沒改過就不必存；失敗過的文字留著等使用者決定，不在這裡重寫。 */
export function commitHistoryDraft(id: string): void {
  const draft = drafts.get(id)
  if (!draft) return
  drafts.delete(id)
  if (draft.text === draft.base) notify()
  else void saveHistoryEdit(id, draft.text)
}

/** 使用者明確要求存檔：編輯框的「重試」與快捷鍵。 */
export function submitHistoryDraft(id: string): void {
  commitHistoryDraft(id)
  const failed = getFailedHistoryEdit(id)
  if (failed) void saveHistoryEdit(id, failed.text, failed.editedAt)
}

/** Esc：放棄編輯框裡的文字。正在寫入的不受影響。 */
export function cancelHistoryDraft(id: string): void {
  if (reprocessing.has(id)) return
  drafts.delete(id)
  if (getFailedHistoryEdit(id)) edits.delete(id)
  notify()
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

/**
 * 存一筆修改。不會拋錯，失敗時文字留著等重試。同一筆依序寫入，只有最後的內容算數。
 * 重新辨識期間不接受：存好之後會被辨識結果蓋掉。原本沒存成功的文字仍留著。
 */
export function saveHistoryEdit(id: string, text: string, editedAt = Date.now()): Promise<void> {
  if (deletedIds.has(id) || reprocessing.has(id)) return Promise.resolve()
  const edit: HistoryEdit = { text, editedAt, status: 'saving', unsaved: edits.get(id)?.unsaved ?? false }
  edits.set(id, edit)
  notify()

  return enqueue(id, async () => {
    if (edits.get(id) !== edit) return // 排隊時又改了一次，或這筆已刪除
    const patch: SavedHistoryEdit = {
      llmText: text,
      ...historyTextStats(text),
      manualEditedAt: editedAt,
    }
    try {
      await updateHistoryRecord(id, patch)
    } catch {
      if (edits.get(id) !== edit) return
      // 寫入期間又打開編輯框時，那裡的文字比較新
      edits.set(id, { ...edit, text: drafts.get(id)?.text ?? text, status: 'failed', unsaved: true })
      drafts.delete(id)
      notify()
      return
    }
    if (!deletedIds.has(id)) written.set(id, { ...written.get(id), hasText: !patch.isEmpty })
    if (edits.get(id) === edit) {
      edits.delete(id)
      notify()
    }
    for (const listener of savedListeners) listener(id, patch)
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
        if (wouldLoseText(record, patch)) {
          notices.set(id, { kind: 'kept', reason: { failReason: patch.failReason, failReasonCode: patch.failReasonCode } })
          return
        }
        await updateHistoryRecord(id, patch)
        if (!active()) return
        written.set(id, { hasText: !patch.isEmpty, hasAsrText: Boolean(patch.asrText?.trim()) })
        // 結果沒有文字時留著修改，那可能是這一筆僅剩的內容
        if (!patch.isEmpty) edits.delete(id)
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
  for (const id of ids) if (getFailedHistoryEdit(id) && !reprocessing.has(id)) edits.delete(id)
  notify()
}

/** 記錄已刪除：丟掉還沒存的修改，之後編輯框卸載時也不再寫回。 */
export function forgetDeletedHistoryEdit(id: string): void {
  deletedIds.add(id)
  for (const state of [drafts, edits, reprocessing, notices, written]) state.delete(id)
  notify()
}

/** 歷史已全部清除：修改的文字也不留，進行中的重新辨識不再寫入。 */
export function forgetAllHistoryEdits(): void {
  for (const state of [drafts, edits, reprocessing, notices, written]) state.clear()
  notify()
}

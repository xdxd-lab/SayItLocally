import { historyTextStats } from '@/lib/historyText'
import { updateHistoryRecord, type HistoryRecord } from '@/services/store'

/**
 * [自訂] 歷史記錄的手動修改，在資料庫確認存好之前都留在這裡。
 *
 * 編輯框離開頁面、換篩選條件時會跟著卸載，元件自己的狀態留不住存檔失敗的文字，所以放在模組裡。
 * 只放記憶體，不寫檔也不寫日誌：結束 App 後，還沒存入的修改會消失。
 *
 * 第一次存檔由失焦或卸載觸發。失敗過之後只有使用者按重試才再寫入：失焦可能正是因為要去按「捨棄」，
 * 自動重寫會存進使用者不要的文字。
 */
export interface HistoryEdit {
  text: string
  editedAt: number
  status: 'saving' | 'failed'
  /** 失敗過、還沒確定存好，包括正在重試的。 */
  unsaved: boolean
}

export type SavedHistoryEdit = Pick<HistoryRecord, 'llmText' | 'charCount' | 'isEmpty' | 'manualEditedAt'>

/** 開著的編輯框裡還沒送出的文字。base 是打開時的文字，沒改就不必存。 */
interface HistoryDraft {
  text: string
  base: string
}

const drafts = new Map<string, HistoryDraft>()
const edits = new Map<string, HistoryEdit>()
const queues = new Map<string, Promise<void>>()
const reprocessing = new Set<string>()
const deletedIds = new Set<string>()
const listeners = new Set<() => void>()
const savedListeners = new Set<(id: string, patch: Partial<HistoryRecord>) => void>()
let unsaved: readonly HistoryEdit[] = []
let discardRequest: readonly string[] | null = null

function notify(): void {
  const next = [...edits.values()].filter((edit) => edit.unsaved)
  if (next.length !== unsaved.length || next.some((edit, index) => edit !== unsaved[index])) unsaved = next
  // 確認框問的那幾筆都已存好或不在了，就不必再問，也不能留到下次失敗時自己跳出來
  if (discardRequest && !discardRequest.some((id) => edits.get(id)?.unsaved)) discardRequest = null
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
export function getUnsavedHistoryEdits(): readonly HistoryEdit[] {
  return unsaved
}

/** 編輯框目前的文字；undefined 表示沒有在編輯。存檔失敗的那一筆會一直開著。 */
export function getHistoryDraft(id: string): string | undefined {
  return drafts.get(id)?.text ?? getFailedHistoryEdit(id)?.text
}

/** 打開編輯框。上一次修改還在寫入時，從那份文字接著改。 */
export function openHistoryDraft(id: string, savedText: string): void {
  if (deletedIds.has(id) || reprocessing.has(id) || getHistoryDraft(id) !== undefined) return
  const base = edits.get(id)?.text ?? savedText
  drafts.set(id, { text: base, base })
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

/** 失焦或卸載。失敗過的文字留著等使用者決定，不在這裡重寫；改回原本的內容就不必存了。 */
export function commitHistoryDraft(id: string, savedText: string): void {
  const failed = getFailedHistoryEdit(id)
  if (failed) {
    if (failed.text !== savedText) return
    edits.delete(id)
    notify()
    return
  }
  const draft = drafts.get(id)
  if (!draft) return
  drafts.delete(id)
  if (draft.text === draft.base) notify()
  else void saveHistoryEdit(id, draft.text)
}

/** 使用者明確要求存檔：編輯框的「重試」與快捷鍵。 */
export function submitHistoryDraft(id: string, savedText: string): void {
  commitHistoryDraft(id, savedText)
  const failed = getFailedHistoryEdit(id)
  if (failed) void saveHistoryEdit(id, failed.text, failed.editedAt)
}

/** Esc：放棄編輯框裡的文字。正在寫入的不受影響。 */
export function cancelHistoryDraft(id: string): void {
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

/** 存一筆修改。不會拋錯，失敗時文字留著等重試。同一筆依序寫入，只有最後的內容算數。 */
export function saveHistoryEdit(id: string, text: string, editedAt = Date.now()): Promise<void> {
  if (deletedIds.has(id)) return Promise.resolve()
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

/**
 * 重新辨識一筆記錄並寫入結果。寫入有文字的結果後，之前的修改不再有效，重試或失焦都不會把舊文字寫回；
 * 辨識或寫入失敗時照樣拋錯，修改保留。
 *
 * 進行期間不能修改這一筆：否則辨識期間存好的新文字，會無聲地被辨識結果蓋掉。
 * 狀態放在這裡而不是元件，離開頁面再回來仍然有效。
 */
export async function reprocessHistory(
  id: string,
  recognize: () => Promise<Partial<HistoryRecord>>,
): Promise<void> {
  if (reprocessing.has(id) || deletedIds.has(id)) return
  const draft = drafts.get(id)
  if (draft) commitHistoryDraft(id, draft.base)
  reprocessing.add(id)
  notify()
  try {
    const patch = await recognize()
    await enqueue(id, async () => {
      if (deletedIds.has(id)) return
      await updateHistoryRecord(id, patch)
      // 結果沒有文字時留著修改，那可能是這一筆僅剩的內容
      if (!patch.isEmpty) edits.delete(id)
      notify()
      for (const listener of savedListeners) listener(id, patch)
    })
  } finally {
    reprocessing.delete(id)
    notify()
  }
}

export async function retryHistoryEdits(): Promise<void> {
  const pending = [...edits].filter(([, edit]) => edit.status === 'failed')
  await Promise.all(pending.map(([id, edit]) => saveHistoryEdit(id, edit.text, edit.editedAt)))
}

/** 等使用者確認捨棄的那幾筆；null 表示沒有在問。 */
export function getHistoryDiscardRequest(): readonly string[] | null {
  return discardRequest
}

/** 要求捨棄。寫入送出後就收不回來，所以有任何一筆在重試時不接受。 */
export function requestHistoryDiscard(): void {
  const pending = [...edits].filter(([, edit]) => edit.unsaved)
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
  for (const id of ids) if (getFailedHistoryEdit(id)) edits.delete(id)
  notify()
}

/** 記錄已刪除：丟掉還沒存的修改，之後編輯框卸載時也不再寫回。 */
export function forgetDeletedHistoryEdit(id: string): void {
  deletedIds.add(id)
  drafts.delete(id)
  edits.delete(id)
  notify()
}

/** 歷史已全部清除：修改的文字也不留。 */
export function forgetAllHistoryEdits(): void {
  drafts.clear()
  edits.clear()
  notify()
}

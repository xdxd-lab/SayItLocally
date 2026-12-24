import { historyTextStats } from '@/lib/historyText'
import { updateHistoryRecord, type HistoryRecord } from '@/services/store'

/**
 * [自訂] 歷史記錄的手動修改，在資料庫確認存好之前都留在這裡。
 *
 * 編輯框離開頁面、換篩選條件時會跟著卸載，元件自己的狀態留不住存檔失敗的文字，所以放在模組裡。
 * 只放記憶體，不寫檔也不寫日誌：結束 App 後，還沒存入的修改會消失。
 */
export interface HistoryEdit {
  text: string
  editedAt: number
  status: 'saving' | 'failed'
  /** 失敗過、還沒確定存好，包括正在重試的。 */
  unsaved: boolean
}

export type SavedHistoryEdit = Pick<HistoryRecord, 'llmText' | 'charCount' | 'isEmpty' | 'manualEditedAt'>

const edits = new Map<string, HistoryEdit>()
const queues = new Map<string, Promise<void>>()
const deletedIds = new Set<string>()
const listeners = new Set<() => void>()
const savedListeners = new Set<(id: string, patch: SavedHistoryEdit) => void>()
let unsaved: readonly HistoryEdit[] = []

function notify(): void {
  unsaved = [...edits.values()].filter((edit) => edit.unsaved)
  for (const listener of listeners) listener()
}

export function subscribeHistoryEdits(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 確實寫進資料庫之後才呼叫，列表用它更新畫面。 */
export function onHistoryEditSaved(listener: (id: string, patch: SavedHistoryEdit) => void): () => void {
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

/**
 * 提醒用的清單。重試期間仍列在裡面：點提醒的按鈕會讓編輯框失焦並觸發重試，
 * 提醒若在那一刻消失，那一下就點空了。
 */
export function getUnsavedHistoryEdits(): readonly HistoryEdit[] {
  return unsaved
}

/** 存一筆修改。不會拋錯，失敗時文字留著等重試。同一筆依序寫入，只有最後的內容算數。 */
export function saveHistoryEdit(id: string, text: string, editedAt = Date.now()): Promise<void> {
  if (deletedIds.has(id)) return Promise.resolve()
  const edit: HistoryEdit = { text, editedAt, status: 'saving', unsaved: edits.get(id)?.unsaved ?? false }
  edits.set(id, edit)
  notify()

  const run = (queues.get(id) ?? Promise.resolve()).then(async () => {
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
      edits.set(id, { ...edit, status: 'failed', unsaved: true })
      notify()
      return
    }
    if (edits.get(id) === edit) {
      edits.delete(id)
      notify()
    }
    for (const listener of savedListeners) listener(id, patch)
  }).finally(() => {
    if (queues.get(id) === run) queues.delete(id)
  })
  queues.set(id, run)
  return run
}

export async function retryHistoryEdits(): Promise<void> {
  const pending = [...edits].filter(([, edit]) => edit.status === 'failed')
  await Promise.all(pending.map(([id, edit]) => saveHistoryEdit(id, edit.text, edit.editedAt)))
}

/** 使用者放棄修改。正在寫入的不受影響。 */
export function discardFailedHistoryEdit(id: string): void {
  if (!getFailedHistoryEdit(id)) return
  edits.delete(id)
  notify()
}

export function discardFailedHistoryEdits(): void {
  for (const [id, edit] of edits) if (edit.status === 'failed') edits.delete(id)
  notify()
}

/** 記錄已刪除：丟掉還沒存的修改，之後編輯框卸載時也不再寫回。 */
export function forgetDeletedHistoryEdit(id: string): void {
  deletedIds.add(id)
  edits.delete(id)
  notify()
}

/** 歷史已全部清除：修改的文字也不留。 */
export function forgetAllHistoryEdits(): void {
  edits.clear()
  notify()
}

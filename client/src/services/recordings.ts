import type { TranslationKey } from '@/i18n'
import * as bridge from './bridge'

/** 與 commands/recordings.rs 的代碼一致。這三種情況都沒有刪除任何錄音。 */
const REFUSED = {
  RECORDINGS_CHANGED: 'changed',
  RECORDINGS_BUSY: 'busy',
  RECORDINGS_PROTECTED: 'protected',
} as const

export type RecordingDeletionOutcome =
  | { kind: 'done'; result: bridge.RecordingDeletion }
  | { kind: (typeof REFUSED)[keyof typeof REFUSED] | 'failed' }

/** [自訂] SC-93：刪除使用者確認過的錄音。不拋錯；不論結果都通知其他畫面重讀。 */
export async function deleteStoredRecordings(
  confirmed: string[],
  includeFavorites: boolean,
): Promise<RecordingDeletionOutcome> {
  try {
    return { kind: 'done', result: await bridge.recordingsDelete(confirmed, includeFavorites) }
  } catch (error) {
    const code = Object.keys(REFUSED).find((key) => String(error).includes(key)) as keyof typeof REFUSED | undefined
    return { kind: code ? REFUSED[code] : 'failed' }
  } finally {
    void bridge.emit('history-updated')
  }
}

export interface DeletionMessage {
  tone: 'success' | 'error'
  parts: { textKey: TranslationKey; params?: Record<string, number> }[]
}

/** 結果要說的話。只要有一份刪不掉，就不能說成全部成功。 */
export function deletionMessage(outcome: RecordingDeletionOutcome): DeletionMessage {
  if (outcome.kind !== 'done') {
    const textKey = ({
      changed: 'recordings.changed',
      busy: 'recordings.busy',
      protected: 'recordings.protected',
      failed: 'recordings.deleteFailed',
    } as const)[outcome.kind]
    return { tone: 'error', parts: [{ textKey }] }
  }
  const { deleted, failed, kept, historyUpdated } = outcome.result
  const parts: DeletionMessage['parts'] = [failed > 0
    ? { textKey: 'recordings.partlyDeleted', params: { deleted, failed } }
    : { textKey: 'recordings.deleted', params: { deleted } }]
  if (kept > 0) parts.push({ textKey: 'recordings.keptFavorites', params: { kept } })
  if (!historyUpdated) parts.push({ textKey: 'recordings.linksRemain' })
  return { tone: failed > 0 || !historyUpdated ? 'error' : 'success', parts }
}

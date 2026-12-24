// [自訂] SC-93：錄音保存提示與「刪除所有錄音」的判斷。不碰 React 與儲存，方便測試。

import type { TranslationKey } from '@/i18n'
import type { RecordingRetention, StoredRecording } from '@/services/bridge'
import { KEEP_FOREVER } from './retention'

export interface RecordingNotice {
  textKey: TranslationKey
  params?: { days: number }
}

/**
 * 要不要提醒「錄音會存在這台電腦」，以及保留多久。
 * undefined 是還在讀取，先不顯示；null 是讀不到，照實說無法確認。
 * 歷史關閉時錄音不會存檔，所以不提醒。
 */
export function recordingNotice(status: RecordingRetention | null | undefined): RecordingNotice | null {
  if (status === undefined) return null
  if (status === null) return { textKey: 'recordings.noticeUnreadable' }
  if (!status.historyEnabled || !status.recordingsEnabled) return null
  if (status.days === KEEP_FOREVER) return { textKey: 'recordings.noticeForever' }
  if (status.days === null) return { textKey: 'recordings.noticeInvalidDays' }
  if (status.cleanupPaused) return { textKey: 'recordings.noticePaused' }
  return { textKey: 'recordings.noticeDays', params: { days: status.days } }
}

interface RecordingGroup {
  count: number
  bytes: number
}

export interface RecordingDeletionPlan {
  /** 使用者看到會被刪除的檔名，送給 Rust 比對。 */
  names: string[]
  remove: RecordingGroup
  keep: RecordingGroup
  /** 會被刪除、但沒有歷史記錄的份數。 */
  unlinked: number
}

export function sumRecordings(recordings: readonly StoredRecording[]): RecordingGroup {
  return { count: recordings.length, bytes: recordings.reduce((total, recording) => total + recording.sizeBytes, 0) }
}

export function planRecordingDeletion(
  recordings: readonly StoredRecording[],
  includeFavorites: boolean,
): RecordingDeletionPlan {
  const removed = recordings.filter((recording) => includeFavorites || !recording.favorite)
  const kept = recordings.filter((recording) => !includeFavorites && recording.favorite)
  return {
    names: removed.map((recording) => recording.name),
    remove: sumRecordings(removed),
    keep: sumRecordings(kept),
    unlinked: removed.filter((recording) => !recording.linked).length,
  }
}

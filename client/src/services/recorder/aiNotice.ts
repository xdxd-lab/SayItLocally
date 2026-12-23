import type { FinalResult } from '../transcription/types'
import type { TranslationKey } from '@/i18n'

/**
 * [自訂] 文字插入後要不要提示「AI 沒有完成」。
 *
 * 只看 failed 與 unavailable。AI 關閉、語音太短這類略過（skipped）是照設定走，不打擾。
 * 膠囊只有一行、最窄約 300px，文案要短，過長會被裁掉。
 */
export function aiNoticeKey(
  aiStatus: FinalResult['aiStatus'],
  selectionUnchanged: boolean,
): TranslationKey | null {
  if (aiStatus !== 'failed' && aiStatus !== 'unavailable') return null
  return selectionUnchanged ? 'overlay.toastAiSelectionUnchanged' : 'overlay.toastAiFailed'
}

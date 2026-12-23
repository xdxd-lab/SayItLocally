import type { FinalResult } from '../transcription/types'
import type { TranslationKey } from '@/i18n'

/**
 * [自訂] 文字插入後要不要提示「AI 沒有完成」。
 *
 * 只看 failed 與 unavailable。AI 關閉、語音太短這類略過（skipped）是照設定走，不打擾。
 * 膠囊只有一行，寬度跟使用者選的懸浮窗寬度走。短版視窗 200px，扣掉邊距後文字只有 160px，
 * 過長會被裁掉，所以兩種語言的文案都要放得進 160px（12px 字）。
 */
export function aiNoticeKey(
  aiStatus: FinalResult['aiStatus'],
  selectionUnchanged: boolean,
): TranslationKey | null {
  if (aiStatus !== 'failed' && aiStatus !== 'unavailable') return null
  return selectionUnchanged ? 'overlay.toastAiSelectionUnchanged' : 'overlay.toastAiFailed'
}

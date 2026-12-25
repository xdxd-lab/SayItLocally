import { t } from '@/i18n'
import { MAX_RECORDING_SEC } from '@/services/recorder/types'
import type { HistoryRecord } from '@/services/store'

/** [自訂] 歷史記錄的字數與是否為空，一律照實際存入的文字算，統計才對得上畫面。 */
export function historyTextStats(text: string | null | undefined): { charCount: number; isEmpty: boolean } {
  const isEmpty = !text?.trim()
  return { charCount: isEmpty ? 0 : text!.length, isEmpty }
}

/**
 * [自訂] 沒有文字時的原因。辨識有出字、是後面的處理把它清空的，要和沒辨識到分開，
 * 使用者才知道該檢查替換規則。有文字時沒有原因。
 */
export function historyEmptyReason(
  text: string | null | undefined,
  asrText: string | null | undefined,
): Pick<HistoryRecord, 'failReason' | 'failReasonCode'> {
  if (!historyTextStats(text).isEmpty) return {}
  return asrText?.trim()
    ? { failReason: t('recorder.emptyAfterProcessing'), failReasonCode: 'empty_after_processing' }
    : { failReason: t('recorder.noTranscript'), failReasonCode: 'no_transcript' }
}

type ReprocessedFields = Pick<
  HistoryRecord,
  'asrText' | 'llmText' | 'asrMs' | 'llmMs' | 'workMode' | 'asrProvider' | 'aiSource' | 'aiStatus' | 'aiProvider' | 'aiModel'
>

/**
 * [自訂] 重新辨識後寫回的欄位。沒有值的一律寫 null：undefined 經過 JSON 會整個消失，
 * 記錄就留著上一次的原因、AI 資訊或「已編輯」標記。
 */
export function reprocessedHistoryPatch(fields: ReprocessedFields): Partial<HistoryRecord> {
  return {
    ...fields,
    ...historyTextStats(fields.llmText),
    failReason: null,
    failReasonCode: null,
    ...historyEmptyReason(fields.llmText, fields.asrText),
    manualEditedAt: null,
    asrProvider: fields.asrProvider ?? null,
    aiSource: fields.aiSource ?? null,
    aiStatus: fields.aiStatus ?? null,
    aiProvider: fields.aiProvider ?? null,
    aiModel: fields.aiModel ?? null,
  }
}

/**
 * [自訂] 重新辨識最多等多久：3 分鐘，再加錄音長度的 2 倍。
 *
 * 不沿用 computeProcessingTimeoutMs：聽寫的人在等著貼上，短錄音只等 30 秒。這裡寧可等久一點，
 * 要容得下第一次載入模型（先核對雜湊再暖機）、顯示卡出錯後改用 CPU 重跑，以及補標點的第二次辨識。
 */
export function historyReprocessTimeoutMs(
  record: Pick<HistoryRecord, 'durationSec' | 'audioDurationSec'>,
): number {
  const seconds = Math.max(record.durationSec || 0, record.audioDurationSec || 0) || MAX_RECORDING_SEC
  return 180_000 + Math.ceil(seconds * 2000)
}

/** [自訂] SC-102：歷史暫停修改時（正在還原備份，或結束 App 的寫入還沒結束）每 0.5 秒重試。代碼與 Rust storage/mod.rs 一致。 */
export async function retryWhileHistoryClosed<T>(write: () => Promise<T>, retries = Infinity): Promise<T> {
  for (; ; retries--) {
    try {
      return await write()
    } catch (error) {
      if (!String(error).includes('HISTORY_CLOSED') || retries <= 0) throw error
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
}

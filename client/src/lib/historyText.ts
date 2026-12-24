import { t } from '@/i18n'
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

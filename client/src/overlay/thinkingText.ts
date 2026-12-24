import type { TranslationKey } from '@/i18n'

/** [自訂] thinking 的變體：'late' = 已超時、仍在等遲到結果；'finishing' = 已放開，還在等模型載入。 */
export type ThinkingNote = 'late' | 'finishing'

export function thinkingTextKey(note: ThinkingNote | null, ai: boolean): TranslationKey {
  if (note === 'late') return 'overlay.awaitingLateResult'
  if (note === 'finishing') return 'overlay.finishingPrevious'
  return ai ? 'overlay.processingAi' : 'overlay.processing'
}

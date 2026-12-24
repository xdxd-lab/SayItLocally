import { useState, useSyncExternalStore } from 'react'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Feedback } from '@/components/ui/feedback'
import { useT } from '@/i18n/useT'
import { copyText } from '@/services/bridge'
import {
  discardFailedHistoryEdits,
  getUnsavedHistoryEdits,
  retryHistoryEdits,
  subscribeHistoryEdits,
} from '@/stores/historyEdits'

/**
 * [自訂] 歷史修改存檔失敗的提醒。放在每一頁上方：失敗常發生在離開歷史頁之後，
 * 而且那筆記錄可能不在目前的篩選結果裡，所以這裡就能重試或把文字拿走。
 */
export default function UnsavedHistoryEdits() {
  const t = useT()
  const unsaved = useSyncExternalStore(subscribeHistoryEdits, getUnsavedHistoryEdits)
  const [confirming, setConfirming] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  if (unsaved.length === 0) return null

  const copy = async () => {
    try {
      await copyText(unsaved.map((edit) => edit.text).join('\n\n'))
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
    setTimeout(() => setCopyState('idle'), 1500)
  }

  return (
    <div className="mx-auto mb-4 max-w-4xl">
      <Feedback
        tone="warning"
        message={t('history.unsavedEdits', { count: unsaved.length })}
        actions={[
          { label: t('common.retry'), onClick: () => void retryHistoryEdits() },
          {
            label: t(copyState === 'copied' ? 'record.copied' : copyState === 'failed' ? 'history.unsavedCopyFailed' : 'history.unsavedCopy'),
            onClick: () => void copy(),
          },
          { label: t('history.unsavedDiscard'), onClick: () => setConfirming(true) },
        ]}
      />
      {confirming && (
        <ConfirmDialog
          title={t('history.unsavedDiscardTitle')}
          body={t('history.unsavedDiscardBody')}
          confirmLabel={t('history.unsavedDiscard')}
          onConfirm={discardFailedHistoryEdits}
          onClose={() => setConfirming(false)}
        />
      )}
    </div>
  )
}

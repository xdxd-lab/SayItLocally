import { useEffect, useState, useSyncExternalStore } from 'react'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Feedback } from '@/components/ui/feedback'
import { useT } from '@/i18n/useT'
import { copyText } from '@/services/bridge'
import {
  cancelHistoryDiscard,
  connectHistoryExitGuard,
  discardHistoryEdits,
  getHistoryDiscardRequest,
  getUnsavedHistoryEdits,
  isHistoryExitBlocked,
  requestHistoryDiscard,
  retryHistoryEdits,
  subscribeHistoryEdits,
} from '@/stores/historyEdits'

/**
 * [自訂] 歷史修改存檔失敗的提醒。放在每一頁上方：失敗常發生在離開歷史頁之後，
 * 而且那筆記錄可能不在目前的篩選結果裡，所以這裡就能重試或把文字拿走。
 */
export default function UnsavedHistoryEdits() {
  const t = useT()
  const unsaved = useSyncExternalStore(subscribeHistoryEdits, getUnsavedHistoryEdits, getUnsavedHistoryEdits)
  const discarding = useSyncExternalStore(subscribeHistoryEdits, getHistoryDiscardRequest, getHistoryDiscardRequest)
  const exitBlocked = useSyncExternalStore(subscribeHistoryEdits, isHistoryExitBlocked, isHistoryExitBlocked)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  useEffect(connectHistoryExitGuard, [])

  if (unsaved.length === 0) return null

  // 寫入送出後就收不回來，等這次重試有結果才能捨棄
  const retrying = unsaved.some((edit) => edit.status === 'saving' && !edit.locked)
  // 重新辨識中的只能看與拷貝，重試與捨棄都會略過
  const locked = unsaved.some((edit) => edit.locked)
  const allLocked = unsaved.every((edit) => edit.locked)
  const detail = [retrying && t('history.unsavedRetrying'), locked && t('history.unsavedReprocessing')].filter(Boolean).join(' ')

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
        message={t(exitBlocked ? 'history.unsavedExitBlocked' : 'history.unsavedEdits', { count: unsaved.length })}
        detail={detail || undefined}
        actions={[
          { label: t('common.retry'), onClick: () => void retryHistoryEdits(), disabled: allLocked },
          {
            label: t(copyState === 'copied' ? 'record.copied' : copyState === 'failed' ? 'history.unsavedCopyFailed' : 'history.unsavedCopy'),
            onClick: () => void copy(),
          },
          { label: t('history.unsavedDiscard'), onClick: requestHistoryDiscard, disabled: retrying || allLocked },
        ]}
      />
      {discarding && (
        <ConfirmDialog
          title={t('history.unsavedDiscardTitle')}
          body={t('history.unsavedDiscardBody')}
          confirmLabel={t('history.unsavedDiscard')}
          onConfirm={() => discardHistoryEdits(discarding)}
          onClose={cancelHistoryDiscard}
        />
      )}
    </div>
  )
}

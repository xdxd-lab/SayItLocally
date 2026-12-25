import { useEffect, useState, useSyncExternalStore } from 'react'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Feedback } from '@/components/ui/feedback'
import { useT } from '@/i18n/useT'
import { copyText } from '@/services/bridge'
import {
  cancelHistoryDiscard,
  connectHistoryExitGuard,
  discardHistoryEdits,
  getHistoryExitCancels,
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
 * 放在捲動區外面，頁面捲到哪裡都看得到。
 */
export default function UnsavedHistoryEdits() {
  const t = useT()
  const unsaved = useSyncExternalStore(subscribeHistoryEdits, getUnsavedHistoryEdits, getUnsavedHistoryEdits)
  const discarding = useSyncExternalStore(subscribeHistoryEdits, getHistoryDiscardRequest, getHistoryDiscardRequest)
  const exitBlocked = useSyncExternalStore(subscribeHistoryEdits, isHistoryExitBlocked, isHistoryExitBlocked)
  const exitCancels = useSyncExternalStore(subscribeHistoryEdits, getHistoryExitCancels, getHistoryExitCancels)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  useEffect(connectHistoryExitGuard, [])

  // 給報讀軟體：要一直在頁面上才唸得到。每次取消結束都換掉裡面的文字，內容相同也會再唸，不動焦點
  const message = t(exitBlocked ? 'history.unsavedExitBlocked' : 'history.unsavedEdits', { count: unsaved.length })
  const spoken = (
    <div role="alert" className="sr-only">{exitCancels > 0 && unsaved.length > 0 && <p key={exitCancels}>{message}</p>}</div>
  )
  if (unsaved.length === 0) return <div>{spoken}</div> // 和下面同一層，出現提醒時不會重新掛載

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
    <div className="bg-background px-8 pt-4">
      {spoken}
      <Feedback
        className="mx-auto max-w-4xl"
        tone="warning"
        message={message}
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

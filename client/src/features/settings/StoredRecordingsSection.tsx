import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Feedback } from '@/components/ui/feedback'
import { Modal } from '@/components/ui/modal'
import { formatBytes } from '@/lib/utils'
import { planRecordingDeletion, sumRecordings } from '@/lib/recordings'
import * as bridge from '@/services/bridge'
import { deleteStoredRecordings, deletionMessage, type DeletionMessage } from '@/services/recordings'
import { useT } from '@/i18n/useT'
import { canConfirmHistoryClear, HISTORY_CLEAR_DELAY_MS } from './historyClearConfirmation'

/**
 * [自訂] SC-93：已存錄音的份數與空間，以及一次刪除。
 * 不看歷史與錄音保存有沒有開：關掉之後，先前的錄音還在，仍然要看得到、刪得掉。
 */
export default function StoredRecordingsSection({ saving }: { saving: boolean }) {
  const t = useT()
  // undefined：讀取中；null：讀不到
  const [stored, setStored] = useState<bridge.StoredRecordings | null>()
  const [asking, setAsking] = useState(false)
  const [includeFavorites, setIncludeFavorites] = useState(false)
  const [readyAt, setReadyAt] = useState(0)
  const [unlocked, setUnlocked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<DeletionMessage | null>(null)
  const submitting = useRef(false)
  const lastLoad = useRef(0)

  const load = useCallback(async () => {
    const turn = ++lastLoad.current
    const next = await bridge.recordingsStored().catch(() => null)
    if (turn === lastLoad.current) setStored(next)
    return next
  }, [])

  // 確認框開著時不在背後換掉數字：使用者確認的是他看到的那一份
  useEffect(() => {
    if (asking) return
    void load()
    const unlisten = bridge.listen('history-updated', () => { void load() })
    return () => { void unlisten.then((fn) => fn()) }
  }, [asking, load])

  useEffect(() => {
    if (!asking) return
    setUnlocked(false)
    const timer = window.setTimeout(() => setUnlocked(true), Math.max(0, Math.ceil(readyAt - performance.now())))
    return () => window.clearTimeout(timer)
  }, [asking, readyAt])

  const waitBeforeConfirm = () => setReadyAt(performance.now() + HISTORY_CLEAR_DELAY_MS)

  const ask = async () => {
    setMessage(null)
    const latest = await load() // 背景清理不會通知，打開前重讀一次
    if (!latest || latest.protected || latest.recordings.length === 0) return
    setIncludeFavorites(false)
    waitBeforeConfirm()
    setAsking(true)
  }

  const confirm = async (names: string[], clickCount: number) => {
    if (submitting.current || !canConfirmHistoryClear(performance.now(), readyAt, clickCount)) return
    submitting.current = true
    setBusy(true)
    try {
      const outcome = await deleteStoredRecordings(names, includeFavorites)
      setMessage(deletionMessage(outcome))
      if (outcome.kind === 'changed') {
        // 留在確認框，換上新的份數再問一次
        const latest = await load()
        if (latest && latest.recordings.length > 0) {
          waitBeforeConfirm()
          return
        }
      }
      setAsking(false)
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  const total = sumRecordings(stored?.recordings ?? [])
  const plan = planRecordingDeletion(stored?.recordings ?? [], includeFavorites)
  const feedback = message && (
    <Feedback
      className="mt-3"
      tone={message.tone}
      message={message.parts.map(({ textKey, params }) => t(textKey, params)).join(' ')}
    />
  )

  return (
    <div className="mt-4 border-t border-border pt-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground">
          {stored === undefined ? t('common.loading')
            : stored === null ? t('recordings.listFailed')
              : total.count === 0 ? t('recordings.none')
                : t('recordings.stored', { count: total.count, size: formatBytes(total.bytes) })}
        </p>
        {stored === null && (
          <Button size="sm" variant="outline" className="shrink-0" onClick={() => void load()}>{t('common.retry')}</Button>
        )}
        {total.count > 0 && !stored?.protected && (
          <Button size="sm" variant="outline" className="shrink-0" onClick={() => void ask()}>
            {t('recordings.deleteAll')}
          </Button>
        )}
      </div>
      {total.count > 0 && stored?.protected && (
        <p className="mt-2 text-sm text-warning-strong">{t('recordings.protected')}</p>
      )}
      {!asking && feedback}
      {asking && (
        <Modal title={t('recordings.deleteTitle')} onClose={() => setAsking(false)} locked={busy} panelClassName="w-[28rem]">
          {feedback}
          <DeleteRecordingsDetails
            recordings={stored?.recordings ?? []}
            includeFavorites={includeFavorites}
            onIncludeFavorites={setIncludeFavorites}
            disabled={busy}
            saving={saving}
          />
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button variant="outline" data-modal-autofocus disabled={busy} onClick={() => setAsking(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              disabled={busy || !unlocked || plan.remove.count === 0}
              onClick={(event) => void confirm(plan.names, event.detail)}
            >
              {t('recordings.deleteConfirm', { count: plan.remove.count })}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  )
}

/** 確認框的內容：會刪幾份、留幾份，以及刪了之後的影響。 */
export function DeleteRecordingsDetails({ recordings, includeFavorites, onIncludeFavorites, disabled, saving }: {
  recordings: readonly bridge.StoredRecording[]
  includeFavorites: boolean
  onIncludeFavorites: (include: boolean) => void
  disabled?: boolean
  saving: boolean
}) {
  const t = useT()
  const plan = planRecordingDeletion(recordings, includeFavorites)
  const favorites = sumRecordings(recordings.filter((recording) => recording.favorite))
  return (
    <div className="mt-2 space-y-3 text-sm text-muted-foreground">
      <div aria-live="polite" className="space-y-1">
        <p className="font-medium text-foreground">
          {t('recordings.willDelete', { count: plan.remove.count, size: formatBytes(plan.remove.bytes) })}
        </p>
        {plan.keep.count > 0 && (
          <p>{t('recordings.willKeep', { count: plan.keep.count, size: formatBytes(plan.keep.bytes) })}</p>
        )}
        {plan.unlinked > 0 && <p>{t('recordings.unlinked', { count: plan.unlinked })}</p>}
      </div>
      {favorites.count > 0 && (
        <label className="flex cursor-pointer items-start gap-2 text-foreground">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
            checked={includeFavorites}
            disabled={disabled}
            onChange={(event) => onIncludeFavorites(event.target.checked)}
          />
          {t('recordings.includeFavorites', { count: favorites.count })}
        </label>
      )}
      <p>{t('recordings.textStays')}</p>
      <p>{t('recordings.cannotUndo')}</p>
      {saving && <p>{t('recordings.stillSaving')}</p>}
    </div>
  )
}

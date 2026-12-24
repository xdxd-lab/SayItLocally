import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Feedback } from '@/components/ui/feedback'
import { RECORDING_SETTINGS_STATE } from '@/lib/localGuidance'
import { recordingNotice } from '@/lib/recordings'
import { recordingRetention, type RecordingRetention } from '@/services/bridge'
import { useT } from '@/i18n/useT'

/** [自訂] SC-93：會保存錄音時，在首頁與歷史頁上方說明存在哪裡、保留多久，並帶使用者到設定。 */
export default function RecordingKeptNotice({ className }: { className?: string }) {
  const navigate = useNavigate()
  const [status, setStatus] = useState<RecordingRetention | null>()

  useEffect(() => {
    let active = true
    recordingRetention()
      .then((value) => { if (active) setStatus(value) })
      .catch(() => { if (active) setStatus(null) })
    return () => { active = false }
  }, [])

  return (
    <RecordingNoticeView
      status={status}
      className={className}
      onOpenSettings={() => navigate('/settings', { state: RECORDING_SETTINGS_STATE })}
    />
  )
}

export function RecordingNoticeView({ status, className, onOpenSettings }: {
  status: RecordingRetention | null | undefined
  className?: string
  onOpenSettings: () => void
}) {
  const t = useT()
  const notice = recordingNotice(status)
  if (!notice) return null
  return (
    <Feedback
      className={className}
      tone="warning"
      message={t(notice.textKey, notice.params)}
      actions={[{ label: t('history.openSetting'), onClick: onOpenSettings }]}
    />
  )
}

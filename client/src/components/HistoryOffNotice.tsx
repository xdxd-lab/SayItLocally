import { useNavigate } from 'react-router-dom'
import { Feedback } from '@/components/ui/feedback'
import { HISTORY_SETTINGS_STATE } from '@/lib/localGuidance'
import type { TranslationKey } from '@/i18n'
import { useT } from '@/i18n/useT'

/** [自訂] 歷史記錄預設不保存。說明目前的狀態，並帶使用者到設定頁的那一項。 */
export default function HistoryOffNotice({ messageKey, className }: {
  messageKey: TranslationKey
  className?: string
}) {
  const t = useT()
  const navigate = useNavigate()
  return (
    <Feedback
      className={className}
      tone="info"
      message={t(messageKey)}
      actions={[{ label: t('history.openSetting'), onClick: () => navigate('/settings', { state: HISTORY_SETTINGS_STATE }) }]}
    />
  )
}

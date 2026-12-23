import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { useT } from '@/i18n/useT'

/**
 * [自訂] 不可復原的動作在執行前的確認。預設焦點在「取消」，避免順手按下 Enter 就刪除。
 * 每個清單只放一個，不要放進清單的每一列：portal 裡的點擊仍會沿著 React 樹傳到那一列。
 */
export function ConfirmDialog({ title, body, confirmLabel, onConfirm, onClose }: {
  title: string
  body: string
  confirmLabel: string
  onConfirm: () => void
  onClose: () => void
}) {
  const t = useT()
  return (
    <Modal title={title} onClose={onClose} panelClassName="w-96">
      <p className="mt-2 break-words text-sm text-muted-foreground">{body}</p>
      <div className="mt-5 flex justify-end gap-2">
        <Button size="sm" variant="outline" data-modal-autofocus onClick={onClose}>{t('common.cancel')}</Button>
        <Button size="sm" variant="destructive" onClick={() => { onClose(); onConfirm() }}>{confirmLabel}</Button>
      </div>
    </Modal>
  )
}

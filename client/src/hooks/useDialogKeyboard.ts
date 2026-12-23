import { useEffect, useRef, type RefObject } from 'react'
import { isImeKey } from '@/lib/imeKey'

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** 目前開著的彈窗，最後一個在最上層。只有最上層的處理按鍵。 */
const openDialogs: symbol[] = []

interface KeyLike {
  key: string
  isComposing?: boolean
  keyCode?: number
  defaultPrevented?: boolean
}

/** 這個按鍵該由彈窗處理成什麼。輸入法組字中的 Esc 是取消組字，不是關閉彈窗。 */
export function dialogKeyAction(event: KeyLike, isTopmost: boolean, suspended: boolean): 'close' | 'tab' | null {
  if (!isTopmost || suspended || isImeKey(event) || event.defaultPrevented) return null
  if (event.key === 'Escape') return 'close'
  return event.key === 'Tab' ? 'tab' : null
}

/**
 * [自訂] 給不是用 ui/modal 做的彈窗補上鍵盤行為：開啟時焦點移進來、Tab 在裡面繞、
 * Esc 關閉、關閉後焦點還回去。
 *
 * 監聽掛在 window 的冒泡階段：疊在上面的 ui/modal 和色彩面板在 document 捕獲階段就攔下 Esc，
 * 所以一次 Esc 只會關一層。
 */
export function useDialogKeyboard(
  panelRef: RefObject<HTMLElement>,
  onClose: () => void,
  isSuspended: () => boolean = () => false,
) {
  const latest = useRef({ onClose, isSuspended })
  latest.current = { onClose, isSuspended }

  useEffect(() => {
    const id = Symbol('dialog')
    openDialogs.push(id)
    const previouslyFocused = document.activeElement as HTMLElement | null
    panelRef.current?.focus({ preventScroll: true })

    const onKeyDown = (event: KeyboardEvent) => {
      const action = dialogKeyAction(event, openDialogs[openDialogs.length - 1] === id, latest.current.isSuspended())
      if (action === 'close') latest.current.onClose()
      const panel = panelRef.current
      if (action !== 'tab' || !panel) return
      // 隱藏的控制項（收合區塊裡的）不能算頭尾，否則焦點會繞到看不見的地方
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
        .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      openDialogs.splice(openDialogs.indexOf(id), 1)
      previouslyFocused?.focus?.()
    }
  }, [panelRef])
}

import { ReactNode, type FocusEvent, useState, useRef, useLayoutEffect, useCallback } from 'react'
import { createPortal } from 'react-dom'

interface TooltipProps {
  content: ReactNode
  children: ReactNode
  className?: string
  forceVisible?: boolean
  /** 'dark'（預設，短標籤）| 'light'（淺色卡片，適合較長說明文字） */
  variant?: 'dark' | 'light'
  /** 提示框的 id，給觸發元素的 aria-describedby 用 */
  id?: string
}

export function Tooltip({ content, children, className, forceVisible, variant = 'dark', id }: TooltipProps) {
  const [hovered, setHovered] = useState(false)
  // [自訂] 鍵盤走到觸發元素時也顯示；滑鼠點擊造成的焦點不算
  const [focused, setFocused] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const triggerRef = useRef<HTMLSpanElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)

  const show = hovered || focused || forceVisible

  useLayoutEffect(() => {
    if (!show || !triggerRef.current || !tooltipRef.current) {
      setPos(null)
      return
    }
    const tr = triggerRef.current.getBoundingClientRect()
    const tt = tooltipRef.current.getBoundingClientRect()

    let top = tr.top - tt.height - 6
    let left = tr.left + (tr.width - tt.width) / 2

    if (top < 4) top = tr.bottom + 6
    if (left < 4) left = 4
    else if (left + tt.width > window.innerWidth - 4) left = window.innerWidth - tt.width - 4

    setPos({ top, left })
  }, [show])

  const onEnter = useCallback(() => setHovered(true), [])
  const onLeave = useCallback(() => setHovered(false), [])
  const onDown = useCallback(() => { setHovered(false); setFocused(false) }, [])
  const onFocus = useCallback((event: FocusEvent<HTMLElement>) => setFocused(event.target.matches(':focus-visible')), [])
  const onBlur = useCallback(() => setFocused(false), [])

  // 安全兜底：如果滑鼠已經離開但狀態沒更新，定時檢查
  useLayoutEffect(() => {
    if (!hovered || !triggerRef.current) return
    const check = setInterval(() => {
      if (!triggerRef.current?.matches(':hover')) {
        setHovered(false)
      }
    }, 500)
    return () => clearInterval(check)
  }, [hovered])

  const tooltip = show
    ? createPortal(
        <div
          ref={tooltipRef}
          id={id}
          role="tooltip"
          className={
            variant === 'light'
              ? 'pointer-events-none fixed z-[9999] max-w-[600px] whitespace-pre-line rounded-lg border border-border bg-card px-3.5 py-2.5 text-left text-xs leading-relaxed text-muted-foreground shadow-lg'
              : 'pointer-events-none fixed z-[9999] max-w-xs rounded-md bg-foreground px-2.5 py-1.5 text-xs leading-relaxed text-background shadow-lg'
          }
          style={{
            top: pos ? `${pos.top}px` : '-9999px',
            left: pos ? `${pos.left}px` : '-9999px',
          }}
        >
          {content}
        </div>,
        document.body,
      )
    : null

  return (
    <>
      <span
        ref={triggerRef}
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        onPointerDown={onDown}
        onFocus={onFocus}
        onBlur={onBlur}
        className={`inline-flex ${className || ''}`}
      >
        {children}
      </span>
      {tooltip}
    </>
  )
}

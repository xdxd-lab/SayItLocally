// [自訂] 判斷主視窗裡目前的焦點能不能接收貼上的文字。

/** 不收文字的 input 類型。沒列到的類型（含空值）一律當成文字框。 */
const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
])

interface FocusedElement {
  tagName: string
  type?: string
  readOnly?: boolean
  disabled?: boolean
  isContentEditable?: boolean
}

export function acceptsPastedText(element: FocusedElement | null): boolean {
  if (!element) return false
  if (element.isContentEditable) return true
  const tag = element.tagName.toLowerCase()
  if (tag !== 'textarea' && tag !== 'input') return false
  if (element.readOnly || element.disabled) return false
  return tag === 'textarea' || !NON_TEXT_INPUT_TYPES.has((element.type ?? '').toLowerCase())
}

export function ownWindowAcceptsText(): boolean {
  return acceptsPastedText(document.activeElement as FocusedElement | null)
}

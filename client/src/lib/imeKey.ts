/**
 * [自訂] 這個按鍵是不是輸入法正在處理的。
 * WebKit 會先送 compositionend 再送 keydown，那時 isComposing 已是 false，只能靠 keyCode 229 認出來。
 */
export function isImeKey(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return Boolean(event.isComposing) || event.keyCode === 229
}

interface TextEvent { currentTarget: { value: string } }

/**
 * [自訂] SC-102：輸入框的事件。選字中的文字另外標明；選字中失焦（例如切換 App）先不離開，等選定了才離開。
 * 選定後主動再送一次目前的文字，不管最後的 input 在 compositionend 之前或之後。
 * 重新聚焦時不知道選字結束了沒有，先當成還在選字；接著的 input 之前沒有 compositionupdate，才是已經結束。
 */
export function composingTextHandlers(change: (text: string, selecting: boolean) => void, leave: () => void) {
  let selecting = false, left = false, unsure = false, box: object | null = null
  const select = (event: { currentTarget: object }) => { selecting = true; unsure = false; box = event.currentTarget }
  return {
    onFocus: (event: { currentTarget: object }) => {
      selecting = selecting && event.currentTarget === box // 重新打開的編輯框，和之前的選字無關
      left = false; unsure = true
    },
    onCompositionStart: select,
    onCompositionUpdate: select,
    onChange: (event: TextEvent) => {
      if (unsure) selecting = false
      change(event.currentTarget.value, selecting)
    },
    onCompositionEnd: (event: TextEvent) => {
      selecting = false
      change(event.currentTarget.value, false)
      if (left) leave()
    },
    onBlur: () => {
      left = true
      if (!selecting) leave()
    },
  }
}

/**
 * [自訂] 這個按鍵是不是輸入法正在處理的。
 * WebKit 會先送 compositionend 再送 keydown，那時 isComposing 已是 false，只能靠 keyCode 229 認出來。
 */
export function isImeKey(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return Boolean(event.isComposing) || event.keyCode === 229
}

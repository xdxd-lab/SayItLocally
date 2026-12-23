/** [自訂] 下拉清單開著時，方向鍵要把焦點移到第幾項。不是移動鍵時回傳 null。current 為 -1 表示還沒進清單。 */
export function nextOptionIndex(key: string, current: number, count: number): number | null {
  if (count === 0) return null
  switch (key) {
    case 'ArrowDown': return Math.min(current + 1, count - 1)
    case 'ArrowUp': return current < 0 ? count - 1 : Math.max(current - 1, 0)
    case 'Home': return 0
    case 'End': return count - 1
    default: return null
  }
}

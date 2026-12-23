/**
 * [自訂] 介面先改、再寫入。寫入失敗就還原介面並回傳 false，不讓畫面顯示沒有存進去的值。
 * 只包住寫入本身。寫入後的重新整理若失敗，值已經存好了，不該還原。
 */
export async function saveOrRevert(save: () => Promise<unknown>, revert: () => void): Promise<boolean> {
  try {
    await save()
    return true
  } catch {
    revert()
    return false
  }
}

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

export interface GuardedSave {
  apply: () => void
  save: () => Promise<unknown>
  revert: () => void
}

/**
 * [自訂] 同一項設定還在寫入時，忽略後來的變更。
 * 否則連點兩次又都失敗，第二次會還原到第一次那個沒存進去的值。
 * 不同設定（key 不同）互不影響。
 */
export function createSaveGuard() {
  const inFlight = new Set<string>()
  return async (key: string, { apply, save, revert }: GuardedSave): Promise<'saved' | 'failed' | 'ignored'> => {
    if (inFlight.has(key)) return 'ignored'
    inFlight.add(key)
    try {
      apply()
      return await saveOrRevert(save, revert) ? 'saved' : 'failed'
    } finally {
      inFlight.delete(key)
    }
  }
}

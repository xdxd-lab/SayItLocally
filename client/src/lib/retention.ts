/** [自訂] 錄音保留天數的「永久」。 */
export const KEEP_FOREVER = -1

/** 新的保留天數是否比現在短。縮短後，超過期限的錄音會在背景永久刪除。 */
export function shortensRetention(current: number, next: number): boolean {
  if (next === KEEP_FOREVER) return false
  return current === KEEP_FOREVER || next < current
}

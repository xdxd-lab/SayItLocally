/** [自訂] 歷史記錄的字數與是否為空，一律照實際存入的文字算，統計才對得上畫面。 */
export function historyTextStats(text: string | null | undefined): { charCount: number; isEmpty: boolean } {
  const isEmpty = !text?.trim()
  return { charCount: isEmpty ? 0 : text!.length, isEmpty }
}

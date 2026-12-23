interface RecordingRef {
  id: string
  audioFilePath?: string
}

/**
 * [自訂] 刪除歷史記錄時要一併刪除的錄音。
 * 確認視窗開著時清單可能重新載入，那一列不一定還在，所以保留開啟時的那一份。
 * 錄音也可能是開啟之後才存好的，因此目前清單有路徑時優先採用。
 */
export function recordingToDelete(asked: RecordingRef, records: readonly RecordingRef[]): string | undefined {
  return records.find((record) => record.id === asked.id)?.audioFilePath || asked.audioFilePath
}

import { describe, expect, it } from 'vitest'
import { recordingToDelete } from '../recordingToDelete'

describe('recordingToDelete', () => {
  it('確認期間那一列已不在清單，仍會刪除錄音', () => {
    expect(recordingToDelete({ id: 'a', audioFilePath: 'a.wav' }, [])).toBe('a.wav')
    expect(recordingToDelete({ id: 'a', audioFilePath: 'a.wav' }, [{ id: 'a' }])).toBe('a.wav')
  })

  it('錄音在開啟確認之後才存好，也會刪除', () => {
    expect(recordingToDelete({ id: 'a' }, [{ id: 'a', audioFilePath: 'late.wav' }])).toBe('late.wav')
  })

  it('不會拿到別筆記錄的錄音', () => {
    expect(recordingToDelete({ id: 'a' }, [{ id: 'b', audioFilePath: 'b.wav' }])).toBeUndefined()
  })
})

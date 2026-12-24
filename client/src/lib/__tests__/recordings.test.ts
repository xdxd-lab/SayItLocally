import { describe, expect, it } from 'vitest'
import type { RecordingRetention, StoredRecording } from '@/services/bridge'
import { getDefault } from '@/services/defaults'
import { planRecordingDeletion, recordingNotice, sumRecordings } from '../recordings'

const saving: RecordingRetention = { historyEnabled: true, recordingsEnabled: true, days: 7, cleanupPaused: false }

describe('recordingNotice', () => {
  it('預設不保存，不提示；開啟後的預設是 7 天', () => {
    const defaults: RecordingRetention = {
      historyEnabled: getDefault('historyEnabled', true),
      recordingsEnabled: getDefault('audioRetentionEnabled', true),
      days: getDefault('audioRetentionDays', -1),
      cleanupPaused: false,
    }
    expect(recordingNotice(defaults)).toBeNull()
    expect(recordingNotice({ ...defaults, historyEnabled: true, recordingsEnabled: true }))
      .toEqual({ textKey: 'recordings.noticeDays', params: { days: 7 } })
  })

  it('歷史或錄音保存只要有一項關閉，就不會存錄音，也不提示', () => {
    expect(recordingNotice({ ...saving, historyEnabled: false })).toBeNull()
    expect(recordingNotice({ ...saving, recordingsEnabled: false })).toBeNull()
  })

  it.each([7, 30, 90])('%i 天照實說', (days) => {
    expect(recordingNotice({ ...saving, days })).toEqual({ textKey: 'recordings.noticeDays', params: { days } })
  })

  it('不會自動刪除時，不說幾天後刪除', () => {
    expect(recordingNotice({ ...saving, days: -1 })).toEqual({ textKey: 'recordings.noticeForever' })
    expect(recordingNotice({ ...saving, days: -1, cleanupPaused: true })).toEqual({ textKey: 'recordings.noticeForever' })
    expect(recordingNotice({ ...saving, days: null })).toEqual({ textKey: 'recordings.noticeInvalidDays' })
    expect(recordingNotice({ ...saving, cleanupPaused: true })).toEqual({ textKey: 'recordings.noticePaused' })
  })

  it('載入中不下結論；讀不到就說讀不到', () => {
    expect(recordingNotice(undefined)).toBeNull()
    expect(recordingNotice(null)).toEqual({ textKey: 'recordings.noticeUnreadable' })
  })
})

describe('planRecordingDeletion', () => {
  const recordings: StoredRecording[] = [
    { name: 'plain.wav', sizeBytes: 100, favorite: false, linked: true },
    { name: 'starred.wav', sizeBytes: 20, favorite: true, linked: true },
    { name: 'orphan.wav', sizeBytes: 3, favorite: false, linked: false },
  ]

  it('不一起刪收藏時，收藏的留下，孤兒錄音照刪', () => {
    expect(planRecordingDeletion(recordings, false)).toEqual({
      names: ['plain.wav', 'orphan.wav'],
      remove: { count: 2, bytes: 103 },
      keep: { count: 1, bytes: 20 },
      unlinked: 1,
    })
  })

  it('選了一起刪就全部刪除', () => {
    expect(planRecordingDeletion(recordings, true)).toEqual({
      names: ['plain.wav', 'starred.wav', 'orphan.wav'],
      remove: { count: 3, bytes: 123 },
      keep: { count: 0, bytes: 0 },
      unlinked: 1,
    })
  })

  it('只剩收藏的錄音時，預設一份都不刪', () => {
    expect(planRecordingDeletion([recordings[1]], false)).toMatchObject({ names: [], remove: { count: 0 }, keep: { count: 1 } })
    expect(sumRecordings([])).toEqual({ count: 0, bytes: 0 })
  })
})

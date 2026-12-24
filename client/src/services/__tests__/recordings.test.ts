import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ remove: vi.fn(), emit: vi.fn(async () => {}) }))
vi.mock('../bridge', () => ({ recordingsDelete: mocks.remove, emit: mocks.emit }))

import { deleteStoredRecordings, deletionMessage } from '../recordings'

beforeEach(() => { mocks.remove.mockReset(); mocks.emit.mockClear() })

describe('deleteStoredRecordings', () => {
  it('送出使用者確認過的檔名與選擇，完成後通知其他畫面', async () => {
    const result = { deleted: 2, failed: 0, kept: 1, historyUpdated: true }
    mocks.remove.mockResolvedValue(result)
    expect(await deleteStoredRecordings(['a.wav', 'b.wav'], false)).toEqual({ kind: 'done', result })
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(['a.wav', 'b.wav'], false)
    expect(mocks.emit).toHaveBeenCalledExactlyOnceWith('history-updated')
  })

  it.each([
    ['RECORDINGS_CHANGED', 'changed'],
    ['RECORDINGS_BUSY', 'busy'],
    ['RECORDINGS_PROTECTED', 'protected'],
    ['disk error', 'failed'],
  ])('%s 不拋錯，並重讀份數', async (error, kind) => {
    mocks.remove.mockRejectedValue(error)
    expect(await deleteStoredRecordings(['a.wav'], true)).toEqual({ kind })
    expect(mocks.emit).toHaveBeenCalledExactlyOnceWith('history-updated')
  })
})

describe('deletionMessage', () => {
  const done = (patch: object) => deletionMessage({
    kind: 'done', result: { deleted: 3, failed: 0, kept: 0, historyUpdated: true, ...patch },
  })

  it('全部成功才用成功的樣式', () => {
    expect(done({})).toEqual({ tone: 'success', parts: [{ textKey: 'recordings.deleted', params: { deleted: 3 } }] })
  })

  it('有刪不掉的就列出成功與失敗份數，不說成全部成功', () => {
    expect(done({ failed: 1, kept: 2 })).toEqual({
      tone: 'error',
      parts: [
        { textKey: 'recordings.partlyDeleted', params: { deleted: 3, failed: 1 } },
        { textKey: 'recordings.keptFavorites', params: { kept: 2 } },
      ],
    })
  })

  it('歷史記錄沒更新成功時要說明', () => {
    expect(done({ historyUpdated: false })).toMatchObject({ tone: 'error', parts: [{}, { textKey: 'recordings.linksRemain' }] })
  })

  it('沒有刪除時說明原因', () => {
    expect(deletionMessage({ kind: 'changed' }).parts[0].textKey).toBe('recordings.changed')
    expect(deletionMessage({ kind: 'busy' }).parts[0].textKey).toBe('recordings.busy')
    expect(deletionMessage({ kind: 'protected' }).parts[0].textKey).toBe('recordings.protected')
    expect(deletionMessage({ kind: 'failed' })).toEqual({ tone: 'error', parts: [{ textKey: 'recordings.deleteFailed' }] })
  })
})

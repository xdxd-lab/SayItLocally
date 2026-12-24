import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RecordingNoticeView } from '@/components/RecordingKeptNotice'
import zhTW from '@/i18n/locales/zh-TW.json'
import type { RecordingRetention, StoredRecording } from '@/services/bridge'
import { DeleteRecordingsDetails } from '../StoredRecordingsSection'

const text = (key: keyof typeof zhTW, params: Record<string, string | number> = {}) =>
  Object.entries(params).reduce<string>((result, [name, value]) => result.replace(`{${name}}`, String(value)), zhTW[key])

describe('錄音保存提示', () => {
  const render = (status: RecordingRetention | null | undefined) =>
    renderToStaticMarkup(createElement(RecordingNoticeView, { status, onOpenSettings: () => {} }))
  const saving = { historyEnabled: true, recordingsEnabled: true, days: 30, cleanupPaused: false }

  it('有文字、圖示與前往設定的按鈕，讀屏會播報', () => {
    const html = render(saving)
    expect(html).toContain(text('recordings.noticeDays', { days: 30 }))
    expect(html).toContain('role="status"')
    expect(html).toContain('<svg')
    expect(html).toContain(`>${zhTW['history.openSetting']}</button>`)
  })

  it('不會存錄音或還沒讀到時，什麼都不顯示', () => {
    expect(render({ ...saving, historyEnabled: false })).toBe('')
    expect(render(undefined)).toBe('')
  })
})

describe('刪除所有錄音的確認內容', () => {
  const recordings: StoredRecording[] = [
    { name: 'a.wav', sizeBytes: 2048, favorite: false, linked: true },
    { name: 'b.wav', sizeBytes: 1024, favorite: true, linked: true },
    { name: 'c.wav', sizeBytes: 1024, favorite: false, linked: false },
  ]
  const render = (list: StoredRecording[], includeFavorites = false, saving = false) => renderToStaticMarkup(
    createElement(DeleteRecordingsDetails, { recordings: list, includeFavorites, onIncludeFavorites: () => {}, saving }),
  )

  it('預設保留收藏，列出刪除、保留與沒有記錄的份數', () => {
    const html = render(recordings)
    expect(html).toContain(text('recordings.willDelete', { count: 2, size: '3.0 KB' }))
    expect(html).toContain(text('recordings.willKeep', { count: 1, size: '1.0 KB' }))
    expect(html).toContain(text('recordings.unlinked', { count: 1 }))
    expect(html).toContain(text('recordings.includeFavorites', { count: 1 }))
    expect(html).not.toContain('checked=""')
    expect(html).toContain(zhTW['recordings.cannotUndo'])
    expect(html).toContain(zhTW['recordings.textStays'])
  })

  it('勾選後改成全部刪除，選項仍在，可以改回來', () => {
    const html = render(recordings, true)
    expect(html).toContain(text('recordings.willDelete', { count: 3, size: '4.0 KB' }))
    expect(html).not.toContain(text('recordings.willKeep', { count: 1, size: '1.0 KB' }))
    expect(html).toContain('checked=""')
  })

  it('沒有收藏的錄音就不問；保存仍開啟時提醒之後還會再存', () => {
    expect(render([recordings[0]])).not.toContain('checkbox')
    expect(render([recordings[0]])).not.toContain(zhTW['recordings.stillSaving'])
    expect(render([recordings[0]], false, true)).toContain(zhTW['recordings.stillSaving'])
  })
})

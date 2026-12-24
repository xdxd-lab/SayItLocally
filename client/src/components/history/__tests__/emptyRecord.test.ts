import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { HistoryRecord } from '@/services/store'
import zhTW from '@/i18n/locales/zh-TW.json'
import HistoryRecordList from '../HistoryRecordList'

const render = (patch: Partial<HistoryRecord>) => {
  const record = {
    id: 'a', timestamp: 1, asrText: '', llmText: '', asrMs: 0, llmMs: 0, durationSec: 1, charCount: 0, isEmpty: true, ...patch,
  } as HistoryRecord
  return renderToStaticMarkup(createElement(HistoryRecordList, { records: [record], onDelete: () => {} }))
}

it('文字被清空但有辨識原文時，看得到原文與原因，不說成沒有聲音', () => {
  const html = render({ asrText: '嗯嗯好', failReasonCode: 'empty_after_processing' })
  expect(html).toContain('嗯嗯好')
  expect(html).toContain(zhTW['recorder.emptyAfterProcessing'])
  expect(html).toContain(zhTW['record.emptyText'])
  expect(html).not.toContain(zhTW['record.noSpeech'])
})

it('真的沒有辨識到時仍顯示沒有聲音', () => {
  const html = render({ failReasonCode: 'no_transcript' })
  expect(html).toContain(zhTW['record.noSpeech'])
  expect(html).not.toContain(zhTW['record.asrLabel'])
})

import { describe, expect, it } from 'vitest'
import zhTW from '../../i18n/locales/zh-TW.json'
import en from '../../i18n/locales/en.json'
import { thinkingTextKey } from '../thinkingText'

describe('處理中的文字', () => {
  it('放開後等模型載入：不論有沒有 AI 整理，都說正在完成上一段', () => {
    expect(zhTW[thinkingTextKey('finishing', false)]).toBe('正在完成上一段')
    expect(thinkingTextKey('finishing', true)).toBe(thinkingTextKey('finishing', false))
  })

  it('各種狀態的文字都不同', () => {
    const keys = [thinkingTextKey('finishing', false), thinkingTextKey('late', false), thinkingTextKey(null, false), thinkingTextKey(null, true)]
    for (const table of [zhTW, en]) expect(new Set(keys.map((key) => table[key])).size).toBe(4)
  })
})

import { expect, it } from 'vitest'
import { historyTextStats } from '../historyText'

it.each([
  ['你好世界', 4, false],
  [' 前後空白 ', 6, false],
  ['  \n', 0, true],
  ['', 0, true],
  [undefined, 0, true],
])('%j：%i 字', (text, charCount, isEmpty) => {
  expect(historyTextStats(text)).toEqual({ charCount, isEmpty })
})

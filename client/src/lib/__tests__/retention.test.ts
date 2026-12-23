import { describe, expect, it } from 'vitest'
import { KEEP_FOREVER, shortensRetention } from '../retention'

describe('shortensRetention', () => {
  it('天數變少或從永久改成有限天數，都算縮短', () => {
    expect(shortensRetention(90, 30)).toBe(true)
    expect(shortensRetention(30, 7)).toBe(true)
    expect(shortensRetention(KEEP_FOREVER, 90)).toBe(true)
  })

  it('延長、改成永久或沒有變，都不算縮短', () => {
    expect(shortensRetention(7, 30)).toBe(false)
    expect(shortensRetention(7, KEEP_FOREVER)).toBe(false)
    expect(shortensRetention(30, 30)).toBe(false)
    expect(shortensRetention(KEEP_FOREVER, KEEP_FOREVER)).toBe(false)
  })
})

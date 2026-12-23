import { describe, expect, it } from 'vitest'
import { nextOptionIndex } from '../selectKeys'

describe('nextOptionIndex', () => {
  it('上下移動停在頭尾，Home 與 End 直接到頭尾', () => {
    expect(nextOptionIndex('ArrowDown', -1, 3)).toBe(0)
    expect(nextOptionIndex('ArrowDown', 2, 3)).toBe(2)
    expect(nextOptionIndex('ArrowUp', -1, 3)).toBe(2)
    expect(nextOptionIndex('ArrowUp', 0, 3)).toBe(0)
    expect(nextOptionIndex('Home', 2, 3)).toBe(0)
    expect(nextOptionIndex('End', 0, 3)).toBe(2)
  })

  it('其他按鍵或空清單不處理', () => {
    expect(nextOptionIndex('Enter', 0, 3)).toBeNull()
    expect(nextOptionIndex('ArrowDown', -1, 0)).toBeNull()
  })
})

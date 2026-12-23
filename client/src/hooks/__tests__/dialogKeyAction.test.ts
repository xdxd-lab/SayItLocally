import { describe, expect, it } from 'vitest'
import { dialogKeyAction } from '../useDialogKeyboard'

describe('dialogKeyAction', () => {
  it('最上層的彈窗處理 Esc 與 Tab，其他按鍵不管', () => {
    expect(dialogKeyAction({ key: 'Escape' }, true, false)).toBe('close')
    expect(dialogKeyAction({ key: 'Tab' }, true, false)).toBe('tab')
    expect(dialogKeyAction({ key: 'a' }, true, false)).toBeNull()
  })

  it('下層彈窗、錄製快速鍵、輸入法組字與已處理的按鍵都不動作', () => {
    expect(dialogKeyAction({ key: 'Escape' }, false, false)).toBeNull()
    expect(dialogKeyAction({ key: 'Escape' }, true, true)).toBeNull()
    expect(dialogKeyAction({ key: 'Escape', isComposing: true }, true, false)).toBeNull()
    expect(dialogKeyAction({ key: 'Escape', isComposing: false, keyCode: 229 }, true, false)).toBeNull()
    expect(dialogKeyAction({ key: 'Escape', defaultPrevented: true }, true, false)).toBeNull()
  })
})

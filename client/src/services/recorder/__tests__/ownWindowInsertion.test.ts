import { describe, expect, it, vi } from 'vitest'

vi.mock('../../debugLog', () => ({ addRuntimeEvent: vi.fn() }))
vi.mock('../../bridge', () => ({}))

import { InsertionController, type InsertionOptions } from '../InsertionController'
import { acceptsPastedText } from '../ownWindowFocus'
import type { PasteService, ProbeResult } from '../PasteService'

const probe = (isCurrentAppProcess: boolean): ProbeResult => ({
  editable: true, hwnd: '1', process: 'x', detail: '', gate: 'ax_optimistic', isCurrentAppProcess,
})

function setup(acceptsText: () => boolean) {
  const pasteText = vi.fn(async () => ({ ok: true, strategy: 'send_input' }))
  const controller = new InsertionController({ pasteText } as unknown as PasteService, acceptsText)
  const insert = (own: boolean, overrides: Partial<InsertionOptions> = {}) => controller.insert('你好', {
    runId: 1,
    probeResult: probe(own),
    finalReceivedAt: 0,
    protectClipboard: true,
    isCurrent: () => true,
    waitForModifierRelease: async () => {},
    beforeIrreversiblePaste: async () => {},
    ...overrides,
  })
  return { insert, pasteText }
}

describe('在 SayItLocally 自己的視窗裡口述', () => {
  it('焦點不在輸入框時交給結果卡，不送出貼上', async () => {
    const { insert, pasteText } = setup(() => false)
    expect(await insert(true)).toEqual({ kind: 'fallback', reason: 'not_editable' })
    expect(pasteText).not.toHaveBeenCalled()
  })

  it('焦點在輸入框時照常貼上', async () => {
    const { insert, pasteText } = setup(() => true)
    expect(await insert(true)).toEqual({ kind: 'inserted' })
    expect(pasteText).toHaveBeenCalledOnce()
  })

  it('以貼上前那一刻的焦點為準，不看錄音開始時', async () => {
    let focused = true
    const { insert, pasteText } = setup(() => focused)
    const outcome = await insert(true, { beforeIrreversiblePaste: async () => { focused = false } })
    expect(outcome).toEqual({ kind: 'fallback', reason: 'not_editable' })
    expect(pasteText).not.toHaveBeenCalled()
  })

  it('目標是別的 App 時不看主視窗的焦點', async () => {
    const accepts = vi.fn(() => false)
    const { insert, pasteText } = setup(accepts)
    expect(await insert(false)).toEqual({ kind: 'inserted' })
    expect(accepts).not.toHaveBeenCalled()
    expect(pasteText).toHaveBeenCalledOnce()
  })
})

describe('acceptsPastedText', () => {
  it('只有可輸入的文字欄位才算', () => {
    expect(acceptsPastedText({ tagName: 'TEXTAREA' })).toBe(true)
    expect(acceptsPastedText({ tagName: 'INPUT', type: 'search' })).toBe(true)
    expect(acceptsPastedText({ tagName: 'DIV', isContentEditable: true })).toBe(true)
  })

  it('沒有焦點、按鈕、唯讀與停用的欄位都不算', () => {
    expect(acceptsPastedText(null)).toBe(false)
    expect(acceptsPastedText({ tagName: 'BODY' })).toBe(false)
    expect(acceptsPastedText({ tagName: 'BUTTON', type: 'submit' })).toBe(false)
    expect(acceptsPastedText({ tagName: 'INPUT', type: 'checkbox' })).toBe(false)
    expect(acceptsPastedText({ tagName: 'TEXTAREA', readOnly: true })).toBe(false)
    expect(acceptsPastedText({ tagName: 'INPUT', type: 'text', disabled: true })).toBe(false)
  })
})

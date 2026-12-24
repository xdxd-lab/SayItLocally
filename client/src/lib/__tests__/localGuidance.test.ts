import { describe, expect, it } from 'vitest'
import {
  guideModelState,
  HISTORY_SETTINGS_ID,
  HISTORY_SETTINGS_STATE,
  historyListState,
  homeShortcutHint,
  RECORDING_SETTINGS_ID,
  RECORDING_SETTINGS_STATE,
  settingsSectionFromState,
  statsVisibility,
} from '../localGuidance'

describe('homeShortcutHint', () => {
  it('優先教免持鍵，清空後改教按住說話', () => {
    expect(homeShortcutHint('MetaRight', 'AltRight')).toEqual({ textKey: 'home.subtitle', shortcut: 'MetaRight' })
    expect(homeShortcutHint('', 'AltRight')).toEqual({ textKey: 'home.subtitlePtt', shortcut: 'AltRight' })
  })

  it('兩個都清空時不顯示空白鍵帽', () => {
    expect(homeShortcutHint('', '')).toEqual({ textKey: 'home.subtitleNoShortcut', shortcut: '' })
  })
})

describe('statsVisibility', () => {
  it('歷史關閉且沒有舊統計時只顯示說明，不顯示一排 0', () => {
    expect(statsVisibility(false, false)).toEqual({ notice: true, numbers: false })
  })

  it('歷史關閉但有舊統計時兩者都顯示', () => {
    expect(statsVisibility(false, true)).toEqual({ notice: true, numbers: true })
  })

  it('歷史開啟時不提示；設定還沒讀到時也不先下結論', () => {
    expect(statsVisibility(true, false)).toEqual({ notice: false, numbers: true })
    expect(statsVisibility(null, false)).toEqual({ notice: false, numbers: false })
  })
})

describe('historyListState', () => {
  const base = { loading: false, failed: false, keyword: '', favoriteOnly: false, historyEnabled: true }

  it('保存關閉時說明沒有保存，而不是叫使用者多說幾句', () => {
    expect(historyListState({ ...base, historyEnabled: false })).toBe('savingOff')
    expect(historyListState(base)).toBe('empty')
  })

  it('搜尋與收藏沒有結果時，先說明結果', () => {
    expect(historyListState({ ...base, historyEnabled: false, keyword: '會議' })).toBe('noMatch')
    expect(historyListState({ ...base, historyEnabled: false, favoriteOnly: true })).toBe('noFavorites')
    expect(historyListState({ ...base, historyEnabled: false, keyword: '  ' })).toBe('savingOff')
  })

  it('讀取失敗不會被說成沒有記錄；讀取中不先下結論', () => {
    expect(historyListState({ ...base, failed: true, keyword: '會議' })).toBe('error')
    expect(historyListState({ ...base, loading: true })).toBe('loading')
    expect(historyListState({ ...base, historyEnabled: null })).toBe('loading')
  })
})

describe('guideModelState', () => {
  it('只有確認模型已下載才算就緒', () => {
    expect(guideModelState(true)).toBe('ready')
    expect(guideModelState(false)).toBe('missing')
    expect(guideModelState(null)).toBe('checking')
  })
})

describe('settingsSectionFromState', () => {
  it('只接受已知的區塊', () => {
    expect(settingsSectionFromState(HISTORY_SETTINGS_STATE)).toBe(HISTORY_SETTINGS_ID)
    expect(settingsSectionFromState(RECORDING_SETTINGS_STATE)).toBe(RECORDING_SETTINGS_ID)
    expect(settingsSectionFromState({ section: 'other' })).toBeNull()
    expect(settingsSectionFromState(null)).toBeNull()
    expect(settingsSectionFromState(undefined)).toBeNull()
  })
})

// [自訂] 依本機狀態決定畫面該說什麼。只做判斷、不碰 React 與儲存，方便測試。

import type { TranslationKey } from '@/i18n'

/** 進入設定頁時要捲到的區塊，由 navigate('/settings', { state }) 帶入。 */
export const HISTORY_SETTINGS_ID = 'settings-history'
export const HISTORY_SETTINGS_STATE = { section: HISTORY_SETTINGS_ID } as const
export const RECORDING_SETTINGS_ID = 'settings-recordings'
export const RECORDING_SETTINGS_STATE = { section: RECORDING_SETTINGS_ID } as const

export function settingsSectionFromState(state: unknown): string | null {
  const section = (state as { section?: unknown } | null)?.section
  return section === HISTORY_SETTINGS_ID || section === RECORDING_SETTINGS_ID ? section : null
}

/** 首頁提示用哪個快速鍵。免持鍵可以在設定頁清空，那時改教按住說話。 */
export function homeShortcutHint(handsFree: string, ptt: string): { textKey: TranslationKey; shortcut: string } {
  if (handsFree) return { textKey: 'home.subtitle', shortcut: handsFree }
  if (ptt) return { textKey: 'home.subtitlePtt', shortcut: ptt }
  return { textKey: 'home.subtitleNoShortcut', shortcut: '' }
}

/**
 * 首頁與使用統計頁：統計隨歷史記錄一起寫入，保存關閉時不會增加。
 * historyEnabled 為 null 表示還沒讀到，先不顯示說明，避免閃一下。
 */
export function statsVisibility(historyEnabled: boolean | null, hasStats: boolean): { notice: boolean; numbers: boolean } {
  return {
    notice: historyEnabled === false,
    numbers: hasStats || historyEnabled === true,
  }
}

export type HistoryListState = 'loading' | 'error' | 'noMatch' | 'noFavorites' | 'savingOff' | 'empty'

/** 歷史頁沒有任何記錄可列時的狀態。搜尋與收藏的結果優先，因為那是使用者剛做的動作。 */
export function historyListState(input: {
  loading: boolean
  failed: boolean
  keyword: string
  favoriteOnly: boolean
  historyEnabled: boolean | null
}): HistoryListState {
  if (input.failed) return 'error'
  if (input.loading || input.historyEnabled === null) return 'loading'
  if (input.keyword.trim()) return 'noMatch'
  if (input.favoriteOnly) return 'noFavorites'
  return input.historyEnabled ? 'empty' : 'savingOff'
}

/** 嚮導：模型是否可用。ready 為 null 表示還在檢查。 */
export type GuideModelState = 'checking' | 'missing' | 'ready'

export function guideModelState(ready: boolean | null): GuideModelState {
  if (ready === null) return 'checking'
  return ready ? 'ready' : 'missing'
}

import type { ThemeDefinition } from './types'
import { t } from '@/i18n'

/**
 * 青綠深色主題 — 墨玉
 * 深灰底帶極微青色調，青綠強調色，沉穩護眼
 */
const tealDark: ThemeDefinition = {
  id: 'teal-dark',
  get name() { return t('theme.tealDark') },
  isDark: true,
  previewColors: {
    bg: '#191d1d',
    sidebar: '#141818',
    primary: '#2ec4b6',
    accent: '#222928',
  },
  vars: {
    // 基礎色 — 深灰微青
    '--background': '180 5% 10%',          // #191d1d
    '--foreground': '170 5% 88%',
    '--card': '180 4% 13%',
    '--card-foreground': '170 5% 88%',
    '--primary': '174 65% 47%',            // #2ec4b6 亮青綠
    '--primary-foreground': '180 8% 6%',
    '--primary-strong': '174 65% 47%',
    '--secondary': '180 4% 16%',
    '--secondary-foreground': '170 5% 85%',
    '--muted': '180 4% 16%',
    '--muted-foreground': '170 3% 58%',
    '--accent': '178 6% 18%',
    '--accent-foreground': '170 5% 88%',
    '--destructive': '0 55% 54%',
    '--destructive-foreground': '0 0% 100%',
    '--destructive-strong': '0 70% 68%',
    '--border': '180 4% 20%',
    '--input': '180 4% 20%',
    '--ring': '174 65% 47%',
    '--radius': '0.5rem',

    // 區域色
    '--sidebar-bg': '180 6% 8%',
    '--sidebar-border': '180 4% 16%',
    '--sidebar-item-active-bg': '178 8% 15%',
    '--sidebar-item-hover-bg': '180 5% 13%',
    '--sidebar-text': '170 3% 52%',
    '--sidebar-text-active': '174 65% 47%',
    '--titlebar-bg': '180 6% 8%',
    '--titlebar-text': '170 3% 58%',
    '--titlebar-close-hover-bg': '0 55% 50%',
    '--titlebar-close-hover-text': '0 0% 100%',

    // 表單控制元件
    '--input-bg': '180 4% 11%',
    '--input-border': '180 4% 20%',
    '--input-focus-border': '174 65% 47%',
    '--input-focus-ring': '174 65% 47%',
    '--input-placeholder': '170 3% 54%',

    // 狀態色（暗底，-strong 略提亮，見 types.ts）
    '--success': '160 45% 52%',
    '--success-foreground': '0 0% 100%',
    '--success-strong': '160 50% 62%',
    '--warning': '42 75% 58%',
    '--warning-foreground': '0 0% 10%',
    '--warning-strong': '42 85% 66%',
    '--info': '190 55% 52%',
    '--info-foreground': '0 0% 100%',
    '--info-strong': '190 65% 65%',
  },
}

export default tealDark

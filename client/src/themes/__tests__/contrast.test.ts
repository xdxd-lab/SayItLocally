// @ts-expect-error 本專案沒裝 @types/node；Vitest 會把 .css?raw 換成空字串，只能直接讀檔
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import claude from '../claude'
import dark from '../dark'
import light from '../light'
import teal from '../teal'
import tealDark from '../teal-dark'

type Rgb = [number, number, number]

/** 主題變數的寫法是「色相 飽和度% 明度%」。 */
function toRgb(hsl: string): Rgb {
  const [h, s, l] = hsl.split(' ').map((part) => Number.parseFloat(part))
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100)
  const channel = (n: number) => {
    const k = (n + h / 30) % 12
    return l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
  }
  return [channel(0), channel(8), channel(4)]
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

const mix = (top: Rgb, bottom: Rgb, alpha: number) => top.map((c, i) => c * alpha + bottom[i] * (1 - alpha)) as Rgb

/** [文字, 底色]：WCAG AA 一般文字的最低對比是 4.5:1。 */
const TEXT_PAIRS = [
  ['foreground', 'background'],
  ['primary-foreground', 'primary'],
  ['primary', 'card'],
  ['destructive-foreground', 'destructive'],
  ['destructive-strong', 'background'],
  ['destructive-strong', 'card'],
  ['muted-foreground', 'background'],
  ['muted-foreground', 'card'],
  ['muted-foreground', 'muted'],
  ['input-placeholder', 'input-bg'],
  ['sidebar-text', 'sidebar-bg'],
  ['titlebar-text', 'titlebar-bg'],
] as const

describe.each([light, dark, claude, teal, tealDark])('主題 $id 的文字對比', ({ vars }) => {
  const color = (name: string) => toRgb(vars[`--${name}` as keyof typeof vars] as string)

  it.each(TEXT_PAIRS)('%s 在 %s 上至少 4.5:1', (text, background) => {
    expect(contrast(color(text), color(background))).toBeGreaterThanOrEqual(4.5)
  })

  it('錯誤訊息在淡紅底上至少 4.5:1', () => {
    for (const base of ['card', 'background']) {
      const tinted = mix(color('destructive'), color(base), 0.1)
      expect(contrast(color('destructive-strong'), tinted)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('刪除圖示在卡片上至少 3:1', () => {
    expect(contrast(color('destructive'), color('card'))).toBeGreaterThanOrEqual(3)
  })
})

/** 使用者選得到的主題。這些組合要連同底下的卡片狀態一起算，畫面上才真的看得清。 */
describe.each([light, dark, claude])('主題 $id 的淡底與滑過狀態', ({ vars }) => {
  const color = (name: string) => toRgb(vars[`--${name}` as keyof typeof vars] as string)
  const card = color('card')
  const surfaces: Array<[string, Rgb]> = [
    ['頁面', color('background')],
    ['卡片', card],
    ['滑過的卡片', mix(color('accent'), card, 0.5)],
    ['選中的卡片', mix(color('primary'), card, 0.05)],
    ['淡灰區塊', mix(color('muted'), card, 0.3)],
  ]
  /** 最差的底色也要過，失敗時訊息會指出是哪一種。 */
  const expectReadable = (text: Rgb, tint: string | null, alpha = 0) => {
    const failures = surfaces
      .map(([name, base]) => [name, contrast(text, tint ? mix(color(tint), base, alpha) : base)] as const)
      .filter(([, ratio]) => ratio < 4.5)
    expect(failures).toEqual([])
  }

  it.each([
    ['primary-strong', 'primary', 0.1],
    ['success-strong', 'success', 0.1],
    ['warning-strong', 'warning', 0.1],
    ['destructive-strong', 'destructive', 0.1],
    ['destructive-strong', 'destructive', 0.15],
    ['foreground', 'primary', 0.1],
  ])('%s 在 %s 淡底（%d）上', (text, tint, alpha) => {
    expectReadable(color(text), tint, alpha)
  })

  it.each(['muted-foreground', 'success-strong', 'warning-strong', 'destructive-strong'])('%s 直接放在各種底色上', (text) => {
    expectReadable(color(text), null)
  })

  it.each(['primary', 'destructive'])('%s 按鈕滑過時', (button) => {
    for (const base of [card, color('background')]) {
      expect(contrast(color(`${button}-foreground`), mix(color(button), base, 0.95))).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('執行日誌的時間與來源在錯誤列、警告列上', () => {
    expect(contrast(color('muted-foreground'), mix(color('destructive'), card, 0.05))).toBeGreaterThanOrEqual(4.5)
    expect(contrast(color('muted-foreground'), mix(color('warning'), card, 0.1))).toBeGreaterThanOrEqual(4.5)
  })
})

/**
 * 有意義或可操作的圖示：WCAG 1.4.11 要求 3:1。
 * 圖示按鈕滑過時底色是整片 accent，不是文字會遇到的 50%，所以另外算。
 */
const STATUS = ['success', 'warning', 'destructive', 'info'] as const
const ICONS = ['foreground', 'muted-foreground', 'primary', ...STATUS.map((name) => `${name}-strong`)]
const SIDEBAR_ICONS = ['sidebar-text', 'sidebar-text-active', 'success-strong', 'warning-strong', 'destructive-strong', 'muted-foreground']

describe.each([light, dark, claude, teal, tealDark])('主題 $id 的圖示對比', ({ vars }) => {
  const color = (name: string) => toRgb(vars[`--${name}` as keyof typeof vars] as string)
  const card = color('card')
  const hoveredCard = mix(color('accent'), card, 0.5)
  const surfaces: Array<[string, Rgb]> = [
    ['頁面', color('background')],
    ['卡片', card],
    ['滑過的卡片', hoveredCard],
    ['選中的卡片', mix(color('primary'), card, 0.05)],
    ['滑過的按鈕', color('accent')],
    ['灰底', color('muted')],
    ['淡灰區塊', mix(color('muted'), card, 0.3)],
  ]
  const tooFaint = (icon: string, on: Array<[string, Rgb]>) => on
    .map(([name, base]) => [name, contrast(color(icon), base)] as const)
    .filter(([, ratio]) => ratio < 3)

  it.each(ICONS)('%s 在各種底色上至少 3:1', (icon) => {
    expect(tooFaint(icon, surfaces)).toEqual([])
  })

  it.each(STATUS)('%s-strong 在同色淡底上至少 3:1', (name) => {
    expect(tooFaint(`${name}-strong`, surfaces.map(([label, base]) => [label, mix(color(name), base, 0.1)]))).toEqual([])
  })

  it.each(SIDEBAR_ICONS)('%s 在側邊欄上至少 3:1', (icon) => {
    expect(tooFaint(icon, ['sidebar-bg', 'sidebar-item-hover-bg', 'sidebar-item-active-bg'].map((name) => [name, color(name)]))).toEqual([])
  })
})

it('懸浮視窗的圖示在它固定的深色底上至少 3:1', () => {
  const base = toRgb('240 4.3% 4.5%') // #0b0b0c
  const white: Rgb = [1, 1, 1]
  const button = mix(white, base, 0.05)
  expect(contrast(mix(white, button, 0.6), button)).toBeGreaterThanOrEqual(3)
  expect(contrast(toRgb('0 90.6% 70.8%'), base)).toBeGreaterThanOrEqual(3) // red-400
})

/**
 * 上面只算顏色。這一項看元件真的用了哪些：半透明的灰、沒有 -strong 的狀態色與固定色票，
 * 至少在一個主題上不到 3:1，只能用在下列已確認的地方，次數也要相符。從主視窗與懸浮視窗的
 * 進入點順著 import 找，停用而沒有掛載的元件不算；重新掛載時會自動納入。
 * 更新通知是另一個視窗，已停用，不在檢查範圍。
 */
const FAINT = /(?:[\w-]+:)*(?:text|fill)-(?:(?:success|warning|destructive|info)(?![\w-])|muted-foreground\/\d+|(?:amber|yellow|orange|red|rose|green|emerald|blue|sky)-\d+(?:\/\d+)?)/g
const ACCEPTED: Record<string, string[]> = {
  // 裝飾：旁邊的文字說的是同一件事
  'components/WelcomeGuide.tsx': ['text-amber-500', 'text-blue-500', 'text-emerald-500'],
  'components/history/HistoryRecordList.tsx': ['text-muted-foreground/40'],
  'features/settings/ConfigTransferDialogs.tsx': ['text-muted-foreground/60', 'text-muted-foreground/60', 'text-muted-foreground/60'],
  // 停用狀態
  'features/settings/AIProofreadToggle.tsx': ['text-muted-foreground/50'],
  // 平時不顯示，滑過或取得焦點才出現，那時是不透明的
  'components/TextReplacementSection.tsx': ['text-muted-foreground/0'],
  // 差異標示的文字，不是圖示；淺色與深色主題各有一組。入口已停用
  'components/history/AsrDiffPreview.tsx': ['dark:text-emerald-200', 'dark:text-red-200', 'text-emerald-900', 'text-red-900'],
}

function mountedSources(): Map<string, string> {
  const seen = new Map<string, string>()
  const visit = (path: string) => {
    if (seen.has(path)) return
    const code = (readFileSync(path, 'utf8') as string).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    seen.set(path, code)
    for (const [, target] of code.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)) {
      const base = target.startsWith('@/') ? `src/${target.slice(2)}` : target.startsWith('.') ? `${path.slice(0, path.lastIndexOf('/'))}/${target}` : ''
      const parts: string[] = []
      for (const part of base.split('/')) {
        if (part === '..') parts.pop()
        else if (part !== '.') parts.push(part)
      }
      const file = ['.tsx', '.ts', '/index.ts', '/index.tsx'].map((end) => parts.join('/') + end).find((name) => base && existsSync(name))
      if (file) visit(file)
    }
  }
  visit('src/main.tsx')
  visit('src/overlay/main.tsx')
  return seen
}

it('掛載的元件沒有用到對比不足的圖示顏色', () => {
  const sources = mountedSources()
  expect(sources.has('src/components/history/HistoryRecordList.tsx')).toBe(true)
  const found = Object.fromEntries([...sources]
    .filter(([path]) => path.endsWith('.tsx') && !path.startsWith('src/overlay/'))
    .map(([path, code]) => [path.slice(4), (code.match(FAINT) ?? []).sort()] as const)
    .filter(([, classes]) => classes.length > 0))
  expect(found).toEqual(ACCEPTED)
})

it('收藏與模型未就緒都換了形狀，不只靠顏色分辨', () => {
  const uses = (path: string, code: string) => (readFileSync(path, 'utf8') as string).includes(code)
  expect(uses('src/components/history/HistoryRecordList.tsx', "record.favorite ? 'fill-current text-warning-strong' : 'text-muted-foreground'")).toBe(true)
  expect(uses('src/components/Sidebar.tsx', "const Icon = notReady ? AlertTriangle : mode === 'local' ? Cpu : Cloud")).toBe(true)
})

it('對比算法符合已知值', () => {
  expect(contrast(toRgb('0 0% 0%'), toRgb('0 0% 100%'))).toBeCloseTo(21, 5)
  expect(contrast(toRgb('0 100% 50%'), toRgb('0 0% 100%'))).toBeCloseTo(3.998, 2)
})

it('index.css 的初始色與 light 主題一致，載入主題前後不會變色', () => {
  const root = (readFileSync('src/index.css', 'utf8') as string).split(':root {')[1].split('}')[0]
  for (const name of Object.keys(light.vars).filter((key) => /-(strong|foreground|placeholder)$|^--(primary|destructive)$/.test(key)) as Array<keyof typeof light.vars>) {
    expect(root.match(new RegExp(`${name}: ([^;]+);`))?.[1]).toBe(light.vars[name])
  }
})

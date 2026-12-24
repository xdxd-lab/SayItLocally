// @ts-expect-error 本專案沒裝 @types/node；Vitest 會把 .css?raw 換成空字串，只能直接讀檔
import { readFileSync } from 'node:fs'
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

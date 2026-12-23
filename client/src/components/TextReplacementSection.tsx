// 文本替換規則管理元件

import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, X, List } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Card, CardContent } from '@/components/ui/card'
import { InfoTip } from '@/components/ui/info-tip'
import { useSortable, DragHandle, moveItem } from '@/components/ui/sortable'
import { t } from '@/i18n'
import { useT } from '@/i18n/useT'
import {
  getTextReplacements,
  saveTextReplacements,
  hasReplacementFor,
  parseBatchReplacements,
  toTaiwanReplacementTargets,
  type TextReplacementRule,
} from '@/services/textReplacement'

function createId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

export default function TextReplacementSection() {
  useT()
  const [rules, setRules] = useState<TextReplacementRule[]>([])
  const [fromInput, setFromInput] = useState('')
  const [toInput, setToInput] = useState('')
  const [duplicate, setDuplicate] = useState(false)
  const [batchMode, setBatchMode] = useState(false)
  const [batchText, setBatchText] = useState('')
  const [batchHint, setBatchHint] = useState('')

  useEffect(() => {
    getTextReplacements().then((loaded) => {
      // 相容舊資料：確保每條規則都有唯一 id 和 enabled 欄位
      const migrated = loaded.map((r) => ({
        ...r,
        id: r.id || createId(),
        enabled: r.enabled !== false,
      }))
      setRules(migrated)
    })
  }, [])

  const addRule = useCallback(async () => {
    const from = fromInput.trim()
    if (!from) return
    // [自訂] 原本沒新增卻清空欄位，看起來像加成功了
    if (hasReplacementFor(rules, from)) {
      setDuplicate(true)
      return
    }
    // [自訂] SC-67：「替換成」欄位轉成台灣正體，清單顯示的就是轉換後的值。
    const [to] = await toTaiwanReplacementTargets([toInput.trim()])
    setRules((prev) => {
      if (prev.some((r) => r.from === from)) return prev
      return [...prev, { id: createId(), from, to, enabled: true }]
    })
    setFromInput('')
    setToInput('')
  }, [fromInput, toInput, rules])

  const importBatch = useCallback(async () => {
    const drafts = parseBatchReplacements(batchText)
    if (drafts.length === 0) {
      setBatchHint(t('textReplace.importNothing'))
      return
    }
    // [自訂] SC-67：「替換成」欄位轉成台灣正體，比對欄不改。
    const targets = await toTaiwanReplacementTargets(drafts.map((draft) => draft.to))
    const parsed = drafts.map((draft, index) => ({ from: draft.from, to: targets[index] }))
    setRules((prev) => {
      const existing = new Set(prev.map((r) => r.from))
      const next = [...prev]
      let added = 0
      let updated = 0
      for (const { from, to } of parsed) {
        if (existing.has(from)) {
          // 已存在同一原文：更新其替換內容
          const idx = next.findIndex((r) => r.from === from)
          if (idx >= 0 && next[idx].to !== to) {
            next[idx] = { ...next[idx], to }
            updated++
          }
        } else {
          next.push({ id: createId(), from, to, enabled: true })
          existing.add(from)
          added++
        }
      }
      setBatchHint(updated > 0
        ? t('textReplace.importedWithUpdates', { added, updated })
        : t('textReplace.imported', { added }))
      return next
    })
    setBatchText('')
  }, [batchText])

  /** 拖拽排序。順序即執行順序（applyReplacements 按陣列順序逐條替換）。 */
  const moveRule = useCallback((from: number, to: number) => {
    setRules((prev) => moveItem(prev, from, to))
  }, [])

  const sortable = useSortable({ onMove: moveRule })

  const removeRule = useCallback((id: string) => {
    setRules((prev) => prev.filter((r) => r.id !== id))
  }, [])

  const toggleRule = useCallback((id: string) => {
    setRules((prev) => {
      const next = prev.map((r) => r.id === id ? { ...r, enabled: !r.enabled } : r)
      return next
    })
  }, [])

  // 每次 rules 變化後持久化
  const initialized = useRef(false)
  useEffect(() => {
    if (!initialized.current) {
      initialized.current = true
      return
    }
    void saveTextReplacements(rules)
  }, [rules])

  const enabledCount = rules.filter((r) => r.enabled).length

  return (
    // 卡片樣式與其他頁統一；執行順序的說明收進 ⓘ
    <Card>
      <CardContent className="p-6">
        <div className="flex items-center gap-1.5">
          <h2 className="text-lg font-semibold">{t('textReplace.title')}</h2>
          <InfoTip content={t('textReplace.orderHint')} label={t('textReplace.title')} />
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('textReplace.desc')}
          {rules.length > 0 && t('textReplace.counts', { enabled: enabledCount, total: rules.length })}
        </p>
      <div className="mt-4">
        {/* 新增新規則 — 兩列對齊 */}
        {!batchMode && (
          <div className="flex items-center gap-2">
            <input
              value={fromInput}
              onChange={(e) => { setFromInput(e.target.value); setDuplicate(false) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void addRule()
                }
              }}
              placeholder={t('textReplace.from')}
              className="w-0 flex-1 rounded-md border border-input-border bg-input-bg px-3 py-1.5 text-sm"
            />
            <input
              value={toInput}
              onChange={(e) => setToInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void addRule()
                }
              }}
              placeholder={t('textReplace.to')}
              className="w-0 flex-1 rounded-md border border-input-border bg-input-bg px-3 py-1.5 text-sm"
            />
            <Button
              onClick={() => void addRule()}
              size="sm"
              variant="outline"
              disabled={!fromInput.trim()}
              className="shrink-0 gap-1.5"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('textReplace.add')}
            </Button>
            <Button
              onClick={() => { setBatchMode(true); setBatchHint(''); setDuplicate(false) }}
              size="sm"
              variant="outline"
              className="shrink-0 gap-1.5"
            >
              <List className="h-3.5 w-3.5" />
              {t('textReplace.batch')}
            </Button>
          </div>
        )}
        {duplicate && <p role="alert" className="mt-2 text-xs text-destructive-strong">{t('textReplace.duplicate')}</p>}

        {/* 批量添加 */}
        {batchMode && (
          <div className="rounded-lg border border-border p-3">
            <p className="mb-2 text-xs text-muted-foreground">
              {/* 按 {arrow} 佔位切分，讓 <code>=&gt;</code> 落在譯文決定的位置上 */}
              {t('textReplace.batchHelp').split('{arrow}').map((part, i) => (
                <span key={i}>{i > 0 && <code>=&gt;</code>}{part}</span>
              ))}
              <br />
              {t('textReplace.batchExample')}
              <br />
              Cloud Code =&gt; Claude Code
              <br />
              {t('textReplace.batchDeleteHint')}
            </p>
            <textarea
              value={batchText}
              onChange={(e) => setBatchText(e.target.value)}
              rows={6}
              placeholder={t('textReplace.batchPlaceholder')}
              className="w-full resize-y rounded-md border border-input-border bg-input-bg px-3 py-2 text-sm leading-relaxed"
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">{batchHint}</span>
              <div className="flex shrink-0 gap-2">
                <Button
                  onClick={() => { setBatchMode(false); setBatchText(''); setBatchHint('') }}
                  size="sm"
                  variant="outline"
                >
                  {t('textReplace.done')}
                </Button>
                <Button
                  onClick={() => void importBatch()}
                  size="sm"
                  variant="outline"
                  disabled={!batchText.trim()}
                  className="gap-1.5"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t('textReplace.import')}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* 規則列表 — 兩列布局 */}
        {rules.length > 0 && (
          <div className="mt-4 rounded-lg border border-border overflow-hidden">
            {/* 列頭 */}
            <div className="flex items-center border-b border-border bg-muted/30 px-3 py-1.5">
              <span className="w-[22px] shrink-0" />
              <span className="flex-1 pl-2 text-xs text-muted-foreground">{t('textReplace.from')}</span>
              <span className="mx-3 h-3 w-px shrink-0 bg-border" />
              <span className="flex-1 text-xs text-muted-foreground">{t('textReplace.toShort')}</span>
              <span className="ml-3 w-7 shrink-0" />
              <span className="w-8 shrink-0" />
            </div>
            {rules.map((rule, index) => (
              <div
                key={rule.id}
                {...sortable.rowProps(index)}
                className={`group flex items-center border-t border-border/60 px-3 py-2 transition-colors hover:bg-accent/40 first:border-t-0 ${!rule.enabled ? 'opacity-50' : ''
                  } ${sortable.rowClassName(index)}`}
              >
                <DragHandle {...sortable.handleProps(index, t('textReplace.dragHandle', { name: rule.from }))} />
                <span className={`flex-1 truncate pl-2 text-sm ${!rule.enabled ? 'line-through text-muted-foreground' : ''}`}>
                  {rule.from}
                </span>
                <span className="mx-3 h-4 w-px shrink-0 bg-border/50" />
                <span className="flex-1 truncate text-sm text-muted-foreground">
                  {rule.to || <span className="italic text-muted-foreground/50">{t('textReplace.deleteMark')}</span>}
                </span>
                {/* 開關放在右側，和全軟體一致 */}
                <Switch
                  ariaLabel={rule.from}
                  checked={rule.enabled}
                  onChange={() => void toggleRule(rule.id)}
                  size="sm"
                  className="ml-3 shrink-0"
                />
                <button
                  onClick={() => void removeRule(rule.id)}
                  className="w-8 shrink-0 flex justify-center rounded-full p-1 text-muted-foreground/0 transition-colors focus-visible:text-muted-foreground group-hover:text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  aria-label={t('textReplace.deleteRule', { name: rule.from })}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {rules.length === 0 && (
          <div className="mt-6 rounded-lg border border-dashed border-border py-8 text-center">
            <p className="text-sm text-muted-foreground">{t('textReplace.empty')}</p>
          </div>
        )}
      </div>
      </CardContent>
    </Card>
  )
}

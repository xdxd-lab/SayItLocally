import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Settings, User, Stethoscope, Palette, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { settingsSectionFromState } from '@/lib/localGuidance'
import { useBackdropDismiss } from '@/hooks/useBackdropDismiss'
import { useDialogKeyboard } from '@/hooks/useDialogKeyboard'
import { isCapturingShortcut } from './ShortcutInputs'
import GeneralSettingsPage from './GeneralSettingsPage'
import AppearancePage from './AppearancePage'
import PersonalizationPage from './PersonalizationPage'
import DiagnosticsPage from './DiagnosticsPage'
import type { TranslationKey } from '@/i18n'
import { useT } from '@/i18n/useT'

type SettingsView = 'general' | 'appearance' | 'personalization' | 'diagnostics'

interface SettingsMenuItem {
  id: SettingsView
  icon: typeof Settings
  labelKey: TranslationKey
}

const menuItems: SettingsMenuItem[] = [
  { id: 'general', icon: Settings, labelKey: 'settingsNav.general' },
  { id: 'appearance', icon: Palette, labelKey: 'settingsNav.appearance' },
  { id: 'personalization', icon: User, labelKey: 'settingsNav.personalization' },
  { id: 'diagnostics', icon: Stethoscope, labelKey: 'settingsNav.diagnostics' },
]

export default function SettingsDialog() {
  const t = useT()
  const navigate = useNavigate()
  const [activeView, setActiveView] = useState<SettingsView>('general')

  // [自訂] 「前往設定」可能是從本彈窗的使用統計頁按的，這時路由不變、元件不會重掛，
  // 要自己切回「一般」。依賴 key 而不是 state：state 是共用常數，連按兩次引用相同。
  const { key: locationKey, state: locationState } = useLocation()
  useEffect(() => {
    if (settingsSectionFromState(locationState)) setActiveView('general')
  }, [locationKey])

  const handleClose = () => {
    navigate('/')
  }

  // 這個彈窗的誤關代價最大 —— 它不是"關掉草稿"，是直接 navigate('/') 跳回首頁。
  const backdropDismiss = useBackdropDismiss(handleClose)
  const panelRef = useRef<HTMLDivElement>(null)
  useDialogKeyboard(panelRef, handleClose, isCapturingShortcut)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      {...backdropDismiss}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
        tabIndex={-1}
        className="relative flex h-[85vh] w-[90vw] max-w-6xl overflow-hidden rounded-xl bg-background shadow-2xl focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 關閉按鈕 */}
        <button
          onClick={handleClose}
          className="absolute right-3 top-3 z-10 rounded-md p-1.5 text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={t('window.close')}
        >
          <X className="h-4 w-4" />
        </button>

        {/* 左側選單 */}
        <div className="w-48 border-r border-border bg-card py-8">
          <div className="space-y-0.5 px-3">
            {menuItems.map(({ id, icon: Icon, labelKey }) => (
              <button
                key={id}
                type="button"
                aria-current={activeView === id ? 'page' : undefined}
                onClick={() => setActiveView(id)}
                className={cn(
                  'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-all',
                  activeView === id
                    ? 'bg-accent font-medium text-foreground'
                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                )}
              >
                <Icon className="h-[18px] w-[18px] shrink-0" />
                <span>{t(labelKey)}</span>
              </button>
            ))}
          </div>
        </div>

        {/* 右側內容區 */}
        <div className="custom-scrollbar flex-1 overflow-y-auto">
          {activeView === 'general' && <GeneralSettingsPage />}
          {activeView === 'appearance' && <AppearancePage />}
          {activeView === 'personalization' && <PersonalizationPage />}
          {activeView === 'diagnostics' && <DiagnosticsPage />}
        </div>
      </div>
    </div>
  )
}

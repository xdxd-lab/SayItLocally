import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Select } from '@/components/ui/select'
import { buildMicOptions } from './utils'
import type { TranslationKey } from '@/i18n'
import { useT } from '@/i18n/useT'
import { isPseudoInputDevice, type MicEndpoint } from '@/services/audio'

import type { MicVolumeLevel } from './settingsMicrophone'

/** 存 key 而不是文案：這是模組級常量，只求值一次，存好的中文串切語言時不會變。 */
const VOLUME_CONFIG: Record<MicVolumeLevel, { labelKey: TranslationKey | null; color: string; descKey: TranslationKey | null }> = {
  idle: { labelKey: null, color: '', descKey: null },
  silent: { labelKey: 'mic.level.silent', color: 'text-destructive-strong', descKey: 'mic.level.silentDesc' },
  low: { labelKey: 'mic.level.low', color: 'text-warning-strong', descKey: 'mic.level.lowDesc' },
  normal: { labelKey: 'mic.level.normal', color: 'text-success-strong', descKey: 'mic.level.normalDesc' },
}

export default function MicrophoneSection({
  mics,
  selectedMic,
  testing,
  volumeLevel,
  errorMessage,
  onCanvasRef,
  onMicChange,
  onTestMic,
  onRevealNames,
  revealingNames,
  virtualDefaultNote,
}: {
  /** 系統預設是虛擬音效卡、錄音會改用別的麥克風時的說明；空串不顯示 */
  virtualDefaultNote?: string
  mics: MicEndpoint[]
  selectedMic: string
  testing: boolean
  volumeLevel: MicVolumeLevel
  errorMessage?: string
  onCanvasRef: (node: HTMLCanvasElement | null) => void
  onMicChange: (deviceId: string) => void
  onTestMic: () => void
  onRevealNames: () => void
  revealingNames: boolean
}) {
  const t = useT()
  const hasNames = mics.some((device) => !isPseudoInputDevice(device.deviceId) && device.label.trim())
  const micOptions = useMemo(() => buildMicOptions(mics, selectedMic, {
    systemDefault: t('mic.systemDefault'),
    systemDefaultWith: (deviceName) => t('mic.systemDefaultWith', { device: deviceName }),
    unnamed: (idPrefix) => t('mic.unnamed', { id: idPrefix }),
    unavailable: t('mic.unavailable'),
  }), [mics, selectedMic, t])

  const vol = VOLUME_CONFIG[volumeLevel]

  return (
    <Card>
      <CardContent className="p-6">
        <h2 className="mb-4 text-lg font-semibold">{t('mic.title')}</h2>
        <div className="space-y-4">
          <div>
            <label className="mb-2 block text-sm text-foreground">{t('mic.select')}</label>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Select
                value={selectedMic}
                onChange={onMicChange}
                options={micOptions}
                className="sm:flex-1"
              />
              <Button variant="outline" size="sm" onClick={onTestMic} disabled={testing || revealingNames} className="h-9 shrink-0 px-4">
                {testing ? t('mic.testing') : t('mic.test')}
              </Button>
            </div>
            {!hasNames && (
              <Button variant="outline" size="sm" onClick={onRevealNames}
                disabled={testing || revealingNames} className="mt-2">
                {t('mic.showNames')}
              </Button>
            )}
            {virtualDefaultNote && (
              <p className="mt-2 text-xs text-muted-foreground">{virtualDefaultNote}</p>
            )}
          </div>

          {testing && (
            <div className="space-y-2">
              <canvas
                ref={onCanvasRef}
                width={160}
                height={40}
                className="mx-auto rounded-md border border-border"
                style={{ width: '160px', height: '40px' }}
              />
              {volumeLevel !== 'idle' && (
                <div className="text-center">
                  <span className={`text-xs font-medium ${vol.color}`}>{vol.labelKey ? t(vol.labelKey) : ''}</span>
                  <p className="mt-0.5 text-xs text-muted-foreground">{vol.descKey ? t(vol.descKey) : ''}</p>
                </div>
              )}
            </div>
          )}

          {errorMessage && !testing && (
            <p className="text-xs text-destructive-strong">{errorMessage}</p>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useApp } from '../../app/store'
import { useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Toggle } from '../../components/typed'
import { currentPush, disablePush, enablePush, PushDenied, pushSupport } from '../../lib/sw'

const DEVICE_KEY = ['push', 'device'] as const

/**
 * Settings → Notifications → "Notifications on this device" (Phase 14 web push). The switch asks the browser's
 * permission from the click itself (MDN Notification.requestPermission) and subscribes this device; iPhone and iPad
 * only allow it for the app added to the Home Screen (WebKit, iOS 16.4+), so there the card explains how instead.
 */
export default function PushDeviceCard() {
  const { t } = useTranslation()
  const { toast } = useApp() as unknown as { toast: (x: { title: string; body?: string; icon?: string; tone?: string }) => void }
  const errorText = useErrorText()
  const qc = useQueryClient()
  const support = pushSupport()
  const device = useQuery({ queryKey: DEVICE_KEY, enabled: support === 'ok', queryFn: () => currentPush().then(Boolean) })
  const denied = typeof Notification !== 'undefined' && Notification.permission === 'denied'
  const flip = useMutation({
    mutationFn: (on: boolean) => (on ? enablePush() : disablePush()),
    onSuccess: (_v, on) => {
      qc.setQueryData(DEVICE_KEY, on)
      toast({ title: on ? t('push.onToast') : t('push.offToast'), icon: 'bell' })
    },
    onError: (err) => {
      toast({ title: err instanceof PushDenied ? t('push.denied') : t('push.failed'), body: err instanceof PushDenied ? t('push.deniedBody') : errorText(err), icon: 'info', tone: 'danger' })
      void qc.invalidateQueries({ queryKey: DEVICE_KEY })
    },
  })
  const on = Boolean(device.data)
  const note =
    support === 'ios-install'
      ? t('push.iosInstall')
      : support === 'unsupported'
        ? t('push.unsupported')
        : support === 'off'
          ? t('push.off')
          : denied
            ? t('push.deniedBody')
            : on
              ? t('push.onBody')
              : t('push.offBody')

  return (
    <Card className="st-card" d={100} aria-label={t('push.title')}>
      <CardHead title={t('push.title')} sub={t('push.sub')}>
        {on ? (
          <Chip tone="green" dot>
            {t('push.on')}
          </Chip>
        ) : null}
      </CardHead>
      <div className="st-row slim">
        <span className="st-row-ic">
          <Icon name={support === 'ios-install' ? 'phone' : 'bell'} size={18} />
        </span>
        <div>
          <strong>{t('push.device')}</strong>
          <small data-testid="push-note">{note}</small>
        </div>
        {support === 'ok' && (on || !denied) ? <Toggle on={on} label={t('push.device')} onChange={(v) => (flip.isPending ? undefined : flip.mutate(v))} /> : null}
      </div>
    </Card>
  )
}

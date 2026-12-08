// The unsubscribe link at the foot of a salon's marketing messages (CASL s.11, review log #44): one press, no sign-in,
// no cost, and it takes effect at once. Service messages (confirmations, reminders) keep coming. It also names the salon
// with its address and phone, for the WhatsApp messages whose link brings clients here (review log #65).
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams } from 'react-router'
import { api, ApiError } from '../lib/api'
import { Frame } from './Frame'

interface View {
  salon: string
  website: string
  address: string | null
  phone: string | null
  unsubscribed: boolean
}

export function UnsubscribePage() {
  const { t } = useTranslation()
  const { token = '' } = useParams()
  const [v, setV] = useState<View | null>(null)
  const [state, setState] = useState<'loading' | 'missing' | 'failed' | 'ready'>('loading')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    let live = true
    api<View>(`/public/unsubscribe/${encodeURIComponent(token)}`)
      .then((r) => {
        if (!live) return
        setV(r)
        setState('ready')
        document.title = t('unsubscribe.metaTitle', { salon: r.salon })
      })
      .catch((e: unknown) => live && setState(e instanceof ApiError && (e.status === 404 || e.status === 400) ? 'missing' : 'failed'))
    return () => {
      live = false
    }
  }, [token, t])

  const go = async () => {
    setSaving(true)
    setError(false)
    try {
      setV(await api<View>(`/public/unsubscribe/${encodeURIComponent(token)}`, { method: 'POST' }))
    } catch {
      setError(true)
    } finally {
      setSaving(false)
    }
  }

  if (state === 'loading')
    return (
      <Frame>
        <div className="bk-card bk-center bk-loading" aria-busy="true">
          {t('common.loading')}
        </div>
      </Frame>
    )
  if (state !== 'ready' || !v)
    return (
      <Frame>
        <div className="bk-card bk-center" data-testid={state === 'missing' ? 'unsubscribe-missing' : 'unsubscribe-failed'}>
          <h1 className="bk-h1">{state === 'missing' ? t('unsubscribe.missingTitle') : t('errors.title')}</h1>
          <p className="muted">{state === 'missing' ? t('unsubscribe.missingBody') : t('errors.network')}</p>
        </div>
      </Frame>
    )

  return (
    <Frame>
      <section className="bk-card bk-center bk-stack" data-testid={v.unsubscribed ? 'unsubscribe-done' : 'unsubscribe-ask'}>
        <h1 className="bk-h1">{v.unsubscribed ? t('unsubscribe.doneTitle') : t('unsubscribe.askTitle', { salon: v.salon })}</h1>
        <p className="muted">{v.unsubscribed ? t('unsubscribe.doneBody', { salon: v.salon }) : t('unsubscribe.askBody', { salon: v.salon })}</p>
        {!v.unsubscribed && (
          <button type="button" className="btn accent block" onClick={go} disabled={saving} data-testid="unsubscribe-go">
            {saving ? t('unsubscribe.saving') : t('unsubscribe.go')}
          </button>
        )}
        {error && (
          <p className="bk-alert" role="alert">
            {t('errors.network')}
          </p>
        )}
        {/* Who sent the message and how to reach them: a WhatsApp template can't carry it all (CASL Regulations s.2(2)). */}
        <p className="muted" data-testid="unsubscribe-salon">
          {[v.salon, v.address, v.phone].filter(Boolean).join(' · ')}
        </p>
        <a className="btn ghost block" href={v.website}>
          {t('unsubscribe.visit', { salon: v.salon })}
        </a>
      </section>
    </Frame>
  )
}

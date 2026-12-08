import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { MetaLeadsView } from '@salon/shared'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Chip, Icon } from '../../components/typed'
import { api } from '../../lib/api'
import { type FbApi, latestError, listFacebookPages } from './metaLeads'

/**
 * Facebook / Instagram Lead Ads (Phase 14, PLAN.md §2F): the salon connects one Facebook Page; every Lead Ads form
 * filled in on it becomes a lead (source Facebook) in the first stage of the pipeline. Facebook Login hands the page
 * the person's user token (live) or the local stand-in a code (CHANNELS_MODE=fake); the person picks the Page, and the
 * API subscribes it to `leadgen` and keeps its token encrypted. Needs integrations.manage (owners, managers).
 */
const META_LEADS_KEY = ['settings', 'integrations', 'meta-leads'] as const

/* Meta's JavaScript SDK, loaded as pages/settings/WhatsAppCard.tsx loads it (copied from there: loadSdk). */
interface FB {
  init(o: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }): void
  login(cb: (r: { authResponse?: { accessToken?: string } | null }) => void, o: Record<string, unknown>): void
  api: FbApi
}
let sdk: Promise<FB> | null = null
function loadSdk(appId: string, version: string): Promise<FB> {
  sdk ??= new Promise<FB>((resolve, reject) => {
    const w = window as unknown as { FB?: FB; fbAsyncInit?: () => void }
    w.fbAsyncInit = () => {
      w.FB!.init({ appId, autoLogAppEvents: true, xfbml: true, version })
      resolve(w.FB!)
    }
    const s = document.createElement('script')
    s.src = 'https://connect.facebook.net/en_US/sdk.js'
    s.async = true
    s.defer = true
    s.crossOrigin = 'anonymous'
    s.onerror = () => {
      sdk = null
      reject(new Error('sdk'))
    }
    document.body.appendChild(s)
  })
  return sdk
}

/** The permissions Meta's Lead Ads webhooks guide lists for reading leads and subscribing a Page. */
const META_LEADS_SCOPE = 'pages_show_list,pages_manage_metadata,pages_read_engagement,leads_retrieval,ads_management'

interface Login {
  code?: string
  accessToken?: string
  pages: Array<{ id: string; name: string }>
}

async function facebookLogin(v: MetaLeadsView): Promise<Login | null> {
  if (v.fake) return api<Login>('/dev/meta-leads/signup', { method: 'POST', body: {} })
  const fb = await loadSdk(v.appId!, v.graphVersion)
  const accessToken = await new Promise<string | null>((resolve) => fb.login((r) => resolve(r.authResponse?.accessToken ?? null), { scope: META_LEADS_SCOPE }))
  if (!accessToken) return null
  // 100 at a time, following Meta's paging to the end (as the API's metaPages).
  const pages = await listFacebookPages((path, params, cb) => fb.api(path, params, cb), accessToken)
  return { accessToken, pages }
}

export default function MetaLeadsCard() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const view = useQuery({ queryKey: META_LEADS_KEY, queryFn: () => api<MetaLeadsView>('/integrations/meta-leads') })
  const [login, setLogin] = useState<Login | null>(null)
  const set = (v: MetaLeadsView) => {
    qc.setQueryData(META_LEADS_KEY, v)
    setLogin(null)
  }
  const start = useMutation({ mutationFn: () => facebookLogin(view.data!), onSuccess: (l) => setLogin(l) })
  const connect = useMutation({
    mutationFn: (pageId: string) => api<MetaLeadsView>('/integrations/meta-leads', { method: 'POST', body: { ...(login?.code ? { code: login.code } : { accessToken: login?.accessToken }), pageId } }),
    onSuccess: set,
  })
  const disconnect = useMutation({ mutationFn: () => api<MetaLeadsView>('/integrations/meta-leads', { method: 'DELETE' }), onSuccess: set })
  const v = view.data
  // Only the latest action's error: a later success clears an earlier failure (Phase 14 review).
  const err = latestError(start, connect, disconnect)
  const busy = start.isPending || connect.isPending || disconnect.isPending

  return (
    <Card className="ig-meta-leads" d={60} aria-label={t('integrations.metaLeads.title')}>
      <div className="ig-top" data-testid="meta-leads-card">
        <span className="ig-feat-top">
          <Icon name="board" size={22} />
          <strong>{t('integrations.metaLeads.title')}</strong>
        </span>
        {v ? (
          <Chip tone={v.status === 'connected' ? 'green' : v.status === 'error' ? 'red' : 'muted'} dot>
            {t(`integrations.metaLeads.status.${v.status}`)}
          </Chip>
        ) : null}
      </div>
      <p>{t('integrations.metaLeads.body')}</p>
      {view.isError ? <Alert tone="error">{errorText(view.error)}</Alert> : null}
      {!v ? null : !v.available ? (
        <Alert>{t('integrations.metaLeads.notSetUp')}</Alert>
      ) : (
        <>
          {v.page ? <p data-testid="meta-leads-page">{t('integrations.metaLeads.page', { name: v.page.name })}</p> : null}
          {v.status === 'error' ? (
            <Alert tone="error">{v.errorCode === 'META_PERMISSION_DENIED' ? t('integrations.metaLeads.permissionDenied') : t('integrations.metaLeads.expired')}</Alert>
          ) : null}
          {v.fake ? <small>{t('integrations.metaLeads.fake')}</small> : null}
          {err ? <Alert tone="error">{err instanceof Error && err.message === 'sdk' ? t('integrations.metaLeads.sdkFailed') : errorText(err)}</Alert> : null}
          {login ? (
            login.pages.length ? (
              <div className="ig-pages" role="group" aria-label={t('integrations.metaLeads.pickPage')}>
                <small>{t('integrations.metaLeads.pickPage')}</small>
                {login.pages.map((p) => (
                  <button key={p.id} type="button" className="btn sm outline" disabled={busy} onClick={() => connect.mutate(p.id)}>
                    <Icon name="plug" size={14} /> {p.name}
                  </button>
                ))}
              </div>
            ) : (
              <Alert tone="error">{t('integrations.metaLeads.noPages')}</Alert>
            )
          ) : null}
          <div className="ig-foot">
            {v.status === 'disconnected' ? (
              <button type="button" className="btn sm accent" disabled={busy} onClick={() => start.mutate()}>
                <Icon name="plus" size={14} /> {t('integrations.metaLeads.connect')}
              </button>
            ) : (
              <>
                <button type="button" className="btn sm outline" disabled={busy} onClick={() => start.mutate()}>
                  <Icon name="refresh" size={14} /> {t('integrations.metaLeads.reconnect')}
                </button>
                <button type="button" className="btn sm soft danger-txt" disabled={busy} onClick={() => window.confirm(t('integrations.metaLeads.confirmDisconnect')) && disconnect.mutate()}>
                  <Icon name="close" size={14} /> {t('integrations.metaLeads.disconnect')}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </Card>
  )
}

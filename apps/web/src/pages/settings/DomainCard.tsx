import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { customDomainSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { Confirm } from './common'

interface DnsRecord {
  type: 'TXT' | 'CNAME' | 'A'
  name: string
  value: string
}
interface DomainView {
  subdomain: string | null
  domain: string | null
  verified: boolean
  verifiedAt: string | null
  url: string | null
  records: DnsRecord[]
  routing?: 'ok' | 'pending'
}
const KEY = ['settings', 'domain'] as const

function Copy({ text, label }: { text: string; label: string }) {
  const { t } = useTranslation()
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="btn ghost sm"
      aria-label={label}
      onClick={() => void navigator.clipboard?.writeText(text).then(() => setDone(true), () => undefined)}
    >
      <Icon name={done ? 'check' : 'copy'} size={14} /> {done ? t('settings.online.copied') : t('settings.domain.copy')}
    </button>
  )
}

/**
 * Settings → Online booking → "Your own address" (PLAN.md §0 "Booking URL", §4 "Custom domains"): the salon's subdomain,
 * and a domain of its own. The owner adds it, puts a TXT record (proof) and a CNAME (or A record) at their DNS provider,
 * and checks; managers can see where it stands.
 */
export default function DomainCard() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const owner = can('tenant.domains')
  const errorText = useErrorText()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: KEY, queryFn: () => api<DomainView>('/domain') })
  const [input, setInput] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [removing, setRemoving] = useState(false)
  const [routing, setRouting] = useState<'ok' | 'pending' | null>(null)
  const claim = useMutation({
    mutationFn: (domain: string) => api<DomainView>('/domain', { method: 'PUT', body: { domain } }),
    onSuccess: (v) => {
      qc.setQueryData(KEY, v)
      setRouting(null)
      setInput('')
    },
  })
  const verify = useMutation({
    mutationFn: () => api<DomainView>('/domain/verify', { method: 'POST' }),
    onSuccess: (v) => {
      qc.setQueryData(KEY, v)
      setRouting(v.routing ?? null)
    },
  })

  if (!q.data) return null
  const d = q.data

  const onClaim = async (e: FormEvent) => {
    e.preventDefault()
    const p = customDomainSchema.safeParse({ domain: input })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    verify.reset()
    try {
      await claim.mutateAsync(p.data.domain)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const claimFailure = claim.error && !Object.keys(apiFields(claim.error)).length ? errorText(claim.error) : null
  const verifyFailure = (() => {
    const err = verify.error
    if (!err) return null
    if (err instanceof ApiError && err.code === 'DOMAIN_NOT_VERIFIED')
      return err.details.reason === 'mismatch' ? t('settings.domain.mismatch') : t('settings.domain.missing')
    if (err instanceof ApiError && err.code === 'DNS_UNAVAILABLE') return t('settings.domain.dnsDown')
    return errorText(err)
  })()

  return (
    <Card className="st-card" d={300}>
      <CardHead title={t('settings.domain.title')} sub={t('settings.domain.sub')} />
      <div className="st-stack-sm">
        {d.subdomain ? (
          <div className="field">
            <span className="field-label">{t('settings.domain.subdomain')}</span>
            <div className="st-share">
              <code data-testid="subdomain">{d.subdomain}</code>
              <span className="st-actions">
                <Copy text={d.subdomain} label={t('settings.domain.copySubdomain')} />
                <a className="btn ghost sm" href={d.subdomain} target="_blank" rel="noopener noreferrer">
                  <Icon name="external" size={14} /> {t('settings.online.open')}
                </a>
              </span>
            </div>
          </div>
        ) : null}

        <div className="field">
          <span className="field-label">{t('settings.domain.own')}</span>
          {d.domain ? (
            <div className="st-share" data-testid="custom-domain">
              <code>{d.domain}</code>
              <Chip tone={d.verified ? 'green' : 'amber'} dot>
                {d.verified ? t('settings.domain.verified') : t('settings.domain.pending')}
              </Chip>
              {d.verified && d.url ? (
                <a className="btn ghost sm" href={d.url} target="_blank" rel="noopener noreferrer">
                  <Icon name="external" size={14} /> {t('settings.online.open')}
                </a>
              ) : null}
            </div>
          ) : (
            <p className="field-hint" data-testid="no-domain">
              {t('settings.domain.none')}
            </p>
          )}
        </div>

        {verifyFailure ? <Alert tone="error">{verifyFailure}</Alert> : null}
        {verify.isSuccess && d.verified ? (
          <Alert tone="success">{routing === 'ok' ? t('settings.domain.allSet') : t('settings.domain.routingPending')}</Alert>
        ) : null}

        {d.domain && d.records.length ? (
          <div className="field">
            <span className="field-label">{t('settings.domain.records')}</span>
            <small className="field-hint">{t('settings.domain.recordsHint')}</small>
            <table className="st-records" aria-label={t('settings.domain.records')}>
              <thead>
                <tr>
                  <th scope="col">{t('settings.domain.type')}</th>
                  <th scope="col">{t('settings.domain.name')}</th>
                  <th scope="col">{t('settings.domain.value')}</th>
                  <th scope="col">
                    <span className="sr-only">{t('settings.domain.copy')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.records.map((r) => (
                  <tr key={r.type} data-testid={`record-${r.type}`}>
                    <td>{r.type}</td>
                    <td>
                      <code>{r.name}</code>
                    </td>
                    <td>
                      <code>{r.value}</code>
                    </td>
                    <td>
                      <Copy text={r.value} label={t('settings.domain.copyValue', { type: r.type })} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {owner ? (
          <>
            {d.domain ? (
              <div className="st-actions">
                {!d.verified ? (
                  <button type="button" className="btn accent sm" disabled={verify.isPending} onClick={() => verify.mutate()}>
                    <Icon name="check" size={14} stroke={2.4} /> {t('settings.domain.verify')}
                  </button>
                ) : (
                  <button type="button" className="btn soft sm" disabled={verify.isPending} onClick={() => verify.mutate()}>
                    {t('settings.domain.recheck')}
                  </button>
                )}
                <button type="button" className="btn ghost sm" onClick={() => setRemoving(true)}>
                  {t('settings.domain.remove')}
                </button>
              </div>
            ) : null}
            <form className="form st-fields" onSubmit={onClaim} noValidate aria-label={t('settings.domain.add')}>
              {claimFailure ? <Alert tone="error">{claimFailure}</Alert> : null}
              <TextField
                label={d.domain ? t('settings.domain.change') : t('settings.domain.add')}
                name="domain"
                autoComplete="off"
                placeholder="book.yoursalon.com"
                hint={t('settings.domain.addHint')}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                error={errors.domain}
              />
              <div className="st-actions">
                <button type="submit" className="btn soft sm" disabled={claim.isPending || !input.trim()}>
                  {t('settings.domain.save')}
                </button>
              </div>
            </form>
          </>
        ) : (
          <small className="field-hint">{t('settings.domain.ownerOnly')}</small>
        )}
      </div>
      {removing ? (
        <Confirm
          title={t('settings.domain.removeTitle')}
          body={t('settings.domain.removeBody', { domain: d.domain ?? '' })}
          action={t('settings.domain.remove')}
          run={() => (verify.reset(), api('/domain', { method: 'DELETE' }))}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </Card>
  )
}

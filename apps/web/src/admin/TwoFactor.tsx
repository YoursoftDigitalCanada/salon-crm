import { type FormEvent, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import QRCode from 'qrcode'
import { useTranslation } from 'react-i18next'
import { Alert, AuthLayout, TextField, useErrorText } from '../auth/kit'
import { api } from '../lib/api'

/**
 * Phase 16 review: a platform admin needs two-factor sign-in on before any admin route answers (the API says 403
 * ADMIN_2FA_REQUIRED). This page turns it on, with the API's own 2FA routes (POST /auth/2fa/setup, then /enable with a
 * code from the authenticator app), then opens the panel. From then on every sign-in, Google's included, asks for a code.
 */
export default function AdminTwoFactor({ onSignOut }: { onSignOut: () => void }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const errorText = useErrorText()
  const [setup, setSetup] = useState<{ secret: string; png: string } | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const start = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await api<{ secret: string; otpauthUrl: string }>('/auth/2fa/setup', { method: 'POST' })
      const png = await QRCode.toDataURL(r.otpauthUrl, { width: 240, margin: 2, errorCorrectionLevel: 'M' })
      setSetup({ secret: r.secret, png })
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const enable = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api('/auth/2fa/enable', { body: { code: code.trim() } })
      await qc.invalidateQueries({ queryKey: ['admin', 'me'] })
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthLayout title={t('admin.twoFactor.title')} sub={t('admin.twoFactor.sub')}>
      <div data-testid="admin-2fa-required">
        {error ? <Alert tone="error">{error}</Alert> : null}
        {!setup ? (
          <button type="button" className="btn accent lg block" onClick={() => void start()} disabled={busy}>
            {t('admin.twoFactor.start')}
          </button>
        ) : (
          <form onSubmit={(e) => void enable(e)} noValidate>
            <p className="muted">{t('admin.twoFactor.scan')}</p>
            <img className="admin-qr" src={setup.png} alt={t('admin.twoFactor.qr')} width={240} height={240} />
            <p className="muted">
              {t('admin.twoFactor.orKey')} <code data-testid="admin-2fa-secret">{setup.secret}</code>
            </p>
            <TextField label={t('auth.mfa.code')} inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />
            <button type="submit" className="btn accent lg block" disabled={busy || code.trim().length < 6}>
              {t('admin.twoFactor.enable')}
            </button>
          </form>
        )}
        <p>
          <button type="button" className="link" onClick={onSignOut}>
            {t('admin.signOut')}
          </button>
        </p>
      </div>
    </AuthLayout>
  )
}

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { useAuth } from '../app/auth'
import { api } from '../lib/api'
import { Alert, AuthLayout, useErrorText } from './kit'

export default function VerifyEmail() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const { status, reload } = useAuth()
  const errorText = useErrorText()
  const token = params.get('token') ?? ''
  const [state, setState] = useState<'working' | 'done' | 'invalid'>(token.length >= 20 ? 'working' : 'invalid')
  const [error, setError] = useState<string | null>(null)
  const [resent, setResent] = useState(false)
  const sent = useRef(false)

  useEffect(() => {
    // Exactly once, even under StrictMode's double effects: the link is single use.
    if (sent.current || token.length < 20) return
    sent.current = true
    api('/auth/verify-email', { body: { token }, auth: false })
      .then(() => {
        setState('done')
        if (status === 'signed-in') void reload().catch(() => undefined)
      })
      .catch(() => setState('invalid'))
  }, [token, status, reload])

  const resend = async () => {
    setError(null)
    try {
      await api('/auth/verify-email/resend', { method: 'POST' })
      setResent(true)
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <AuthLayout title={t('auth.verify.title')}>
      {state === 'working' ? <Alert>{t('auth.verify.working')}</Alert> : null}
      {state === 'done' ? <Alert tone="success">{t('auth.verify.done')}</Alert> : null}
      {state === 'invalid' ? <Alert tone="error">{t('auth.verify.invalid')}</Alert> : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      {resent ? <Alert tone="success">{t('auth.verify.resent')}</Alert> : null}
      {state === 'invalid' && status === 'signed-in' && !resent ? (
        <button type="button" className="btn soft lg block" onClick={resend}>
          {t('auth.verify.resend')}
        </button>
      ) : null}
      {state !== 'working' ? (
        <Link className="btn accent lg block" to={status === 'signed-in' ? '/' : '/login'}>
          {status === 'signed-in' ? t('auth.verify.open') : t('auth.login.submit')}
        </Link>
      ) : null}
    </AuthLayout>
  )
}

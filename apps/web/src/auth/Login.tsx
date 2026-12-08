import { type FormEvent, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router'
import { useAuth } from '../app/auth'
import { API_URL, ApiError } from '../lib/api'
import { Alert, AuthLayout, PasswordField, TextField, useErrorText } from './kit'
import { safeReturnTo } from './safe'

export default function Login() {
  const { t } = useTranslation()
  const { login, verifyMfa, endReason } = useAuth()
  const [params] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const errorText = useErrorText()
  const returnTo = safeReturnTo(params.get('returnTo') ?? (location.state as { from?: string } | null)?.from)

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  // Google sign-in with 2FA on comes back here with the MFA token in the fragment (Phase 16): the same code step.
  const [mfaToken, setMfaToken] = useState<string | null>(() => /^#mfa=([A-Za-z0-9._%-]+)$/.exec(location.hash)?.[1] ?? null)
  useEffect(() => {
    if (location.hash.startsWith('#mfa=')) void navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: location.state })
  }, [location, navigate])
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(() => {
    const code = params.get('error')
    return code ? t(`auth.errors.${code}`, { defaultValue: t('auth.callback.failed') }) : null
  })

  const done = () => navigate(returnTo, { replace: true })

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setError(null)
    setBusy(true)
    try {
      const r = await login(email.trim(), password)
      if (r.mfaToken) {
        setMfaToken(r.mfaToken)
        setCode('')
      } else void done()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const submitCode = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !mfaToken) return
    setError(null)
    setBusy(true)
    try {
      await verifyMfa(mfaToken, code.trim())
      void done()
    } catch (err) {
      if (err instanceof ApiError && err.code === 'MFA_EXPIRED') {
        setMfaToken(null)
        setError(t('auth.mfa.expired'))
      } else if (err instanceof ApiError && err.status === 401) setError(t('auth.mfa.invalid'))
      else setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  if (mfaToken) {
    return (
      <AuthLayout title={t('auth.mfa.title')} sub={t('auth.mfa.sub')}>
        <form className="form" onSubmit={submitCode} noValidate>
          {error ? <Alert tone="error">{error}</Alert> : null}
          <TextField
            label={t('auth.mfa.code')}
            name="code"
            className="code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            autoFocus
            required
          />
          <button type="submit" className="btn accent lg block" disabled={busy || code.length !== 6}>
            {t('auth.mfa.submit')}
          </button>
          <div className="auth-links center">
            <button type="button" className="link" onClick={() => setMfaToken(null)}>
              {t('auth.mfa.restart')}
            </button>
          </div>
        </form>
      </AuthLayout>
    )
  }

  return (
    <AuthLayout title={t('auth.login.title')} sub={t('auth.login.sub')}>
      <form className="form" onSubmit={submit} noValidate>
        {error ? <Alert tone="error">{error}</Alert> : endReason === 'expired' ? <Alert>{t('auth.login.expired')}</Alert> : endReason === 'signed-out' ? <Alert tone="success">{t('auth.login.signedOut')}</Alert> : null}
        <TextField label={t('auth.email')} name="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus required />
        <PasswordField label={t('auth.password')} name="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        <div className="auth-links">
          <span />
          <Link to="/forgot">{t('auth.login.forgot')}</Link>
        </div>
        <button type="submit" className="btn accent lg block" disabled={busy || !email.trim() || !password}>
          {t('auth.login.submit')}
        </button>
        {import.meta.env.VITE_GOOGLE_SIGNIN === 'true' ? (
          <>
            <div className="auth-divider">{t('common.or')}</div>
            <a className="btn outline lg block" href={`${API_URL}/auth/google?returnTo=${encodeURIComponent(returnTo)}`}>
              {t('auth.google')}
            </a>
          </>
        ) : null}
        <div className="auth-links center">
          <span>
            {t('auth.login.noAccount')} <Link to="/register">{t('auth.login.register')}</Link>
          </span>
        </div>
      </form>
    </AuthLayout>
  )
}

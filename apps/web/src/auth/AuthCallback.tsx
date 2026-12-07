import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { refreshSession } from '../lib/api'
import { Alert, AuthLayout } from './kit'
import { safeReturnTo } from './safe'

/** Google sends the browser back here after the API set the refresh cookie. */
export default function AuthCallback() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [failed, setFailed] = useState(false)
  const once = useRef(false)

  useEffect(() => {
    if (once.current) return
    once.current = true
    refreshSession()
      .then((s) => {
        if (!s) return setFailed(true)
        if (!s.tenant) return navigate('/onboarding/new', { replace: true })
        void navigate(params.get('new') === '1' && !s.tenant.onboarded ? '/onboarding' : safeReturnTo(params.get('returnTo')), { replace: true })
      })
      .catch(() => setFailed(true))
  }, [navigate, params])

  return (
    <AuthLayout title={failed ? t('auth.callback.failed') : t('auth.callback.working')}>
      {failed ? (
        <>
          <Alert tone="error">{t('auth.callback.failed')}</Alert>
          <Link className="btn accent lg block" to="/login">
            {t('auth.login.submit')}
          </Link>
        </>
      ) : null}
    </AuthLayout>
  )
}

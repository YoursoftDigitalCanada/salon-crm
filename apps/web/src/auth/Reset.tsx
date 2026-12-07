import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { passwordSchema } from '@salon/shared'
import { api, ApiError } from '../lib/api'
import { Alert, AuthLayout, PasswordField, useErrorText } from './kit'

export default function Reset() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const token = params.get('token') ?? ''
  const errorText = useErrorText()
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')
  const [fields, setFields] = useState<{ pw?: string; pw2?: string }>({})
  const [state, setState] = useState<'form' | 'done' | 'invalid'>(token.length >= 20 ? 'form' : 'invalid')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const p = passwordSchema.safeParse(pw)
    const f = { pw: p.success ? undefined : p.error.issues[0]!.message, pw2: pw2 !== pw ? t('auth.passwordsDiffer') : undefined }
    setFields(f)
    if (f.pw || f.pw2 || busy) return
    setBusy(true)
    setError(null)
    try {
      await api('/auth/reset', { body: { token, password: pw }, auth: false })
      setState('done')
    } catch (err) {
      if (err instanceof ApiError && err.code === 'INVALID_TOKEN') setState('invalid')
      else setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthLayout title={t('auth.reset.title')} sub={state === 'form' ? t('auth.reset.sub') : undefined}>
      {state === 'done' ? (
        <>
          <Alert tone="success">{t('auth.reset.done')}</Alert>
          <Link className="btn accent lg block" to="/login">
            {t('auth.login.submit')}
          </Link>
        </>
      ) : state === 'invalid' ? (
        <>
          <Alert tone="error">{t('auth.reset.invalid')}</Alert>
          <Link className="btn soft lg block" to="/forgot">
            {t('auth.reset.again')}
          </Link>
        </>
      ) : (
        <form className="form" onSubmit={submit} noValidate>
          {error ? <Alert tone="error">{error}</Alert> : null}
          <PasswordField label={t('auth.newPassword')} name="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} error={fields.pw} hint={t('auth.passwordHint')} autoFocus />
          <PasswordField label={t('auth.confirmPassword')} name="password2" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} error={fields.pw2} />
          <button type="submit" className="btn accent lg block" disabled={busy}>
            {t('auth.reset.submit')}
          </button>
        </form>
      )}
    </AuthLayout>
  )
}

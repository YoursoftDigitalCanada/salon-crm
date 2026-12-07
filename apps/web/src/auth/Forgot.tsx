import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { emailSchema } from '@salon/shared'
import { api } from '../lib/api'
import { Alert, AuthLayout, TextField, useErrorText } from './kit'

export default function Forgot() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [email, setEmail] = useState('')
  const [fieldError, setFieldError] = useState<string>()
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const parsed = emailSchema.safeParse(email)
    setFieldError(parsed.success ? undefined : parsed.error.issues[0]!.message)
    if (!parsed.success || busy) return
    setBusy(true)
    setError(null)
    try {
      // The answer is the same whether or not the account exists, so this page can't be used to find accounts.
      await api('/auth/forgot', { body: { email: parsed.data }, auth: false })
      setSentTo(parsed.data)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthLayout title={t('auth.forgot.title')} sub={t('auth.forgot.sub')}>
      {sentTo ? (
        <Alert tone="success">{t('auth.forgot.sent', { email: sentTo })}</Alert>
      ) : (
        <form className="form" onSubmit={submit} noValidate>
          {error ? <Alert tone="error">{error}</Alert> : null}
          <TextField label={t('auth.email')} name="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} error={fieldError} autoFocus />
          <button type="submit" className="btn accent lg block" disabled={busy}>
            {t('auth.forgot.submit')}
          </button>
        </form>
      )}
      <div className="auth-links center">
        <Link to="/login">{t('auth.forgot.back')}</Link>
      </div>
    </AuthLayout>
  )
}

import { type FormEvent, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { passwordSchema } from '@salon/shared'
import { useAuth } from '../app/auth'
import { api } from '../lib/api'
import { Alert, AuthLayout, PasswordField, TextField, useErrorText } from './kit'

interface Invitation {
  salonName: string
  email: string
  role: string
  invitedBy: string | null
  accountExists: boolean
}

export default function AcceptInvite() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const token = params.get('token') ?? ''
  const navigate = useNavigate()
  const { status, session, acceptInvite, logout } = useAuth()
  const errorText = useErrorText()
  const [inv, setInv] = useState<Invitation | null>(null)
  const [invalid, setInvalid] = useState(token.length < 20)
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [fields, setFields] = useState<{ name?: string; password?: string }>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (token.length < 20) return
    let live = true
    api<Invitation>(`/invitations/${encodeURIComponent(token)}`, { auth: false })
      .then((r) => live && setInv(r))
      .catch(() => live && setInvalid(true))
    return () => {
      live = false
    }
  }, [token])

  const join = async (body: { name?: string; password?: string }) => {
    setBusy(true)
    setError(null)
    try {
      await acceptInvite(token, body)
      void navigate('/', { replace: true })
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  const submitNew = (e: FormEvent) => {
    e.preventDefault()
    const p = passwordSchema.safeParse(password)
    const f = { name: name.trim() ? undefined : t('common.required'), password: p.success ? undefined : p.error.issues[0]!.message }
    setFields(f)
    if (f.name || f.password || busy) return
    void join({ name: name.trim(), password })
  }

  if (invalid) {
    return (
      <AuthLayout title={t('auth.invite.title', { salon: '…' })}>
        <Alert tone="error">{t('auth.invite.invalid')}</Alert>
        <Link className="btn soft lg block" to="/login">
          {t('auth.login.submit')}
        </Link>
      </AuthLayout>
    )
  }
  if (!inv || status === 'loading') {
    return <AuthLayout title={t('common.loading')}>{null}</AuthLayout>
  }

  const role = t(`roles.${inv.role}`)
  const sub = inv.invitedBy ? t('auth.invite.sub', { inviter: inv.invitedBy, role }) : t('auth.invite.subNoInviter', { role })
  const signedInAs = session?.user.email
  const here = `/invite?token=${encodeURIComponent(token)}`

  return (
    <AuthLayout title={t('auth.invite.title', { salon: inv.salonName })} sub={sub}>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {status === 'signed-in' && signedInAs?.toLowerCase() === inv.email.toLowerCase() ? (
        <button type="button" className="btn accent lg block" disabled={busy} onClick={() => void join({})}>
          {t('auth.invite.accept')}
        </button>
      ) : status === 'signed-in' ? (
        <>
          <Alert>{t('auth.invite.wrongUser', { email: inv.email, current: signedInAs })}</Alert>
          <button type="button" className="btn soft lg block" onClick={() => void logout()}>
            {t('auth.invite.switchUser')}
          </button>
        </>
      ) : inv.accountExists ? (
        <>
          <Alert>{t('auth.invite.signInFirst', { email: inv.email })}</Alert>
          <Link className="btn accent lg block" to={`/login?returnTo=${encodeURIComponent(here)}`}>
            {t('auth.login.submit')}
          </Link>
        </>
      ) : (
        <form className="form" onSubmit={submitNew} noValidate>
          <p className="field-hint">{t('auth.invite.create')}</p>
          <TextField label={t('auth.email')} name="email" type="email" value={inv.email} readOnly disabled />
          <TextField label={t('auth.yourName')} name="name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} error={fields.name} autoFocus maxLength={100} />
          <PasswordField label={t('auth.password')} name="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} error={fields.password} hint={t('auth.passwordHint')} />
          <button type="submit" className="btn accent lg block" disabled={busy}>
            {t('auth.invite.accept')}
          </button>
        </form>
      )}
    </AuthLayout>
  )
}

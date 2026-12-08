import { type FormEvent, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router'
import { BUSINESS_TYPES, emailSchema, passwordSchema } from '@salon/shared'
import { useAuth } from '../app/auth'
import { api } from '../lib/api'
import { Captcha, type CaptchaConfig } from './Captcha'
import { Alert, apiFields, AuthLayout, PasswordField, TextField, useErrorText } from './kit'

/** The browser's time zone, if the API will accept it (it checks against the IANA list). */
const browserTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
  } catch {
    return undefined
  }
}

export default function Register() {
  const { t, i18n } = useTranslation()
  const { register } = useAuth()
  const navigate = useNavigate()
  const errorText = useErrorText()
  const [v, setV] = useState({ name: '', businessName: '', businessType: 'salon', email: '', password: '' })
  const [fields, setFields] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // The bot check (CAPTCHA_PROVIDER on the API): drawn only when the API names a provider with a site key.
  const [captcha, setCaptcha] = useState<CaptchaConfig | null>(null)
  const [captchaToken, setCaptchaToken] = useState<string | undefined>()
  const [captchaReset, setCaptchaReset] = useState(0)
  useEffect(() => {
    let gone = false
    api<{ captcha: CaptchaConfig | null }>('/auth/captcha', { auth: false })
      .then((r) => {
        if (!gone) setCaptcha(r?.captcha ?? null)
      })
      .catch(() => undefined)
    return () => {
      gone = true
    }
  }, [])
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((cur) => ({ ...cur, [k]: e.target.value }))

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    const f: Record<string, string> = {}
    if (!v.name.trim()) f.name = t('common.required')
    if (!v.businessName.trim()) f.businessName = t('common.required')
    const em = emailSchema.safeParse(v.email)
    if (!em.success) f.email = em.error.issues[0]!.message
    const pw = passwordSchema.safeParse(v.password)
    if (!pw.success) f.password = pw.error.issues[0]!.message
    setFields(f)
    setError(null)
    if (Object.keys(f).length) return
    setBusy(true)
    try {
      const input = {
        name: v.name.trim(),
        businessName: v.businessName.trim(),
        businessType: v.businessType,
        email: v.email.trim(),
        password: v.password,
        locale: i18n.resolvedLanguage,
        timezone: browserTimeZone(),
        captchaToken,
      }
      try {
        await register(input)
      } catch (err) {
        // A browser time zone the API doesn't know: fall back to the default instead of blocking sign-up.
        if (!apiFields(err).timezone) throw err
        await register({ ...input, timezone: undefined })
      }
      void navigate('/onboarding', { replace: true })
    } catch (err) {
      const af = apiFields(err)
      if (Object.keys(af).length) setFields(af)
      setError(errorText(err))
      // A token is good for one check: draw a fresh widget for the next try.
      setCaptchaToken(undefined)
      setCaptchaReset((n) => n + 1)
      setBusy(false)
    }
  }

  return (
    <AuthLayout title={t('auth.register.title')} sub={t('auth.register.sub')}>
      <form className="form" onSubmit={submit} noValidate>
        {error ? <Alert tone="error">{error}</Alert> : null}
        <TextField label={t('auth.yourName')} name="name" autoComplete="name" value={v.name} onChange={set('name')} error={fields.name} autoFocus maxLength={100} />
        <TextField label={t('auth.businessName')} name="businessName" autoComplete="organization" value={v.businessName} onChange={set('businessName')} error={fields.businessName} maxLength={120} />
        <div className="field">
          <label className="field-label" htmlFor="businessType">
            {t('auth.businessType')}
          </label>
          <select id="businessType" className="input" value={v.businessType} onChange={set('businessType')}>
            {BUSINESS_TYPES.map((b) => (
              <option key={b} value={b}>
                {t(`businessTypes.${b}`)}
              </option>
            ))}
          </select>
        </div>
        <TextField label={t('auth.email')} name="email" type="email" autoComplete="email" value={v.email} onChange={set('email')} error={fields.email} />
        <PasswordField label={t('auth.password')} name="password" autoComplete="new-password" value={v.password} onChange={set('password')} error={fields.password} hint={t('auth.passwordHint')} />
        <Captcha config={captcha} action="signup" onToken={setCaptchaToken} resetKey={captchaReset} />
        <button type="submit" className="btn accent lg block" disabled={busy}>
          {t('auth.register.submit')}
        </button>
        <p className="auth-fine">{t('auth.register.terms')}</p>
        <div className="auth-links center">
          <span>
            {t('auth.register.haveAccount')} <Link to="/login">{t('auth.register.login')}</Link>
          </span>
        </div>
      </form>
    </AuthLayout>
  )
}

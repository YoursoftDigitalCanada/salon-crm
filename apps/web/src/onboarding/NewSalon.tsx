import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { BUSINESS_TYPES } from '@salon/shared'
import { useAuth } from '../app/auth'
import { Alert, apiFields, AuthLayout, TextField, useErrorText } from '../auth/kit'
import DeletedSalons from '../pages/settings/DeletedSalons'

/** Signed in but in no salon (Google sign-up, or removed from every team): create one. */
export default function NewSalon() {
  const { t } = useTranslation()
  const { createTenant, logout } = useAuth()
  const navigate = useNavigate()
  const errorText = useErrorText()
  const [name, setName] = useState('')
  const [type, setType] = useState('salon')
  const [fieldError, setFieldError] = useState<string>()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return setFieldError(t('common.required'))
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await createTenant({ businessName: name.trim(), businessType: type })
      void navigate('/onboarding', { replace: true })
    } catch (err) {
      setFieldError(apiFields(err).businessName)
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <AuthLayout title={t('onboarding.newSalon.title')} sub={t('onboarding.newSalon.sub')}>
      {/* Review item 7: an owner whose only salon was deleted lands here and can take it back. */}
      <DeletedSalons onRestored={() => void navigate('/', { replace: true })} />
      <form className="form" onSubmit={submit} noValidate>
        {error ? <Alert tone="error">{error}</Alert> : null}
        <TextField label={t('auth.businessName')} name="businessName" value={name} onChange={(e) => setName(e.target.value)} error={fieldError} autoFocus maxLength={120} />
        <div className="field">
          <label className="field-label" htmlFor="ns-type">
            {t('auth.businessType')}
          </label>
          <select id="ns-type" className="input" value={type} onChange={(e) => setType(e.target.value)}>
            {BUSINESS_TYPES.map((b) => (
              <option key={b} value={b}>
                {t(`businessTypes.${b}`)}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" className="btn accent lg block" disabled={busy}>
          {t('onboarding.newSalon.submit')}
        </button>
        <div className="auth-links center">
          <button type="button" className="link" onClick={() => void logout()}>
            {t('app.signOut')}
          </button>
        </div>
      </form>
    </AuthLayout>
  )
}

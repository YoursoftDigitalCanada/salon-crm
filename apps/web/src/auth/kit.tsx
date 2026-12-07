/* eslint-disable react-refresh/only-export-components */
import { type InputHTMLAttributes, type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandMark, Icon } from '../components/typed'
import { LOCALE_NAMES, LOCALES, setLocale } from '../i18n'
import { ApiError, NetworkError } from '../lib/api'
import { cx } from '../lib/format'

/** A message the person can act on, in their language where we have one. */
export function useErrorText(): (err: unknown) => string {
  const { t } = useTranslation()
  return (err) => {
    if (err instanceof NetworkError) return t('common.networkError')
    if (err instanceof ApiError) {
      if (err.code === 'RATE_LIMITED') return t('common.rateLimited', { minutes: Math.max(1, Math.ceil((err.retryAfter ?? 60) / 60)) })
      if (err.code === 'INVALID_CREDENTIALS') return t('auth.login.invalid')
      if (err.code === 'EMAIL_TAKEN') return t('auth.register.emailTaken')
      return err.message
    }
    return t('common.genericError')
  }
}

export function LanguagePicker({ className }: { className?: string }) {
  const { t, i18n } = useTranslation()
  return (
    <label className={className}>
      <span className="sr-only">{t('common.language')}</span>
      <select className="input" style={{ height: 38, width: 'auto' }} aria-label={t('common.language')} value={i18n.resolvedLanguage} onChange={(e) => setLocale(e.target.value)}>
        {LOCALES.map((l) => (
          <option key={l} value={l}>
            {LOCALE_NAMES[l]}
          </option>
        ))}
      </select>
    </label>
  )
}

export function AuthLayout({ title, sub, children, wide = false }: { title: string; sub?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <div className="auth-page">
      <div className="auth-top">
        <LanguagePicker />
      </div>
      <main className={cx('auth-card', wide && 'wide')}>
        <header className="auth-head">
          <BrandMark size={52} />
          <h1>{title}</h1>
          {sub ? <p>{sub}</p> : null}
        </header>
        {children}
      </main>
    </div>
  )
}

export function Alert({ tone = 'info', children }: { tone?: 'info' | 'error' | 'success'; children: ReactNode }) {
  return (
    <div className={cx('alert', tone)} role={tone === 'error' ? 'alert' : 'status'}>
      <Icon name={tone === 'success' ? 'checkCircle' : 'info'} size={18} />
      <span>{children}</span>
    </div>
  )
}

type InputProps = InputHTMLAttributes<HTMLInputElement> & { label: string; error?: string; hint?: string }

export function TextField({ label, error, hint, id, className, ...rest }: InputProps) {
  const auto = useId()
  const inputId = id ?? auto
  const msgId = `${inputId}-msg`
  return (
    <div className="field">
      <label className="field-label" htmlFor={inputId}>
        {label}
      </label>
      <input id={inputId} className={cx('input', className, error && 'invalid')} aria-invalid={error ? true : undefined} aria-describedby={error || hint ? msgId : undefined} {...rest} />
      {error ? (
        <small id={msgId} className="field-error">
          {error}
        </small>
      ) : hint ? (
        <small id={msgId} className="field-hint">
          {hint}
        </small>
      ) : null}
    </div>
  )
}

export function PasswordField(props: InputProps) {
  const { t } = useTranslation()
  const [shown, setShown] = useState(false)
  const { label, error, hint, id, className, ...rest } = props
  const auto = useId()
  const inputId = id ?? auto
  const msgId = `${inputId}-msg`
  return (
    <div className="field">
      <label className="field-label" htmlFor={inputId}>
        {label}
      </label>
      <div className="pw-wrap">
        <input id={inputId} type={shown ? 'text' : 'password'} className={cx('input', className, error && 'invalid')} aria-invalid={error ? true : undefined} aria-describedby={error || hint ? msgId : undefined} {...rest} />
        <button type="button" onClick={() => setShown((s) => !s)} aria-label={shown ? t('auth.hidePassword') : t('auth.showPassword')} aria-pressed={shown}>
          <Icon name={shown ? 'lock' : 'eye'} size={18} />
        </button>
      </div>
      {error ? (
        <small id={msgId} className="field-error">
          {error}
        </small>
      ) : hint ? (
        <small id={msgId} className="field-hint">
          {hint}
        </small>
      ) : null}
    </div>
  )
}

/** Field errors from a zod result, keyed by top-level field name. */
export function zodFields(issues: { path: (string | number)[]; message: string }[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const i of issues) {
    const k = String(i.path[0] ?? '')
    if (k && !out[k]) out[k] = i.message
  }
  return out
}

/** Field errors from an API 400 (fields like "email" or "data.name"). */
export function apiFields(err: unknown): Record<string, string> {
  if (!(err instanceof ApiError)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(err.fields)) {
    const key = k.replace(/^data\./, '')
    if (v[0] && !out[key]) out[key] = v[0]
  }
  return out
}

export function Splash() {
  const { t } = useTranslation()
  return (
    <div className="splash" aria-busy="true">
      <div className="page-loader" aria-label={t('common.loading')}>
        <span />
        <span />
        <span />
      </div>
    </div>
  )
}

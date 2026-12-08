import { useTranslation } from 'react-i18next'
import { type ContactValues } from '../lib/contact'

/** Name, phone (and optional email and note): all a client needs to book (PLAN.md §D "no account"). */
export function ContactFields({
  value,
  onChange,
  errors,
  notes = true,
  whatsappSalon,
}: {
  value: ContactValues
  onChange: (v: ContactValues) => void
  errors: Record<string, string[]>
  notes?: boolean
  /** The salon's name: shows the WhatsApp tick box (booking messages), whose words must name the salon (Meta's opt-in). */
  whatsappSalon?: string
}) {
  const { t } = useTranslation()
  const set = (k: keyof ContactValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    onChange({ ...value, [k]: e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value })
  const err = (k: string) =>
    errors[k]?.[0] ? (
      <span className="bk-err" id={`${k}-err`} role="alert">
        {errors[k]![0]}
      </span>
    ) : null
  const field = (k: 'firstName' | 'lastName' | 'phone' | 'email', type: string, autoComplete: string, required: boolean) => (
    <label className="field">
      <span className="field-label">
        {t(`details.${k}`)}
        {!required && <span className="muted"> · {t('common.optional')}</span>}
      </span>
      <input
        className="input"
        name={k}
        type={type}
        autoComplete={autoComplete}
        required={required}
        value={value[k]}
        onChange={set(k)}
        aria-invalid={Boolean(errors[k])}
        aria-describedby={errors[k] ? `${k}-err` : undefined}
        inputMode={k === 'phone' ? 'tel' : undefined}
        maxLength={k === 'email' ? 254 : k === 'phone' ? 30 : 100}
      />
      {err(k)}
    </label>
  )
  return (
    <div className="bk-fields">
      <div className="bk-row">
        {field('firstName', 'text', 'given-name', true)}
        {field('lastName', 'text', 'family-name', false)}
      </div>
      {field('phone', 'tel', 'tel', true)}
      {field('email', 'email', 'email', false)}
      {notes && (
        <label className="field">
          <span className="field-label">
            {t('details.notes')}
            <span className="muted"> · {t('common.optional')}</span>
          </span>
          <textarea className="input bk-textarea" name="notes" rows={2} maxLength={500} value={value.notes} onChange={set('notes')} />
          {err('notes')}
        </label>
      )}
      <label className="bk-check">
        <input type="checkbox" checked={value.optInMarketing} onChange={set('optInMarketing')} />
        <span>{t('details.optIn')}</span>
      </label>
      {whatsappSalon && (
        <label className="bk-check">
          <input type="checkbox" name="optInWhatsapp" checked={value.optInWhatsapp} onChange={set('optInWhatsapp')} />
          <span>{t('details.optInWhatsapp', { salon: whatsappSalon })}</span>
        </label>
      )}
    </div>
  )
}

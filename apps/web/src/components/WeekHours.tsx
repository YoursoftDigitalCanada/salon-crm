import { useTranslation } from 'react-i18next'
import { cx } from '../lib/format'
import { type DayHours, WEEK_ORDER } from '../lib/hours'

/**
 * The weekly opening-hours editor: one row per day, open/closed, times and an optional break. Shared by the setup
 * wizard's hours step and Settings → Branches. `errors` uses the API's field keys ("days.<index>.<field>").
 */
export function WeekHours({ days, onChange, errors = {}, disabled = false }: { days: DayHours[]; onChange: (days: DayHours[]) => void; errors?: Record<string, string>; disabled?: boolean }) {
  const { t, i18n } = useTranslation()
  const dayName = (wd: number) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { weekday: 'long' }).format(new Date(Date.UTC(2024, 0, 7 + wd)))
  const patch = (wd: number, p: Partial<DayHours>) => onChange(days.map((d) => (d.weekday === wd ? { ...d, ...p } : d)))
  const err = (wd: number, f: string) => errors[`days.${days.findIndex((d) => d.weekday === wd)}.${f}`]
  return (
    <div>
      {WEEK_ORDER.map((wd) => {
        const d = days.find((x) => x.weekday === wd)!
        const name = dayName(wd)
        const dayErr = err(wd, 'openTime') ?? err(wd, 'closeTime') ?? err(wd, 'breakStart') ?? err(wd, 'breakEnd')
        return (
          <div className="ob-day" key={wd} data-weekday={wd}>
            <strong>{name}</strong>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={!d.isClosed}
                disabled={disabled}
                aria-label={`${name}: ${t('onboarding.hours.open')}`}
                onChange={(e) => patch(wd, e.target.checked ? { isClosed: false, openTime: d.openTime ?? '10:00', closeTime: d.closeTime ?? '20:00' } : { isClosed: true })}
              />
              {d.isClosed ? t('onboarding.hours.closed') : t('onboarding.hours.open')}
            </label>
            {d.isClosed ? (
              <span />
            ) : (
              <div className="times">
                <input className={cx('input', err(wd, 'openTime') && 'invalid')} type="time" disabled={disabled} aria-label={`${name}: ${t('onboarding.hours.from')}`} value={d.openTime ?? ''} onChange={(e) => patch(wd, { openTime: e.target.value || null })} />
                <span>–</span>
                <input className={cx('input', err(wd, 'closeTime') && 'invalid')} type="time" disabled={disabled} aria-label={`${name}: ${t('onboarding.hours.to')}`} value={d.closeTime ?? ''} onChange={(e) => patch(wd, { closeTime: e.target.value || null })} />
                {d.breakStart !== null || d.breakEnd !== null ? (
                  <>
                    <span className="field-hint">{t('onboarding.hours.break')}</span>
                    <input className={cx('input', err(wd, 'breakStart') && 'invalid')} type="time" disabled={disabled} aria-label={`${name}: ${t('onboarding.hours.break')} ${t('onboarding.hours.from')}`} value={d.breakStart ?? ''} onChange={(e) => patch(wd, { breakStart: e.target.value || null })} />
                    <span>–</span>
                    <input className={cx('input', err(wd, 'breakEnd') && 'invalid')} type="time" disabled={disabled} aria-label={`${name}: ${t('onboarding.hours.break')} ${t('onboarding.hours.to')}`} value={d.breakEnd ?? ''} onChange={(e) => patch(wd, { breakEnd: e.target.value || null })} />
                    {disabled ? null : (
                      <button type="button" className="link" onClick={() => patch(wd, { breakStart: null, breakEnd: null })}>
                        {t('onboarding.hours.removeBreak')}
                      </button>
                    )}
                  </>
                ) : disabled ? null : (
                  <button type="button" className="link" onClick={() => patch(wd, { breakStart: '13:00', breakEnd: '14:00' })}>
                    {t('onboarding.hours.addBreak')}
                  </button>
                )}
                {dayErr ? (
                  <small className="field-error" style={{ width: '100%' }}>
                    {dayErr}
                  </small>
                ) : null}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Modal } from '../../components/typed'

/** What a settings panel shows while its data loads, or when it couldn't. */
export function PanelPending({ error, retry }: { error: unknown; retry: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  return (
    <Card className="st-card" d={120}>
      {error ? (
        <>
          <Alert tone="error">{errorText(error)}</Alert>
          <button type="button" className="btn soft" onClick={retry}>
            {t('common.tryAgain')}
          </button>
        </>
      ) : (
        <p className="field-hint">{t('common.loading')}</p>
      )}
    </Card>
  )
}

/** A labelled select with the form kit's error line. */
export function Pick({ label, value, onChange, error, children }: { label: string; value: string; onChange: (v: string) => void; error?: string; children: ReactNode }) {
  const id = `pk-${label.replace(/\W+/g, '-').toLowerCase()}`
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select id={id} className={error ? 'input invalid' : 'input'} value={value} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
      {error ? <small className="field-error">{error}</small> : null}
    </div>
  )
}

/** "Remove X?" with the request's error shown in place; refreshes every settings query when it succeeds. */
export function Confirm({ title, body, action, run, onClose }: { title: string; body: string; action: string; run: () => Promise<unknown>; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const m = useMutation({ mutationFn: run, onSuccess: () => (void qc.invalidateQueries({ queryKey: ['settings'] }), onClose()) })
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      sub={body}
      icon="trash"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn danger" disabled={m.isPending} onClick={() => m.mutate()}>
            {action}
          </button>
        </>
      }
    >
      {m.error ? <Alert tone="error">{errorText(m.error)}</Alert> : null}
    </Modal>
  )
}

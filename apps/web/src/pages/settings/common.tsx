import { useTranslation } from 'react-i18next'
import { Alert, useErrorText } from '../../auth/kit'
import { Card } from '../../components/typed'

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

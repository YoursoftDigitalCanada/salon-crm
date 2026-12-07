import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { Empty } from '../components/typed'

/** Shown in place of a page the member's role or the salon's modules don't allow. */
export default function NoAccess() {
  const { t } = useTranslation()
  return (
    <section className="card" style={{ padding: 40 }} data-testid="no-access">
      <Empty
        icon="lock"
        title={t('app.noAccess')}
        body={t('app.noAccessBody')}
        action={
          <Link className="btn accent" to="/">
            {t('app.goHome')}
          </Link>
        }
      />
    </section>
  )
}

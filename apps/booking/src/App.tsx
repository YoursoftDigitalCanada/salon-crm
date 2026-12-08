import { createBrowserRouter, RouterProvider, useParams } from 'react-router'
import { patternOf, setRoutePattern } from './lib/sentry'
import { useTranslation } from 'react-i18next'
import { salonFrom } from './lib/where'
import { BookPage } from './pages/Book'
import { ManagePage } from './pages/Manage'
import { ReviewPage } from './pages/Review'
import { UnsubscribePage } from './pages/Unsubscribe'
import { Frame } from './pages/Frame'

/** No salon in the address: say how booking links look. */
function NoSalon() {
  const { t } = useTranslation()
  return (
    <Frame>
      <div className="bk-card bk-center" data-testid="no-salon">
        <h1 className="bk-h1">{t('noSalon.title')}</h1>
        <p className="muted">{t('noSalon.body')}</p>
      </div>
    </Frame>
  )
}

function SlugPage() {
  const { slug } = useParams()
  const s = salonFrom(`/b/${slug ?? ''}`, '')
  return s ? <BookPage slug={s} /> : <NoSalon />
}

/** `/` is the salon's page on its own domain or subdomain; on our hosts it explains booking links. */
function Home() {
  const s = salonFrom('/', window.location.host)
  return s ? <BookPage slug={s} /> : <NoSalon />
}

const router = createBrowserRouter([
  { path: '/', element: <Home /> },
  { path: '/b/:slug', element: <SlugPage /> },
  { path: '/manage/:ref', element: <ManagePage /> },
  { path: '/review/:slug/:ref', element: <ReviewPage /> },
  { path: '/unsubscribe/:token', element: <UnsubscribePage /> },
  { path: '*', element: <NoSalon /> },
])
// Phase 17 review: error reports name the page by its route pattern (/manage/:ref), never the reference itself.
setRoutePattern(() => patternOf(router.state.matches))

export function App() {
  return <RouterProvider router={router} />
}

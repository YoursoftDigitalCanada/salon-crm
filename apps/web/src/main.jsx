import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { RouterProvider } from 'react-router'
import './i18n'
import './styles/tokens.css'
import './styles/ui.css'
import './styles/charts.css'
import './styles/shell.css'
import './styles/modals.css'
import './styles/auth.css'
import { router } from './app/router'
import { registerShellWorker } from './lib/sw'
import { startSentry } from './lib/sentry'

// Phase 17: error reports when the build sets VITE_SENTRY_DSN.
startSentry()
registerShellWorker()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
)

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

registerShellWorker()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
)

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './i18n'
import '../../web/src/styles/tokens.css'
import '../../web/src/styles/ui.css'
import './styles/booking.css'
import { App } from './App'
import { startEmbed } from './lib/embed'
import { startSentry } from './lib/sentry'

// Phase 17: error reports when the build sets VITE_SENTRY_DSN.
startSentry()
const root = document.getElementById('root')!
startEmbed(root)
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

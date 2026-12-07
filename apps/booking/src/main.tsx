import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './i18n'
import '../../web/src/styles/tokens.css'
import '../../web/src/styles/ui.css'
import './styles/booking.css'
import { App } from './App'
import { startEmbed } from './lib/embed'

const root = document.getElementById('root')!
startEmbed(root)
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

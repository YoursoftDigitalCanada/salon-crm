import { AgentPage } from './Agent'
import { CallsPage } from './Calls'
import { aiRoute } from './data'
import { KnowledgePage } from './Knowledge'
import { NumbersPage } from './Numbers'
import { useSections } from './hooks'
import '../../styles/pages/settings.css'
import '../../styles/pages/settings-salon.css'
import '../../styles/pages/messages.css'
import './ai.css'

/**
 * AI & Calls (PLAN.md §2O, §8 "AI Agent · Calls · Phone numbers · Knowledge base"; the rail item "AI & Calls" groups
 * them): /ai the salon's calls, /ai/agent its AI receptionists, /ai/numbers its phone numbers, /ai/knowledge what the
 * AI knows. The theme has no AI pages, so these are built from the theme's own pieces in the style of Inventory and
 * Settings. The front desk sees the calls; owners and managers set the rest up.
 */
export default function AiPage({ param }: { param?: string }) {
  const sections = useSections()
  const want = aiRoute(param)
  const section = sections.includes(want) ? want : (sections[0] ?? 'calls')
  if (section === 'agent') return <AgentPage />
  if (section === 'numbers') return <NumbersPage />
  if (section === 'knowledge') return <KnowledgePage />
  return <CallsPage />
}

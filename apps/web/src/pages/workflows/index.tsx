import Workflows from '../Workflows'
import { MessageLogPage } from './MessageLog'
import { AutomationTabs } from './Tabs'

/**
 * Automations (PLAN.md §2I, Phase 10): /workflows is the automations themselves; /workflows/log the message log, every
 * message sent to clients and the team with how it went, where a failed one can be sent again.
 */
export default function Automations({ param }: { param?: string }) {
  if (param === 'log') return <MessageLogPage />
  return (
    <>
      <AutomationTabs current="automations" />
      <Workflows />
    </>
  )
}

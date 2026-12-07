import Workflows from '../Workflows'
import { MessageLogPage } from './MessageLog'
import { AutomationTabs } from './Tabs'
import { TemplatesPage } from './Templates'

/**
 * Automations (PLAN.md §2I, Phase 10): /workflows is the automations themselves; /workflows/templates the texts each
 * event goes out with, per channel and language; /workflows/log the message log, every
 * message sent to clients and the team with how it went, where a failed one can be sent again.
 */
export default function Automations({ param }: { param?: string }) {
  if (param === 'log') return <MessageLogPage />
  if (param === 'templates') return <TemplatesPage />
  return (
    <>
      <AutomationTabs current="automations" />
      <Workflows />
    </>
  )
}

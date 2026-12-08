// Which reasons an AI call step may have under a workflow's trigger: the shared rule (@salon/shared
// CALL_REASON_TRIGGERS / callReasonAllowed), which the API applies when the workflow is saved.
import { callReasonAllowed, CALL_REASON_TRIGGERS, WORKFLOW_CALL_REASONS, type WorkflowCallReason, type WorkflowTrigger } from '@salon/shared'

/** The reasons the picker offers for this trigger, in the shared order. */
export const callReasonsFor = (trigger: WorkflowTrigger): WorkflowCallReason[] => WORKFLOW_CALL_REASONS.filter((r) => callReasonAllowed(r, trigger))

/** The trigger's own reason (the one about what it found), else the first it allows. */
export function ownCallReason(trigger: WorkflowTrigger): WorkflowCallReason {
  return WORKFLOW_CALL_REASONS.find((r) => CALL_REASON_TRIGGERS[r].triggers?.includes(trigger)) ?? callReasonsFor(trigger)[0] ?? 'manual'
}

/** A reason kept when the trigger changes, or the new trigger's own when it can't follow it. */
export const fitCallReason = (reason: WorkflowCallReason, trigger: WorkflowTrigger): WorkflowCallReason => (callReasonAllowed(reason, trigger) ? reason : ownCallReason(trigger))

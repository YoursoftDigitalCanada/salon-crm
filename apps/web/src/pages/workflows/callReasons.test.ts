import { describe, expect, it } from 'vitest'
import { MESSAGE_EVENT_KEYS } from '@salon/domain'
import { WORKFLOW_CALL_REASONS, WORKFLOW_TRIGGERS } from '@salon/shared'
import en from '../../i18n/locales/en.json'
import { callReasonsFor, fitCallReason, ownCallReason } from './callReasons'

describe('workflow call reasons', () => {
  it('offers only the reasons the trigger allows: its own, and the general ones', () => {
    const general = ['lead_follow_up', 'campaign', 'manual']
    expect(callReasonsFor('appointment.completed')).toEqual(['feedback', 'lead_follow_up', 'payment_due', 'campaign', 'manual'])
    expect(callReasonsFor('appointment.no_show')).toEqual(['no_show', 'lead_follow_up', 'campaign', 'manual'])
    expect(callReasonsFor('client.no_visit')).toEqual(['reactivation', ...general])
    expect(callReasonsFor('client.rebook_due')).toEqual(['rebook_due', ...general])
    expect(callReasonsFor('client.birthday')).toEqual(['lead_follow_up', 'birthday', 'campaign', 'manual'])
    expect(callReasonsFor('client.package_expiring')).toEqual(['lead_follow_up', 'package_expiry', 'campaign', 'manual'])
    expect(callReasonsFor('client.membership_ending')).toEqual(['lead_follow_up', 'package_expiry', 'campaign', 'manual'])
    // The ones the system queues by itself never come from a workflow.
    for (const tr of WORKFLOW_TRIGGERS) for (const r of ['reminder', 'waitlist_offer', 'missed_call_callback', 'staff_absence_reschedule'] as const) expect(callReasonsFor(tr)).not.toContain(r)
    // A no-show call only after a no-show.
    for (const tr of WORKFLOW_TRIGGERS) expect([tr, callReasonsFor(tr).includes('no_show')]).toEqual([tr, tr === 'appointment.no_show'])
  })

  it("starts a new call step on the trigger's own reason", () => {
    expect(ownCallReason('appointment.completed')).toBe('feedback')
    expect(ownCallReason('appointment.no_show')).toBe('no_show')
    expect(ownCallReason('client.no_visit')).toBe('reactivation')
    expect(ownCallReason('client.rebook_due')).toBe('rebook_due')
    expect(ownCallReason('client.birthday')).toBe('birthday')
    expect(ownCallReason('client.package_expiring')).toBe('package_expiry')
    expect(ownCallReason('client.membership_ending')).toBe('package_expiry')
  })

  it('keeps a reason the new trigger allows and swaps one it does not', () => {
    expect(fitCallReason('feedback', 'client.birthday')).toBe('birthday')
    expect(fitCallReason('payment_due', 'client.no_visit')).toBe('reactivation')
    expect(fitCallReason('package_expiry', 'client.membership_ending')).toBe('package_expiry')
    expect(fitCallReason('campaign', 'client.rebook_due')).toBe('campaign')
    expect(fitCallReason('manual', 'appointment.completed')).toBe('manual')
    expect(fitCallReason('feedback', 'appointment.no_show')).toBe('no_show')
    expect(fitCallReason('no_show', 'appointment.completed')).toBe('feedback')
    for (const tr of WORKFLOW_TRIGGERS) for (const r of WORKFLOW_CALL_REASONS) expect(callReasonsFor(tr)).toContain(fitCallReason(r, tr))
  })

  it('has a label for every call reason and every message event the web lists', () => {
    expect(typeof (en.workflows.trigger as Record<string, string>).noShow).toBe('string')
    for (const r of WORKFLOW_CALL_REASONS) expect([r, typeof (en.workflows.callReason as Record<string, string>)[r]]).toEqual([r, 'string'])
    expect(MESSAGE_EVENT_KEYS).toEqual(expect.arrayContaining(['missed_call', 'call_voicemail', 'call_follow_up']))
    for (const e of MESSAGE_EVENT_KEYS) expect([e, typeof (en.messaging.events as Record<string, string>)[e]]).toEqual([e, 'string'])
  })
})

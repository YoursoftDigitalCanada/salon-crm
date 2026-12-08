import { describe, expect, it } from 'vitest'
import { CAMPAIGN_CHANNELS } from '@salon/shared'
import en from '../../i18n/locales/en.json'
import { campaignErrorKey, campaignFields, campaignSkipped, campaignStatRows, canStopCalls } from './campaignView'

const base = { noContact: 1, noConsent: 2, sent: 10, failed: 1, opened: 4, clicked: 2, error: null }
const calls = { queued: 3, answered: 5, voicemail: 2, noAnswer: 4, failed: 1, skipped: 1 }

describe('campaign card and editor by channel', () => {
  it('an AI call campaign asks for its purpose (up to 1000), with no subject, template, words or footer', () => {
    expect(campaignFields('voice')).toEqual({ subject: false, templates: false, words: false, footer: false, bodyLabel: 'campaigns.purpose', max: 1000 })
    expect(campaignFields('email')).toEqual({ subject: true, templates: true, words: true, footer: true, bodyLabel: 'campaigns.message', max: 5000 })
    expect(campaignFields('sms')).toEqual(expect.objectContaining({ subject: false, templates: true, max: 640 }))
  })

  it("shows a call campaign's calls; a message campaign's sends, opens (email only) and clicks", () => {
    expect(campaignStatRows('voice', { ...base, dnd: 2, calls })).toEqual([
      { key: 'answered', value: 5, of: 12 },
      { key: 'voicemail', value: 2 },
      { key: 'noAnswer', value: 4 },
      { key: 'failed', value: 1 },
      { key: 'skipped', value: 6 },
      { key: 'inProgress', value: 0 },
      { key: 'toCall', value: 3 },
    ])
    // Review item 8: to call and in progress apart; cancelled only when there are some.
    expect(campaignStatRows('voice', { ...base, calls: { ...calls, failed: 5 }, callProgress: { toCall: 1, inProgress: 2, cancelled: 4 } }).slice(3)).toEqual([
      { key: 'failed', value: 1 },
      { key: 'skipped', value: 4 },
      { key: 'cancelled', value: 4 },
      { key: 'inProgress', value: 2 },
      { key: 'toCall', value: 1 },
    ])
    expect(campaignStatRows('email', base).map((r) => r.key)).toEqual(['sent', 'failed', 'skipped', 'opened', 'clicked'])
    expect(campaignStatRows('sms', base).map((r) => r.key)).toEqual(['sent', 'failed', 'skipped', 'clicked'])
    expect(campaignStatRows('voice', base).find((r) => r.key === 'answered')).toEqual({ key: 'answered', value: 0, of: 0 })
  })

  it('skipped: no address, no consent and DND; for calls also those the dialler left out', () => {
    expect(campaignSkipped('voice', { ...base, dnd: 2, calls })).toBe(6)
    expect(campaignSkipped('sms', { ...base, calls })).toBe(3)
  })

  it('its calls can be stopped once sent, while some are still to call; not a message campaign (review item 1)', () => {
    const sent = { channel: 'voice' as const, status: 'sent', stats: { ...base, calls, callProgress: { toCall: 2, inProgress: 1, cancelled: 0 } } }
    expect(canStopCalls(sent)).toBe(true)
    expect(canStopCalls({ ...sent, stats: { ...base, calls, callProgress: { toCall: 0, inProgress: 1, cancelled: 0 } } })).toBe(false)
    expect(canStopCalls({ ...sent, status: 'sending' })).toBe(false)
    expect(canStopCalls({ ...sent, channel: 'sms' })).toBe(false)
    expect(canStopCalls({ ...sent, stats: base })).toBe(false)
  })

  it("a call campaign sent back to draft says it needs a number and a live agent", () => {
    expect(campaignErrorKey('voice', { error: 'channel_off' })).toBe('voice_off')
    expect(campaignErrorKey('telegram', { error: 'channel_off' })).toBe('channel_off')
    expect(campaignErrorKey('voice', { error: null })).toBeNull()
  })

  it('every channel, stat and error has an English label', () => {
    const c = en.campaigns as Record<string, unknown>
    for (const ch of CAMPAIGN_CHANNELS) expect((en.messaging.channels as Record<string, string>)[ch]).toBeTruthy()
    for (const ch of CAMPAIGN_CHANNELS) for (const r of campaignStatRows(ch, { ...base, calls, callProgress: { toCall: 1, inProgress: 1, cancelled: 1 } })) expect([ch, r.key, (c.stat as Record<string, string>)[r.key]]).toEqual([ch, r.key, expect.any(String)])
    for (const k of ['segment_deleted', 'channel_off', 'template_off', 'voice_off']) expect((c.error as Record<string, string>)[k]).toBeTruthy()
    for (const k of ['queued', 'in_progress', 'answered', 'voicemail', 'no_answer', 'failed', 'skipped', 'cancelled']) expect((c.call as Record<string, string>)[k]).toBeTruthy()
    expect(c.purpose).toBeTruthy()
    for (const k of ['stopCalls', 'stopTitle', 'stopBody', 'stopped_one', 'stopped_other']) expect(c[k]).toBeTruthy()
  })
})

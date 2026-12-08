// What a campaign card and editor show for its channel (Phase 13: AI call campaigns). A message campaign shows its
// message and sent / failed / skipped / opened / clicked; an AI call campaign (channel `voice`) shows its purpose for
// the AI and its calls: answered, voicemail, no answer, failed, skipped, still to call. Opens and clicks don't apply.
import { campaignBodyLimit, type CampaignChannel } from '@salon/shared'

export interface CallCounts {
  queued: number
  answered: number
  voicemail: number
  noAnswer: number
  failed: number
  skipped: number
}
export interface CampaignStatsLike {
  noContact: number
  noConsent: number
  dnd?: number
  sent: number
  failed: number
  opened: number
  clicked: number
  error: 'segment_deleted' | 'channel_off' | 'template_off' | null
  calls?: CallCounts
  callProgress?: CallProgress
}
/** Of the queued calls: still to call, and being called now; of the failed: cancelled (stopped, or deleted). */
export interface CallProgress {
  toCall: number
  inProgress: number
  cancelled: number
}
export interface StatRow {
  /** campaigns.stat.<key> */
  key: string
  value: number
  /** A share of this number, shown as a percentage. */
  of?: number
}

/** The editor's fields for a channel. */
export function campaignFields(channel: CampaignChannel) {
  const voice = channel === 'voice'
  return {
    subject: channel === 'email',
    templates: !voice,
    words: !voice,
    footer: !voice,
    bodyLabel: voice ? 'campaigns.purpose' : 'campaigns.message',
    max: campaignBodyLimit(channel),
  }
}

/** Those left out when it went out (no address, no consent, DND), and, for calls, when the dialler came to call them. */
export function campaignSkipped(channel: CampaignChannel, s: CampaignStatsLike): number {
  return s.noContact + s.noConsent + (s.dnd ?? 0) + (channel === 'voice' ? (s.calls?.skipped ?? 0) : 0)
}

/** The numbers on a sent campaign's card, in order. */
export function campaignStatRows(channel: CampaignChannel, s: CampaignStatsLike): StatRow[] {
  const skipped = { key: 'skipped', value: campaignSkipped(channel, s) }
  if (channel === 'voice') {
    const k = s.calls ?? { queued: 0, answered: 0, voicemail: 0, noAnswer: 0, failed: 0, skipped: 0 }
    const called = k.answered + k.voicemail + k.noAnswer + k.failed
    // Phase 13 review item 8: still to call and being called now are apart; cancelled (stopped or deleted) only when some are.
    const p = s.callProgress ?? { toCall: k.queued, inProgress: 0, cancelled: 0 }
    return [
      { key: 'answered', value: k.answered, of: called },
      { key: 'voicemail', value: k.voicemail },
      { key: 'noAnswer', value: k.noAnswer },
      { key: 'failed', value: k.failed - p.cancelled },
      skipped,
      ...(p.cancelled ? [{ key: 'cancelled', value: p.cancelled }] : []),
      { key: 'inProgress', value: p.inProgress },
      { key: 'toCall', value: p.toCall },
    ]
  }
  return [
    { key: 'sent', value: s.sent },
    { key: 'failed', value: s.failed },
    skipped,
    ...(channel === 'email' ? [{ key: 'opened', value: s.opened, of: s.sent }] : []),
    { key: 'clicked', value: s.clicked, of: s.sent },
  ]
}

/** May its calls not yet dialled be stopped? A sent AI call campaign with some still to call. */
export function canStopCalls(c: { channel: CampaignChannel; status: string; stats: CampaignStatsLike }): boolean {
  if (c.channel !== 'voice' || c.status !== 'sent') return false
  return (c.stats.callProgress?.toCall ?? 0) > 0
}

/** campaigns.error.<key>: why it went back to draft (an AI call campaign's "channel" is its number and live agent). */
export function campaignErrorKey(channel: CampaignChannel, s: Pick<CampaignStatsLike, 'error'>): string | null {
  if (!s.error) return null
  return channel === 'voice' && s.error === 'channel_off' ? 'voice_off' : s.error
}

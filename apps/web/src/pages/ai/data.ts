/** What the AI & Calls pages read (apps/api/src/modules/{calls,agents,phone-numbers,knowledge}). */

export const CALL_STATUSES = ['queued', 'ringing', 'in_progress', 'completed', 'failed', 'busy', 'no_answer', 'voicemail', 'cancelled'] as const
export type CallStatus = (typeof CALL_STATUSES)[number]
export type Direction = 'inbound' | 'outbound'

export interface CallRow {
  id: string
  direction: Direction
  status: CallStatus
  provider: string
  fromE164: string
  toE164: string
  startedAt: string | null
  answeredAt: string | null
  endedAt: string | null
  durationS: number | null
  endReason: string | null
  answeredBy: string | null
  createdAt: string
  client: { id: string; name: string } | null
  agent: { id: string; name: string } | null
  phoneNumber: { id: string; e164: string } | null
  outcome: string | null
  sentiment: 'positive' | 'neutral' | 'negative' | null
  hasRecording: boolean
}
export interface CallList {
  data: CallRow[]
  total: number
  page: number
  limit: number
}
export interface QueuedCall {
  id: string
  reason: string
  status: string
  scheduledAt: string
  attempts: number
  createdAt: string
}
export interface CallDetail extends CallRow {
  transcript: { id: string; speaker: 'agent' | 'caller' | 'system'; text: string; startMs: number; endMs: number }[]
  summary: { summary: string; sentiment: string | null; outcome: string | null; actionItems: unknown; rating: number | null } | null
  recording: { id: string; url: string | null; durationS: number | null; status: string } | null
  tools: { id: string; tool: string; status: string; latencyMs: number | null; createdAt: string }[]
}

export interface AgentSummary {
  id: string
  name: string
  language: string
  status: string
}
export interface Agent {
  id: string
  name: string
  kind: string
  voice: string | null
  language: string
  persona: string | null
  greeting: string | null
  transferNumber: string | null
  afterHoursMode: string | null
  enabledTools: string[]
  vadConfig: Record<string, unknown>
  reminderCallAfterHours: number | null
  status: string
  phoneNumbers?: { id: string; e164: string; mode: string }[]
}
/** The choices agent-schema.ts accepts. */
export const AGENT_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'] as const
export const AGENT_LANGUAGES = ['en', 'hi', 'es', 'fr', 'pt', 'it'] as const
export const AGENT_STATUSES = ['draft', 'live', 'paused'] as const
export const AFTER_HOURS_MODES = ['answer', 'take_message'] as const
/** The call tools (packages/ai-tools callTools, and the knowledge search), grouped as the page shows them. */
export const AGENT_TOOLS = [
  'list_services',
  'check_availability',
  'book_appointment',
  'my_appointments',
  'reschedule_appointment',
  'cancel_appointment',
  'confirm_appointment',
  'add_to_waitlist',
  'salon_info',
  'search_knowledge',
  'find_client',
  'record_feedback',
  'send_whatsapp',
  'take_message',
  'transfer_call',
  'end_call',
] as const
/** Turn-taking (vad_config) as the page offers it: the voice service's defaults, or one of its two modes. */
export const TURN_TAKING = ['default', 'semantic_vad', 'server_vad'] as const
export type TurnTaking = (typeof TURN_TAKING)[number]

export interface PhoneNumber {
  id: string
  e164: string
  provider: string
  mode: NumberMode
  forwardTo: string | null
  status: string
  monthlyCost: string
  createdAt: string
  agent: { id: string; name: string } | null
}
export const NUMBER_MODES = ['ai_always', 'after_hours', 'overflow', 'no_answer', 'forward_only'] as const
export type NumberMode = (typeof NUMBER_MODES)[number]
/** The modes that ring the salon's own line, so need it (phone-numbers.controller.ts NEEDS_FORWARD). */
export const needsForward = (mode: NumberMode) => mode === 'overflow' || mode === 'no_answer' || mode === 'forward_only'
/** Every mode but forward_only has the AI answer, so needs a live receptionist (the API checks it too). */
export const aiAnswers = (mode: NumberMode) => mode !== 'forward_only'

export interface KbOverview {
  status: 'never' | 'queued' | 'syncing' | 'synced' | 'failed'
  lastSyncedAt: string | null
  failedAt: string | null
  aiUnavailable: boolean
  counts: { documents: number; chunks: number }
  documents: { id: string; title: string; sourceType: string; source: string; status: string; updatedAt: string; chunks: { id: string; ordinal: number; content: string; tokenCount: number | null }[] }[]
}
export interface Faq {
  id: string
  question: string
  answer: string
  isActive: boolean
  createdAt: string
  updatedAt: string
}

/** Phase 18D: the owner's own sources (apps/api modules/knowledge sources.service.ts, notes.controller.ts). */
export type SourceStatus = 'queued' | 'running' | 'completed' | 'failed'
export interface KbUpload {
  id: string
  fileName: string
  kind: 'pdf' | 'docx' | 'txt' | 'md'
  sizeBytes: number
  status: SourceStatus
  error: string | null
  chars: number
  chunks: number
  createdAt: string
  updatedAt: string
}
export interface KbUploads {
  data: KbUpload[]
  limits: { files: number; maxBytes: number; maxChars: number; totalChars: number; usedChars: number }
}
export interface KbWebsite {
  website: {
    id: string
    url: string
    siteUrl: string | null
    status: SourceStatus
    error: string | null
    pagesFound: number
    limited: 'pages' | 'chars' | 'time' | null
    importedAt: string | null
    pages: { id: string; url: string; title: string; chars: number; chunks: number }[]
  } | null
  limits: { pages: number; chars: number }
}
export interface KbNote {
  id: string
  title: string
  body: string
  createdAt: string
  updatedAt: string
}
export interface KbNotes {
  data: KbNote[]
  limits: { notes: number; title: number; body: number }
}
/** What the file picker offers; the API checks the bytes themselves too (upload-text.ts sniffUpload). */
export const UPLOAD_ACCEPT = '.pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown'
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024
export const uploadKindOk = (name: string) => /\.(pdf|docx|txt|text|md|markdown)$/i.test(name)
export const sourceBusy = (s: SourceStatus | undefined) => s === 'queued' || s === 'running'

/** Reasons the front desk can pick for "Call with AI" (packages/db OutboundReason; the automatic ones are left out). */
export const CALL_REASONS = ['REMINDER', 'FEEDBACK', 'NO_SHOW', 'REBOOK_DUE', 'REACTIVATION', 'PAYMENT_DUE', 'PACKAGE_EXPIRY', 'BIRTHDAY', 'MANUAL'] as const

export const AI_KEY = ['ai'] as const
export const CALLS_KEY = ['ai', 'calls'] as const
export const AGENTS_KEY = ['ai', 'agents'] as const
export const NUMBERS_KEY = ['ai', 'numbers'] as const
export const KB_KEY = ['ai', 'kb'] as const
export const FAQS_KEY = ['ai', 'faqs'] as const
export const UPLOADS_KEY = ['ai', 'kb-uploads'] as const
export const WEBSITE_KEY = ['ai', 'kb-website'] as const
export const NOTES_KEY = ['ai', 'kb-notes'] as const
export const clientCallsKey = (clientId: string) => ['clients', clientId, 'calls'] as const

export interface CallFilters {
  from: string
  to: string
  direction: '' | Direction
  status: '' | CallStatus
  q: string
}
export const NO_FILTERS: CallFilters = { from: '', to: '', direction: '', status: '', q: '' }

/** ?from=…&status=…&page=2 — only what is set. */
export function callQuery(f: CallFilters, page = 1, limit = 25): string {
  const p = new URLSearchParams()
  if (f.from) p.set('from', f.from)
  if (f.to) p.set('to', f.to)
  if (f.direction) p.set('direction', f.direction)
  if (f.status) p.set('status', f.status)
  if (f.q.trim()) p.set('q', f.q.trim())
  if (page > 1) p.set('page', String(page))
  p.set('limit', String(limit))
  return `?${p.toString()}`
}

export const isFiltered = (f: CallFilters) => Boolean(f.from || f.to || f.direction || f.status || f.q.trim())

/** 62 → "1:02", 3725 → "1:02:05"; null → "—". */
export function clock(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—'
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const two = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

/** Who the call was with: the client's name, or the other side's number. */
export function otherParty(c: Pick<CallRow, 'direction' | 'fromE164' | 'toE164' | 'client'>): string {
  if (c.client) return c.client.name
  return c.direction === 'inbound' ? c.fromE164 : c.toE164
}

export const STATUS_TONE: Record<CallStatus, string> = {
  queued: 'muted',
  ringing: 'blue',
  in_progress: 'blue',
  completed: 'green',
  failed: 'red',
  busy: 'amber',
  no_answer: 'amber',
  voicemail: 'amber',
  cancelled: 'muted',
}
export const SENTIMENT_TONE: Record<string, string> = { positive: 'green', neutral: 'muted', negative: 'red' }

/** The page's sections, from /ai/<section>. */
export const SECTIONS = ['calls', 'agent', 'numbers', 'knowledge'] as const
export type Section = (typeof SECTIONS)[number]
export function aiRoute(param?: string): Section {
  const a = (param ?? '').split('/')[0] as Section
  return SECTIONS.includes(a) ? a : 'calls'
}

/** The form's turn-taking choice from a saved vad_config, and back. */
export function turnTakingOf(v: Record<string, unknown> | null | undefined): TurnTaking {
  const mode = v?.mode
  return mode === 'semantic_vad' || mode === 'server_vad' ? mode : 'default'
}
/**
 * The turn-taking settings to save. Settings the page doesn't show (threshold, prefixPaddingMs) are kept from the saved
 * ones while the mode stays the same; a field the page shows and leaves empty is dropped (the voice service's default).
 */
export function vadConfigOf(t: TurnTaking, eagerness: string, silenceMs: string, saved: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = saved.mode === t ? { ...saved } : {}
  if (t === 'semantic_vad') {
    delete base.eagerness
    return eagerness ? { ...base, mode: 'semantic_vad', eagerness } : { ...base, mode: 'semantic_vad' }
  }
  if (t === 'server_vad') {
    delete base.silenceDurationMs
    const n = Number(silenceMs)
    return silenceMs.trim() && Number.isInteger(n) ? { ...base, mode: 'server_vad', silenceDurationMs: n } : { ...base, mode: 'server_vad' }
  }
  return {}
}

/** The reminder-call hours typed: null when empty (never call), the whole number, or undefined when it isn't one. */
export function reminderHoursOf(v: string): number | null | undefined {
  const s = v.trim()
  if (!s) return null
  return /^\d+$/.test(s) ? Number(s) : undefined
}

import { describe, expect, it } from 'vitest'
import { aiAnswers, aiRoute, callQuery, clock, isFiltered, needsForward, NO_FILTERS, otherParty, reminderHoursOf, turnTakingOf, vadConfigOf } from './data'

describe('AI & Calls helpers', () => {
  it('builds the calls query from what is set only', () => {
    expect(callQuery(NO_FILTERS)).toBe('?limit=25')
    expect(callQuery({ from: '2026-11-01', to: '2026-11-30', direction: 'inbound', status: 'completed', q: ' 98765 ' }, 3, 10)).toBe(
      '?from=2026-11-01&to=2026-11-30&direction=inbound&status=completed&q=98765&page=3&limit=10',
    )
    expect(isFiltered(NO_FILTERS)).toBe(false)
    expect(isFiltered({ ...NO_FILTERS, q: '  ' })).toBe(false)
    expect(isFiltered({ ...NO_FILTERS, status: 'failed' })).toBe(true)
  })

  it('shows a duration as a clock', () => {
    expect(clock(null)).toBe('—')
    expect(clock(0)).toBe('0:00')
    expect(clock(62)).toBe('1:02')
    expect(clock(3725)).toBe('1:02:05')
  })

  it('names the other side of a call: the client, else their number', () => {
    expect(otherParty({ direction: 'inbound', fromE164: '+911', toE164: '+912', client: { id: 'c', name: 'Priya' } })).toBe('Priya')
    expect(otherParty({ direction: 'inbound', fromE164: '+911', toE164: '+912', client: null })).toBe('+911')
    expect(otherParty({ direction: 'outbound', fromE164: '+911', toE164: '+912', client: null })).toBe('+912')
  })

  it('knows which number modes need the salon line', () => {
    expect(['ai_always', 'after_hours', 'overflow', 'no_answer', 'forward_only'].filter((m) => needsForward(m as never))).toEqual(['overflow', 'no_answer', 'forward_only'])
  })

  it('reads the section from the URL', () => {
    expect(aiRoute(undefined)).toBe('calls')
    expect(aiRoute('agent')).toBe('agent')
    expect(aiRoute('numbers/x')).toBe('numbers')
    expect(aiRoute('nope')).toBe('calls')
  })

  it('turns the turn-taking choice into the voice service settings and back', () => {
    expect(vadConfigOf('default', 'low', '700')).toEqual({})
    expect(vadConfigOf('semantic_vad', 'low', '')).toEqual({ mode: 'semantic_vad', eagerness: 'low' })
    expect(vadConfigOf('semantic_vad', '', '')).toEqual({ mode: 'semantic_vad' })
    expect(vadConfigOf('server_vad', '', '700')).toEqual({ mode: 'server_vad', silenceDurationMs: 700 })
    expect(vadConfigOf('server_vad', '', 'x')).toEqual({ mode: 'server_vad' })
    expect(turnTakingOf({})).toBe('default')
    expect(turnTakingOf({ mode: 'server_vad' })).toBe('server_vad')
    expect(turnTakingOf(null)).toBe('default')
  })
})

describe('Agent page values', () => {
  it('keeps turn-taking settings the page does not show while the mode stays', () => {
    const saved = { mode: 'server_vad', threshold: 0.6, prefixPaddingMs: 300, silenceDurationMs: 700 }
    expect(vadConfigOf('server_vad', '', '900', saved)).toEqual({ mode: 'server_vad', threshold: 0.6, prefixPaddingMs: 300, silenceDurationMs: 900 })
    // An emptied field goes back to the default; the others stay.
    expect(vadConfigOf('server_vad', '', '', saved)).toEqual({ mode: 'server_vad', threshold: 0.6, prefixPaddingMs: 300 })
    // Another mode starts afresh (the server_vad settings mean nothing to semantic_vad).
    expect(vadConfigOf('semantic_vad', 'high', '', saved)).toEqual({ mode: 'semantic_vad', eagerness: 'high' })
    expect(vadConfigOf('default', '', '', saved)).toEqual({})
    expect(vadConfigOf('semantic_vad', '', '', { mode: 'semantic_vad', eagerness: 'low' })).toEqual({ mode: 'semantic_vad' })
  })

  it('reads the reminder-call hours: empty is never, a whole number, anything else is refused', () => {
    expect(reminderHoursOf('')).toBeNull()
    expect(reminderHoursOf('  ')).toBeNull()
    expect(reminderHoursOf(' 4 ')).toBe(4)
    for (const bad of ['abc', '4h', '1.5', '-2', '1e2']) expect(reminderHoursOf(bad)).toBeUndefined()
  })

  it('needs a receptionist for every mode but forward only', () => {
    expect(aiAnswers('ai_always')).toBe(true)
    expect(aiAnswers('no_answer')).toBe(true)
    expect(aiAnswers('forward_only')).toBe(false)
  })
})

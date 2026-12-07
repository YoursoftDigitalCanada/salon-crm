import { describe, expect, it } from 'vitest'
import { reviewQuery } from './data'

describe('reviewQuery', () => {
  it('sends only the filters that are set', () => {
    expect(reviewQuery({ rating: '', staffId: '', shown: 'all' })).toBe('?limit=20')
  })
  it('maps the shown filter to isPublic and adds the page cursor', () => {
    const q = new URLSearchParams(reviewQuery({ rating: '2', staffId: 'abc', shown: 'hidden' }, '2026-12-01T10:00:00.000Z').slice(1))
    expect(Object.fromEntries(q)).toEqual({ limit: '20', rating: '2', staffId: 'abc', isPublic: 'false', before: '2026-12-01T10:00:00.000Z' })
    expect(new URLSearchParams(reviewQuery({ rating: '', staffId: '', shown: 'shown' }).slice(1)).get('isPublic')).toBe('true')
  })
})

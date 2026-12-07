import { describe, expect, it } from 'vitest'
import { safeReturnTo } from './safe'

describe('safeReturnTo', () => {
  it('keeps paths inside the app, with query and hash', () => {
    expect(safeReturnTo('/calendar')).toBe('/calendar')
    expect(safeReturnTo('/contacts/abc?tab=notes#top')).toBe('/contacts/abc?tab=notes#top')
  })

  it.each([
    ['//evil.example/x'],
    ['/\\evil.example'],
    ['https://evil.example/'],
    ['javascript:alert(1)'],
    ['calendar'],
    [''],
    [null],
    [undefined],
  ])('refuses %s', (raw) => {
    expect(safeReturnTo(raw)).toBe('/')
  })

  it('uses the given fallback', () => {
    expect(safeReturnTo('//x', '/onboarding')).toBe('/onboarding')
  })

  it('normalises dot segments without leaving the app', () => {
    expect(safeReturnTo('/a/../../b')).toBe('/b')
  })
})

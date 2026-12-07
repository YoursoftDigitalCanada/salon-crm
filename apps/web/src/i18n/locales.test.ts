import { describe, expect, it } from 'vitest'
import { LOCALES } from '@salon/shared'
import en from './locales/en.json'
import es from './locales/es.json'
import fr from './locales/fr.json'
import hi from './locales/hi.json'
import itl from './locales/it.json'
import pt from './locales/pt.json'

/** Every key path in a nested object. */
const keys = (o: object, p = ''): string[] =>
  Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? keys(v as object, `${p}${k}.`) : [`${p}${k}`]))
const ALL = { en, fr, hi, es, pt, it: itl }

describe('dashboard languages', () => {
  it('one file for every language the app offers', () => {
    expect(Object.keys(ALL).sort()).toEqual([...LOCALES].sort())
  })
  it('every language has every key, and keeps the {{placeholders}}', () => {
    const want = keys(en).sort()
    for (const [name, l] of Object.entries(ALL)) {
      expect([name, keys(l).sort()]).toEqual([name, want])
      for (const k of want) {
        const get = (o: object) => k.split('.').reduce<unknown>((x, p) => (x as Record<string, unknown>)[p], o) as string
        const vars = (s: string) => (s.match(/\{\{\w+\}\}/g) ?? []).sort()
        // A singular form may say "the client" instead of "1 client": only {{count}} may be left out, and only there.
        const need = vars(get(en)).filter((v) => !(k.endsWith('_one') && v === '{{count}}'))
        const have = vars(get(l)).filter((v) => !(k.endsWith('_one') && v === '{{count}}'))
        expect([name, k, have]).toEqual([name, k, need])
      }
    }
  })
})

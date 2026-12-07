import { describe, expect, it } from 'vitest'
import { LOCALES as SHARED } from '@salon/shared'
import en from './locales/en.json'
import es from './locales/es.json'
import fr from './locales/fr.json'
import hi from './locales/hi.json'
import itl from './locales/it.json'
import pt from './locales/pt.json'

/** Every key path in a nested object. */
const keys = (o: object, p = ''): string[] =>
  Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? keys(v as object, `${p}${k}.`) : [`${p}${k}`]))

describe('booking site languages', () => {
  it("the same languages as the dashboard", async () => {
    // i18n/index.ts touches window and navigator: read the list from its source instead of running it.
    const src = (await import('./index.ts?raw')).default as string
    const list = /LOCALES = \[([^\]]+)\]/.exec(src)![1]!.split(',').map((s) => s.trim().replace(/'/g, ''))
    expect(list).toEqual([...SHARED])
  })
  it('every language has every key, and keeps the {{placeholders}}', () => {
    const want = keys(en).sort()
    for (const [name, l] of Object.entries({ fr, hi, es, pt, it: itl })) {
      expect([name, keys(l).sort()]).toEqual([name, want])
      for (const k of want) {
        const get = (o: object) => k.split('.').reduce<unknown>((x, p) => (x as Record<string, unknown>)[p], o) as string
        const vars = (s: string) => (s.match(/\{\{\w+\}\}/g) ?? []).sort()
        expect([name, k, vars(get(l))]).toEqual([name, k, vars(get(en))])
      }
    }
  })
})

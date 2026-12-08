import { describe, expect, it } from 'vitest'
import { markAllRead, notesView } from './notes'

describe('notesView', () => {
  it('shows loading (not "all caught up") until the list has come; an error wins', () => {
    expect(notesView({ loading: true, error: null, count: 0 })).toBe('loading')
    expect(notesView({ loading: false, error: null, count: 0 })).toBe('empty')
    expect(notesView({ loading: false, error: null, count: 2 })).toBe('list')
    expect(notesView({ loading: false, error: new Error('x'), count: 2 })).toBe('error')
  })
})

describe('markAllRead', () => {
  it('toasts success only after the request succeeds, and an error toast when it fails', async () => {
    const toasts: Array<{ title: string; tone?: string }> = []
    let resolve!: () => void
    const pending = markAllRead(() => new Promise<void>((r) => (resolve = r)), (t) => toasts.push(t), () => 'x')
    expect(toasts).toEqual([])
    resolve()
    expect(await pending).toBe(true)
    expect(toasts).toEqual([{ title: 'All notifications marked read', icon: 'checkCircle' }])
    toasts.length = 0
    expect(await markAllRead(() => Promise.reject(new Error('down')), (t) => toasts.push(t), (e) => (e as Error).message)).toBe(false)
    expect(toasts).toEqual([{ title: 'Couldn’t mark notifications read', body: 'down', icon: 'info', tone: 'danger' }])
  })
})

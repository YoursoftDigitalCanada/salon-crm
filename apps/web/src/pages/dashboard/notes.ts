// The dashboard's Notifications card (Phase 14 review #12): what it shows, and "Mark all read" telling the truth.
// Plain functions, tested without a browser (notes.test.ts).

export type NotesView = 'loading' | 'error' | 'list' | 'empty'

/** Loading first (never "all caught up" before the list has come), then an error, then the list or the empty state. */
export function notesView(s: { loading: boolean; error: unknown; count: number }): NotesView {
  if (s.error) return 'error'
  if (s.loading) return 'loading'
  return s.count ? 'list' : 'empty'
}

type Toast = (t: { title: string; body?: string; icon?: string; tone?: string }) => void

/** Marks everything read; the toast says so only once the API agreed, and says it failed otherwise. */
export async function markAllRead(readAll: () => Promise<unknown>, toast: Toast, errorText: (e: unknown) => string): Promise<boolean> {
  try {
    await readAll()
    toast({ title: 'All notifications marked read', icon: 'checkCircle' })
    return true
  } catch (err) {
    toast({ title: 'Couldn’t mark notifications read', body: errorText(err), icon: 'info', tone: 'danger' })
    return false
  }
}

/** What GET /reviews returns (apps/api/src/modules/reviews/reviews.service.ts present / list). */
export interface Review {
  id: string
  rating: number
  comment: string | null
  isPublic: boolean
  reply: string | null
  repliedAt: string | null
  source: string
  createdAt: string
  clientId: string | null
  clientName: string | null
  staffId: string | null
  staffName: string | null
  appointmentId: string | null
  refCode: string | null
  visitAt: string | null
}
export interface ReviewList {
  average: number | null
  count: number
  byRating: Record<string, number>
  data: Review[]
  next: string | null
}

export type Shown = 'all' | 'shown' | 'hidden'
export const KEY = ['reviews'] as const

/** ?rating=4&staffId=…&isPublic=true — only what is set. */
export function reviewQuery(f: { rating: string; staffId: string; shown: Shown }, before?: string): string {
  const p = new URLSearchParams({ limit: '20' })
  if (f.rating) p.set('rating', f.rating)
  if (f.staffId) p.set('staffId', f.staffId)
  if (f.shown !== 'all') p.set('isPublic', String(f.shown === 'shown'))
  if (before) p.set('before', before)
  return `?${p.toString()}`
}

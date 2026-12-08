/** What a client types to book or join the waitlist. */
export interface ContactValues {
  firstName: string
  lastName: string
  phone: string
  email: string
  notes: string
  optInMarketing: boolean
  /** Booking messages on WhatsApp (Meta's opt-in, naming the salon); booking only. */
  optInWhatsapp: boolean
}
export const emptyContact: ContactValues = { firstName: '', lastName: '', phone: '', email: '', notes: '', optInMarketing: false, optInWhatsapp: false }


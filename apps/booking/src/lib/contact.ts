/** What a client types to book or join the waitlist. */
export interface ContactValues {
  firstName: string
  lastName: string
  phone: string
  email: string
  notes: string
  optInMarketing: boolean
}
export const emptyContact: ContactValues = { firstName: '', lastName: '', phone: '', email: '', notes: '', optInMarketing: false }


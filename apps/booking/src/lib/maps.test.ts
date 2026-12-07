import { describe, expect, it } from 'vitest'
import { mapUrl } from './maps'

describe('map link', () => {
  it('uses the branch pin when there is one', () => {
    expect(mapUrl({ lat: 43.6532, lng: -79.3832, address: '1 King St W', city: 'Toronto' }, 'Glow')).toBe('https://www.google.com/maps/search/?api=1&query=43.6532%2C-79.3832')
  })
  it('falls back to the salon name and address, encoded', () => {
    expect(mapUrl({ lat: null, lng: null, address: '12 Rue Saint-Denis', city: 'Montréal' }, 'Salon Érable & Co')).toBe(
      `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent('Salon Érable & Co, 12 Rue Saint-Denis, Montréal')}`,
    )
  })
})

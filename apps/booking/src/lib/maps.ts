/** A link that opens the address in the visitor's maps app (Google Maps' documented search URL). */
export const mapUrl = (b: { lat: number | null; lng: number | null; address: string | null; city: string | null }, salon: string) => {
  const query = b.lat != null && b.lng != null ? `${b.lat},${b.lng}` : [salon, b.address, b.city].filter(Boolean).join(', ')
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`
}

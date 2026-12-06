/** Public booking app. Real flow lands in Phase 7 (PLAN.md §2D); this shell proves the build, tokens and routing. */
export default function App() {
  const slug = window.location.pathname.match(/^\/b\/([a-z0-9-]+)\/?$/)?.[1] ?? null
  return (
    <main style={{ fontFamily: 'var(--font, system-ui)', padding: 32, maxWidth: 560, margin: '0 auto' }}>
      <h1>Book an appointment</h1>
      {slug ? (
        <p data-testid="salon-slug">Salon: {slug}</p>
      ) : (
        <p data-testid="no-salon">Open a salon booking link, for example /b/your-salon.</p>
      )}
    </main>
  )
}

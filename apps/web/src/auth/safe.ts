/** Only same-app paths: "/calendar" yes; "//evil.example", "https://…", "/\\evil" no. */
export function safeReturnTo(raw: string | null | undefined, fallback = '/'): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return fallback
  try {
    const u = new URL(raw, 'http://app.local')
    if (u.origin !== 'http://app.local') return fallback
    return `${u.pathname}${u.search}${u.hash}`
  } catch {
    return fallback
  }
}

import { describe, expect, it } from 'vitest'
import { salonFrom } from './where'

describe('salonFrom', () => {
  it('a /b/<slug> path, on any host', () => {
    expect(salonFrom('/b/glow-studio', 'localhost:4174')).toBe('glow-studio')
    expect(salonFrom('/b/Glow-Studio/', 'book.example.com', 'book.example.com')).toBe('glow-studio')
  })
  it('nothing for bad slugs and other paths', () => {
    for (const p of ['/b/', '/b/../x', '/b/a b', '/b/-x', '/b/x/y', '/c/glow', `/b/${'x'.repeat(70)}`]) expect([p, salonFrom(p, 'localhost')]).toEqual([p, null])
  })
  it('a subdomain of the booking host, a custom domain, and none on our own or local hosts', () => {
    expect(salonFrom('/', 'glow-studio.book.example.com', 'book.example.com')).toBe('glow-studio')
    expect(salonFrom('/', 'Book.Glow.in', 'book.example.com')).toBe('book.glow.in')
    for (const host of ['book.example.com', 'localhost:4174', '127.0.0.1:4174', 'x.localhost', '[::1]:4174'])
      expect([host, salonFrom('/', host, 'book.example.com')]).toEqual([host, null])
    expect(salonFrom('/', 'a.b.book.example.com', 'book.example.com')).toBeNull()
  })
})

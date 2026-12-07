import { describe, expect, it } from 'vitest'
import { iframeSnippet, widgetSnippet, type WidgetOptions } from './embed'

const base: WidgetOptions = { widget: 'https://book.example.com/widget.js', slug: 'glow-studio', mode: 'button', label: 'Book now', color: '#7c5cff', position: 'right' }

describe('widgetSnippet', () => {
  it('leaves out what is already the default', () => {
    expect(widgetSnippet(base)).toBe('<script src="https://book.example.com/widget.js" data-salon="glow-studio" async></script>')
  })
  it('adds the button options that differ, escaped', () => {
    expect(widgetSnippet({ ...base, label: 'Réserver "maintenant" <3', color: '#FF5A8A', position: 'left' })).toBe(
      '<script src="https://book.example.com/widget.js" data-salon="glow-studio" data-label="Réserver &quot;maintenant&quot; &lt;3" data-color="#ff5a8a" data-position="left" async></script>',
    )
  })
  it('drops a colour that is not a hex colour, and button options when inline', () => {
    expect(widgetSnippet({ ...base, color: 'red;x' })).not.toContain('data-color')
    expect(widgetSnippet({ ...base, mode: 'inline', label: 'Go', color: '#000000', position: 'left' })).toBe(
      '<script src="https://book.example.com/widget.js" data-salon="glow-studio" data-mode="inline" async></script>',
    )
  })
})

describe('iframeSnippet', () => {
  it('asks for the embedded page', () => {
    expect(iframeSnippet('https://book.example.com/b/glow-studio', 'Book at Glow')).toBe(
      '<iframe src="https://book.example.com/b/glow-studio?embed=1" title="Book at Glow" style="width:100%;height:760px;border:0" allow="payment"></iframe>',
    )
  })
})

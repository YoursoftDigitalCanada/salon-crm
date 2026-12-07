// The booking site inside a salon's own website, through widget.js (PLAN.md §2D "Embeddable widget"): it is loaded in
// an iframe with ?embed=1. It then tells the page around it how tall it is (so an inline widget needs no inner
// scrollbar) and when a booking is made, and marks its bookings as coming from the website.
const KEY = 'bk-embed'

function detect(): boolean {
  try {
    if (window.parent === window) return false
    // Kept for the whole visit, so moving on to the manage page inside the frame stays embedded.
    if (new URLSearchParams(window.location.search).get('embed') === '1') sessionStorage.setItem(KEY, '1')
    return sessionStorage.getItem(KEY) === '1'
  } catch {
    return new URLSearchParams(window.location.search).get('embed') === '1'
  }
}

export const embedded = typeof window !== 'undefined' && detect()

/** Messages for the page around us. Nothing private: a height, that a booking was made, that Escape was pressed. */
export type EmbedMessage = { type: 'salon-booking:height'; height: number } | { type: 'salon-booking:booked' } | { type: 'salon-booking:escape' }

export function tellParent(m: EmbedMessage) {
  // The salon's own site, whatever its address: '*' is fine because nothing private is sent.
  if (embedded) window.parent.postMessage(m, '*')
}

/** Mark the page as embedded and keep the page around us told of its height. */
export function startEmbed(root: HTMLElement | null) {
  if (!embedded || !root) return
  document.documentElement.dataset.embed = '1'
  let last = 0
  const post = () => {
    const height = Math.ceil(root.getBoundingClientRect().height)
    if (height === last) return
    last = height
    tellParent({ type: 'salon-booking:height', height })
  }
  new ResizeObserver(post).observe(root)
  post()
  // Escape inside the frame never reaches the page around it: pass it on, so the widget's window closes.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented) tellParent({ type: 'salon-booking:escape' })
  })
}

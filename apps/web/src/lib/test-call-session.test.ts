import { afterEach, describe, expect, it, vi } from 'vitest'
import { type AudioLike, type Phase, type SocketLike, type TestCallTicket, TestCallSession } from './test-call-session'

/** A promise the test settles. */
function later<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}
const flush = () => new Promise((r) => setTimeout(r, 0))

class FakeSocket implements SocketLike {
  readyState = 0
  sent: Record<string, unknown>[] = []
  closed = 0
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  send(d: string) {
    this.sent.push(JSON.parse(d) as Record<string, unknown>)
  }
  close() {
    this.closed += 1
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({})
  }
  open() {
    this.readyState = 1
    this.onopen?.({})
  }
  frame(e: unknown) {
    this.onmessage?.({ data: JSON.stringify(e) })
  }
}

function setup() {
  const track = { stop: vi.fn() }
  const mic = { getTracks: () => [track] } as unknown as MediaStream
  const gum = later<MediaStream>()
  const post = later<TestCallTicket>()
  const sockets: FakeSocket[] = []
  const audio: AudioLike = { play: vi.fn(), clear: vi.fn(), stop: vi.fn() }
  const startCall = vi.fn(() => post.promise)
  const phases: Phase[] = []
  const ended: Array<string | null> = []
  const errors: string[] = []
  const s = new TestCallSession(
    {
      getUserMedia: () => gum.promise,
      startCall,
      openSocket: () => {
        const ws = new FakeSocket()
        sockets.push(ws)
        return ws
      },
      audio: () => audio,
      closeAfterStopMs: 3000,
    },
    {
      phase: (p) => phases.push(p),
      micError: () => errors.push('mic'),
      apiError: () => errors.push('api'),
      notConnected: () => errors.push('notConnected'),
      ended: (r) => ended.push(r),
    },
  )
  const ticket = { callId: 'c1', url: 'ws://voice/ws/browser-test/t', expiresAt: '' }
  return { s, gum, post, mic, track, sockets, audio, startCall, phases, ended, errors, ticket }
}

afterEach(() => vi.useRealTimers())

describe('browser test call session', () => {
  it('connects, talks, and ends when the voice service closes after stop', async () => {
    const t = setup()
    const done = t.s.start()
    t.gum.resolve(t.mic)
    await flush()
    t.post.resolve(t.ticket)
    await done
    const ws = t.sockets[0]!
    ws.open()
    expect(ws.sent).toEqual([{ event: 'connected' }, { event: 'start', start: { streamSid: 'browser-c1', callSid: 'c1' } }])
    ws.frame({ event: 'started', streamSid: 'browser-c1' })
    ws.frame({ event: 'media', media: { payload: 'AAAA' } })
    expect(t.audio.play).toHaveBeenCalledWith('AAAA')
    t.s.end()
    expect(ws.sent.at(-1)).toEqual({ event: 'stop' })
    ws.frame({ event: 'stop', reason: 'caller_hung_up' })
    ws.close()
    expect(t.phases).toEqual(['mic', 'connecting', 'live', 'ending', 'ended'])
    expect(t.ended).toEqual(['caller_hung_up'])
    expect(t.track.stop).toHaveBeenCalled()
  })

  it('leaving the page while the browser asks for the microphone releases it and starts no call', async () => {
    const t = setup()
    const done = t.s.start()
    t.s.dispose()
    t.gum.resolve(t.mic)
    await done
    expect(t.track.stop).toHaveBeenCalled()
    expect(t.startCall).not.toHaveBeenCalled()
    expect(t.sockets).toEqual([])
  })

  it('leaving the page while the call is being saved releases the microphone and never connects', async () => {
    const t = setup()
    const done = t.s.start()
    t.gum.resolve(t.mic)
    await flush()
    expect(t.startCall).toHaveBeenCalled()
    const reported = t.phases.length
    t.s.dispose()
    expect(t.track.stop).toHaveBeenCalled()
    t.post.resolve(t.ticket)
    await done
    expect(t.sockets).toEqual([])
    expect(t.phases).toHaveLength(reported)
  })

  it('leaving the page during the call closes the socket and the microphone', async () => {
    const t = setup()
    const done = t.s.start()
    t.gum.resolve(t.mic)
    t.post.resolve(t.ticket)
    await done
    t.sockets[0]!.open()
    t.sockets[0]!.frame({ event: 'started' })
    t.s.dispose()
    expect(t.sockets[0]!.closed).toBe(1)
    expect(t.audio.stop).toHaveBeenCalled()
    expect(t.track.stop).toHaveBeenCalled()
  })

  it('End works while connecting: before the call is saved, and while the socket opens', async () => {
    const a = setup()
    const doneA = a.s.start()
    a.gum.resolve(a.mic)
    await flush()
    a.s.end()
    expect(a.track.stop).toHaveBeenCalled()
    a.post.resolve(a.ticket)
    await doneA
    expect(a.sockets).toEqual([])
    expect(a.phases.at(-1)).toBe('idle')
    expect(a.errors).toEqual([])

    const b = setup()
    const doneB = b.s.start()
    b.gum.resolve(b.mic)
    b.post.resolve(b.ticket)
    await doneB
    b.s.end()
    expect(b.sockets[0]!.closed).toBe(1)
    expect(b.track.stop).toHaveBeenCalled()
    expect(b.phases.at(-1)).toBe('idle')
    expect(b.errors).toEqual([])
  })

  it('closes the socket itself if the voice service does not after stop', async () => {
    vi.useFakeTimers()
    const t = setup()
    const done = t.s.start()
    t.gum.resolve(t.mic)
    t.post.resolve(t.ticket)
    await done
    const ws = t.sockets[0]!
    ws.open()
    ws.frame({ event: 'started' })
    t.s.end()
    vi.advanceTimersByTime(2999)
    expect(ws.closed).toBe(0)
    vi.advanceTimersByTime(1)
    expect(ws.closed).toBe(1)
    expect(t.phases.at(-1)).toBe('ended')
  })

  it('reports a refused microphone, an API refusal, and a socket that closed before the receptionist answered', async () => {
    const m = setup()
    const dm = m.s.start()
    m.gum.reject(new DOMException('no', 'NotAllowedError'))
    await dm
    expect(m.errors).toEqual(['mic'])
    expect(m.startCall).not.toHaveBeenCalled()

    const a = setup()
    const da = a.s.start()
    a.gum.resolve(a.mic)
    a.post.reject(new Error('503'))
    await da
    expect(a.errors).toEqual(['api'])
    expect(a.track.stop).toHaveBeenCalled()

    const w = setup()
    const dw = w.s.start()
    w.gum.resolve(w.mic)
    w.post.resolve(w.ticket)
    await dw
    w.sockets[0]!.close()
    expect(w.errors).toEqual(['notConnected'])
    expect(w.track.stop).toHaveBeenCalled()
  })
})

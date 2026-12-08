/**
 * One browser test call, from the microphone to hang-up (Settings → AI receptionist; review log #74, step 6), kept out
 * of the React card so it can be tested without a DOM. Ours (neither the AI calling agent nor Pronto has one); it speaks
 * the voice service's frames (apps/voice/src/telephony/browser-test.ts: Twilio's start/media/stop/clear, plus our
 * `started` and `stop {reason}`).
 *
 * Privacy: the microphone is never left on. Leaving the page (`dispose`) or pressing End (`end`) at any point — while
 * the browser asks for the microphone, while the API saves the call, while the socket opens, or during the call —
 * stops the microphone's tracks and doesn't connect, or closes the socket. After End during a call we send `stop` and
 * close the socket ourselves if the voice service hasn't within CLOSE_AFTER_STOP_MS.
 */

export type Phase = 'idle' | 'mic' | 'connecting' | 'live' | 'ending' | 'ended'

export interface TestCallTicket {
  callId: string
  url: string
  expiresAt: string
}

/** The parts of a WebSocket the session uses. */
export interface SocketLike {
  readonly readyState: number
  send(data: string): void
  close(): void
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: unknown) => void) | null
}

export interface AudioLike {
  play(payload: string): void
  clear(): void
  stop(): void
}

export interface SessionDeps {
  getUserMedia(): Promise<MediaStream>
  /** POST /agents/:id/test-call */
  startCall(): Promise<TestCallTicket>
  openSocket(url: string): SocketLike
  audio(mic: MediaStream, onFrame: (payload: string) => void): AudioLike
  closeAfterStopMs?: number
}

export interface SessionEvents {
  phase(p: Phase): void
  /** The microphone couldn't be used (the DOMException, or null when the browser has none). */
  micError(err: unknown): void
  /** The API refused or couldn't be reached. */
  apiError(err: unknown): void
  /** The socket closed before the receptionist answered. */
  notConnected(): void
  /** The call ended, with the voice service's reason (null: it didn't say). */
  ended(reason: string | null): void
}

export const CLOSE_AFTER_STOP_MS = 3000
const OPEN = 1

export class TestCallSession {
  private stopped = false
  private disposed = false
  private mic: MediaStream | null = null
  private socket: SocketLike | null = null
  private audio: AudioLike | null = null
  private closer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly d: SessionDeps,
    private readonly on: SessionEvents,
  ) {}

  private emit<K extends keyof SessionEvents>(k: K, ...args: Parameters<SessionEvents[K]>) {
    if (!this.disposed) (this.on[k] as (...a: unknown[]) => void)(...args)
  }

  private releaseMic() {
    this.audio?.stop()
    this.audio = null
    for (const tr of this.mic?.getTracks() ?? []) tr.stop()
    this.mic = null
  }

  async start(): Promise<void> {
    this.emit('phase', 'mic')
    try {
      // The microphone first: if it is refused, no call is started.
      this.mic = await this.d.getUserMedia()
    } catch (err) {
      if (this.stopped) return
      this.emit('phase', 'idle')
      return this.emit('micError', err)
    }
    if (this.stopped) return this.releaseMic()
    this.emit('phase', 'connecting')
    let call: TestCallTicket
    try {
      call = await this.d.startCall()
    } catch (err) {
      this.releaseMic()
      if (this.stopped) return
      this.emit('phase', 'idle')
      return this.emit('apiError', err)
    }
    // Left or ended while the call was being saved: don't connect (the voice service gives it up, unjoined).
    if (this.stopped) return this.releaseMic()
    this.connect(call)
  }

  private connect(call: TestCallTicket) {
    const socket = this.d.openSocket(call.url)
    this.socket = socket
    let started = false
    let reason: string | null = null
    const send = (e: unknown) => socket.readyState === OPEN && socket.send(JSON.stringify(e))
    socket.onopen = () => {
      if (this.stopped || !this.mic) return socket.close()
      this.audio = this.d.audio(this.mic, (payload) => send({ event: 'media', media: { payload } }))
      send({ event: 'connected' })
      send({ event: 'start', start: { streamSid: `browser-${call.callId}`, callSid: call.callId } })
    }
    socket.onmessage = (m) => {
      let e: { event?: string; media?: { payload?: string }; reason?: string }
      try {
        e = JSON.parse(String(m.data)) as typeof e
      } catch {
        return
      }
      if (e.event === 'started') {
        started = true
        if (!this.stopped) this.emit('phase', 'live')
      } else if (e.event === 'media' && e.media?.payload) this.audio?.play(e.media.payload)
      else if (e.event === 'clear') this.audio?.clear()
      else if (e.event === 'stop') reason = e.reason ?? null
    }
    socket.onclose = () => {
      clearTimeout(this.closer)
      this.releaseMic()
      this.socket = null
      if (started) {
        this.emit('phase', 'ended')
        this.emit('ended', reason)
      } else if (this.stopped) this.emit('phase', 'idle')
      else {
        this.emit('phase', 'idle')
        this.emit('notConnected')
      }
    }
  }

  /** The End button: hang up whatever stage the call is at. */
  end(): void {
    if (this.stopped) return
    this.stopped = true
    const socket = this.socket
    if (!socket) {
      // Still asking for the microphone or saving the call: `start` stops there.
      this.releaseMic()
      this.emit('phase', 'idle')
      return
    }
    this.emit('phase', 'ending')
    if (socket.readyState === OPEN) {
      socket.send(JSON.stringify({ event: 'stop' }))
      this.closer = setTimeout(() => socket.close(), this.d.closeAfterStopMs ?? CLOSE_AFTER_STOP_MS)
    } else socket.close()
  }

  /** Leaving the page: everything stops, nothing more is reported. */
  dispose(): void {
    this.disposed = true
    this.stopped = true
    clearTimeout(this.closer)
    this.socket?.close()
    this.releaseMic()
  }
}

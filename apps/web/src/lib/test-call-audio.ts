/**
 * The browser test call's audio (Settings → AI receptionist; review log #74, step 6). The voice service speaks the
 * phone's audio: G.711 µ-law, 8 kHz, mono, base64 in Twilio's JSON frames (apps/voice/src/telephony/browser-test.ts).
 * Here the microphone is turned into that (resampled to 8 kHz, 20 ms frames of 160 bytes) and the receptionist's audio
 * back into sound. The µ-law codec is copied from apps/voice/src/telephony/mulaw.ts (itself the AI calling agent's,
 * ai-agent-platform commit 00bfc6a media-stream.gateway.ts). The microphone is read with a ScriptProcessorNode: an
 * AudioWorklet would need a separate module file served to the page (to be confirmed if browsers drop
 * ScriptProcessorNode; every current one still has it).
 */

export function linear16ToUlaw(sample: number): number {
  const BIAS = 0x84
  const CLIP = 32635
  const sign = (sample >> 8) & 0x80
  if (sign !== 0) sample = -sample
  if (sample > CLIP) sample = CLIP
  sample += BIAS
  let exponent = 7
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) exponent -= 1
  const mantissa = (sample >> (exponent + 3)) & 0x0f
  return ~(sign | (exponent << 4) | mantissa) & 0xff
}

export function ulawToLinear16(value: number): number {
  const sample = ~value & 0xff
  const sign = sample & 0x80
  const exponent = (sample >> 4) & 0x07
  const mantissa = sample & 0x0f
  let decoded = ((mantissa << 3) + 0x84) << exponent
  decoded -= 0x84
  return sign ? -decoded : decoded
}

/** 20 ms of 8 kHz audio: one phone media frame. */
export const FRAME_BYTES = 160
const PHONE_RATE = 8000

export function bytesToBase64(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}

export function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

/**
 * Turns microphone samples (floats at the AudioContext's rate) into 8 kHz µ-law frames of FRAME_BYTES, averaging the
 * samples that fall in each output sample (a simple low-pass before dropping the rate).
 */
export class PhoneEncoder {
  private readonly step: number
  private pos = 0
  private sum = 0
  private count = 0
  private frame = new Uint8Array(FRAME_BYTES)
  private filled = 0

  constructor(
    inputRate: number,
    private readonly onFrame: (payload: string) => void,
  ) {
    this.step = inputRate / PHONE_RATE
  }

  push(samples: Float32Array): void {
    for (const x of samples) {
      this.sum += x
      this.count += 1
      this.pos += 1
      if (this.pos >= this.step) {
        this.pos -= this.step
        const v = Math.max(-1, Math.min(1, this.sum / this.count))
        this.sum = 0
        this.count = 0
        this.frame[this.filled++] = linear16ToUlaw(Math.round(v * 32767))
        if (this.filled === FRAME_BYTES) {
          this.onFrame(bytesToBase64(this.frame))
          this.frame = new Uint8Array(FRAME_BYTES)
          this.filled = 0
        }
      }
    }
  }
}

/** The receptionist's µ-law audio as floats, for an 8 kHz AudioBuffer. */
export function ulawToFloats(payload: string): Float32Array {
  const bytes = base64ToBytes(payload)
  const out = new Float32Array(bytes.length)
  for (let i = 0; i < bytes.length; i++) out[i] = ulawToLinear16(bytes[i]!) / 32768
  return out
}

/** Microphone in, receptionist out, on one AudioContext. `stop()` releases the microphone and the context. */
export class TestCallAudio {
  private readonly ctx: AudioContext
  private readonly processor: ScriptProcessorNode
  private readonly source: MediaStreamAudioSourceNode
  private readonly mute: GainNode
  private playing: AudioBufferSourceNode[] = []
  private nextAt = 0

  constructor(
    private readonly mic: MediaStream,
    onFrame: (payload: string) => void,
  ) {
    this.ctx = new AudioContext()
    this.source = this.ctx.createMediaStreamSource(mic)
    this.processor = this.ctx.createScriptProcessor(2048, 1, 1)
    const encoder = new PhoneEncoder(this.ctx.sampleRate, onFrame)
    this.processor.onaudioprocess = (e) => encoder.push(e.inputBuffer.getChannelData(0))
    // The processor only runs when connected to the output; it is silenced so the caller doesn't hear themselves.
    this.mute = this.ctx.createGain()
    this.mute.gain.value = 0
    this.source.connect(this.processor)
    this.processor.connect(this.mute)
    this.mute.connect(this.ctx.destination)
    void this.ctx.resume().catch(() => undefined)
  }

  /** Queues the receptionist's audio after what is already playing. */
  play(payload: string): void {
    const samples = ulawToFloats(payload)
    if (!samples.length) return
    const buf = this.ctx.createBuffer(1, samples.length, PHONE_RATE)
    buf.getChannelData(0).set(samples)
    const node = this.ctx.createBufferSource()
    node.buffer = buf
    node.connect(this.ctx.destination)
    const at = Math.max(this.ctx.currentTime, this.nextAt)
    node.start(at)
    this.nextAt = at + buf.duration
    this.playing.push(node)
    node.onended = () => (this.playing = this.playing.filter((n) => n !== node))
  }

  /** The caller talked over the receptionist: drop what hasn't played yet. */
  clear(): void {
    for (const n of this.playing) {
      try {
        n.stop()
      } catch {
        /* already stopped */
      }
    }
    this.playing = []
    this.nextAt = this.ctx.currentTime
  }

  stop(): void {
    this.clear()
    this.processor.onaudioprocess = null
    this.source.disconnect()
    this.processor.disconnect()
    this.mute.disconnect()
    for (const t of this.mic.getTracks()) t.stop()
    void this.ctx.close().catch(() => undefined)
  }
}

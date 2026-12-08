import { describe, expect, it } from 'vitest'
import { base64ToBytes, FRAME_BYTES, linear16ToUlaw, PhoneEncoder, ulawToFloats, ulawToLinear16 } from './test-call-audio'

describe('browser test call audio', () => {
  it('encodes and decodes µ-law as the voice service does', () => {
    // Values from apps/voice/src/telephony/mulaw.ts: silence is 0xff, full scale clips.
    expect(linear16ToUlaw(0)).toBe(0xff)
    expect(ulawToLinear16(0xff)).toBe(0)
    for (const v of [-32000, -1000, -5, 7, 1234, 30000]) expect(Math.abs(ulawToLinear16(linear16ToUlaw(v)) - v)).toBeLessThan(Math.abs(v) * 0.07 + 8)
  })

  it('turns 48 kHz microphone audio into 20 ms phone frames of 160 bytes', () => {
    const frames: string[] = []
    const enc = new PhoneEncoder(48_000, (p) => frames.push(p))
    // 50 ms of a 440 Hz tone, pushed in uneven chunks as the processor does.
    const tone = Float32Array.from({ length: 2400 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48_000))
    enc.push(tone.subarray(0, 1000))
    enc.push(tone.subarray(1000))
    expect(frames).toHaveLength(2)
    for (const f of frames) expect(base64ToBytes(f)).toHaveLength(FRAME_BYTES)
    const back = ulawToFloats(frames[0]!)
    expect(Math.max(...back)).toBeGreaterThan(0.3)
    expect(Math.min(...back)).toBeLessThan(-0.3)
  })
})

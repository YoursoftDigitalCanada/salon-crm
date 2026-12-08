// Exotel streams 16-bit linear PCM (little-endian, 8 kHz); OpenAI Realtime and Twilio speak µ-law (G.711). Copied from
// ai-agent-platform (commit 00bfc6a) apps/api/src/modules/media-stream/media-stream.gateway.ts
// (pcm16leBase64ToPcmuBase64, pcmuBase64ToPcm16leBase64, linear16ToUlaw, ulawToLinear16). Review log #74, step 3.

export function linear16ToUlaw(sample: number): number {
  const BIAS = 0x84;
  const CLIP = 32635;
  const sign = (sample >> 8) & 0x80;
  if (sign !== 0) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent -= 1;
  }
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function ulawToLinear16(value: number): number {
  const sample = ~value & 0xff;
  const sign = sample & 0x80;
  const exponent = (sample >> 4) & 0x07;
  const mantissa = sample & 0x0f;
  let decoded = ((mantissa << 3) + 0x84) << exponent;
  decoded -= 0x84;
  return sign ? -decoded : decoded;
}

export function pcm16leBase64ToPcmuBase64(payload: string): string {
  const input = Buffer.from(payload, "base64");
  const output = Buffer.alloc(Math.floor(input.length / 2));
  for (let offset = 0; offset + 1 < input.length; offset += 2) {
    output[offset / 2] = linear16ToUlaw(input.readInt16LE(offset));
  }
  return output.toString("base64");
}

export function pcmuBase64ToPcm16leBase64(payload: string): string {
  const input = Buffer.from(payload, "base64");
  const output = Buffer.alloc(input.length * 2);
  for (let index = 0; index < input.length; index += 1) {
    output.writeInt16LE(ulawToLinear16(input[index]!), index * 2);
  }
  return output.toString("base64");
}

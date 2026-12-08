// One-time media stream tokens (review log #74, step 3): the incoming-call webhook makes one per call and puts it in
// the stream URL it hands the phone provider; the media stream takes it once. Kept in Redis by its sha256 (the token
// itself is never stored), for two minutes: the provider opens the stream within a second or two of our answer.
// The media stream only looks at it while checking the provider's signature (a refused try must not use it up, or
// anyone could stop the real stream connecting) and takes it when the call starts.
import { createHash, randomBytes } from "node:crypto";
import type { Redis } from "ioredis";

export interface StreamTicket {
  tenantId: string;
  callId: string;
  provider: "twilio" | "exotel";
}

export interface StreamTokens {
  issue(ticket: StreamTicket): Promise<string>;
  /** The ticket, without using it up. */
  peek(token: string): Promise<StreamTicket | null>;
  /** The ticket, once: a second take of the same token gets null. */
  take(token: string): Promise<StreamTicket | null>;
}

const key = (token: string) => `voice:stream:${createHash("sha256").update(token).digest("hex")}`;

export function redisStreamTokens(redis: Redis, ttlSeconds = 120): StreamTokens {
  return {
    async issue(ticket) {
      const token = randomBytes(24).toString("base64url");
      await redis.set(key(token), JSON.stringify(ticket), "EX", ttlSeconds);
      return token;
    },
    async peek(token) {
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
      const raw = await redis.get(key(token));
      return raw ? (JSON.parse(raw) as StreamTicket) : null;
    },
    async take(token) {
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
      const raw = await redis.getdel(key(token));
      return raw ? (JSON.parse(raw) as StreamTicket) : null;
    },
  };
}

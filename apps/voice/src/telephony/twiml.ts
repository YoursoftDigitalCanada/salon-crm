// What the voice service answers Twilio when a call comes in (review log #74, step 3). Copied from ai-agent-platform
// (commit 00bfc6a) apps/api/src/modules/voice/twiml-response.service.ts (`routing`, `unavailable`, `escapeXml`): connect
// the call to our media stream, or say we can't take it and hang up. Changed: the stream URL carries the call's own
// one-time token in its path (Twilio signs that exact URL), so the media stream knows which salon and Twilio account
// it belongs to before checking the signature with that account's auth token.
import { createHmac } from "node:crypto";

export function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

/** wss://…/ws/twilio-media/<token>: the media stream URL for one call, from the service's public base URL. */
export function twilioStreamUrl(publicBaseUrl: string, token: string): string {
  return `${wsBase(publicBaseUrl)}${TWILIO_MEDIA_PATH}/${encodeURIComponent(token)}`;
}

export const TWILIO_MEDIA_PATH = "/ws/twilio-media";
export const EXOTEL_MEDIA_PATH = "/ws/exotel-media";

/**
 * Exotel doesn't sign its media WebSocket, so (as the agent's voice-webhook-url.service.ts and
 * exotel-signature.service.ts do) the stream URL carries `?token=`, an HMAC-SHA256 of the account's secret. Changed
 * from the agent: the HMAC covers this call's token too (the agent's is one fixed value per account), so a URL seen
 * once can't open a stream for another call.
 */
export function exotelStreamToken(secret: string, callToken: string): string {
  return createHmac("sha256", secret).update(`exotel-agentstream:${callToken}`).digest("hex");
}

/** wss://…/ws/exotel-media/<token>?token=<hmac>: the media stream URL for one Exotel call. */
export function exotelStreamUrl(publicBaseUrl: string, callToken: string, secret: string): string {
  return `${wsBase(publicBaseUrl)}${EXOTEL_MEDIA_PATH}/${encodeURIComponent(callToken)}?token=${exotelStreamToken(secret, callToken)}`;
}

function wsBase(publicBaseUrl: string): string {
  return publicBaseUrl.replace(/\/$/, "").replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
}

export function connectStreamTwiml(streamUrl: string): string {
  return ['<?xml version="1.0" encoding="UTF-8"?>', "<Response>", "<Connect>", `<Stream url="${escapeXml(streamUrl)}" />`, "</Connect>", "</Response>"].join("");
}

/** Puts the caller through to a number (Twilio's <Dial>); the media stream ends when Twilio runs it. */
export function dialTwiml(to: string): string {
  return ['<?xml version="1.0" encoding="UTF-8"?>', "<Response>", `<Dial>${escapeXml(to)}</Dial>`, "</Response>"].join("");
}

export function unavailableTwiml(message = "We are unable to take your call at the moment."): string {
  return ['<?xml version="1.0" encoding="UTF-8"?>', "<Response>", `<Say>${escapeXml(message)}</Say>`, "<Hangup/>", "</Response>"].join("");
}

// What the voice service answers Twilio when a call comes in (review log #74, step 3). Copied from ai-agent-platform
// (commit 00bfc6a) apps/api/src/modules/voice/twiml-response.service.ts (`routing`, `unavailable`, `escapeXml`): connect
// the call to our media stream, or say we can't take it and hang up. Changed: the stream URL carries the call's own
// one-time token in its path (Twilio signs that exact URL), so the media stream knows which salon and Twilio account
// it belongs to before checking the signature with that account's auth token.

export function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

/** wss://…/ws/twilio-media/<token>: the media stream URL for one call, from the service's public base URL. */
export function twilioStreamUrl(publicBaseUrl: string, token: string): string {
  const base = publicBaseUrl.replace(/\/$/, "").replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
  return `${base}${TWILIO_MEDIA_PATH}/${encodeURIComponent(token)}`;
}

export const TWILIO_MEDIA_PATH = "/ws/twilio-media";

export function connectStreamTwiml(streamUrl: string): string {
  return ['<?xml version="1.0" encoding="UTF-8"?>', "<Response>", "<Connect>", `<Stream url="${escapeXml(streamUrl)}" />`, "</Connect>", "</Response>"].join("");
}

export function unavailableTwiml(message = "We are unable to take your call at the moment."): string {
  return ['<?xml version="1.0" encoding="UTF-8"?>', "<Response>", `<Say>${escapeXml(message)}</Say>`, "<Hangup/>", "</Response>"].join("");
}

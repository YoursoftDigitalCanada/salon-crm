// A campaign message's own links (review log #47): the booking-page link, which counts a click on the way, and an
// email's open pixel, which counts an open. Each names one recipient by opaque ids, signed with a key derived from
// ENCRYPTION_KEY for this purpose only (no new secret to set); neither needs a sign-in.
import { createHmac, timingSafeEqual } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hex = (u: string) => u.replace(/-/g, "");
const uuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const PATH = "/api/v1/public/campaigns/";

/** The dedupe key of a campaign's message to one client: once per campaign and client. */
export const campaignDedupeKey = (campaignId: string, clientId: string) => `campaign:${campaignId}:${clientId}`;
/** The campaign and client a dedupe key names, or null for any other message. */
export function campaignOfKey(key: string): { campaignId: string; clientId: string } | null {
  const [kind, campaignId = "", clientId = ""] = key.split(":");
  return kind === "campaign" && UUID.test(campaignId) && UUID.test(clientId) ? { campaignId, clientId } : null;
}

export class CampaignLinks {
  private readonly key: Buffer;

  constructor(
    encryptionKey: string,
    private readonly apiUrl: string,
  ) {
    this.key = createHmac("sha256", encryptionKey).update("campaign-link").digest();
  }

  private sign(body: string) {
    return createHmac("sha256", this.key).update(body).digest("base64url").slice(0, 22);
  }

  token(tenantId: string, recipientId: string) {
    const body = `${hex(tenantId)}${hex(recipientId)}`;
    return `${body}.${this.sign(body)}`;
  }

  /** The link in the message: counts the click, then opens the salon's booking page. */
  clickUrl(tenantId: string, recipientId: string) {
    return `${this.apiUrl.replace(/\/$/, "")}${PATH}${this.token(tenantId, recipientId)}/click`;
  }

  /** The tracking token, or null when it isn't one of ours. */
  open(token: string): { tenantId: string; recipientId: string } | null {
    const [body = "", sig = ""] = token.split(".");
    if (!/^[0-9a-f]{64}$/i.test(body)) return null;
    const want = this.sign(body);
    if (sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    const tenantId = uuid(body.slice(0, 32));
    const recipientId = uuid(body.slice(32));
    return UUID.test(tenantId) && UUID.test(recipientId) ? { tenantId, recipientId } : null;
  }
}

/** An email's open pixel, from its click link (both name the same recipient); null for any other link. */
export function openPixelFor(link: string | null | undefined): string | null {
  if (!link) return null;
  const m = /^(.*\/api\/v1\/public\/campaigns\/[0-9a-f]{64}\.[A-Za-z0-9_-]{22})\/click$/.exec(link);
  return m ? `${m[1]}/open.gif` : null;
}
